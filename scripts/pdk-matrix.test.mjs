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
    ["sky130", "1.0.2", 61, 31, 34, 28],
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

it("separates structural calls from missing wrappers, OSDI, Profile exclusions and prepared references", () => {
  expect(device("sky130_fd_pr__ind_03_90")).toMatchObject({
    bindings: expect.arrayContaining([
      expect.objectContaining({
        drawing: "legacy",
        structuralExport: "registered",
      }),
      expect.objectContaining({ drawing: "selectable" }),
    ]),
    execution: "observed",
    agreement: "qualified",
  });
  expect(device("sg13_hv_svaricap")).toMatchObject({
    missingOsdi: ["osdi/mosvar.osdi"],
    execution: "unavailable",
  });
  expect(device("sky130_fd_pr__nfet_20v0")).toMatchObject({
    execution: "observed",
    agreement: "qualified",
  });
  expect(device("ptap1")).toMatchObject({
    execution: "observed",
    agreement: "qualified",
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
  expect(stale).toContainEqual(
    expect.stringMatching(/ntap1.*stale observation/),
  );
  expect(stale).toContainEqual(expect.stringMatching(/ptap1.*stale replay/));
  candidate.processes[1].masters.find((m) => m.master === "ptap1").replays = [];
  expect(compareMatrices(matrix, candidate).losses).toContainEqual(
    expect.stringMatching(/ptap1.*lost replay/),
  );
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
it("publishes prepared host comparisons separately from raw Worker runs and circuits", () => {
  const bound = matrix.processes
    .flatMap((p) => p.masters)
    .filter((m) => m.bindings.length);
  expect(bound.filter((m) => m.agreement === "qualified")).toHaveLength(121);
  expect(
    bound.flatMap((m) => m.replays).filter((r) => r.path === "prepared"),
  ).toHaveLength(176);
  expect(
    bound.flatMap((m) => m.replays).filter((r) => r.path === "export-only"),
  ).toHaveLength(0);
  expect(device("sky130_fd_pr__res_generic_po").replays[0]).toMatchObject({
    section: "tt",
    unit: "A",
    native: [-0.00019585062240663902],
  });
  expect(device("sky130_fd_pr__nfet_20v0").replays).toHaveLength(6);
  expect(
    device("sky130_fd_pr__ind_03_90").replays.map((r) => r.analysis),
  ).toEqual(["ac lin 1 1000000 1000000", "ac lin 1 100000000 100000000"]);
});

it("rejects an inductor comparison outside the reviewed frequencies", async () => {
  const { default: records } = await import("../config/pdk-replays.json", {
    with: { type: "json" },
  });
  const bad = structuredClone(records);
  const row = bad.sky130.samples.find(
    (s) => s.master === "sky130_fd_pr__ind_03_90",
  );
  const altered = "ac lin 1 50000000 50000000";
  row.deck = row.deck.replace(row.analysis, altered);
  row.analysis = altered;
  expect(() => deviceMatrix(undefined, bad)).toThrow(/measurement/);
}, 30000);

it.each([
  [
    "package",
    (r) => (r.environment.processRelease.sha256 = "0".repeat(64)),
    /environment/,
  ],
  ["model", (_, tap) => (tap.call = "Xdut d 0 ptap1"), /emitted call/],
  ["terminal order", (_, tap) => (tap.call = "Xdut 0 d ntap1"), /emitted call/],
  ["explicit default", (_, tap) => (tap.call += " r=262.8"), /emitted call/],
  [
    "OSDI",
    (r) => (r.host.osdi["osdi/psp103.osdi"] = "1".repeat(64)),
    /receipts changed/,
  ],
  ["import", (_, tap) => (tap.source += " m=1"), /receipts changed/],
  ["unit", (_, tap) => (tap.unit = "mA"), /measurement/],
  [
    "interface",
    (_, tap) => (tap.interfaceSha256 = "0".repeat(64)),
    /Stale device/,
  ],
  ["host current", (_, tap) => (tap.native[0] = 12), /measurement/],
])(
  "rejects altered %s in a host comparison",
  async (_, change, reason) => {
    const { default: records } = await import("../config/pdk-replays.json", {
      with: { type: "json" },
    });
    const bad = structuredClone(records);
    const release = bad.sg13g2;
    change(
      release,
      release.samples.find((s) => s.id === "ntap1-base"),
    );
    expect(() => deviceMatrix(undefined, bad)).toThrow(reason);
  },
  30000,
);

it("accepts a reviewed replay on a new release even when its values are identical", async () => {
  const { compareMatrices } = await import("./compare-pdk-matrix.mjs");
  const previous = structuredClone(matrix);
  const sky = previous.processes[0];
  sky.packageSha256 = "a".repeat(64);
  sky.replaySource.fingerprint = "b".repeat(64);
  sky.replaySource.receiptSha256 = "c".repeat(64);
  expect(compareMatrices(previous, matrix)).toEqual({ losses: [], stale: [] });
  const copied = structuredClone(previous);
  copied.processes[0].packageSha256 = matrix.processes[0].packageSha256;
  expect(compareMatrices(previous, copied).stale).toContainEqual(
    expect.stringMatching(/res_generic_po.*stale replay/),
  );
});
