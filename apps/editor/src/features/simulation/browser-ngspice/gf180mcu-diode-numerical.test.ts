import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createSimulationFolder } from "@icm/model";
import { prepareFolderExecutionInput } from "@icm/simulation-service";
import { inProcessWorker } from "./browser-ngspice.test-support";
import { createBrowserNgspiceExecutor } from "./browser-ngspice-executor";
import { importCircuit, profileId } from "./gf180mcu.test-support";
import type {
  BrowserNgspiceWorkerRequest,
  BrowserNgspiceWorkerReply,
} from "./browser-ngspice-protocol";
import conditions from "../../../../../../packages/devices/src/processes/installed/qualification/netlists/gf180mcu/diode-conditions.json";

const fixture = new URL(
  "../../../../../../packages/devices/src/processes/installed/qualification/netlists/gf180mcu/",
  import.meta.url,
);
const digest = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
const evidenceDirectory = process.env.GF180_DIODE_OBSERVED;
const variants = conditions.variants;
const currentProbes = variants.map(({ id }) => "i(v" + id + ")");
const observables = currentProbes.join(" ");
const omega = 2 * Math.PI * conditions.ac.frequencyHz;
const dcSamples = 19;

interface Reference {
  version: string;
  upstreamRevision: string;
  inputs: Record<string, string>;
  cases: Record<
    string,
    Record<
      string,
      {
        deckSha256: string;
        dc: number[][];
        reverse: number[];
        forward: number[];
      }
    >
  >;
}

function loadReference(): Reference {
  const source = new URL("diode-reference.json", fixture);
  const reference: Reference = JSON.parse(readFileSync(source, "utf8"));
  const templateBytes = readFileSync(new URL("diode-native.sp", fixture));
  const template = templateBytes.toString("utf8").replaceAll("\r\n", "\n");
  expect(reference.version).toMatch(/ngspice-46 /);
  expect(reference.upstreamRevision).toBe(conditions.upstreamRevision);
  expect(reference.inputs).toEqual({
    ...conditions.cards,
    "diode-native.sp": digest(templateBytes),
    "diode-conditions.json": digest(
      readFileSync(new URL("diode-conditions.json", fixture)),
    ),
  });
  expect(Object.keys(reference.cases)).toEqual(conditions.masters);
  for (const master of conditions.masters) {
    const cases = reference.cases[master]!;
    expect(Object.keys(cases), master).toEqual(conditions.corners);
    for (const corner of conditions.corners) {
      const deck = template
        .replace("@CORNER@", corner)
        .replaceAll("@MASTER@", master);
      expect(cases[corner]?.deckSha256, master + "/" + corner).toBe(
        digest(deck),
      );
      expect(cases[corner]?.dc).toHaveLength(dcSamples);
      for (const row of cases[corner]!.dc)
        expect(row).toHaveLength(1 + variants.length);
      for (const bias of ["reverse", "forward"] as const)
        expect(cases[corner]?.[bias]).toHaveLength(1 + 2 * variants.length);
    }
  }
  return reference;
}

function diodeCalls(master: string) {
  return variants.map((variant) =>
    [
      "D" + variant.id,
      "anode_" + variant.id,
      "0",
      master,
      ...(variant.widthM === undefined
        ? [
            "area=" + variant.areaM2,
            ...(variant.perimeterM === null
              ? []
              : ["pj=" + variant.perimeterM]),
          ]
        : ["w=" + variant.widthM, "l=" + variant.lengthM]),
      ...(variant.copies === null ? [] : ["m=" + variant.copies]),
    ].join(" "),
  );
}

const simulator = createBrowserNgspiceExecutor((profile) => {
  const worker = inProcessWorker(profile);
  return {
    onmessage: null,
    onerror: null,
    postMessage(this: ReturnType<typeof inProcessWorker>, request) {
      worker.onmessage = (event) => {
        const reply = event.data as BrowserNgspiceWorkerReply;
        if (reply.kind === "started" || reply.kind === "finished")
          workerMessages.set(reply.kind, { request, reply });
        this.onmessage?.(event);
      };
      worker.onerror = this.onerror;
      worker.postMessage(request);
    },
    terminate: () => worker.terminate(),
  };
});
const workerMessages = new Map<
  string,
  {
    request: BrowserNgspiceWorkerRequest;
    reply: BrowserNgspiceWorkerReply;
  }
>();

async function run(calls: string[], corner: string) {
  const project = await importCircuit(calls);
  const caps = await simulator.capabilities(profileId);
  const folder = createSimulationFolder({
    id: "gf180-diode",
    name: "GF180MCU diode acceptance",
    engine: "ngspice",
    profileId,
    documentId: project.topDocumentId,
  });
  const { dc, ac, temperatureC, options } = conditions;
  folder.input.files.find((file) => file.path === folder.input.entry)!.text = [
    "GF180MCU signed diode current and small signal response",
    '.include "circuit.spice"',
    ".temp " + temperatureC,
    ".options gmin=" + options.gmin + " abstol=" + options.abstol,
    "Vdrive drive 0 DC " + ac.reverseV + " AC 1",
    ...variants.map(({ id }) =>
      ["V" + id, "drive", "anode_" + id, "0"].join(" "),
    ),
    ".control",
    ["dc Vdrive", dc.startV, dc.stopV, dc.stepV].join(" "),
    "write out.raw " + observables,
    "set appendwrite",
    "alter Vdrive " + ac.reverseV,
    ["ac lin 1", ac.frequencyHz, ac.frequencyHz].join(" "),
    "write out.raw " + observables,
    "alter Vdrive " + ac.forwardV,
    ["ac lin 1", ac.frequencyHz, ac.frequencyHz].join(" "),
    "write out.raw " + observables,
    ".endc",
    ".end",
    "",
  ].join("\n");
  const prepared = await prepareFolderExecutionInput(
    project,
    folder,
    caps,
    undefined,
    {
      environment: { corner },
    },
  );
  if (!prepared.ok) throw Error(JSON.stringify(prepared.error));
  workerMessages.clear();
  const { result } = await simulator.execute(
    prepared.input,
    crypto.randomUUID(),
  );
  expect(result.outcome, result.log).toEqual({ status: "completed" });
  const plots = result.data!.analyses;
  const sweep = plots.find((plot) => plot.analysis === "dc")!;
  const [reverse, forward] = plots.filter((plot) => plot.analysis === "ac");
  expect(plots.filter((plot) => plot.analysis === "ac")).toHaveLength(2);
  expect(sweep.sweep.values).toHaveLength(dcSamples);
  expect(reverse!.frequencyHz).toEqual([ac.frequencyHz]);
  expect(forward!.frequencyHz).toEqual([ac.frequencyHz]);
  const dcValues = currentProbes.map(
    (name) => sweep.probes.find((p) => p.name === name)!.value,
  );
  const dcRows = sweep.sweep.values.map((bias, index) => [
    bias,
    ...dcValues.map((points) => points[index]!),
  ]);
  const acRow = (plot: typeof reverse) => [
    plot!.frequencyHz[0]!,
    ...currentProbes.flatMap((name) => {
      const probe = plot!.probes.find((p) => p.name === name)!;
      return [probe.real[0]!, probe.imag[0]!];
    }),
  ];
  return {
    dc: dcRows,
    reverse: acRow(reverse),
    forward: acRow(forward),
    deck: prepared.input.netlist,
    worker: {
      started: workerMessages.get("started"),
      finished: workerMessages.get("finished"),
    },
  };
}

function compareRows(
  master: string,
  corner: string,
  reference: Reference["cases"][string][string],
  actual: Awaited<ReturnType<typeof run>>,
) {
  const rows: {
    master: string;
    corner: string;
    variant: string;
    biasV: number;
    frequencyHz?: number | undefined;
    observable: keyof typeof conditions.absoluteTolerance;
    expected: number;
    observed: number;
    error: number;
    limit: number;
    passed: boolean;
  }[] = [];
  const add = (
    variant: string,
    biasV: number,
    observable: (typeof rows)[number]["observable"],
    expected: number,
    observed: number,
    frequencyHz?: number,
  ) => {
    const limit =
      conditions.absoluteTolerance[observable] +
      conditions.relativeTolerance * Math.abs(expected);
    const error = Math.abs(observed - expected);
    rows.push({
      master,
      corner,
      variant,
      biasV,
      frequencyHz,
      observable,
      expected,
      observed,
      error,
      limit,
      passed: Number.isFinite(error) && error <= limit,
    });
  };
  for (const [index, row] of reference.dc.entries()) {
    const actualRow = actual.dc[index]!;
    expect(actualRow[0]).toBeCloseTo(row[0]!, 12);
    variants.forEach(({ id }, column) =>
      add(id, row[0]!, "current", row[column + 1]!, actualRow[column + 1]!),
    );
  }
  for (const bias of ["reverse", "forward"] as const) {
    const biasV =
      bias === "forward" ? conditions.ac.forwardV : conditions.ac.reverseV;
    const expected = reference[bias];
    const observed = actual[bias];
    const frequencyHz = expected[0]!;
    expect(observed[0]).toBe(frequencyHz);
    variants.forEach(({ id }, index) => {
      const column = index * 2 + 1;
      add(
        id,
        biasV,
        "conductance",
        expected[column]!,
        observed[column]!,
        frequencyHz,
      );
      add(
        id,
        biasV,
        "capacitance",
        expected[column + 1]! / omega,
        observed[column + 1]! / omega,
        frequencyHz,
      );
    });
  }
  return rows;
}

it.each(conditions.masters)(
  "matches independent native current, conductance and capacitance for %s",
  { timeout: 120_000 },
  async (master) => {
    const reference = loadReference();
    const failures = [];
    for (const corner of conditions.corners) {
      const calls = diodeCalls(master);
      const actual = await run(calls, corner);
      const rows = compareRows(
        master,
        corner,
        reference.cases[master]![corner]!,
        actual,
      );
      if (evidenceDirectory) {
        mkdirSync(evidenceDirectory, { recursive: true });
        writeFileSync(
          join(evidenceDirectory, master + "-" + corner + ".json"),
          JSON.stringify(
            {
              nativeDeckSha256: reference.cases[master]![corner]!.deckSha256,
              canvasDeckSha256: digest(actual.deck),
              ...actual,
              rows,
            },
            null,
            2,
          ),
        );
      }
      for (const { id } of variants) {
        expect(actual.deck.toLowerCase()).toMatch(
          new RegExp(
            "^d" + id + " anode_" + id + " (?:0|vss) " + master + " ",
            "m",
          ),
        );
      }
      failures.push(...rows.filter((row) => !row.passed));
    }
    expect(failures).toEqual([]);
  },
);

it(
  "detects broken diode geometry, polarity, identity and corner selection",
  { timeout: 120_000 },
  async () => {
    const master = "diode_nd2ps_03v3";
    const corner = "diode_typical";
    const native = loadReference().cases[master]![corner]!;
    const cases = [
      [
        diodeCalls(master).map((card) =>
          card.replace("area=4e-12", "area=4e-9"),
        ),
        corner,
      ],
      [
        diodeCalls(master).map((card) => card.replace(/(anode_\w+) 0/, "0 $1")),
        corner,
      ],
      [diodeCalls("sc_diode"), corner],
      [diodeCalls(master), "diode_ff"],
    ] as const;
    for (const [calls, selected] of cases) {
      const actual = await run(calls, selected);
      expect(
        compareRows(master, corner, native, actual).some((row) => !row.passed),
      ).toBe(true);
    }
  },
);
