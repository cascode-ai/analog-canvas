import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createSimulationFolder, type CircuitProject } from "@icm/model";
import { prepareFolderExecutionInput } from "@icm/simulation-service";
import { expect, it } from "vitest";
import { createBrowserNgspiceExecutor } from "./browser-ngspice-executor";
import type { BrowserNgspiceWorkerRequest } from "./browser-ngspice-protocol";
import { inProcessWorker, repository } from "./browser-ngspice.test-support";
import { importCircuit, profileId } from "./gf180mcu.test-support";

const masters = [
  "npn_00p54x02p00",
  "npn_00p54x04p00",
  "npn_00p54x08p00",
  "npn_00p54x16p00",
  "npn_05p00x05p00",
  "npn_10p00x10p00",
  "pnp_05p00x00p42",
  "pnp_10p00x00p42",
  "pnp_05p00x05p00",
  "pnp_10p00x10p00",
] as const;
const corners = ["bjt_typical", "bjt_ff", "bjt_ss"] as const;
const modes = ["op", "dc", "base", "substrate"] as const;
const tolerance = { relative: 1e-4, currentA: 1e-11, acA: 1e-14, beta: 1e-4 };
const acHz = [1e6, 1e7];
const dcVolts = [0.55, 0.6, 0.65, 0.7, 0.75];
const fixtureRoot = new URL(
  "packages/devices/src/processes/installed/qualification/netlists/gf180mcu/bjt/",
  repository,
);
const modelRoot = new URL(
  "../../../../../../packages/devices/src/processes/installed/models/gf180mcu/",
  import.meta.url,
);
const hash = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");

type Mode = (typeof modes)[number];
type Master = (typeof masters)[number];
type Quantity = "ic" | "ib" | "is" | "beta";
type Sample = number | [number, number];
type NativeMode = {
  deckSha256: string;
  scale: number[];
  models: Record<Master, Record<string, Record<Quantity, Sample[]>>>;
};
type Reference = {
  revision: string;
  simulator: string;
  temperatureC: number;
  nativeTemplateSha256: string;
  assets: Record<string, string>;
  tolerance: typeof tolerance;
  corners: Record<string, Record<Mode, NativeMode>>;
};

const devices = masters.flatMap((master, index) =>
  (["1", "2"] as const).map((copies) => {
    const id = `${index + 1}${copies === "1" ? "a" : "b"}`;
    const npn = master.startsWith("npn");
    return {
      master,
      copies,
      id,
      npn,
      polarity: npn ? 1 : -1,
      substrateDrive: index % 2 === 0 ? 1 : 0.5,
      call: `Xq${id} c${id} b${id} 0${npn ? ` s${id}` : ""} ${master}${copies === "2" ? " m=2 par={1+1} dtemp=0" : ""}`,
    };
  }),
);
const sensors = { ic: "vc", ib: "eb", is: "vs" };
const measuredQuantities = (mode: Mode) =>
  mode === "substrate" ? (["is"] as const) : (["ic", "ib"] as const);

function readReference(): Reference {
  const reference = JSON.parse(
    readFileSync(new URL("reference.json", fixtureRoot), "utf8"),
  ) as Reference;
  validateReference(reference);
  return reference;
}

function validateReference(reference: Reference) {
  expect(reference.revision).toBe("84d7b62dc6fb5809ba8db99e76f70d49a7488981");
  expect(reference.simulator).toBe("ngspice-42");
  expect(reference.temperatureC).toBe(27);
  expect(reference.tolerance).toEqual(tolerance);
  const deck = readFileSync(new URL("native.sp", fixtureRoot), "utf8");
  expect(reference.nativeTemplateSha256).toBe(
    hash(deck.replaceAll("\r\n", "\n")),
  );
  expect(Object.keys(reference.assets).sort()).toEqual([
    "design.spice",
    "sm141064.spice",
  ]);
  for (const [asset, digest] of Object.entries(reference.assets))
    expect(hash(readFileSync(new URL(asset, modelRoot))), asset).toBe(digest);
  expect(Object.keys(reference.corners).sort()).toEqual([...corners].sort());
  for (const corner of corners) {
    const rows = reference.corners[corner]!;
    expect(Object.keys(rows).sort()).toEqual([...modes].sort());
    for (const mode of modes) {
      const { models, deckSha256 } = rows[mode];
      expect(deckSha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(Object.keys(models)).toEqual(
        mode === "substrate"
          ? masters.filter((master) => master.startsWith("npn"))
          : masters,
      );
      for (const copies of Object.values(models)) {
        expect(Object.keys(copies)).toEqual(["1", "2"]);
        for (const row of Object.values(copies)) {
          expect(Object.keys(row)).toEqual(
            mode === "op" || mode === "dc"
              ? ["ic", "ib", "beta"]
              : measuredQuantities(mode),
          );
          for (const values of Object.values(row)) {
            expect(values).toHaveLength(
              mode === "op" ? 1 : mode === "dc" ? 5 : 2,
            );
            expect(values.flat().every(Number.isFinite)).toBe(true);
          }
        }
      }
    }
  }
}

async function measure(project: CircuitProject, corner: string, mode: Mode) {
  let request: BrowserNgspiceWorkerRequest | undefined;
  const executor = createBrowserNgspiceExecutor((profile) => {
    const worker = inProcessWorker(profile);
    const send = worker.postMessage.bind(worker);
    worker.postMessage = (message) => {
      request = message;
      send(message);
    };
    return worker;
  });
  const caps = await executor.capabilities(profileId);
  const folder = createSimulationFolder({
    id: "bipolar-witness",
    name: "GF180 bipolar comparison",
    engine: "ngspice",
    profileId,
    documentId: project.topDocumentId,
  });
  const probes = devices.flatMap(({ id, npn }) =>
    mode === "substrate" && !npn
      ? []
      : measuredQuantities(mode).map(
          (quantity) => `i(${sensors[quantity]}${id})`,
        ),
  );
  const analysis = mode === "base" || mode === "substrate" ? "ac" : mode;
  const command = {
    op: "op",
    dc: "dc vbias 0.55 0.75 0.05",
    ac: "ac dec 1 1meg 10meg",
  }[analysis];
  const stimulus = [
    `Vbias drive 0 0.65 ac ${mode === "base" ? 1 : 0}`,
    ...devices.flatMap(({ id, npn, polarity, substrateDrive }) => [
      `Vc${id} c${id} 0 ${polarity * 1.2}`,
      `Eb${id} b${id} 0 drive 0 ${polarity}`,
      ...(npn
        ? [`Vs${id} s${id} 0 0 ac ${mode === "substrate" ? substrateDrive : 0}`]
        : []),
    ]),
  ];
  folder.input.files.find((file) => file.path === folder.input.entry)!.text = [
    "GF180 bipolar comparison",
    '.include "circuit.spice"',
    ".temp 27",
    ...stimulus,
    ".control",
    command,
    `write out.raw ${probes.join(" ")}`,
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
  const { result, rawfile } = await executor.execute(
    prepared.input,
    crypto.randomUUID(),
  );
  expect(result.outcome, result.log).toEqual({ status: "completed" });
  const plot = result.data?.analyses.find(
    (value) => value.analysis === analysis,
  );
  if (!plot || !request || !rawfile)
    throw Error(`Missing ${corner}/${mode} evidence`);
  expect(
    [
      request.request.deck,
      ...request.request.files.map((file) => file.text),
    ].join("\n"),
  ).toMatch(new RegExp(`^\\.lib .* ${corner}$`, "im"));
  if (plot.analysis === "dc")
    expect(plot.sweep.values.map((v) => Number(v.toFixed(10)))).toEqual(
      dcVolts,
    );
  if (plot.analysis === "ac") expect(plot.frequencyHz).toEqual(acHz);
  function samples(name: string): Sample[] {
    if (plot?.analysis === "op") {
      const probe = plot.probes.find((item) => item.name === name);
      if (probe) return [-probe.value];
    }
    if (plot?.analysis === "dc") {
      const probe = plot.probes.find((item) => item.name === name);
      if (probe) return probe.value.map((value) => -value);
    }
    if (plot?.analysis === "ac") {
      const probe = plot.probes.find((item) => item.name === name);
      if (probe) return probe.real.map((value, i) => [-value, -probe.imag[i]!]);
    }
    throw Error(`Missing ${corner}/${mode}/${name}`);
  }
  return { samples, request, result, rawfile, netlist: prepared.input.netlist };
}

function within(actual: number, native: number, absolute: number) {
  const error = Math.abs(actual - native);
  const limit = absolute + tolerance.relative * Math.abs(native);
  return { actual, native, error, limit, passed: error <= limit };
}

it("rejects stale or incomplete bipolar reference evidence", () => {
  const reference = readReference();
  expect(() =>
    validateReference({ ...reference, nativeTemplateSha256: "0".repeat(64) }),
  ).toThrow();
  expect(() => validateReference({ ...reference, corners: {} })).toThrow();
});

it(
  "qualifies each fixed bipolar geometry, corner and parallel call against independent native measurements",
  { timeout: 180000 },
  async () => {
    const reference = readReference();
    const project = await importCircuit(devices.map(({ call }) => call));
    const runs = [];
    const rows = [];
    for (const corner of corners) {
      for (const mode of modes) {
        const native = reference.corners[corner]![mode];
        const measured = await measure(project, corner, mode);
        runs.push({
          corner,
          mode,
          nativeDeckSha256: native.deckSha256,
          workerDeckSha256: hash(measured.request.request.deck),
          request: measured.request,
          rawfile: measured.rawfile,
          environment: measured.result.metadata.environment,
          netlist: measured.netlist,
        });
        for (const {
          master,
          copies,
          id,
          polarity,
          npn,
          substrateDrive,
        } of devices) {
          expect(measured.netlist).toMatch(
            new RegExp(
              `c${id} b${id} (?:0|VSS) ${npn ? `s${id} ` : ""}${master}${copies === "2" ? " m=2 par=.* dtemp=0" : ""}\\s*$`,
              "im",
            ),
          );
          if (mode === "substrate" && !npn) continue;
          const expected = native.models[master][copies]!;
          const quantities = measuredQuantities(mode);
          const signals = Object.fromEntries(
            quantities.map((quantity) => [
              quantity,
              measured.samples(`i(${sensors[quantity]}${id})`),
            ]),
          ) as Partial<Record<Quantity, Sample[]>>;
          if (mode === "op" || mode === "dc") {
            const ic = signals.ic as number[];
            const ib = signals.ib as number[];
            expect(ic.every((value) => polarity * value > 0)).toBe(true);
            expect(ib.every((value) => polarity * value > 0)).toBe(true);
            signals.beta = ic.map((value, index) => value / ib[index]!);
          }
          for (const [quantity, samples] of Object.entries(signals)) {
            const nativeSamples = expected[quantity as Quantity];
            expect(samples).toHaveLength(nativeSamples.length);
            const complex = mode === "base" || mode === "substrate";
            const absolute = complex
              ? tolerance.acA
              : quantity === "beta"
                ? tolerance.beta
                : tolerance.currentA;
            for (const [index, sample] of samples.entries()) {
              const bias = mode === "dc" ? dcVolts[index]! : 0.65;
              for (const [component, value] of [sample].flat().entries()) {
                const nativeValue = [nativeSamples[index]!].flat()[component]!;
                rows.push({
                  master,
                  corner,
                  mode,
                  copies: Number(copies),
                  quantity,
                  component: complex ? ["real", "imaginary"][component] : "dc",
                  temperatureC: 27,
                  vce: polarity * 1.2,
                  vbe: polarity * bias,
                  substrateDriveV: mode === "substrate" ? substrateDrive : 0,
                  frequencyHz: complex ? acHz[index] : null,
                  unit: quantity === "beta" ? "1" : "A",
                  ...within(value, nativeValue, absolute),
                });
              }
            }
          }
        }
      }
    }
    const output = process.env.GF180_BJT_OBSERVED;
    if (output)
      writeFileSync(output, JSON.stringify({ runs, rows }, null, 2) + "\n");
    expect(rows).toHaveLength(1704);
    expect(rows.filter((row) => !row.passed)).toEqual([]);
  },
);

it(
  "distinguishes swapped substrates, a wrong geometry master and a wrong corner",
  { timeout: 90000 },
  async () => {
    const reference = readReference();
    const calls = devices.map(({ call }) => call);
    const native = reference.corners.bjt_typical!;
    const miswired = await importCircuit(
      calls.map((call) =>
        call
          .replace("s5a npn_05p00x05p00", "s5a npn_10p00x10p00")
          .replace(/\bs([12])a\b/u, (_, index: string) =>
            index === "1" ? "s2a" : "s1a",
          ),
      ),
    );
    const wrong = await measure(miswired, "bjt_typical", "substrate");
    const imaginary = (wrong.samples("i(vs1a)")[0] as [number, number])[1];
    const nativeImaginary = (
      native.substrate.models.npn_00p54x02p00["1"]!.is[0] as [number, number]
    )[1];
    expect(within(imaginary, nativeImaginary, tolerance.acA).passed).toBe(
      false,
    );
    const wrongMaster = (wrong.samples("i(vs5a)")[0] as [number, number])[1];
    const rightMaster = (
      native.substrate.models.npn_05p00x05p00["1"]!.is[0] as [number, number]
    )[1];
    expect(within(wrongMaster, rightMaster, tolerance.acA).passed).toBe(false);
    const project = await importCircuit(calls);
    const fast = await measure(project, "bjt_ff", "op");
    expect(
      within(
        fast.samples("i(vc1a)")[0] as number,
        native.op.models.npn_00p54x02p00["1"]!.ic[0] as number,
        tolerance.currentA,
      ).passed,
    ).toBe(false);
  },
);
