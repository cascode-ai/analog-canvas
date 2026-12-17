import { describe, expect, it } from "vitest";
import { CircuitProjectSchema, createSimulationFolder } from "@icm/model";
import { currentFiveTransistorOtaCircuitSource } from "../../../apps/editor/src/examples/five-transistor-ota.test-support.js";
import { CapabilitiesSchema } from "./contract.js";
import { prepareFolderExecutionInput } from "./prepare-input.js";
import { prepareSourceExecutionInput } from "./prepare-source.js";

const project = () =>
  CircuitProjectSchema.parse(currentFiveTransistorOtaCircuitSource());

const caps = CapabilitiesSchema.parse({
  configured: true,
  rawfileCollection: "declared-single-ascii",
  maxInputFiles: 24,
  inputs: ["source", "raw"],
  analyses: ["op", "dc", "ac", "tran", "noise"],
  parsedAnalyses: ["op", "dc", "ac", "tran", "noise"],
  profiles: [
    {
      id: "sky130-test",
      engine: "ngspice",
      corners: ["tt", "ff", "ss"],
      dependencies: [{ id: "models", sha256: "a".repeat(64) }],
    },
  ],
  modelLibrary: { path: "models/sky130.lib.spice", section: "tt" },
  maxInputBytes: 2 * 1024 * 1024,
  maxOutputBytes: 1024 * 1024,
  maxTimeoutMs: 120000,
  cancel: true,
});

describe("source execution preparation", () => {
  it.each([
    ["X1 a 0 missing", "MODEL_IMPLEMENTATION_MISSING"],
    [".lib models.lib missing", "SIMULATION_MODEL_CORNER_CONFLICT"],
  ])(
    "locates authored %s after the generated environment include",
    async (card, code) => {
      const folder = createSimulationFolder({
        id: "locations",
        name: "locations",
        profileId: "sky130-test",
      });
      folder.input.dependencies = [
        { id: "models", mountPath: "models.lib", sha256: "a".repeat(64) },
      ];
      folder.input.files.find((f) => f.path === folder.input.configPath)!.text =
        JSON.stringify({
          version: 3,
          environment: { profileId: "sky130-test", temperatureC: 27 },
        });
      folder.input.files.find((f) => f.path === folder.input.entry)!.text =
        "title\n" +
        card +
        "\nV1 a 0 1\nR2 a 0 1k\n.control\nop\noption\n.endc\n.end\n";
      const result = await prepareSourceExecutionInput(project(), folder, caps);
      if (result.ok) throw Error("Prepared unresolved native source");
      expect(result.error.diagnostics?.[0]).toMatchObject({
        code,
        source: { path: "run.cir", line: 2, column: 1 },
      });
    },
  );
  it("retains the authored model location and normalized section after adding solver controls", async () => {
    const folder = createSimulationFolder({
      id: "nominal",
      name: "model",
      profileId: "sky130-test",
    });
    const dep = {
      id: "models",
      mountPath: "models.lib",
      sha256: "a".repeat(64),
    };
    folder.input.dependencies = [dep];
    const model = {
      id: dep.id,
      file: dep.mountPath,
      dependencySha256: dep.sha256,
      section: "tt",
    };
    folder.input.files.find((f) => f.path === "experiment.json")!.text =
      JSON.stringify({
        version: 3,
        environment: {
          profileId: "sky130-test",
          temperatureC: 25,
          models: [model],
        },
      });
    folder.input.files.find((f) => f.path === "run.cir")!.text =
      "test\n.lib models.lib TT\n.end\n";
    const result = await prepareSourceExecutionInput(project(), folder, caps);
    if (!result.ok) throw Error(JSON.stringify(result.error));
    expect(result.experiment?.models).toEqual([
      { ...dep, section: "tt", source: "run.cir:2" },
    ]);
    expect(result.input.environment.corner).toBe("tt");
  });
  it.each([
    "duplicate section",
    "wrong digest",
    "duplicate load",
    "clashing include",
    "conditional load",
    "unsupported section",
  ])("never executes an unsafe v3 model binding (%s)", async (reason) => {
    const folder = createSimulationFolder({
      id: "models",
      name: "models",
      profileId: "sky130-test",
    });
    const sha256 = (reason === "wrong digest" ? "b" : "a").repeat(64);
    folder.input.dependencies = [
      { id: "models", mountPath: "models.lib", sha256 },
    ];
    const model = {
      id: "models",
      file: "models.lib",
      dependencySha256: sha256,
      section: reason === "unsupported section" ? "fs" : "tt",
    };
    folder.input.files.find((f) => f.path === "experiment.json")!.text =
      JSON.stringify({
        version: 3,
        environment: {
          profileId: "sky130-test",
          temperatureC: 25,
          models:
            reason === "duplicate section"
              ? [model, { ...model, section: "ss" }]
              : [model],
        },
      });
    if (reason === "clashing include")
      folder.input.files.push({
        path: "canvas-experiment.inc",
        text: "* mine",
      });
    if (reason === "conditional load")
      folder.input.files.find((f) => f.path === "run.cir")!.text =
        "test\n.if (enabled)\n.lib models.lib tt\n.endif\n.end\n";
    if (reason === "duplicate load")
      folder.input.files.find((f) => f.path === "run.cir")!.text =
        "test\n.lib models.lib tt\n.lib models.lib tt\n.end\n";
    const result = await prepareSourceExecutionInput(project(), folder, caps);
    if (result.ok) throw Error("Prepared unsafe input");
    expect(result.error.diagnostics?.[0]?.message).toMatch(
      /experiment\.json|[Dd]ependency models/u,
    );
  });
  it("delegates valid ngspice source folders and keeps authored input immutable", async () => {
    const circuit = project();
    const folder = createSimulationFolder({
      id: "ng",
      name: "NG",
      profileId: "sky130-test",
      documentId: circuit.topDocumentId,
    });
    const before = structuredClone({ circuit, folder });
    const prepared = await prepareSourceExecutionInput(circuit, folder, caps);
    expect(prepared.ok, JSON.stringify(prepared)).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.input.mode).toBe("raw");
    expect(prepared.input.entryPath).toBe("run.cir");
    expect(prepared.input.environment.profileId).toBe("sky130-test");
    expect({ circuit, folder }).toEqual(before);
  });

  it("rejects a runtime projection passed to either public preparation entry", async () => {
    const circuit = project();
    const folder = createSimulationFolder({
      id: "ng",
      name: "NG",
      profileId: "sky130-test",
      documentId: circuit.topDocumentId,
    });
    circuit.simulationFolders = [folder];
    const override = { environment: { temperatureC: 125 } };
    for (const result of [
      await Reflect.apply(prepareSourceExecutionInput, undefined, [
        circuit,
        folder,
        caps,
        override,
      ]),
      await Reflect.apply(prepareFolderExecutionInput, undefined, [
        circuit,
        folder,
        caps,
        undefined,
        override,
      ]),
    ]) {
      expect(result).toMatchObject({
        ok: false,
        error: {
          recovery: "fix-input",
          message: expect.stringMatching(/save.*SPICE/i),
        },
      });
    }
  });

  it("refuses unknown Profiles and invalid experiment configurations before preparation", async () => {
    const circuit = project();
    const unknown = createSimulationFolder({
      id: "missing",
      name: "Missing",
      profileId: "absent",
    });
    expect(
      await prepareSourceExecutionInput(circuit, unknown, caps),
    ).toMatchObject({
      ok: false,
      error: { code: "SIMULATION_PROFILE_UNKNOWN" },
    });

    const invalid = createSimulationFolder({
      id: "invalid",
      name: "Invalid",
      profileId: "sky130-test",
    });
    invalid.input.files.find(
      (file) => file.path === invalid.input.configPath,
    )!.text = "{";
    expect(
      await prepareSourceExecutionInput(circuit, invalid, caps),
    ).toMatchObject({
      ok: false,
      error: {
        code: "SIMULATION_COMPILE_REFUSED",
        diagnostics: [
          expect.objectContaining({ code: "SIMULATION_CONFIG_INVALID" }),
        ],
      },
    });
  });
});
