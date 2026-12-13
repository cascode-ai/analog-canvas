import { checkPassives } from "./passive-matrix.test-support";
import { readFile, readdir } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { ExecutionInput } from "@icm/simulation-service";
import { prepareFolderExecutionInput } from "@icm/simulation-service";
import { importSpiceSources } from "@icm/spice";
import { createSimulationFolder } from "@icm/model";
import { parseProject, serializeProject } from "@icm/project-protocol";
import npnFixture from "../../../../../../fixtures/simulation-acceptance/hosted-sky130-npn-v1.json";
import resistorFixture from "../../../../../../fixtures/simulation-acceptance/hosted-sky130-res-xhigh-po-v1.json";
import { createSimulationEnvironmentMetadata } from "@icm/spice-run";
import {
  BROWSER_NGSPICE_PROFILE as profile,
  BROWSER_SG13G2_PROFILE as sg13g2,
  type BrowserNgspiceProfile,
  measureBrowserNgspice,
  type BrowserNgspiceAssets,
} from "./browser-ngspice-environment";
import { createBrowserNgspiceExecutor } from "./browser-ngspice-executor";
import type { NgspiceWorker } from "./browser-ngspice-runner";
import type { BrowserNgspiceWorkerReply } from "./browser-ngspice-protocol";
import { ngspiceWorkerHost } from "./ngspice-worker-host";
import createOsdiNgspice from "./vendor/sg13g2/ngspice.mjs";
import createNgspice from "./vendor/ngspice.mjs";

const here = new URL("./", import.meta.url);
const repository = new URL("../../../../../../", import.meta.url);

const bytes = async (url: URL) => new Uint8Array(await readFile(url));
const spiceFiles = async (directory: URL) =>
  Promise.all(
    (await readdir(directory))
      .filter((name) => name.endsWith(".spice"))
      .map(async (name) => ({
        name,
        bytes: await bytes(new URL(name, directory)),
      })),
  );

/** The bytes the editor build serves, read from this checkout. */
async function vendored(): Promise<Omit<BrowserNgspiceAssets, "version">> {
  return {
    wasm: await bytes(new URL("vendor/ngspice.wasm", here)),
    models: await spiceFiles(new URL("sky130-continuous/", here)),
    cells: await spiceFiles(new URL("containers/ngspice/cells/", repository)),
    startup: await readFile(
      new URL("containers/ngspice/hosted.spiceinit", repository),
      "utf8",
    ),
  };
}

async function vendoredSg13g2(): Promise<
  Omit<BrowserNgspiceAssets, "version">
> {
  const directory = new URL("sg13g2/", here);
  const modelPaths = (await readdir(directory, { recursive: true }))
    .map((name) => name.replaceAll("\\", "/"))
    .filter((name) =>
      /^(?:models\/.+\.lib|osdi\/.+\.osdi|sg13g2\.lib\.spice)$/u.test(name),
    );
  const cell = "sg13g2_stdcell.spice";
  return {
    wasm: await bytes(new URL("vendor/sg13g2/ngspice.wasm", here)),
    models: await Promise.all(
      modelPaths.map(async (name) => ({
        name,
        bytes: await bytes(new URL(name, directory)),
      })),
    ),
    cells: [{ name: cell, bytes: await bytes(new URL(cell, directory)) }],
    startup: await readFile(new URL("sg13g2.spiceinit", directory), "utf8"),
  };
}

/** The simulator's Worker, run in this process with the vendored bytes. */
function inProcessWorker(
  selected: BrowserNgspiceProfile = profile,
): NgspiceWorker {
  const ihp = selected.id === sg13g2.id;
  const handle = ngspiceWorkerHost(
    selected,
    ihp ? createOsdiNgspice : createNgspice,
    {
      load: async () => ({
        ...(ihp ? await vendoredSg13g2() : await vendored()),
        spinit: await readFile(new URL("vendor/spinit", here), "utf8"),
      }),
    },
  );
  const worker: NgspiceWorker = {
    onmessage: null,
    onerror: null,
    postMessage(message) {
      void handle(message, (reply) =>
        queueMicrotask(() => worker.onmessage?.({ data: reply } as never)),
      );
    },
    terminate() {},
  };
  return worker;
}

/** The measured environment of the vendored bytes. */
const pinned = vendored().then((assets) =>
  measureBrowserNgspice({ ...assets, version: "ngspice-46" }),
);

/** A Worker that starts every run and never finishes it. */
function stalledWorker(log: string[]): () => NgspiceWorker {
  return () => {
    const worker: NgspiceWorker = {
      onmessage: null,
      onerror: null,
      postMessage({ id }) {
        log.push("run");
        void pinned.then((measured) => {
          if (!measured.ok) throw new Error(measured.message);
          worker.onmessage?.({
            data: {
              id,
              kind: "started",
              environment: measured.environment,
            } satisfies BrowserNgspiceWorkerReply,
          } as never);
        });
      },
      terminate() {
        log.push("terminate");
      },
    };
    return worker;
  };
}

const rcDeck = `* RC step
V1 in 0 PULSE(0 1 0 1n 1n 1m 2m)
R1 in out 1k
C1 out 0 1u
.control
tran 10u 2m
meas tran v_at_1m find v(out) at=1m
write out.raw v(out)
.endc
.end
`;
const rawInput = (deck: string): ExecutionInput => ({
  mode: "raw",
  netlist: "",
  testbench: deck,
  files: [{ path: "run.cir", text: deck }],
  dependencies: [],
  entryPath: "run.cir",
  inputRevision: "browser-ngspice-test",
  environment: { profileId: profile.id },
  collection: { rawfile: "out.raw" },
});

describe("the in-browser ngspice executor", () => {
  it(
    "preserves three junction calls through Project reopen and matches the native SKY130 drain admittances",
    { timeout: 30000 },
    async () => {
      const master = "sky130_fd_pr__nfet_01v8";
      const devices = [
        "Junction geometry",
        `Xbare d1 0 0 0 ${master} l=0.15 w=1 nf=1 m=1`,
        `Xzero d2 0 0 0 ${master} l=0.15 w=1 nf=1 m=1 as=0 ad=0 ps=0 pd=0`,
        `Xarea d3 0 0 0 ${master} l=0.15 w=1 nf=1 m=1 as=0.29 ad=0.29 ps=2.58 pd=2.58`,
        ".end",
      ].join("\n");
      const imported = await importSpiceSources(
        [{ path: "dut.spi", bytes: new TextEncoder().encode(devices) }],
        "dut.spi",
      );
      if (!imported.project) throw Error(JSON.stringify(imported.diagnostics));
      const project = imported.project;
      const folder = createSimulationFolder({
        id: "junctions",
        name: "Junction capacitance",
        engine: "ngspice",
        profileId: profile.id,
        documentId: project.topDocumentId,
      });
      folder.input.files.find((f) => f.path === folder.input.entry)!.text = [
        "Drain capacitance",
        ".temp 27",
        '.include "circuit.spice"',
        "V1 d1 0 dc 0.9 ac 1",
        "V2 d2 0 dc 0.9 ac 1",
        "V3 d3 0 dc 0.9 ac 1",
        ".control",
        "ac lin 1 1Meg 1Meg",
        "write out.raw i(v1) i(v2) i(v3)",
        ".endc",
        ".end",
        "",
      ].join("\n");
      project.simulationFolders = [folder];
      const reopened = parseProject(serializeProject(project));
      const executor = createBrowserNgspiceExecutor(inProcessWorker);
      const prepared = await prepareFolderExecutionInput(
        reopened,
        reopened.simulationFolders[0]!,
        await executor.capabilities(profile.id),
      );
      if (!prepared.ok) throw Error(JSON.stringify(prepared.error));
      const cards = prepared.input.netlist
        .split("\n")
        .filter((line) => /^x/i.test(line) && line.includes(master));
      expect(cards).toHaveLength(3);
      for (const [node, values] of [
        ["d1", []],
        ["d2", ["0", "0", "0", "0"]],
        ["d3", ["0.29", "0.29", "2.58", "2.58"]],
      ] as const) {
        const card = cards.find((line) =>
          line.toLowerCase().includes(` ${node} 0 0 0 ${master} `),
        );
        expect(card).toBeDefined();
        const geometry = [...card!.matchAll(/\b(ad|as|pd|ps)=(\S+)/giu)].sort(
          (a, b) => a[1]!.localeCompare(b[1]!),
        );
        expect(geometry.map((m) => m[1]?.toLowerCase())).toEqual(
          values.length ? ["ad", "as", "pd", "ps"] : [],
        );
        expect(geometry.map((m) => m[2])).toEqual(values);
      }
      const native = await readFile(
        new URL("netlists/sky130-junction-ac/reference.spice", repository),
        "utf8",
      );
      const capacitances = async (input: ExecutionInput) => {
        const { result } = await executor.execute(input, crypto.randomUUID());
        expect(result.outcome, result.log).toEqual({ status: "completed" });
        const ac = result.data?.analyses.find((a) => a.analysis === "ac");
        if (!ac) throw Error(result.log);
        expect(ac.frequencyHz).toEqual([1e6]);
        return ["i(v1)", "i(v2)", "i(v3)"].map(
          (name) =>
            (-ac.probes.find((p) => p.name === name)!.imag[0]! * 1e15) /
            (2 * Math.PI * ac.frequencyHz[0]!),
        );
      };
      const reference = await capacitances({
        ...rawInput(native),
        dependencies: [
          {
            id: profile.models.id,
            sha256: profile.models.contentSha256,
            mountPath: "models.lib",
          },
        ],
      });
      const observed = await capacitances(prepared.input);
      for (const [i, expected] of [0.386, 0.386, 0.719].entries()) {
        expect(Math.abs(reference[i]! - expected)).toBeLessThan(0.002);
        expect(Math.abs(observed[i]! - reference[i]!)).toBeLessThan(1e-6);
      }
      expect(prepared.warnings).not.toContainEqual(
        expect.stringMatching(/unverified.*nfet_01v8/i),
      );
      expect(prepared.qualification?.devices).toContainEqual(
        expect.objectContaining({
          master,
          analysis: "ac",
          corner: "tt",
          references: expect.arrayContaining([
            expect.objectContaining({
              fixture: "netlists/sky130-junction-ac/reference.spice",
            }),
          ]),
        }),
      );
    },
  );
  it(
    "matches the native NPN currents and both MIM arrays across all five corners after reopening a Project",
    { timeout: 30000 },
    async () => {
      const fixture = new URL("netlists/sky130-npn-mim/", repository);
      const devices = await readFile(new URL("circuit.spi", fixture), "utf8");
      const bench = await readFile(new URL("testbench.spice", fixture), "utf8");
      const { project } = await importSpiceSources(
        [{ path: "circuit.spi", bytes: new TextEncoder().encode(devices) }],
        "circuit.spi",
      );
      const reopened = parseProject(serializeProject(project!));
      const folder = createSimulationFolder({
        id: "npn-mim",
        name: "Five corners",
        engine: "ngspice",
        profileId: profile.id,
        documentId: reopened.topDocumentId,
      });
      folder.input.files.find((f) => f.path === folder.input.entry)!.text =
        bench;
      const executor = createBrowserNgspiceExecutor(inProcessWorker);
      const caps = await executor.capabilities(profile.id);
      for (const [corner, ref] of Object.entries(npnFixture.expectedCorners)) {
        const prepared = await prepareFolderExecutionInput(
          reopened,
          folder,
          caps,
          undefined,
          { environment: { corner } },
        );
        if (!prepared.ok) throw Error(JSON.stringify(prepared.error));
        expect(prepared.input.netlist).toMatch(
          /^XQ1 c b e s sky130_fd_pr__npn_05v5_W1p00L1p00/imu,
        );
        expect(prepared.input.netlist).toMatch(
          /^XCE me 0 sky130_fd_pr__cap_mim_m3_1$/imu,
        );
        expect(prepared.input.netlist).toMatch(
          /^XCF mf 0 sky130_fd_pr__cap_mim_m3_2$/imu,
        );
        for (const i of [1, 2]) {
          expect(prepared.input.netlist).toContain(
            `sky130_fd_pr__cap_mim_m3_${i} w=5 l=5 mult=4 m=4`,
          );
        }
        const { result } = await executor.execute(
          prepared.input,
          crypto.randomUUID(),
        );
        expect(result.outcome, result.log).toEqual({ status: "completed" });
        expect(result.log).toMatch(
          /unrecognized parameter \(dcap\) - ignored/iu,
        );
        const op = result.data?.analyses.find((a) => a.analysis === "op")!;
        const ac = result.data?.analyses.find((a) => a.analysis === "ac")!;
        expect(ac.frequencyHz).toEqual([1e6]);
        for (const [name, target] of [
          ["i(vcq)", ref.npnCollectorCurrentA],
          ["i(vbq)", ref.npnBaseCurrentA],
        ] as const) {
          const value = op.probes.find((p) => p.name === name)!.value;
          expect(Math.abs(value - target)).toBeLessThan(
            npnFixture.tolerances.bjtCurrentA,
          );
        }
        const collector = ac.probes.find((p) => p.name === "i(vcq)")!;
        expect(
          Math.abs(collector.real[0]! - ref.npnAcCollectorReal),
        ).toBeLessThan(npnFixture.tolerances.acCurrentA);
        expect(
          Math.abs(collector.imag[0]! - ref.npnAcCollectorImag),
        ).toBeLessThan(npnFixture.tolerances.acCurrentA);
        // All five sections use parameters_cap_nom. Per copy, the
        // capacitance in fF is 2 × (W + 0.15) × (L + 0.15), lengths in µm.
        for (const [node, farads] of [
          ["a", 53.045e-15],
          ["b", 4 * 53.045e-15],
          ["c", 53.045e-15],
          ["d", 4 * 53.045e-15],
          ["e", 2.645e-15],
          ["f", 2.645e-15],
          ["g", 53.045e-15], // Native mf alone scales mismatch only.
        ] as const) {
          const current = ac.probes.find((p) => p.name === `i(vm${node})`)!;
          expect(
            Math.abs(current.imag[0]! + 2 * Math.PI * 1e6 * farads),
          ).toBeLessThan(1e-12);
        }
        const measured = prepared.qualification.devices.filter(
          (d) => d.status === "reference-tested",
        );
        expect(measured.map((d) => [d.master, d.analysis, d.corner])).toEqual(
          expect.arrayContaining([
            ["sky130_fd_pr__npn_05v5_W1p00L1p00", "op", corner],
            ["sky130_fd_pr__npn_05v5_W1p00L1p00", "ac", corner],
            ["sky130_fd_pr__cap_mim_m3_1", "ac", corner],
            ["sky130_fd_pr__cap_mim_m3_2", "ac", corner],
          ]),
        );
        expect(measured).toHaveLength(4);
      }
    },
  );

  it(
    "parses the three high-voltage models in raw WASM without granting Profile admission",
    { timeout: 30000 },
    async () => {
      const deck = [
        "* HV model parser",
        '.lib "models.lib" tt',
        "VD d 0 0.1",
        "VG g 0 DC 0.5 AC 1",
        // The channels emitted by reviewed-high-voltage.test.ts. These
        // continuous wrappers cannot resolve a model with W/L omitted.
        "X1 d g 0 0 sky130_fd_pr__nfet_20v0 l=2.95 w=29.41 m=1",
        "X2 d g 0 0 sky130_fd_pr__nfet_20v0_nvt l=1.5 w=30 m=1",
        "X3 0 0 d d sky130_fd_pr__pfet_20v0 l=0.5 w=30 m=1",
        ".control",
        "op",
        "write out.raw i(vd)",
        "set appendwrite",
        "ac lin 1 1Meg 1Meg",
        "write out.raw i(vd)",
        ".endc",
        ".end",
        "",
      ].join("\n");
      const executor = createBrowserNgspiceExecutor(inProcessWorker);
      const { result } = await executor.execute(
        {
          ...rawInput(deck),
          dependencies: [
            {
              id: profile.models.id,
              sha256: profile.models.contentSha256,
              mountPath: "models.lib",
            },
          ],
        },
        crypto.randomUUID(),
      );
      expect(result.outcome, result.log).toEqual({ status: "completed" });
      expect(result.data?.analyses.map((a) => a.analysis)).toEqual([
        "op",
        "ac",
      ]);
      expect(profile.qualifiedScope.devices).not.toContainEqual(
        expect.stringMatching(/fet_20v0/iu),
      );
    },
  );

  it("retains a numeric range failure when parsing an unknown model field", async () => {
    const executor = createBrowserNgspiceExecutor(inProcessWorker);
    const deck = [
      "* Range error",
      "VC c 0 2",
      "VB b 0 0.8",
      "Q1 c b 0 0 npn_dut",
      ".model npn_dut npn level=1 dcap=1e5000",
      ".control",
      "op",
      "write out.raw i(vc)",
      ".endc",
      ".end",
      "",
    ].join("\n");
    const { result } = await executor.execute(
      rawInput(deck),
      crypto.randomUUID(),
    );
    expect(result.outcome.status).toBe("failed");
    expect(result.log).toContain("strtod: Result not representable");
  });

  it("is the build and model subtree the Profile's browser section pins", async () => {
    const measured = await pinned;
    if (!measured.ok) throw new Error(measured.message);
    expect(measured.environment).toMatchObject({
      executor: "browser-wasm",
      reproducibility: "pinned",
      profileId: profile.id,
      platform: profile.browser.platform,
      simulator: {
        version: profile.simulator.version,
        binarySha256: profile.browser.simulator.binarySha256,
      },
      models: {
        id: profile.models.id,
        contentSha256: profile.browser.models.contentSha256,
      },
      startupSha256: profile.startup.contentSha256,
    });
    // Mounted where the hosted image has them, so decks resolve the same paths.
    expect(measured.libraries.map((file) => file.path)).toContain(
      profile.models.library.runtimePath,
    );
    expect(measured.libraries.map((file) => file.path)).toContain(
      profile.cellLibraries[0]!.library.runtimePath,
    );
  });

  it("refuses models that are not the pinned bytes", async () => {
    const assets = await vendored();
    const models = assets.models.map((file, index) =>
      index === 0
        ? { ...file, bytes: new Uint8Array([...file.bytes, 0x0a]) }
        : file,
    );
    const measured = await measureBrowserNgspice({
      ...assets,
      models,
      version: "ngspice-46",
    });
    expect(measured.ok).toBe(false);
    expect(!measured.ok && measured.message).toContain("model subtree");
  });

  it("runs a deck through the Worker route and reports where it ran", async () => {
    const executor = createBrowserNgspiceExecutor(inProcessWorker);
    const capabilities = await executor.capabilities(profile.id);
    expect(capabilities.configured).toBe(true);
    // The whole rawfile comes back: no output limit is advertised.
    expect(capabilities.maxOutputBytes).toBeUndefined();
    const output = await executor.execute(
      rawInput(rcDeck),
      crypto.randomUUID(),
    );
    expect(output.result.outcome).toEqual({ status: "completed" });
    expect(output.result.metadata.environment).toMatchObject({
      executor: "browser-wasm",
      reproducibility: "pinned",
    });
    // A browser run names no hosted target.
    expect(output.result.execution).toBeUndefined();
    expect(output.result.log).toMatch(/v_at_1m\s+=\s+6\.3212\de-01/u);
    expect(output.rawfile).toMatch(/^Title: \* rc step$/mu);
    expect(output.result.data?.analyses).toEqual([
      expect.objectContaining({ analysis: "tran" }),
    ]);
  });

  it("refuses a run whose browser environment is not the pinned build", async () => {
    const measured = await pinned;
    if (!measured.ok) throw new Error(measured.message);
    const { fingerprint: _fingerprint, ...facts } = measured.environment;
    const other = await createSimulationEnvironmentMetadata({
      ...facts,
      simulator: { ...facts.simulator, binarySha256: "0".repeat(64) },
    });
    const worker: NgspiceWorker = {
      onmessage: null,
      onerror: null,
      postMessage({ id }) {
        const reply = (data: BrowserNgspiceWorkerReply) =>
          queueMicrotask(() => worker.onmessage?.({ data } as never));
        reply({ id, kind: "started", environment: other });
        reply({
          id,
          kind: "finished",
          output: {
            stdout: "",
            stderr: "",
            truncated: false,
            exitCode: 0,
            signal: null,
            durationMs: 1,
            rawfileRequested: true,
            rawfile: null,
            rawfileName: null,
            rawfileFormat: null,
          },
        });
      },
      terminate() {},
    };
    await expect(
      createBrowserNgspiceExecutor(() => worker).execute(
        rawInput(rcDeck),
        crypto.randomUUID(),
      ),
    ).rejects.toMatchObject({
      problem: {
        code: "simulator-protocol-invalid",
        message: "Simulation result does not match the selected Profile",
      },
    });
  });

  it("stops a run at its deadline and on cancel by terminating the Worker", async () => {
    const log: string[] = [];
    const executor = createBrowserNgspiceExecutor(stalledWorker(log));
    const timedOut = await executor.execute(
      rawInput(rcDeck),
      crypto.randomUUID(),
      50,
    );
    expect(timedOut.result.outcome).toEqual({
      status: "timed-out",
      timeoutMs: 50,
    });
    const token = crypto.randomUUID();
    const running = executor.execute(rawInput(rcDeck), token);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await executor.cancel(token, profile.id);
    expect((await running).cancelled).toBe(true);
    expect(log).toEqual(["run", "terminate", "run", "terminate"]);
  });

  it("advertises SKY130 and IHP SG13G2 before downloading simulator assets", async () => {
    const executor = createBrowserNgspiceExecutor(() => {
      throw new Error("Discovery must not start a Web Worker");
    });
    const capabilities = await executor.capabilities();
    expect(capabilities.configured).toBe(true);
    expect(capabilities.profiles.map(({ id }) => id)).toEqual([
      profile.id,
      "ihp-sg13g2-complete-ngspice46-v2",
    ]);
  });

  it(
    "matches the native res_xhigh_po OP and AC fixture at all five prepared corners",
    { timeout: 60000 },
    async () => {
      const executor = createBrowserNgspiceExecutor(inProcessWorker);
      const caps = await executor.capabilities(profile.id);
      const { project } = await importSpiceSources(
        [
          {
            path: "res.spi",
            bytes: new TextEncoder().encode(
              [
                "High-resistance poly",
                "XR1 rin rout 0 sky130_fd_pr__res_xhigh_po w=1 l=10 mult=1",
                "XR2 nrin nrout 0 sky130_fd_pr__res_xhigh_po w=0.35 l=10 mult=1",
                ".end",
              ].join("\n"),
            ),
          },
        ],
        "res.spi",
      );
      if (!project) throw Error("Cannot import the resistor circuit");
      const folder = createSimulationFolder({
        id: "res",
        name: "Corner sweep",
        engine: "ngspice",
        profileId: profile.id,
        documentId: project.topDocumentId,
      });
      folder.input.files.find((f) => f.path === folder.input.entry)!.text = [
        "Resistor corner fixture",
        '.include "circuit.spice"',
        "VRIN rin 0 DC 1 AC 1",
        "VROUT rout 0 0",
        "VNRIN nrin 0 1",
        "VNROUT nrout 0 0",
        ".control",
        "op",
        "write out.raw i(vrin) i(vrout) i(vnrin)",
        "set appendwrite",
        "ac lin 1 100Meg 100Meg",
        "write out.raw i(vrin) i(vrout)",
        ".endc",
        ".end",
        "",
      ].join("\n");
      for (const [corner, expected] of Object.entries(
        resistorFixture.expectedCorners,
      )) {
        const prepared = await prepareFolderExecutionInput(
          project,
          folder,
          caps,
          undefined,
          { environment: { corner } },
        );
        if (!prepared.ok) throw Error(JSON.stringify(prepared.error));
        const { result } = await executor.execute(
          prepared.input,
          crypto.randomUUID(),
        );
        expect(result.outcome, result.log).toEqual({ status: "completed" });
        const op = result.data?.analyses.find(
          (plot) => plot.analysis === "op",
        )!;
        const ac = result.data?.analyses.find(
          (plot) => plot.analysis === "ac",
        )!;
        expect(ac.frequencyHz).toEqual([1e8]);
        const dc = (name: string) =>
          op.probes.find((p) => p.name === name)!.value;
        for (const [actual, reference] of [
          [dc("i(vrin)"), expected.resCurrentInA],
          [dc("i(vrout)"), expected.resCurrentOutA],
          [dc("i(vnrin)"), expected.narrowCurrentInA],
        ] as const)
          expect(Math.abs(actual - reference)).toBeLessThan(
            resistorFixture.tolerances.dcCurrentA,
          );
        for (const [name, re, im] of [
          ["i(vrin)", expected.resAcInReal, expected.resAcInImag],
          ["i(vrout)", expected.resAcOutReal, expected.resAcOutImag],
        ] as const) {
          const current = ac.probes.find((p) => p.name === name)!;
          expect(Math.abs(current.real[0]! - re)).toBeLessThan(
            resistorFixture.tolerances.acCurrentA,
          );
          expect(Math.abs(current.imag[0]! - im)).toBeLessThan(
            resistorFixture.tolerances.acCurrentA,
          );
        }
        expect(prepared.qualification.devices.map((d) => d.status)).toEqual([
          "reference-tested",
          "reference-tested",
        ]);
      }
    },
  );

  it("points to a missing SKY130 wrapper without treating a local namesake as a Profile call", async () => {
    const executor = createBrowserNgspiceExecutor(inProcessWorker);
    const { project } = await importSpiceSources(
      [
        {
          path: "var.sp",
          bytes: new TextEncoder().encode(
            "* Varactor\nXC1 p n 0 sky130_fd_pr__cap_var_lvt w=5 l=0.5 vm=1\n.end\n",
          ),
        },
      ],
      "var.sp",
    );
    const folder = createSimulationFolder({
      id: "varactor",
      name: "Missing wrapper",
      engine: "ngspice",
      profileId: profile.id,
      documentId: project!.topDocumentId,
    });
    const entry = folder.input.files.find(
      (f) => f.path === folder.input.entry,
    )!;
    entry.text = entry.text.replace(
      '.include "circuit.spice"',
      [
        '.include "circuit.spice"',
        ".subckt sky130_fd_pr__ind_03_90 in out",
        "L1 in out 1n",
        ".ends",
        "XL1 p n sky130_fd_pr__ind_03_90",
      ].join("\n"),
    );
    const result = await prepareFolderExecutionInput(
      project!,
      folder,
      await executor.capabilities(profile.id),
    );
    if (result.ok) throw Error("An unavailable wrapper reached Run");
    expect(
      result.error.diagnostics?.filter((d) => d.severity === "error"),
    ).toEqual([
      expect.objectContaining({
        code: "MODEL_WRAPPER_MISSING",
        message: expect.stringMatching(/XC1.*cap_var_lvt/iu),
        primary: expect.objectContaining({ kind: "instance" }),
      }),
    ]);
  });

  it("locates the unavailable compact model for each IHP call without blocking taps", async () => {
    const executor = createBrowserNgspiceExecutor(inProcessWorker);
    const { project } = await importSpiceSources(
      [
        {
          path: "var.sp",
          bytes: new TextEncoder().encode(
            "* Varactor\nXC1 g1 w g2 0 sg13_hv_svaricap w=3.74u l=300n Nx=1 m=1\n.end\n",
          ),
        },
      ],
      "var.sp",
    );
    const folder = createSimulationFolder({
      id: "osdi",
      name: "Missing models",
      engine: "ngspice",
      profileId: sg13g2.id,
      documentId: project!.topDocumentId,
    });
    const entry = folder.input.files.find(
      (f) => f.path === folder.input.entry,
    )!;
    entry.text = entry.text.replace(
      '.include "circuit.spice"',
      [
        '.include "circuit.spice"',
        "XC2 f 0 cap_cmomf",
        "XC3 i 0 cap_cmomi",
        "XR1 f 0 ntap1",
        "XD1 f 0 dantenna",
      ].join("\n"),
    );
    const result = await prepareFolderExecutionInput(
      project!,
      folder,
      await executor.capabilities(sg13g2.id),
    );
    if (result.ok) throw Error("An unmounted compact model reached Run");
    expect(result.error.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "MODEL_WRAPPER_UNREACHABLE",
        path: entry.path,
        message: expect.stringMatching(/XD1.*dantenna.*section/iu),
      }),
    );
    const missing = result.error.diagnostics?.filter(
      (d) => d.code === "SIMULATION_OSDI_UNAVAILABLE",
    );
    expect(missing).toHaveLength(3);
    expect(missing).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringMatching(/XC1.*mosvar\.osdi/iu),
          primary: expect.objectContaining({ kind: "instance" }),
        }),
        expect.objectContaining({
          message: expect.stringMatching(/XC2.*cap_cmomf\.osdi/iu),
          path: entry.path,
        }),
        expect.objectContaining({
          message: expect.stringMatching(/XC3.*cap_cmomi\.osdi/iu),
          path: entry.path,
        }),
      ]),
    );
  });

  it("runs an SG13G2 MOS with the browser OSDI models", async () => {
    const executor = createBrowserNgspiceExecutor(inProcessWorker);
    const capabilities = await executor.capabilities(sg13g2.id);
    expect(capabilities.modelLibrary?.section).toBe("nominal");
    const deck = `* IHP MOS drain current
.lib "models.lib" nominal
VD d 0 1
VG g 0 0.7
XN d g 0 0 sg13_lv_nmos w=1u l=130n
.control
op
print i(vd)
write out.raw
.endc
.end
`;
    const { result, rawfile } = await executor.execute(
      {
        ...rawInput(deck),
        environment: { profileId: sg13g2.id },
        dependencies: [
          {
            id: sg13g2.models.id,
            sha256: sg13g2.models.contentSha256,
            mountPath: "models.lib",
          },
        ],
      },
      crypto.randomUUID(),
    );
    expect(result.outcome).toEqual({ status: "completed" });
    expect(result.metadata.environment).toMatchObject({
      executor: "browser-wasm",
      profileId: sg13g2.id,
      reproducibility: "pinned",
    });
    // The same deck reports -51.5002 µA in native ngspice 46 at nominal.
    const current = /i\(vd\)\s+=\s+([\d.e+-]+)/iu.exec(result.log)?.[1];
    expect(Number(current)).toBeCloseTo(-5.15002e-5, 9);
    expect(rawfile).toContain("Operating Point");
  });

  it("loads the SG13G2 library for a structured MOS deck", async () => {
    const executor = createBrowserNgspiceExecutor(inProcessWorker);
    const testbench = `VD d 0 1
VG g 0 0.7
.control
op
write out.raw
.endc
.end
`;
    const { result } = await executor.execute(
      {
        mode: "structured",
        netlist: "XN d g 0 0 sg13_lv_nmos w=1u l=130n",
        testbench,
        inputRevision: "browser-sg13g2-structured",
        environment: { profileId: sg13g2.id },
        files: [],
        dependencies: [],
      },
      crypto.randomUUID(),
    );
    expect(result.outcome).toEqual({ status: "completed" });
  });

  it.each([
    ...["tt", "ff", "ss", "fs", "sf"].map((corner) => ({
      directory: "sky130-bipolar",
      pdk: profile,
      corner,
    })),
    ...[
      "nominal",
      "mos-tt_hbt-bcs_res-typ_cap-typ",
      "mos-tt_hbt-wcs_res-typ_cap-typ",
    ].map((corner) => ({ directory: "sg13g2-bipolar", pdk: sg13g2, corner })),
  ])(
    "bipolar $directory $corner",
    async ({ directory, pdk, corner }) => {
      const fixture = new URL(`netlists/${directory}/`, repository);
      const native = await readFile(new URL("reference.sp", fixture), "utf8");
      const bench = (
        await readFile(new URL("testbench.spice", fixture), "utf8")
      ).replace(/"models.lib" \w+/u, `"models.lib" ${corner}`);
      const imported = await importSpiceSources(
        [{ path: "reference.sp", bytes: new TextEncoder().encode(native) }],
        "reference.sp",
      );
      const project = parseProject(serializeProject(imported.project!));
      const folder = createSimulationFolder({
        id: "qualify",
        name: directory,
        documentId: project.topDocumentId,
        profileId: pdk.id,
        engine: "ngspice",
      });
      folder.input.circuitBindings[0]!.emission = "subcircuit";
      folder.input.files.find((f) => f.path === folder.input.entry)!.text =
        bench;
      folder.input.dependencies.push({
        id: pdk.models.id,
        sha256: pdk.models.contentSha256,
        mountPath: "models.lib",
      });
      const executor = createBrowserNgspiceExecutor(inProcessWorker);
      const prepared = await prepareFolderExecutionInput(
        project,
        folder,
        await executor.capabilities(pdk.id),
      );
      if (!prepared.ok) throw new Error(JSON.stringify(prepared));

      const calls = native
        .split(/\r?\n/u)
        .filter((line) => line.startsWith("XQ"));
      for (const line of calls) {
        expect(prepared.input.netlist.split(/\r?\n/u)).toContain(line);
        const master = line
          .split(" ")
          .filter((token) => !token.includes("="))
          .at(-1)!;
        for (const analysis of ["dc", "ac"])
          expect(prepared.qualification.devices).toContainEqual(
            expect.objectContaining({
              master,
              analysis,
              corner,
              status: "reference-tested",
              packageId: pdk.models.id,
            }),
          );
      }
      const table = await readFile(new URL("expected.csv", fixture), "utf8");
      const columns = table.split(/\r?\n/u)[0]!.split(",").slice(2);
      const rows = table
        .split(/\r?\n/u)
        .filter((line) => line.startsWith(corner + ","));
      expect(rows).toHaveLength(calls.length);
      const solve = async (input: ExecutionInput) => {
        const { result } = await executor.execute(input, crypto.randomUUID());
        expect(result.outcome, result.log).toEqual({ status: "completed" });
        const dc = result.data?.analyses.find((a) => a.analysis === "dc")!;
        const ac = result.data?.analyses.find((a) => a.analysis === "ac")!;
        expect(dc.sweep.values.map((v) => Math.round(v * 1000))).toEqual([
          700, 750, 800,
        ]);
        expect(ac.frequencyHz.map(Math.round)).toEqual([1e6, 1e7, 1e8, 1e9]);
        return calls.map((_, index) => {
          const probe = (pin: string) => `i(v${pin}${index + 1})`;
          const current = (pin: string) =>
            dc.probes.find((p) => p.name === probe(pin))!.value.map((v) => -v);
          const ic = current("c"),
            ib = current("b");
          const c = ac.probes.find((p) => p.name === probe("c"))!;
          const base = ac.probes.find((p) => p.name === probe("b"))!;
          // Short-circuit h21 = Ic / Ib, both currents into the device.
          const gain = c.real.map((x, i) => {
            const y = c.imag[i]!,
              u = base.real[i]!,
              v = base.imag[i]!,
              den = u * u + v * v;
            return { real: (x * u + y * v) / den, imag: (y * u - x * v) / den };
          });
          return [
            ...ic,
            ...ib,
            ...ic.map((v, i) => v / ib[i]!),
            ...gain.map((h) => h.real),
            ...gain.map((h) => h.imag),
          ];
        });
      };
      const reference = (source: string) =>
        solve({
          ...rawInput(bench.replace('.include "circuit.spice"', source)),
          environment: { profileId: pdk.id },
          dependencies: folder.input.dependencies,
        });
      const expected = await reference(native);
      const actual = await solve(prepared.input);
      for (const [i, row] of rows.entries()) {
        const [, id, ...values] = row.split(",");
        expect(id).toBe(`XQ${i + 1}`);
        expect(values).toHaveLength(17);
        for (const [j, value] of values.map(Number).entries()) {
          const floor = columns[j]!.endsWith("_A") ? 1e-14 : 1e-8;
          const tolerance = floor + Math.abs(value) * 1e-6;
          expect(Math.abs(expected[i]![j]! - value), row).toBeLessThan(
            tolerance,
          );
          expect(Math.abs(actual[i]![j]! - expected[i]![j]!), row).toBeLessThan(
            tolerance,
          );
        }
      }
      if (corner === "nominal") {
        const wrong = await reference(native.replace("le=4u", "le=1u"));
        const scaled = calls.findIndex((line) => line.startsWith("XQ6 "));
        const collector = columns.indexOf("Ic75_A");
        expect(
          Math.abs(
            wrong[scaled]![collector]! / expected[scaled]![collector]! - 1,
          ),
        ).toBeGreaterThan(0.5);
      }
    },
    60000,
  );

  it.each([
    {
      directory: "sg13g2-ptap1",
      pdk: sg13g2,
      qualification: { master: "ptap1", analysis: "op", corner: "nominal" },
      calls: [
        /^Xdefault a ret ptap1$/imu,
        /^Xscaled b ret ptap1 r=400 w=2u l=3u m=2$/imu,
      ],
      expected: { "i(va)": -1 / 262.8, "i(vb)": -2 / 400 },
      tolerance: 1e-8,
    },
    {
      directory: "sg13g2-ntap1",
      pdk: sg13g2,
      qualification: { master: "ntap1", analysis: "op", corner: "nominal" },
      calls: [
        /^Xdefault a ret ntap1$/imu,
        /^Xscaled b ret ntap1 r=400 w=2u l=3u m=2$/imu,
      ],
      expected: { "i(va)": -1 / 262.8, "i(vb)": -2 / 400 },
      tolerance: 1e-8,
    },
    {
      directory: "sky130-core-junctions",
      pdk: profile,
      qualification: {
        master: "sky130_fd_pr__nfet_01v8",
        analysis: "ac",
        corner: "tt",
      },
      calls: [
        /^Xomit domit g s b sky130_fd_pr__nfet_01v8 l=0.15 w=1 nf=1 m=1$/imu,
        /^Xzero dzero g s b sky130_fd_pr__nfet_01v8 l=0.15 w=1 nf=1 m=1 ad=0 as=0 pd=0 ps=0$/imu,
        /^Xarea darea g s b sky130_fd_pr__nfet_01v8 l=0.15 w=1 nf=1 m=1 ad=0.29 as=0.29 pd=2.58 ps=2.58$/imu,
      ],
      expected: { c_omit: 0.386, c_zero: 0.386, c_area: 0.719 },
      tolerance: 0.002,
    },
  ])(
    "runs the reopened $directory Project and its independent native reference",
    async ({ directory, pdk, qualification, calls, expected, tolerance }) => {
      const fixture = new URL(`netlists/${directory}/`, repository);
      const native = await readFile(new URL("reference.sp", fixture), "utf8");
      const bench = await readFile(new URL("testbench.spice", fixture), "utf8");
      const imported = await importSpiceSources(
        [{ path: "reference.sp", bytes: new TextEncoder().encode(native) }],
        "reference.sp",
      );
      const project = parseProject(serializeProject(imported.project!));
      const folder = createSimulationFolder({
        id: "qualify",
        name: directory,
        documentId: project.topDocumentId,
        profileId: pdk.id,
        engine: "ngspice",
      });
      folder.input.circuitBindings[0]!.emission = "subcircuit";
      folder.input.files.find((f) => f.path === folder.input.entry)!.text =
        bench;
      folder.input.dependencies.push({
        id: pdk.models.id,
        sha256: pdk.models.contentSha256,
        mountPath: "models.lib",
      });
      const executor = createBrowserNgspiceExecutor(inProcessWorker);
      const prepared = await prepareFolderExecutionInput(
        project,
        folder,
        await executor.capabilities(pdk.id),
      );
      if (!prepared.ok) throw new Error(JSON.stringify(prepared));
      for (const call of calls) expect(prepared.input.netlist).toMatch(call);
      expect(prepared.qualification.devices).toContainEqual(
        expect.objectContaining({
          ...qualification,
          libraryId: pdk.models.libraryId,
          packageId: pdk.models.id,
          status: "reference-tested",
        }),
      );
      const reference = bench.replace('.include "circuit.spice"', native);
      for (const input of [
        prepared.input,
        {
          ...rawInput(reference),
          environment: { profileId: pdk.id },
          dependencies: folder.input.dependencies,
          collection: { rawfile: "result.raw" },
        },
      ]) {
        const { result } = await executor.execute(input, crypto.randomUUID());
        expect(result.outcome, result.log).toEqual({ status: "completed" });
        for (const [name, target] of Object.entries(expected)) {
          const printed = result.log
            .split(/\r?\n/)
            .find((line) => line.startsWith(`${name} =`))
            ?.split("=")[1];
          expect(Math.abs(Number(printed) - target), result.log).toBeLessThan(
            tolerance,
          );
        }
      }
    },
    // Each case boots both the prepared deck and its native reference in WASM.
    30_000,
  );

  it("refuses a Profile unavailable in this browser with local export guidance", async () => {
    const executor = createBrowserNgspiceExecutor(inProcessWorker);
    await expect(
      executor.capabilities("unavailable-profile"),
    ).rejects.toMatchObject({
      problem: {
        code: "simulation-profile-unavailable",
        message: expect.stringMatching(/export a SPICE or Spectre netlist/iu),
        recovery: "fix-input",
      },
    });
    await expect(
      executor.execute(
        {
          ...rawInput(rcDeck),
          environment: { profileId: "unavailable-profile" },
        },
        crypto.randomUUID(),
      ),
    ).rejects.toMatchObject({
      problem: {
        code: "simulation-profile-unavailable",
        message: expect.stringMatching(/export a SPICE or Spectre netlist/iu),
      },
    });
  });
});
describe("native passive matrix", () => {
  for (const [directory, pdk, corners] of [
    ["sky130-passives", profile, ["tt", "ff", "ss", "fs", "sf"]],
    [
      "sg13g2-passives",
      sg13g2,
      [
        "nominal",
        "mos-tt_hbt-typ_res-bcs_cap-bcs",
        "mos-tt_hbt-typ_res-wcs_cap-wcs",
      ],
    ],
  ] as const) {
    for (const corner of corners)
      for (const temp of [27, 85]) {
        it(`${directory} ${corner} ${temp} C`, async () => {
          await checkPassives(
            directory,
            pdk,
            corner,
            temp,
            createBrowserNgspiceExecutor(inProcessWorker),
            rawInput,
          );
        }, 60000);
      }
  }
});
