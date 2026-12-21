import { leavesNodeOpen } from "@icm/spice-run";
import { readFile } from "node:fs/promises";
import { expect } from "vitest";
import { createDesignNetlistExport } from "@icm/netlist";
import { importSpiceSources } from "@icm/spice";
import { createSimulationFolder } from "@icm/model";
import { parseProject, serializeProject } from "@icm/project-protocol";
import {
  prepareFolderExecutionInput,
  type ExecutionInput,
} from "@icm/simulation-service";
import type { BrowserNgspiceProfile } from "./browser-ngspice-environment";
import type { createBrowserNgspiceExecutor } from "./browser-ngspice-executor";

// Native reference.sp on the pinned ngspice 46 Workers. I is source current
// in A (diodes use junction id). Y is [G,B] in S at 1 V AC. Diode series
// resistance makes G unreliable, so only B is compared there.
type Measurements = Record<string, number | number[]>;
function samples(log: string): Measurements {
  const values: Measurements = {};
  for (const [, source, diode, real, imag] of log.matchAll(
    /^(?:i\(v(\w+)\)|@d\.x(\w+)\..+?\[id\]) = ([^,\s]+)(?:,(\S+))?/gmu,
  )) {
    const key = source ?? diode!;
    if (imag)
      values[key + "Y"] = key.startsWith("d")
        ? -Number(imag)
        : [-Number(real), -Number(imag)];
    else values[key + "I"] = Number(real);
  }
  return values;
}

function compare(actual: Measurements, expected: Measurements) {
  expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
  for (const [key, want] of Object.entries(expected)) {
    const got = [actual[key]!].flat();
    expect(got.length).toBe([want].flat().length);
    for (const [index, target] of [want].flat().entries()) {
      const tolerance = 1e-16 + 1e-6 * Math.abs(target);
      expect(
        Math.abs(got[index]! - target),
        `${key}[${index}] ${got[index]} vs ${target}`,
      ).toBeLessThan(tolerance);
    }
  }
}

export async function checkPassives(
  directory: string,
  pdk: BrowserNgspiceProfile,
  corner: string,
  temp: number,
  executor: ReturnType<typeof createBrowserNgspiceExecutor>,
  rawInput: (deck: string) => ExecutionInput,
) {
  const fixture = new URL(
    `../../../../../../packages/devices/src/processes/installed/qualification/netlists/${directory}/`,
    import.meta.url,
  );
  const read = (name: string) => readFile(new URL(name, fixture), "utf8");
  const native = await read("reference.sp");
  const expected: Record<string, Measurements> = JSON.parse(
    await read("expected.json"),
  );
  const target = expected[`${corner}-${temp}`]!;
  const bench = (await read("testbench.spice"))
    .replace(/models\.lib" \S+/u, `models.lib" ${corner}`)
    .replace(".temp 27", `.temp ${temp}`);
  const imported = await importSpiceSources(
    [{ path: "native.sp", bytes: new TextEncoder().encode(native + ".end\n") }],
    "native.sp",
  );
  if (!imported.project) throw Error(JSON.stringify(imported.diagnostics));
  const project = parseProject(serializeProject(imported.project));
  const folder = createSimulationFolder({
    id: "passive",
    name: directory,
    documentId: project.topDocumentId,
    profileId: pdk.id,
    engine: "ngspice",
  });
  folder.input.files.find((f) => f.path === folder.input.entry)!.text = bench;
  folder.input.dependencies.push({
    id: pdk.models.id,
    sha256: pdk.models.contentSha256,
    mountPath: "models.lib",
  });
  const prepared = await prepareFolderExecutionInput(
    project,
    folder,
    await executor.capabilities(pdk.id),
  );
  if (!prepared.ok) throw Error(JSON.stringify(prepared.error));
  const calls = native
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("X"))
    .map((line) =>
      line
        .replace(/\s+/gu, " ")
        .replace(/(res_x?high_po .*mult=3)$/u, "$1 m=1"),
    );
  const cards = (text: string) =>
    text
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("X"))
      .sort();
  expect(cards(prepared.input.netlist)).toEqual(calls.sort());
  if (temp === 27) {
    for (const format of ["spice", "spectre"] as const) {
      const output = createDesignNetlistExport(project, { format });
      if (output.status !== "ready")
        throw Error(JSON.stringify(output.diagnostics));
      expect(cards(output.file.text)).toEqual(
        calls
          .map((line) => line.replace(" 0 ", " VSS "))
          .map((call) =>
            format === "spice"
              ? call
              : call.replace(/^(X\w+) (\w+ VSS(?: sub)?) /u, "$1 ($2) "),
          ),
      );
    }
  }
  const reference = bench.replace('.include "circuit.spice"', native);
  const run = async (input: ExecutionInput) => {
    const { result } = await executor.execute(input, crypto.randomUUID());
    expect(result.outcome, result.log).toEqual({ status: "completed" });
    // A qualified call determines every node; ngspice may go on without.
    expect(result.diagnostics.filter(leavesNodeOpen), result.log).toEqual([]);
    return samples(result.log);
  };
  const raw = (text: string) => ({
    ...rawInput(text),
    environment: { profileId: pdk.id },
    dependencies: folder.input.dependencies,
    collection: { rawfile: "result.raw" },
  });
  const baseline = await run(raw(reference));
  compare(baseline, target);
  const measured = await run(prepared.input);
  compare(measured, baseline);
  compare(measured, target);
  if (corner === "tt" && temp === 27) {
    const reversed = reference.replaceAll(
      /(Xd[12]3) (d[12]3) 0 /gu,
      "$1 0 $2 ",
    );
    const wrong = await run(
      raw(reversed.replaceAll("area=8 perim=0", "area=4 perim=0")),
    );
    for (const id of ["d1", "d2"]) {
      expect(wrong[id + "3I"]).toBeLessThan(0);
      expect(measured[id + "3I"]).toBeGreaterThan(0);
      expect(
        Number(wrong[id + "2Y"]) / Number(measured[id + "2Y"]),
      ).toBeCloseTo(0.5, 5);
    }
  }
  for (const line of calls) {
    const [, node, , fourth, fifth] = line.split(" ");
    const master = fourth === "sub" ? fifth : fourth;
    const dc = measured[node + "I"];
    const y = measured[node + "Y"];
    if (node!.startsWith("r") || node!.startsWith("t")) {
      const bias = directory === "sky130-passives" ? 0.5 : 0.1;
      const resistance = -bias / Number(dc);
      const expectedOhms = -bias / Number(target[node + "I"]);
      expect(resistance).toBeGreaterThan(0);
      expect(Math.abs(resistance / expectedOhms - 1)).toBeLessThan(2e-6);
    }
    if (node!.startsWith("c") || node!.startsWith("d")) {
      const capacitance =
        Number(Array.isArray(y) ? y[1] : y) / (2 * Math.PI * 1e6);
      expect(capacitance).toBeGreaterThan(0);
      const referenceY = target[node + "Y"];
      const farads =
        Number(Array.isArray(referenceY) ? referenceY[1] : referenceY) /
        (2 * Math.PI * 1e6);
      expect(Math.abs(capacitance / farads - 1)).toBeLessThan(2e-6);
    }
    for (const [analysis, observable] of [
      ["op", dc],
      ["ac", y],
    ] as const) {
      if (observable === undefined) continue;
      expect(prepared.qualification.devices).toContainEqual(
        expect.objectContaining({
          master,
          corner,
          analysis,
          status: "reference-tested",
          references: expect.arrayContaining([
            expect.objectContaining({
              fixture: `netlists/${directory}/testbench.spice`,
            }),
          ]),
        }),
      );
    }
  }
}
