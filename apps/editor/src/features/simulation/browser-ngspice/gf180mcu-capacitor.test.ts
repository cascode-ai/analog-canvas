import { parseProject, serializeProject } from "@icm/project-protocol";
import {
  emptyAgentProject,
  liveAgentEditor,
} from "../../../agent/live-agent-editor.test-support";
import { createDefaultNetlistExportPreferences } from "../../netlist-export/netlist-export-preferences";
import { preferencesForProject } from "../../netlist-export/global-models";
import {
  placementModelTarget,
  placementProcessFill,
} from "../../netlist-export/netlist-process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { reviewedExternalBindingForMaster } from "@icm/devices";
import { createDesignNetlistExport } from "@icm/netlist";
import { createSimulationFolder, type CircuitProject } from "@icm/model";
import { prepareFolderExecutionInput } from "@icm/simulation-service";
import conditions from "../../../../../../packages/devices/src/processes/installed/qualification/netlists/gf180mcu/capacitors/conditions.json";
import profile from "../../../../../../packages/devices/src/processes/installed/profiles/gf180mcu/profile.json";
import { createBrowserNgspiceExecutor } from "./browser-ngspice-executor";
import type {
  BrowserNgspiceWorkerReply,
  BrowserNgspiceWorkerRequest,
} from "./browser-ngspice-protocol";
import type { NgspiceWorker } from "./browser-ngspice-runner";
import { inProcessWorker, repository } from "./browser-ngspice.test-support";
import { exported, importCircuit, profileId } from "./gf180mcu.test-support";

type Family = keyof typeof conditions.masters;
type Started = Extract<BrowserNgspiceWorkerReply, { kind: "started" }>;
type Finished = Extract<BrowserNgspiceWorkerReply, { kind: "finished" }>;

interface BiasPoint {
  master: string;
  lengthUm: number;
  widthUm: number;
  biasV: number;
}

interface Reading extends BiasPoint {
  corner: string;
  analysis: "ac";
  temperatureC: number;
  frequencyHz: number;
}

interface NativeReading extends Reading {
  deckSha256: string;
  reference: number[];
}

interface NativeMetadata {
  kind: string;
  revision: string;
  simulator: string;
  nativeSimulatorSha256: string;
  fixtureSha256: Record<string, string>;
  dependencies: Record<string, { gitBlob: string; sha256: string }>;
  units: string[];
  observables: string[];
}

const fixture = new URL(
  "packages/devices/src/processes/installed/qualification/netlists/gf180mcu/capacitors/",
  repository,
);
const cards = new URL(
  "../../../../../../packages/devices/src/processes/installed/models/gf180mcu/",
  import.meta.url,
);
const sha256 = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex");

function points(masters: string[]): BiasPoint[] {
  return masters.flatMap((master) =>
    conditions.dimensionsUm.flatMap(({ length, width }) =>
      conditions.biasV.map((biasV) => ({
        master,
        lengthUm: length,
        widthUm: width,
        biasV,
      })),
    ),
  );
}

function identity(row: Reading) {
  return [
    row.master,
    row.corner,
    row.analysis,
    row.temperatureC,
    row.lengthUm,
    row.widthUm,
    row.biasV,
    row.frequencyHz,
  ].join("/");
}

function checkMetadata(metadata: NativeMetadata) {
  expect(metadata.kind).toBe("native-reference");
  expect(metadata.revision).toBe(conditions.revision);
  expect(metadata.simulator).toBe("ngspice-42");
  expect(metadata.nativeSimulatorSha256).toMatch(/^[0-9a-f]{64}$/u);
  expect(metadata.units).toEqual(["S", "S", "S", "S", "F"]);
  expect(metadata.observables).toEqual([
    "Re(Y1)",
    "Im(Y1)",
    "Re(Y2)",
    "Im(Y2)",
    "C1",
  ]);
  const fixtureNames = ["conditions.json", "native-ac.sp", "replay-native.py"];
  expect(Object.keys(metadata.fixtureSha256).sort()).toEqual(fixtureNames);
  for (const file of fixtureNames) {
    expect(metadata.fixtureSha256[file], file).toBe(
      sha256(readFileSync(new URL(file, fixture))),
    );
  }
  expect(Object.keys(metadata.dependencies).sort()).toEqual(
    Object.keys(conditions.dependencies).sort(),
  );
  for (const [file, gitBlob] of Object.entries(conditions.dependencies)) {
    const dependency = metadata.dependencies[file]!;
    expect(dependency.gitBlob, file).toBe(gitBlob);
    expect(dependency.sha256, file).toBe(
      sha256(readFileSync(new URL(file, cards))),
    );
  }
}

function nativeEvidence() {
  const content = readFileSync(new URL("native.jsonl", fixture), "utf8");
  const [header, ...lines] = content.trimEnd().split(/\r?\n/u);
  const metadata = JSON.parse(header!) as NativeMetadata;
  checkMetadata(metadata);
  const readings = new Map<string, NativeReading>();
  for (const line of lines) {
    const row = JSON.parse(line) as NativeReading;
    const key = identity(row);
    expect(readings.has(key), key).toBe(false);
    expect(row.deckSha256, key).toMatch(/^[0-9a-f]{64}$/u);
    expect(row.reference, key).toHaveLength(5);
    expect(row.reference.every(Number.isFinite), key).toBe(true);
    readings.set(key, row);
  }
  return { metadata, readings, digest: sha256(content) };
}

function call(point: BiasPoint, index: number) {
  return (
    "Xcap" +
    index +
    " top" +
    index +
    " bottom" +
    index +
    " " +
    point.master +
    " c_width=" +
    point.widthUm +
    "u c_length=" +
    point.lengthUm +
    "u"
  );
}

function stimulus(cases: BiasPoint[]) {
  const sources = cases.flatMap(({ biasV }, index) => [
    "Vdrive" +
      index +
      " top" +
      index +
      " 0 " +
      (conditions.bottomDcV + biasV) +
      " AC " +
      conditions.topAcV,
    "Vreturn" + index + " bottom" + index + " 0 " + conditions.bottomDcV,
  ]);
  const vectors = cases.flatMap((_, index) => [
    "i(vdrive" + index + ")",
    "i(vreturn" + index + ")",
  ]);
  return [
    ...sources,
    ".control",
    "ac dec 1 " + conditions.frequencyHz.join(" "),
    "write out.raw " + vectors.join(" "),
    ".endc",
  ];
}

function browserExperiment() {
  let witness: {
    request?: BrowserNgspiceWorkerRequest;
    environment?: Started["environment"];
    output?: Finished["output"];
  } = {};
  const executor = createBrowserNgspiceExecutor((selected) => {
    const realWorker = inProcessWorker(selected);
    const worker: NgspiceWorker = {
      onmessage: null,
      onerror: null,
      postMessage(message) {
        witness.request = message;
        realWorker.postMessage(message);
      },
      terminate() {
        realWorker.terminate();
      },
    };
    realWorker.onmessage = (event) => {
      const reply = event.data;
      if (reply.kind === "started") witness.environment = reply.environment;
      if (reply.kind === "finished") witness.output = reply.output;
      worker.onmessage?.(event);
    };
    realWorker.onerror = (event) => worker.onerror?.(event);
    return worker;
  });
  return async (
    project: CircuitProject,
    cases: BiasPoint[],
    corner: string,
    parameters: string[] = [],
  ) => {
    witness = {};
    const capabilities = await executor.capabilities(profileId);
    const folder = createSimulationFolder({
      id: "gf180-cap-ac",
      name: "GF180 capacitor AC",
      engine: "ngspice",
      profileId,
      documentId: project.topDocumentId,
    });
    folder.input.files.find((file) => file.path === folder.input.entry)!.text =
      [
        "GF180 capacitor AC",
        '.include "circuit.spice"',
        ".temp " + conditions.temperatureC,
        ...parameters,
        ...stimulus(cases),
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
    const { result } = await executor.execute(
      prepared.input,
      crypto.randomUUID(),
    );
    expect(result.outcome, result.log).toEqual({ status: "completed" });
    const { request, environment, output } = witness;
    if (!request || !environment || !output)
      throw Error("Missing Worker evidence");
    const plot = result.data?.analyses.find((item) => item.analysis === "ac");
    expect(plot?.frequencyHz).toHaveLength(conditions.frequencyHz.length);
    plot?.frequencyHz.forEach((hz, i) =>
      expect(hz).toBeCloseTo(conditions.frequencyHz[i]!, 7),
    );
    if (!plot) throw Error("Missing AC plot");
    const rows = cases.flatMap((point, index) => {
      const p1 = plot.probes.find(
        (probe) => probe.name === "i(vdrive" + index + ")",
      );
      const p2 = plot.probes.find(
        (probe) => probe.name === "i(vreturn" + index + ")",
      );
      if (!p1 || !p2) throw Error("Missing plate currents for " + point.master);
      return conditions.frequencyHz.map((frequencyHz, sample) => {
        const volt = conditions.topAcV;
        const y1 = -p1.real[sample]! / volt;
        const b1 = -p1.imag[sample]! / volt;
        return {
          ...point,
          corner,
          frequencyHz,
          analysis: "ac" as const,
          temperatureC: conditions.temperatureC,
          observed: [
            y1,
            b1,
            -p2.real[sample]! / volt,
            -p2.imag[sample]! / volt,
            b1 / (2 * Math.PI * frequencyHz),
          ],
        };
      });
    });
    return {
      corner,
      request,
      environment,
      output,
      plots: [plot],
      rows,
      prepared,
    };
  };
}

function compareReading(row: NativeReading, observed: number[]) {
  return row.reference.map((reference, index) => {
    const actual = observed[index]!;
    const absolute =
      index < 4 ? conditions.absoluteToleranceS : conditions.absoluteToleranceF;
    const limit = absolute + conditions.relativeTolerance * Math.abs(reference);
    const error = Number.isFinite(actual) ? Math.abs(actual - reference) : null;
    return {
      actual,
      reference,
      absolute,
      relative: conditions.relativeTolerance,
      error,
      limit,
      pass: error !== null && error <= limit,
    };
  });
}

function expectCallOrder(text: string, cases: BiasPoint[]) {
  const calls = text
    .split("\n")
    .map((line) => line.trim().toLowerCase())
    .filter((line) => /^(?:x|c)\S+\s+top\d+ bottom\d+ cap_/u.test(line));
  expect(calls).toHaveLength(cases.length);
  for (const [index, point] of cases.entries()) {
    const expected =
      "top" +
      index +
      " bottom" +
      index +
      " " +
      point.master +
      " c_length=" +
      point.lengthUm +
      "u c_width=" +
      point.widthUm +
      "u";
    expect(
      calls.some((line) => line.endsWith(" " + expected)),
      expected,
    ).toBe(true);
  }
}

it("preserves GF180 capacitor terminal order, exact names and argument semantics in both dialects", async () => {
  const cases = [
    ...Object.values(conditions.masters).flatMap((masters) =>
      masters.map((master) => ({ master, lengthUm: 18, widthUm: 9, biasV: 0 })),
    ),
  ];
  const project = await importCircuit(cases.map(call));
  for (const dialect of ["spice", "spectre"] as const)
    expectCallOrder(exported(project, dialect).replace(/[()]/gu, ""), cases);
  for (const { master } of cases) {
    const binding = reviewedExternalBindingForMaster(master);
    expect(binding?.symbolId, master).toBe("capacitor");
    expect(binding?.terminals, master).toEqual([
      { targetName: "1", pinName: "1", interaction: "canvas" },
      { targetName: "2", pinName: "2", interaction: "canvas" },
    ]);
  }

  const custom = await importCircuit([
    "Xc1 gate body cap_nmos_03v3_b c_length={2*9u} c_width=7u dtemp=0",
    "Xc2 top bottom cap_mim_1f5ff par=0",
  ]);
  const deck = exported(custom);
  expect(deck).toMatch(
    /gate body cap_nmos_03v3_b c_length=\S*2\*9u\S* c_width=7u dtemp=0/iu,
  );
  expect(deck).toMatch(/top bottom cap_mim_1f5ff par=0[\r\n]/iu);

  const invalid = await importCircuit([
    "Xc1 a b cap_mim_1f5ff c_length=0 c_width=5u",
  ]);
  expect(createDesignNetlistExport(invalid).diagnostics).toContainEqual(
    expect.objectContaining({
      code: "REVIEWED_PARAMETER_OUT_OF_RANGE",
      message: expect.stringContaining("c_length"),
    }),
  );
});

it("loads the appropriate capacitor sections exactly once and declares the full reference matrix", () => {
  const entry = readFileSync(new URL("gf180mcu.lib.spice", cards), "utf8");
  for (const corner of profile.models.library.sections) {
    const block = entry.split(/\r?\n/u);
    const begin = block.indexOf(".lib " + corner);
    const end = block.indexOf(".endl " + corner, begin);
    expect(begin, corner).toBeGreaterThanOrEqual(0);
    expect(end, corner).toBeGreaterThan(begin);
    const lines = block.slice(begin + 1, end);
    for (const family of ["moscap", "mimcap"] as const) {
      const chosen = corner.startsWith(family + "_")
        ? corner
        : family + "_typical";
      expect(
        lines.filter((line) => line.includes(" " + family + "_")),
        corner,
      ).toEqual([".lib 'sm141064.spice' " + chosen]);
    }
    expect(
      lines.filter((line) => line.endsWith(" cap_mim")),
      corner,
    ).toEqual([".lib 'sm141064.spice' cap_mim"]);
  }

  const masters = Object.values(conditions.masters).flat();
  const references = profile.browser.references.filter((row) =>
    row.master.startsWith("cap_"),
  );
  expect(references.map((row) => row.master).sort()).toEqual(masters.sort());
  for (const row of references) {
    const family = row.master.startsWith("cap_mim_") ? "mimcap" : "moscap";
    expect(row.analyses).toEqual(["ac"]);
    expect(row.corners).toEqual(
      conditions.variations.map((item) => family + "_" + item),
    );
  }
});

it(
  "refuses stale native fixtures and detects wrong capacitor pins, units, master and corner",
  { timeout: 90_000 },
  async () => {
    const { metadata, readings } = nativeEvidence();
    const changed = structuredClone(metadata);
    changed.fixtureSha256["native-ac.sp"] = "0".repeat(64);
    expect(() => checkMetadata(changed)).toThrow();

    const point: BiasPoint = {
      master: "cap_nmos_03v3_b",
      lengthUm: 18,
      widthUm: 9,
      biasV: -0.75,
    };
    const source = call(point, 0);
    const run = browserExperiment();
    for (const [mutated, corner] of [
      [source.replace("top0 bottom0", "bottom0 top0"), "moscap_typical"],
      [source.replace("c_width=9u", "c_width=9m"), "moscap_typical"],
      [source.replace("cap_nmos_03v3_b", "cap_pmos_03v3_b"), "moscap_typical"],
      [source, "moscap_ff"],
    ] as const) {
      const { rows } = await run(
        await importCircuit([mutated]),
        [point],
        corner,
      );
      const row = rows[0]!;
      const reference = readings.get(
        identity({ ...row, corner: "moscap_typical" }),
      )!;
      expect(
        compareReading(reference, row.observed).every((value) => value.pass),
      ).toBe(false);
    }

    const project = await importCircuit([source]);
    await expect(run(project, [point], "moscap_statistical")).rejects.toThrow(
      /corner|section/iu,
    );
  },
);

it(
  "qualifies every GF180 capacitor against independently authored native AC reference decks",
  { timeout: 240_000 },
  async () => {
    const { metadata, readings, digest } = nativeEvidence();
    const run = browserExperiment();
    const results = [];
    const requests = [];
    const failures = [];
    const checked = new Set<string>();
    for (const family of Object.keys(conditions.masters) as Family[]) {
      const cases = points(conditions.masters[family]);
      const project = await importCircuit(cases.map(call));
      for (const variation of conditions.variations) {
        const corner = family + "_" + variation;
        try {
          const { rows, prepared, ...workerEvidence } = await run(
            project,
            cases,
            corner,
          );
          expectCallOrder(prepared.input.netlist, cases);
          requests.push(workerEvidence);
          const canvasDeckSha256 = sha256(
            JSON.stringify(workerEvidence.request.request),
          );
          for (const row of rows) {
            const id = identity(row);
            if (checked.has(id)) throw Error("Duplicate browser reading " + id);
            checked.add(id);
            const reference = readings.get(id);
            if (!reference)
              throw Error("Missing independent native reading " + id);
            results.push({
              ...row,
              nativeDeckSha256: reference.deckSha256,
              canvasDeckSha256,
              units: metadata.units,
              observables: metadata.observables,
              verdicts: compareReading(reference, row.observed),
            });
          }
        } catch (error) {
          failures.push({ corner, error: String(error) });
        }
      }
    }

    const destination = process.env.GF180_CAP_ACCEPTANCE_OUT;
    if (destination) {
      mkdirSync(destination, { recursive: true });
      writeFileSync(
        join(destination, "observed.json"),
        JSON.stringify(
          {
            nativeReferenceSha256: digest,
            environment: requests.map(({ corner, environment }) => ({
              corner,
              environment,
            })),
            failures,
            results,
          },
          null,
          2,
        ),
      );
      writeFileSync(
        join(destination, "worker-replay.jsonl"),
        requests.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      );
    }
    expect(failures).toEqual([]);
    expect([...checked].sort()).toEqual([...readings.keys()].sort());
    const count =
      Object.values(conditions.masters).flat().length *
      conditions.variations.length *
      conditions.dimensionsUm.length *
      conditions.biasV.length *
      conditions.frequencyHz.length;
    expect(results).toHaveLength(count);
    expect(
      results.filter((row) => row.verdicts.some((value) => !value.pass)),
    ).toEqual([]);
  },
);

it("places and edits a GF180 capacitor through the Agent and reopens its explicit binding", async () => {
  const original = emptyAgentProject("GF180 capacitors");
  original.netlistSettings = {
    process: "gf180mcu",
    profiles: {
      gf180mcu: {
        devices: {
          capacitor: { target: "cap_mim_1f5ff", parameters: {}, substrate: "" },
        },
      },
    },
  };
  const prefs = preferencesForProject(
    original.netlistSettings,
    createDefaultNetlistExportPreferences(),
  );
  const { controller, client } = liveAgentEditor({
    project: original,
    planning: {
      processProfile: () => prefs.profiles[prefs.selected],
      processModelTarget: (project, id) =>
        placementModelTarget(project, prefs, id),
      processFill: (project, id, edits) =>
        placementProcessFill(project, prefs, id, edits),
    },
  });
  await client.connect("session-1.code");
  const target = { kind: "instance" as const, reference: "C1" };
  const pin = (instance: string, name: string) => ({
    kind: "pin" as const,
    instance,
    pin: name,
  });
  const placed = await client.applyActions([
    {
      kind: "place-component",
      symbol: "capacitor",
      reference: "C1",
      position: { x: 220, y: 240 },
    },
    {
      kind: "place-component",
      symbol: "ground",
      id: "cap-ground",
      position: { x: 220, y: 400 },
    },
    { kind: "connect", from: pin("C1", "2"), to: pin("cap-ground", "0") },
    {
      kind: "place-component",
      symbol: "vdd-port",
      id: "cap-vdd",
      position: { x: 220, y: 100 },
    },
    { kind: "connect", from: pin("C1", "1"), to: pin("cap-vdd", "P") },
  ]);
  expect(placed.ok, placed.message).toBe(true);
  const selected = await client.applyActions([
    { kind: "set-model", target, model: "cap_nmos_06v0_b" },
    {
      kind: "set-property",
      target,
      set: { c_length: "18u", c_width: "9u", dtemp: "0" },
    },
  ]);
  expect(selected.ok, selected.message).toBe(true);
  const reopened = parseProject(serializeProject(controller.project));
  for (const dialect of ["spice", "spectre"] as const) {
    expect(exported(reopened, dialect).replace(/[()]/gu, "")).toMatch(
      /VDD VSS cap_nmos_06v0_b c_length=18u c_width=9u dtemp=0/iu,
    );
  }
});

it(
  "uses the native symbolic dimension defaults and preserves legal zeros and expressions",
  { timeout: 60_000 },
  async () => {
    const { readings } = nativeEvidence();
    const geometric = { lengthUm: 5, widthUm: 5, biasV: 0.75 };
    const cases = [
      { ...geometric, master: "cap_nmos_03v3_b" },
      { ...geometric, master: "cap_mim_2f0ff" },
    ];
    const project = await importCircuit([
      "Xc1 top0 bottom0 cap_nmos_03v3_b dtemp=0",
      "Xc2 top1 bottom1 cap_mim_2f0ff c_length={2*2.5u} par=0",
    ]);
    const { rows } = await browserExperiment()(
      project,
      cases,
      "moscap_typical",
      [".param l=5u w=5u"],
    );
    for (const row of rows) {
      const corner = row.master.startsWith("cap_mim_")
        ? "mimcap_typical"
        : "moscap_typical";
      const reference = readings.get(identity({ ...row, corner }))!;
      expect(
        compareReading(reference, row.observed).every(({ pass }) => pass),
      ).toBe(true);
    }
  },
);
