import { describe, expect, it } from "vitest";
import { createSimulationEnvironmentMetadata } from "@icm/spice-run";
import hostedSky130Profile from "../../../packages/devices/src/processes/installed/profiles/hosted-sky130-profile.json" with { type: "json" };
import {
  CAPABILITIES_ACCEPT_CELL_LIBRARIES,
  CAPABILITIES_ACCEPT_CELL_MASTERS,
  CAPABILITIES_ACCEPT_MODEL_RUNTIME,
  CAPABILITIES_ACCEPT_MODEL_AVAILABILITY,
  CapabilitiesSchema,
} from "./contract.js";
import {
  routeNgspiceSimulationRequest,
  type NgspiceProfile,
  type NgspiceRunner,
} from "./ngspice-route.js";

const sky130 = hostedSky130Profile as unknown as NgspiceProfile;
const cellLibrary = sky130.cellLibraries[0]!;
const VALID_RUN_TOKEN = "12345678-1234-4123-8123-123456789abc";

async function pinnedBrowserEnvironment() {
  return createSimulationEnvironmentMetadata({
    executor: "browser-wasm",
    reproducibility: "pinned",
    profileId: sky130.id,
    platform: sky130.browser!.platform,
    simulator: {
      name: "ngspice",
      version: sky130.simulator.version,
      binarySha256: sky130.browser!.simulator.binarySha256,
    },
    models: {
      id: sky130.models.id,
      contentSha256: sky130.browser!.models.contentSha256,
    },
    startupSha256: sky130.startup.contentSha256,
  });
}

function post(body: unknown) {
  return new Request("https://canvas.test/api/simulate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function stubRunner(
  handler: (path: string, body: unknown) => Promise<Response> | Response,
): NgspiceRunner {
  return {
    async fetch(input, init) {
      const path = new URL(input).pathname;
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      return handler(path, body);
    },
  };
}

describe("routeNgspiceSimulationRequest", () => {
  it("ignores non-simulate paths and rejects bad methods or JSON", async () => {
    const runner = stubRunner(() => Response.json({ status: "ready" }));
    expect(
      await routeNgspiceSimulationRequest(
        new Request("https://canvas.test/api/other", { method: "POST" }),
        runner,
        sky130,
      ),
    ).toBeNull();
    expect(
      (
        await routeNgspiceSimulationRequest(
          new Request("https://canvas.test/api/simulate", { method: "GET" }),
          runner,
          sky130,
        )
      )?.status,
    ).toBe(405);
    expect(
      (await routeNgspiceSimulationRequest(post("{broken"), runner, sky130))
        ?.status,
    ).toBe(400);
    expect(
      (await routeNgspiceSimulationRequest(post([]), runner, sky130))?.status,
    ).toBe(400);
  });

  it("refuses unknown or non-browser Profiles with local-export guidance", async () => {
    const runner = stubRunner(() => {
      throw new Error("runner should not be called");
    });
    for (const payload of [
      {
        operation: "capabilities",
        environment: { profileId: "hosted-sg13g2-ngspice-v1" },
      },
      {
        netlist: "R1 in 0 1k",
        testbench: ".op\n.end\n",
        environment: { profileId: "hosted-sg13g2-ngspice-v1" },
      },
    ]) {
      const res = await routeNgspiceSimulationRequest(
        post(payload),
        runner,
        sky130,
      );
      expect(res?.status).toBe(400);
      expect(await res?.json()).toMatchObject({
        error: "simulation-profile-unavailable",
        message: expect.stringMatching(/export a SPICE or Spectre netlist/iu),
      });
    }
  });

  it("reports configured: false when runner /health is not ready, unreachable, or unpinned", async () => {
    for (const runner of [
      stubRunner(() => Response.json({ status: "not-ready" }, { status: 503 })),
      stubRunner(() => Response.json({ status: "starting" }, { status: 200 })),
      stubRunner(() => {
        throw new Error("worker crashed");
      }),
      stubRunner(async () =>
        Response.json({
          status: "ready",
          environment: {
            ...(await pinnedBrowserEnvironment()),
            startupSha256: "0".repeat(64),
          },
        }),
      ),
    ]) {
      const res = await routeNgspiceSimulationRequest(
        post({ operation: "capabilities" }),
        runner,
        sky130,
      );
      expect(res?.status).toBe(200);
      expect(await res?.json()).toMatchObject({ configured: false });
    }
  });

  it("sends wrapper limitations only to model-runtime clients that accept them", async () => {
    const runner = stubRunner(() =>
      Response.json({ status: "ready", executor: "browser-wasm" }),
    );
    for (const accepts of [
      [CAPABILITIES_ACCEPT_MODEL_RUNTIME],
      [
        CAPABILITIES_ACCEPT_MODEL_RUNTIME,
        CAPABILITIES_ACCEPT_MODEL_AVAILABILITY,
      ],
    ]) {
      const res = await routeNgspiceSimulationRequest(
        post({ operation: "capabilities", accepts }),
        runner,
        sky130,
      );
      const runtime = CapabilitiesSchema.parse(await res!.json()).profiles[0]!
        .modelRuntime!;
      expect(runtime.availability).toEqual(
        accepts.includes(CAPABILITIES_ACCEPT_MODEL_AVAILABILITY)
          ? sky130.models.availability
          : undefined,
      );
    }
  });

  it("gates cellLibraries by accepts flags and verified runner mount digests", async () => {
    const profileWithMasters: NgspiceProfile = {
      ...sky130,
      cellLibraries: [{ ...cellLibrary, masters: ["sky130_fd_sc_hd__inv_1"] }],
    };
    const readyRunner = stubRunner(() =>
      Response.json({
        status: "ready",
        limits: { outputBytes: null },
        dependencies: [
          { id: cellLibrary.id, sha256: cellLibrary.contentSha256 },
        ],
      }),
    );

    const noAccept = await (await routeNgspiceSimulationRequest(
      post({ operation: "capabilities" }),
      readyRunner,
      profileWithMasters,
    ))!.json();
    expect(noAccept).toMatchObject({ configured: true });
    expect(noAccept.maxOutputBytes).toBeUndefined();
    expect(noAccept.profiles[0].cellLibraries).toBeUndefined();

    const librariesOnly = await (await routeNgspiceSimulationRequest(
      post({
        operation: "capabilities",
        accepts: [CAPABILITIES_ACCEPT_CELL_LIBRARIES],
      }),
      readyRunner,
      profileWithMasters,
    ))!.json();
    expect(librariesOnly.profiles[0].cellLibraries).toEqual([]);

    const librariesAndMasters = await (await routeNgspiceSimulationRequest(
      post({
        operation: "capabilities",
        accepts: [
          CAPABILITIES_ACCEPT_CELL_LIBRARIES,
          CAPABILITIES_ACCEPT_CELL_MASTERS,
        ],
      }),
      readyRunner,
      profileWithMasters,
    ))!.json();
    expect(librariesAndMasters.profiles[0].cellLibraries).toHaveLength(1);

    const mismatchedDigestRunner = stubRunner(() =>
      Response.json({
        status: "ready",
        dependencies: [{ id: cellLibrary.id, sha256: "f".repeat(64) }],
      }),
    );
    const mismatched = await (await routeNgspiceSimulationRequest(
      post({
        operation: "capabilities",
        accepts: [
          CAPABILITIES_ACCEPT_CELL_LIBRARIES,
          CAPABILITIES_ACCEPT_CELL_MASTERS,
        ],
      }),
      mismatchedDigestRunner,
      profileWithMasters,
    ))!.json();
    expect(mismatched.profiles[0].cellLibraries).toEqual([]);
  });

  it("enforces run-token, corner, dependency digest, path collision, collection, size, and prepared-deck boundaries", async () => {
    const runner = stubRunner(() => {
      throw new Error("runner must not be called on rejected inputs");
    });

    // Invalid runToken
    expect(
      (
        await routeNgspiceSimulationRequest(
          post({
            runToken: "not-a-uuid",
            netlist: "R1 1 0 1k",
            testbench: ".op\n.end\n",
          }),
          runner,
          sky130,
        )
      )?.status,
    ).toBe(400);

    // Unqualified corner
    const badCorner = await routeNgspiceSimulationRequest(
      post({
        netlist: "R1 1 0 1k",
        testbench: ".op\n.end\n",
        environment: { profileId: sky130.id, corner: "unqualified" },
      }),
      runner,
      sky130,
    );
    expect(badCorner?.status).toBe(400);
    expect(await badCorner?.json()).toEqual({
      error: "simulation-profile-unavailable",
    });

    // Tampered dependency sha256
    const badDigest = await routeNgspiceSimulationRequest(
      post({
        mode: "raw",
        netlist: "",
        testbench: ".op\n.end\n",
        dependencies: [
          {
            id: sky130.models.id,
            sha256: "0".repeat(64),
            mountPath: "models.spice",
          },
        ],
      }),
      runner,
      sky130,
    );
    expect(badDigest?.status).toBe(400);
    expect(await badDigest?.json()).toEqual({ error: "invalid-input-files" });

    // Dependency/file path collision
    const collision = await routeNgspiceSimulationRequest(
      post({
        mode: "raw",
        netlist: "",
        testbench: ".op\n.end\n",
        files: [{ path: "models.spice", text: "* user file" }],
        dependencies: [
          {
            id: sky130.models.id,
            sha256: sky130.models.contentSha256,
            mountPath: "models.spice",
          },
        ],
      }),
      runner,
      sky130,
    );
    expect(collision?.status).toBe(400);
    expect(await collision?.json()).toEqual({ error: "invalid-input-files" });

    // Collection rawfile colliding with entry file
    const badCollection = await routeNgspiceSimulationRequest(
      post({
        mode: "raw",
        netlist: "",
        testbench: ".op\n.end\n",
        entryPath: "testbench.spice",
        collection: { rawfile: "testbench.spice" },
      }),
      runner,
      sky130,
    );
    expect(badCollection?.status).toBe(400);
    expect(await badCollection?.json()).toEqual({
      error: "invalid-output-collection",
    });

    // Oversized deck (413 deck-too-large)
    const oversized = await routeNgspiceSimulationRequest(
      post({
        mode: "raw",
        netlist: "",
        testbench: `* ${"x".repeat(2 * 1024 * 1024 + 10)}\n.end\n`,
      }),
      runner,
      sky130,
    );
    expect(oversized?.status).toBe(413);
    expect(await oversized?.json()).toEqual({ error: "deck-too-large" });

    // Prepared deck mismatch (409 prepared-environment-changed)
    const changed = await routeNgspiceSimulationRequest(
      post({
        mode: "raw",
        netlist: "",
        testbench: ".op\n.end\n",
        preparedDeck: ".tran 1n 10n\n.end\n",
      }),
      runner,
      sky130,
    );
    expect(changed?.status).toBe(409);
    expect(await changed?.json()).toMatchObject({
      error: "prepared-environment-changed",
      recovery: "reprepare",
    });
  });

  it("rejects unpinned runner environment metadata and rawfileRequested disagreement", async () => {
    const validEnv = await pinnedBrowserEnvironment();

    const unpinnedRunner = stubRunner(() =>
      Response.json({
        log: "done",
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 5,
        rawfileRequested: false,
        rawfile: null,
        rawfileName: null,
        rawfileFormat: null,
        environment: { ...validEnv, startupSha256: "f".repeat(64) },
      }),
    );
    const badPin = await routeNgspiceSimulationRequest(
      post({
        mode: "raw",
        netlist: "",
        testbench: "V1 1 0 1\nR1 1 0 1k\n.op\n.end\n",
        runToken: VALID_RUN_TOKEN,
      }),
      unpinnedRunner,
      sky130,
    );
    expect(badPin?.status).toBe(502);
    expect(await badPin?.json()).toMatchObject({
      error: "simulator-protocol-invalid",
    });

    const disagreeRunner = stubRunner(() =>
      Response.json({
        log: "done",
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 5,
        rawfileRequested: false,
        rawfile: null,
        rawfileName: null,
        rawfileFormat: null,
        environment: validEnv,
      }),
    );
    const disagree = await routeNgspiceSimulationRequest(
      post({
        mode: "raw",
        netlist: "",
        testbench:
          "V1 1 0 1\nR1 1 0 1k\n.control\nop\nwrite out.raw\n.endc\n.end\n",
        collection: { rawfile: "out.raw" },
        runToken: VALID_RUN_TOKEN,
      }),
      disagreeRunner,
      sky130,
    );
    expect(disagree?.status).toBe(502);
    expect(await disagree?.json()).toMatchObject({
      error: "simulator-protocol-invalid",
    });
  });
});

it("withholds the browser inductor includes from the original local model tree", async () => {
  const master = "sky130_fd_pr__ind_03_90";
  const profile = {
    ...sky130,
    qualifiedScope: { ...sky130.qualifiedScope, devices: [master] },
  };
  const runner = stubRunner(() => Response.json({ status: "ready" }));
  const result = await routeNgspiceSimulationRequest(
    post({
      operation: "capabilities",
      accepts: [
        CAPABILITIES_ACCEPT_MODEL_RUNTIME,
        CAPABILITIES_ACCEPT_MODEL_AVAILABILITY,
      ],
    }),
    runner,
    profile,
    { acceptEnvironment: async () => true },
  );
  const local = CapabilitiesSchema.parse(await result!.json()).profiles[0]!;
  expect(local.devices).not.toContain(master);
  expect(local.modelRuntime!.availability!.missingWrappers).toContain(master);
});
