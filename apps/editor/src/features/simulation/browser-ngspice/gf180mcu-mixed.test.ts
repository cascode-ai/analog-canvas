import { expect, it } from "vitest";
import reference from "../../../../../../packages/devices/src/processes/installed/qualification/netlists/gf180mcu/mixed.json";
import {
  compare,
  experiment,
  exported,
  importCircuit,
} from "./gf180mcu.test-support";

const devices = [
  "Xf vdd load efuse pblow=0",
  "Xr load out 0 ppolyf_u_1k r_length=10u r_width=2u",
  "Xn out g 0 0 nfet_03v3 w=4u l=0.6u",
  "Xq out b 0 0 npn_05p00x05p00",
  "D1 0 out diode_nd2ps_03v3 area=4p pj=8u",
  "Xc out 0 cap_mim_1f0ff c_length=20u c_width=20u",
  "Xm out 0 cap_nmos_03v3 c_length=5u c_width=5u",
];

it("preserves a five-family load through import, storage, export and single-family corner changes", async () => {
  const design = await importCircuit(devices);
  const deck = exported(design)
    .toLowerCase()
    .replace(/\bvss\b/g, "0");
  for (const call of devices) {
    const pinsAndMaster = call
      .toLowerCase()
      .split(/\s+/)
      .slice(1)
      .filter((v) => !v.includes("="));
    const prefix = call[0] === "D" ? "d" : "x";
    expect(deck).toMatch(
      new RegExp(`^${prefix}\\S*\\s+${pinsAndMaster.join("\\s+")}\\b`, "m"),
    );
  }
  const run = await experiment(design, [
    "Vdd vdd 0 3.3",
    "Vg g 0 1.05 ac 1",
    "Vb b 0 0.64",
    ".control",
    "op",
    "write out.raw v(out) i(vdd) i(vb)",
    "set appendwrite",
    "ac dec 1 1meg 100meg",
    "write out.raw v(out)",
    ".endc",
  ]);
  const { relative, absolute } = reference.tolerance;
  for (const [corner, expected] of Object.entries(reference.conditions)) {
    const { plots } = await run(corner);
    const op = plots.find((p) => p.analysis === "op")!;
    const ac = plots.find((p) => p.analysis === "ac")!;
    const dc = (name: string) => op.probes.find((p) => p.name === name)!.value;
    compare([dc("v(out)")], [expected.vout_V], absolute.voltage_V, relative);
    compare(
      [dc("i(vdd)"), dc("i(vb)")],
      [expected.i_vdd_A, expected.i_vb_A],
      absolute.current_A,
      relative,
    );
    const gain = ac.probes.find((p) => p.name === "v(out)")!;
    const points = expected.ac_Hz_real_imag_V_per_V;
    expect(ac.frequencyHz).toEqual(points.map((row) => row[0]));
    compare(
      gain.real,
      points.map((row) => row[1]!),
      absolute.transfer_V_per_V,
      relative,
    );
    compare(
      gain.imag,
      points.map((row) => row[2]!),
      absolute.transfer_V_per_V,
      relative,
    );
  }
}, 120_000);
