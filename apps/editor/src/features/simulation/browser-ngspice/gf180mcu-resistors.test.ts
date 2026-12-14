import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  createSimulationFolder,
  processPackage,
  type CircuitProject,
} from "@icm/model";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { createDesignNetlistExport } from "@icm/netlist";
import {
  emptyAgentProject,
  liveAgentEditor,
} from "../../../agent/live-agent-editor.test-support";
import {
  planGlobalModels,
  preferencesForProject,
} from "../../netlist-export/global-models";
import { createDefaultNetlistExportPreferences } from "../../netlist-export/netlist-export-preferences";
import { setNetlistDefaultTarget } from "../../netlist-export/netlist-process-presets";
import {
  instanceModelTarget,
  placementModelTarget,
  placementProcessFill,
} from "../../netlist-export/netlist-process";
import { prepareFolderExecutionInput } from "@icm/simulation-service";
import { expect, it } from "vitest";
import { reviewedExternalBindingForMaster } from "@icm/devices";
import { deviceModelChoices } from "../../netlist-export/model-catalog";
import { createBrowserNgspiceExecutor } from "./browser-ngspice-executor";
import type { BrowserNgspiceWorkerRequest } from "./browser-ngspice-protocol";
import { inProcessWorker } from "./browser-ngspice.test-support";
import { exported, importCircuit, profileId } from "./gf180mcu.test-support";
import settings from "../../../../../../packages/devices/src/processes/installed/qualification/netlists/gf180mcu/resistor-cases.json";

const fixtures = new URL(
  "../../../../../../packages/devices/src/processes/installed/qualification/netlists/gf180mcu/",
  import.meta.url,
);
const models = new URL(
  "../../../../../../packages/devices/src/processes/installed/models/gf180mcu/",
  import.meta.url,
);
const referenceFile = new URL("resistors-native.json", fixtures);
const conditionNames = settings.resistorConditions.map(
  (condition) => condition.id,
);
const modelNames = settings.resistors.map(({ master }) => master);

type Condition = (typeof settings.resistorConditions)[number];
type Measurements = {
  resistanceOhm: number;
  dcSourceA: number;
  acSourceA: [number, number];
  acBodyA?: [number, number];
};
type Sample = {
  master: string;
  variant: string;
  values: Measurements;
};
type Run = {
  corner: string;
  condition: string;
  deckSha256: string;
  rows: Sample[];
};
type NativeReference = {
  revision: string;
  nativeVersion: string;
  nativeExecutableSha256: string;
  sourceSha256: Record<string, string>;
  stimulusSha256: Record<string, string>;
  runs: Run[];
};

function nativeReference() {
  let reference: NativeReference;
  try {
    reference = JSON.parse(
      readFileSync(referenceFile, "utf8"),
    ) as NativeReference;
  } catch (cause) {
    throw Error(
      "Replay packages/devices/src/processes/installed/qualification/netlists/gf180mcu/replay-resistors.py with native ngspice 42 to produce resistors-native.json.",
      { cause },
    );
  }
  expect(reference.revision).toBe(settings.revision);
  expect(reference.nativeVersion).toBe(settings.nativeVersion);
  expect(reference.nativeExecutableSha256).toMatch(/^[0-9a-f]{64}$/u);
  function verifyHashes(
    files: Record<string, string>,
    names: string[],
    directory: URL,
  ) {
    expect(Object.keys(files).sort()).toEqual(names.sort());
    for (const name of names)
      expect(sha256(readFileSync(new URL(name, directory))), name).toBe(
        files[name],
      );
  }
  verifyHashes(
    reference.sourceSha256,
    Object.keys(settings.nativeSourceBlobs),
    models,
  );
  verifyHashes(
    reference.stimulusSha256,
    ["resistor-cases.json", "resistors.sp", "efuse.sp", "replay-resistors.py"],
    fixtures,
  );
  expect(
    reference.runs.map(({ corner, condition }) => [corner, condition]),
  ).toEqual([
    ...settings.resistorCorners.flatMap((corner) =>
      conditionNames.map((condition) => [corner, condition]),
    ),
    ...settings.fuseConditions.map(({ id }) => ["efuse", id]),
  ]);
  return reference;
}

function sha256(input: Buffer | string) {
  return createHash("sha256").update(input).digest("hex");
}

function resistorSamples() {
  return settings.resistors.flatMap(({ master, body, probe }) =>
    settings.resistorGeometries.map(
      ({ id, lengthM, widthM, dtempC, scale }) => {
        const suffix = probe + id;
        const input = "drive" + suffix;
        const terminal = body ? "bulk" + suffix : null;
        const length = id === "a" ? String(lengthM) : "{9u+9u}";
        const argumentsText =
          dtempC === undefined ? "" : ` dtemp=${dtempC} s=${scale}`;
        return {
          master,
          variant: id,
          input,
          terminal,
          body,
          suffix,
          call: `Xr${suffix} ${input} 0${terminal ? " " + terminal : ""} ${master} r_length=${length} r_width=${widthM}${argumentsText}`,
        };
      },
    ),
  );
}

function fuseSamples() {
  return [
    ["omitted", "fo", ""],
    ["zero", "fz", " pblow=0"],
    ["blown", "fb", " pblow=1"],
    ["expression", "fe", " pblow={2-1}"],
  ].map(([variant, suffix, argumentsText]) => ({
    master: "efuse",
    variant: variant!,
    input: "drive" + suffix,
    terminal: null,
    body: null,
    suffix: suffix!,
    call: `Xf${suffix} drive${suffix} 0 efuse${argumentsText}`,
  }));
}

type Witness = ReturnType<typeof resistorSamples>[number];

function addStimulus(samples: Witness[], condition: Condition) {
  const sources: string[] = [];
  const op: string[] = [];
  const bodies: string[] = [];
  for (const { body, input, terminal, suffix } of samples) {
    sources.push(`Vp${suffix} ${input} 0 ${condition.driveV} ac 1`);
    op.push(`i(vp${suffix})`);
    if (terminal) {
      const voltage =
        body === "well"
          ? settings.bodyBiasV.well
          : settings.bodyBiasV.substrate;
      sources.push(`Vs${suffix} ${terminal} 0 ${voltage}`);
      bodies.push(`i(vs${suffix})`);
    }
  }
  return [
    ...sources,
    ".control",
    "op",
    "write out.raw " + op.join(" "),
    "set appendwrite",
    `ac lin 1 ${settings.frequencyHz} ${settings.frequencyHz}`,
    "write out.raw " + [...op, ...bodies].join(" "),
    ".endc",
  ];
}

function createRunner() {
  const workerRequests: BrowserNgspiceWorkerRequest[] = [];
  const executor = createBrowserNgspiceExecutor((profile) => {
    const worker = inProcessWorker(profile);
    const post = worker.postMessage.bind(worker);
    worker.postMessage = (value) => {
      workerRequests.push(value);
      post(value);
    };
    return worker;
  });
  return async (
    project: CircuitProject,
    samples: Witness[],
    corner: string,
    condition: Condition,
    parameters: string[] = [],
  ) => {
    const capabilities = await executor.capabilities(profileId);
    const folder = createSimulationFolder({
      id: "gf180-resistors",
      name: "GF180 resistor witnesses",
      engine: "ngspice",
      profileId,
      documentId: project.topDocumentId,
    });
    folder.input.files.find(({ path }) => path === folder.input.entry)!.text = [
      "GF180 Canvas resistor witnesses",
      '.include "circuit.spice"',
      `.temp ${condition.temperatureC}`,
      ...parameters,
      ...addStimulus(samples, condition),
      ".end",
      "",
    ].join("\n");
    const prepared = await prepareFolderExecutionInput(
      project,
      folder,
      capabilities,
      undefined,
      { environment: { corner } },
    );
    if (!prepared.ok) throw Error(JSON.stringify(prepared.error));
    workerRequests.length = 0;
    const { result, rawfile } = await executor.execute(
      prepared.input,
      crypto.randomUUID(),
    );
    expect(result.outcome, result.log).toEqual({ status: "completed" });
    const request = workerRequests.pop();
    if (!request || !rawfile)
      throw Error("The browser Worker request or rawfile is missing");
    const { deck, entryPath, files, mounts } = request.request;
    const library = mounts.find(({ target }) =>
      target.endsWith("/gf180mcu.lib.spice"),
    );
    expect(library).toBeDefined();
    const composed = [
      deck,
      ...files.filter(({ path }) => path !== entryPath).map(({ text }) => text),
    ].join("\n");
    const sections = [
      ...composed.matchAll(/^\s*\.lib[ \t]+(["']?)([^"'\s]+)\1[ \t]+(\S+)/gimu),
    ]
      .filter((match) => match[2] === library?.mountPath)
      .map((match) => match[3]);
    expect(sections).toEqual([corner]);
    const op = result.data?.analyses.find((plot) => plot.analysis === "op");
    const ac = result.data?.analyses.find((plot) => plot.analysis === "ac");
    if (!op || !ac) throw Error("The browser run returned no OP or AC data");
    expect(ac.frequencyHz).toEqual([settings.frequencyHz]);
    const acProbes = ac.probes;
    function complex(probe: string): [number, number] {
      const vector = acProbes.find(({ name }) => name === probe);
      if (vector?.real.length !== 1 || vector.imag.length !== 1)
        throw Error("Missing single AC sample for " + probe);
      return [vector.real[0]!, vector.imag[0]!];
    }
    const rows = samples.map(
      ({ suffix, master, variant, terminal }): Sample => {
        const name = "i(vp" + suffix + ")";
        const dcSourceA = op.probes.find((probe) => probe.name === name)?.value;
        if (dcSourceA === undefined)
          throw Error("Missing OP sample for " + name);
        return {
          master,
          variant,
          values: {
            resistanceOhm: -condition.driveV / dcSourceA,
            dcSourceA,
            acSourceA: complex(name),
            ...(terminal ? { acBodyA: complex("i(vs" + suffix + ")") } : {}),
          },
        };
      },
    );
    return {
      rows,
      request,
      environment: result.metadata.environment,
      executedDeckSha256: result.metadata.input.deckSha256,
      design: prepared.input.netlist,
      rawfileSha256: sha256(
        rawfile.replace(/^Date:.+$/gmu, "").replace(/\r/gu, ""),
      ),
    };
  };
}

function comparisons(expected: Measurements, observed: Measurements) {
  const compare = (
    reference: number,
    actual: number,
    tolerance: { absolute: number; relative: number },
  ) => {
    const error = Math.abs(actual - reference);
    const limit = tolerance.absolute + tolerance.relative * Math.abs(reference);
    return {
      reference,
      observed: actual,
      error,
      limit,
      pass:
        Number.isFinite(reference) && Number.isFinite(actual) && error <= limit,
    };
  };
  const { resistanceOhm, sourceA, bodyA } = settings.tolerances;
  const output = {
    resistanceOhm: compare(
      expected.resistanceOhm,
      observed.resistanceOhm,
      resistanceOhm,
    ),
    dcSourceA: compare(expected.dcSourceA, observed.dcSourceA, sourceA),
    acSourceRealA: compare(
      expected.acSourceA[0],
      observed.acSourceA[0],
      sourceA,
    ),
    acSourceImagA: compare(
      expected.acSourceA[1],
      observed.acSourceA[1],
      sourceA,
    ),
  };
  if (expected.acBodyA && observed.acBodyA)
    return {
      ...output,
      acBodyRealA: compare(expected.acBodyA[0], observed.acBodyA[0], bodyA),
      acBodyImagA: compare(expected.acBodyA[1], observed.acBodyA[1], bodyA),
    };
  if (expected.acBodyA || observed.acBodyA)
    throw Error("Mismatched third-terminal observations");
  return output;
}

it("discovers the 22 native resistor choices and the eFuse, with no diffusion helpers", async () => {
  const card = readFileSync(new URL("sm141064.spice", models), "utf8");
  const resistorSection = card.match(
    /^\.lib res\r?$\r?\n([\s\S]+?)^\.endl res\r?$/mu,
  )?.[1];
  expect(resistorSection).toBeDefined();
  expect(
    [...resistorSection!.matchAll(/^\.subckt ([^ ]+) /gmu)]
      .map((match) => match[1]!)
      .sort(),
  ).toEqual([...modelNames].sort());
  for (const internal of Object.keys(settings.internal)) {
    expect(card).toMatch(new RegExp("^\\.subckt " + internal + " ", "imu"));
    expect(card).toMatch(
      new RegExp("^xr[12] [^\\r\\n]+ " + internal + " wr=", "imu"),
    );
  }
  const project = await importCircuit([
    "Xmetal in out rm4 r_length=20u r_width=2u",
  ]);
  const choices = deviceModelChoices(
    project,
    project.topDocumentId,
    "gf180mcu",
    "resistor",
  );
  expect(
    choices
      .filter(({ source }) => source === "GF180MCU")
      .map(({ value }) => value)
      .sort(),
  ).toEqual([...modelNames, "efuse"].sort());
  for (const master of Object.keys(settings.internal))
    expect(reviewedExternalBindingForMaster(master)).toBeUndefined();
  expect(
    reviewedExternalBindingForMaster("rm4")?.terminals.map(
      ({ targetName }) => targetName,
    ),
  ).toEqual(["1", "2"]);
  expect(
    reviewedExternalBindingForMaster("efuse")?.terminals.map(
      ({ targetName }) => targetName,
    ),
  ).toEqual(["in", "out"]);
  for (const format of ["spice", "spectre"] as const)
    expect(exported(project, format).replace(/[()]/gu, "")).toMatch(
      /in out rm4 r_length=20u r_width=2u/i,
    );
});

it("round-trips every public call in positional order with omission, zero and expressions", async () => {
  const samples = [...resistorSamples(), ...fuseSamples()];
  const project = await importCircuit(samples.map(({ call }) => call));
  for (const format of ["spice", "spectre"] as const) {
    const lines = exported(project, format).replace(/[()]/gu, "").split("\n");
    for (const { call, input, terminal, master } of samples) {
      const reference = call.split(" ")[0]!;
      const tokens = lines
        .find((line) => line.startsWith(reference + " "))
        ?.trim()
        .split(/\s+/u);
      expect(tokens?.slice(1, terminal ? 5 : 4), reference).toEqual(
        terminal ? [input, "VSS", terminal, master] : [input, "VSS", master],
      );
      if (call.includes("dtemp=0")) {
        expect(tokens).toContain("dtemp=0");
        expect(tokens?.join(" ")).toContain("9u+9u");
      }
      if (master === "efuse") {
        if (call.endsWith("efuse")) expect(tokens).toHaveLength(4);
        if (call.endsWith("pblow=0")) expect(tokens).toContain("pblow=0");
        if (call.endsWith("pblow=1")) expect(tokens).toContain("pblow=1");
        if (call.endsWith("pblow={2-1}"))
          expect(tokens?.join(" ")).toContain("2-1");
      }
    }
  }
});

it(
  "matches independent native OP and AC results for every resistor and fuse case",
  { timeout: 180000 },
  async () => {
    const reference = nativeReference();
    const runCanvas = createRunner();
    const fuse = fuseSamples();
    const resistors = [...resistorSamples(), ...fuse];
    const resistorProject = await importCircuit(
      resistors.map(({ call }) => call),
    );
    const fuseProject = await importCircuit(fuse.map(({ call }) => call));
    const accepted = [];
    const failed = [];
    const artifact = process.env.GF180_RESISTOR_EVIDENCE;

    for (const run of reference.runs) {
      const isFuse = run.corner === "efuse";
      const samples = isFuse ? fuse : resistors;
      const condition = (
        isFuse ? settings.fuseConditions : settings.resistorConditions
      ).find(({ id }) => id === run.condition)!;
      expect(run.deckSha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(run.rows.map(({ master, variant }) => [master, variant])).toEqual(
        samples.map(({ master, variant }) => [master, variant]),
      );
      let actual: Awaited<ReturnType<typeof runCanvas>>;
      try {
        actual = await runCanvas(
          isFuse ? fuseProject : resistorProject,
          samples,
          run.corner,
          condition,
        );
      } catch (error) {
        failed.push({
          corner: run.corner,
          condition: condition.id,
          cases: run.rows.map(({ master, variant }) => ({ master, variant })),
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      const rows = run.rows.map(({ master, variant, values }, index) => {
        const row = actual.rows[index]!;
        const measures = comparisons(values, row.values);
        const pass = Object.values(measures).every(({ pass }) => pass);
        if (!pass)
          failed.push({
            corner: run.corner,
            condition: condition.id,
            master,
            variant,
            measures,
          });
        return { master, variant, measures, pass };
      });
      accepted.push({
        corner: run.corner,
        condition,
        rows,
        nativeDeckSha256: run.deckSha256,
        canvasDesignSha256: sha256(actual.design),
        executedDeckSha256: actual.executedDeckSha256,
        workerRequestSha256: sha256(JSON.stringify(actual.request)),
        environment: actual.environment,
        rawfileSha256: actual.rawfileSha256,
        request: actual.request,
      });
    }
    if (artifact) {
      const path = resolve(artifact);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        path,
        JSON.stringify(
          {
            revision: reference.revision,
            executorProfile: profileId,
            modelBundleSha256: processPackage("gf180mcu")?.evidence.model,
            native: {
              version: reference.nativeVersion,
              executableSha256: reference.nativeExecutableSha256,
              sourceSha256: reference.sourceSha256,
              stimulusSha256: reference.stimulusSha256,
            },
            conditions: settings,
            runs: accepted,
            failures: failed,
          },
          null,
          2,
        ) + "\n",
      );
    }
    expect(failed).toEqual([]);
    expect(accepted.flatMap(({ rows }) => rows)).toHaveLength(440);
  },
);

it("preserves explicit model and dimensions across a global resistor edit, restore and undo", async () => {
  const original = emptyAgentProject("GF180 resistor authoring");
  original.netlistSettings = { process: "gf180mcu", profiles: {} };
  let prefs = preferencesForProject(
    original.netlistSettings,
    createDefaultNetlistExportPreferences(),
  );
  const { controller, client } = liveAgentEditor({
    project: original,
    planning: {
      processProfile: () => prefs.profiles.gf180mcu,
      processModelTarget: (project, symbol) =>
        placementModelTarget(project, prefs, symbol),
      processFill: (project, document, edits) =>
        placementProcessFill(project, prefs, document, edits),
    },
  });
  await client.connect("session-1.code");
  const apply = async (actions: Parameters<typeof client.applyActions>[0]) => {
    const result = await client.applyActions(actions);
    expect(result.ok, result.message).toBe(true);
  };
  const resistor = (reference: string, x: number) => ({
    kind: "place-component" as const,
    symbol: "resistor",
    reference,
    position: { x, y: 200 },
  });
  await apply([resistor("R1", 300), resistor("R2", 440)]);
  const R2 = { kind: "instance" as const, reference: "R2" };
  await apply([
    { kind: "set-model", target: R2, model: "ppolyf_u_1k" },
    { kind: "set-property", target: R2, set: { r_length: "10u" } },
  ]);
  function modelsAfterReopen() {
    const project = parseProject(serializeProject(controller.project));
    return project.documents[0]!.instances.map((instance) => [
      instanceModelTarget(project, instance),
      instance.netlist?.parameters.r_length,
    ]);
  }
  expect(modelsAfterReopen()).toEqual([
    ["ppolyf_u_1k", "10u"],
    ["ppolyf_u_1k", "10u"],
  ]);
  const changed = structuredClone(prefs);
  changed.profiles.gf180mcu = setNetlistDefaultTarget(
    changed.profiles.gf180mcu,
    "resistor",
    "ppolyf_u_2k",
  );
  changed.profiles.gf180mcu.devices.resistor.parameters.r_length = "25u";
  const commit = (next: typeof prefs, restore = false) => {
    const project = controller.project;
    const result = controller.dispatchProjectTransaction({
      transactionId: crypto.randomUUID(),
      projectId: project.id,
      expectedStructureRevision: project.structureRevision,
      actor: { kind: "human", id: "user" },
      edits: planGlobalModels(
        project,
        prefs,
        next,
        restore ? { family: "resistor" } : undefined,
      ),
    });
    expect(result.ok).toBe(true);
    prefs = next;
  };
  const well = structuredClone(prefs);
  well.profiles.gf180mcu = setNetlistDefaultTarget(
    well.profiles.gf180mcu,
    "resistor",
    "pplus_u",
  );
  expect(() => planGlobalModels(controller.project, prefs, well)).toThrow(
    /R1.*3.*VDD/i,
  );
  commit(changed);
  expect(modelsAfterReopen()).toEqual([
    ["ppolyf_u_2k", "25u"],
    ["ppolyf_u_1k", "10u"],
  ]);
  await apply([{ kind: "undo" }]);
  prefs = preferencesForProject(
    controller.project.netlistSettings,
    createDefaultNetlistExportPreferences(),
  );
  expect(modelsAfterReopen()).toEqual([
    ["ppolyf_u_1k", "10u"],
    ["ppolyf_u_1k", "10u"],
  ]);
  commit(changed);
  commit(changed, true);
  expect(modelsAfterReopen()).toEqual([
    ["ppolyf_u_2k", "25u"],
    ["ppolyf_u_2k", "10u"],
  ]);
});

it("diagnoses invalid effective dimensions and fuse states at their instances", async () => {
  const project = await importCircuit([
    "Xwell v1 0 bulk nwell r_length=10u r_width=400n",
    "Xfuse v2 0 efuse pblow=2",
  ]);
  const output = createDesignNetlistExport(project, { format: "spice" });
  expect(output.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "REVIEWED_PARAMETER_OUT_OF_RANGE",
        message: expect.stringMatching(/xwell.*r_width/iu),
      }),
      expect.objectContaining({
        code: "REVIEWED_PARAMETER_OUT_OF_RANGE",
        message: expect.stringMatching(/xfuse.*pblow/iu),
      }),
    ]),
  );
});

it(
  "rejects a wrong model, dimensions, bulk pin or corner with the numerical witness",
  { timeout: 90000 },
  async () => {
    const reference = nativeReference();
    const condition = settings.resistorConditions[0]!;
    const sample = resistorSamples().find(
      ({ master, variant }) => master === "nplus_u" && variant === "a",
    )!;
    const row = reference.runs[0]!.rows.find(
      ({ master, variant }) =>
        master === sample.master && variant === sample.variant,
    )!;
    const run = createRunner();
    for (const [call, corner] of [
      [sample.call.replace("nplus_u", "nplus_s"), "res_typical"],
      [sample.call.replace("0.000002", "2m"), "res_typical"],
      [sample.call.replace(" bulk01a", " 0"), "res_typical"],
      [sample.call, "res_ss"],
    ] as const) {
      const actual = await run(
        await importCircuit([call]),
        [sample],
        corner,
        condition,
      );
      expect(
        Object.values(comparisons(row.values, actual.rows[0]!.values)).some(
          ({ pass }) => !pass,
        ),
      ).toBe(true);
    }
  },
);

it("refuses an unsupported deterministic section before the Worker runs", async () => {
  const sample = resistorSamples()[0]!;
  const project = await importCircuit([sample.call]);
  await expect(
    createRunner()(
      project,
      [sample],
      "res_statistical",
      settings.resistorConditions[0]!,
    ),
  ).rejects.toThrow(/SIMULATION_CORNER_UNSUPPORTED/u);
});

it(
  "inherits legal symbolic dimensions on all 22 native resistors",
  { timeout: 60000 },
  async () => {
    const samples = resistorSamples().filter((row) => row.variant === "a");
    const project = await importCircuit(
      samples.map((row) => row.call.split(" r_length=")[0]!),
    );
    for (const format of ["spice", "spectre"] as const)
      expect(exported(project, format)).not.toMatch(/r_(width|length)=/i);
    const condition = settings.resistorConditions[0]!;
    const corner = "res_typical";
    const run = nativeReference().runs.find(
      (r) => r.corner === corner && r.condition === condition.id,
    )!;
    const observed = await createRunner()(project, samples, corner, condition, [
      ".param l=10u w=2u",
    ]);
    expect(observed.rows).toHaveLength(22);
    for (const row of observed.rows) {
      const native = run.rows.find(
        (r) => r.master === row.master && r.variant === "a",
      )!;
      expect(
        Object.values(comparisons(native.values, row.values)).every(
          (v) => v.pass,
        ),
        row.master,
      ).toBe(true);
    }
  },
);
