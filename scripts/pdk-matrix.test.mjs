import { beforeAll, expect, it } from "vitest";
import { deviceMatrix } from "../packages/netlist/scripts/pdk-matrix.mjs";

let matrix;
beforeAll(() => {
  matrix = deviceMatrix();
}, 30000);

it("counts masters once per library, retaining legacy drawings and classifying every unbound declaration", () => {
  expect(
    matrix.processes.map((p) => [
      p.id,
      p.packageVersion,
      p.masters.length,
      p.masters.filter((m) => m.bindings.length).length,
      p.masters.flatMap((m) => m.bindings).length,
      p.masters.filter((m) => m.bindings.length && m.references.length).length,
    ]),
  ).toEqual([
    ["sky130", "1.0.0", 61, 31, 34, 16],
    ["sg13g2", "1.0.0", 38, 16, 16, 15],
    ["gf180mcu", "1.0.0", 82, 78, 78, 78],
  ]);
  const unbound = matrix.processes
    .flatMap((p) => p.masters)
    .filter((m) => !m.bindings.length);
  expect(unbound).toHaveLength(56);
  for (const row of unbound) {
    expect([
      "internal helper",
      "candidate",
      "excluded",
      "unresolved",
    ]).toContain(row.classification);
    expect(row.reason).toBeTruthy();
  }
  expect(unbound.find((r) => r.master === "nplus_u_m1")).toMatchObject({
    classification: "internal helper",
  });
});

function device(master) {
  return matrix.processes
    .flatMap((p) => p.masters)
    .find((m) => m.master === master);
}

it("separates structural calls from missing wrappers, OSDI, Profile exclusions and unobserved references", () => {
  expect(device("sky130_fd_pr__ind_03_90")).toMatchObject({
    bindings: expect.arrayContaining([
      expect.objectContaining({
        drawing: "legacy",
        structuralExport: "registered",
      }),
      expect.objectContaining({ drawing: "selectable" }),
    ]),
    execution: "unavailable",
    reason: "Missing wrapper.",
  });
  expect(device("sg13_hv_svaricap")).toMatchObject({
    missingOsdi: ["osdi/mosvar.osdi"],
    execution: "unavailable",
  });
  expect(device("sky130_fd_pr__nfet_20v0")).toMatchObject({
    execution: "unavailable",
    reason: "Outside the Profile device list.",
  });
  expect(device("ptap1")).toMatchObject({
    execution: "unverified",
    agreement: "unverified",
    observations: [],
  });
  expect(device("ptap1").references.length).toBeGreaterThan(0);
});

it("limits numerical agreement to the observed nominal tap experiment", () => {
  expect(device("ntap1")).toMatchObject({
    execution: "observed",
    agreement: "qualified",
    observations: [
      {
        binding: "sg13g2-ntap1",
        corner: "nominal",
        analysis: "op",
        calls: [
          "Xdefault a ret ntap1",
          "Xscaled b ret ntap1 r=400 w=2u l=3u m=2",
        ],
        measuredA: { "i(va)": -0.00380518, "i(vb)": -0.005 },
        toleranceA: 1e-8,
        referenceDeck: "netlists/sg13g2-ntap1/reference.sp",
      },
    ],
    reason: expect.stringContaining("Other combinations"),
  });
});

it("rejects a wrong model and reversed terminals even when currents match", () => {
  const observation = device("ntap1").observations[0];
  for (const call of ["Xdefault a ret ptap1", "Xdefault ret a ntap1"]) {
    expect(() =>
      deviceMatrix([{ ...observation, calls: [call, observation.calls[1]] }]),
    ).toThrow(/call/i);
  }
}, 30000);

it("accepts unchanged evidence and flags lost drawings, narrowed conditions and stale observations", async () => {
  const { compareMatrices } = await import("./compare-pdk-matrix.mjs");
  const candidate = structuredClone(matrix);
  expect(compareMatrices(matrix, candidate)).toEqual({ losses: [], stale: [] });
  const [sky, ihp] = candidate.processes;
  sky.masters
    .find((m) => m.master === "sky130_fd_pr__ind_03_90")
    .bindings.pop();
  sky.masters
    .find((m) => m.master === "sky130_fd_pr__cap_mim_m3_1")
    .references[0].corners.pop();
  ihp.dependency.binarySha256 = "0".repeat(64);
  const { losses, stale } = compareMatrices(matrix, candidate);
  expect(stale).toEqual([expect.stringMatching(/ntap1.*stale/)]);
  expect(losses).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/ind_03_90.*binding/),
      expect.stringMatching(/cap_mim_m3_1.*reference/),
    ]),
  );
});

it("publishes exactly the current inventory and replay evidence", async () => {
  const { default: published } = await import(
    "../config/pdk-matrix.generated.json",
    { with: { type: "json" } }
  );
  expect(published).toStrictEqual(matrix);
});

it.each(["duplicate", "different corner", "extra current", "invented target"])(
  "rejects a second or unmeasured tap result (%s)",
  (change) => {
    const original = device("ntap1").observations[0];
    const copy = structuredClone(original);
    if (change === "different corner") {
      copy.fixture = "netlists/sg13g2-passives/testbench.spice";
      copy.corner = "mos-tt_hbt-typ_res-wcs_cap-wcs";
    }
    if (change === "extra current")
      copy.measuredA["i(fake)"] = copy.expectedA["i(fake)"] = 1234;
    if (change === "invented target")
      copy.measuredA["i(va)"] = copy.expectedA["i(va)"] = 1234;
    expect(() =>
      deviceMatrix(change === "duplicate" ? [original, copy] : [copy]),
    ).toThrow();
  },
  30000,
);
