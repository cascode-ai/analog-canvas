import { readFileSync } from "node:fs";
import { delimiter } from "node:path";
import { describe, expect, it } from "vitest";
import sg13 from "../../../packages/devices/src/processes/installed/profiles/sg13g2/profile.json";

import {
  resolveReviewedLibraryInterface,
  resolveReviewedExternalBinding,
  reviewedExternalBindingById,
  reviewedExternalBindingForMaster,
  reviewedExternalBindingSupportsSymbol,
  reviewedExternalDeviceBindings,
  reviewedExternalModelSuggestions,
  reviewedParameterIssues,
  reviewedModelledSizeChanges,
  reviewedSizeModelled,
  reviewedSizeOutOfRange,
  standardCellBindingForMaster,
  standardCellLibraryOfName,
} from "./reviewed-external.js";
import {
  projectLengthToSky130Micrometres,
  sky130MicrometresToProjectLength,
} from "./geometry-units.js";

describe("reviewed external device bindings", () => {
  it("locates invalid continuous MOS counts and negative diffusion inputs", () => {
    const binding = reviewedExternalBindingForMaster(
      "sky130_fd_pr__nfet_01v8_lvt",
    )!;
    expect(
      reviewedParameterIssues(
        binding,
        { nf: "1.5", m: "0", ad: "-1", nrd: "-2", nrs: "0", ps: "{perimeter}" },
        "X1",
      ).map((i) => i.parameter),
    ).toEqual(["nf", "m", "ad", "nrd"]);
  });
  it("lets native bipolar wrappers supply omitted arguments", () => {
    for (const binding of reviewedExternalDeviceBindings.filter(
      (b) => b.deviceClass === "bjt",
    )) {
      expect(
        binding.parameters.filter((p) => p.required),
        binding.masterName,
      ).toEqual([]);
    }
  });
  it.each([
    "sky130_fd_pr__npn_05v5_W1p00L1p00",
    "sky130_fd_pr__pnp_05v5_W0p68L0p68",
    "sky130_fd_pr__pnp_05v5_W3p40L3p40",
    "pnpMPA",
  ])("reports zero parallel copies on %s", (master) => {
    expect(
      reviewedParameterIssues(
        reviewedExternalBindingForMaster(master)!,
        { m: "0" },
        "Q7",
      ),
    ).toMatchObject([
      { parameter: "m", message: expect.stringContaining("Q7") },
    ]);
  });
  it.each([
    ["npn13G2", "900n", "900n", "10", "960n", "11"],
    ["npn13G2l", "1u", "2.5u", "4", "2.51u", "5"],
    ["npn13G2v", "1u", "5u", "4", "5.01u", "5"],
  ])(
    "checks %s against its mask and VBIC characterization",
    (master, min, max, count, long, many) => {
      const issues = (le: string, Nx: string) =>
        reviewedParameterIssues(
          reviewedExternalBindingForMaster(master)!,
          { le, Nx },
          "Q7",
        ).map((issue) => issue.parameter);
      expect(issues(min, "1")).toEqual([]);
      expect(issues(max, count)).toEqual([]);
      expect(issues(long, many)).toEqual(["le", "Nx"]);
      expect(issues("899n", "1.5")).toEqual(["le", "Nx"]);
      expect(issues("{length}", "{copies}")).toEqual([]);
    },
  );
  it.each([
    ["ptap1", { w: "770n", r: "-1" }, ["w", "r"]],
    ["ntap1", { l: "11m", m: "0" }, ["l", "m"]],
    ["rppd", { w: "100n", b: "101" }, ["w", "b"]],
    ["rsil", { l: "2m" }, ["l"]],
    ["rhigh", { l: "500n" }, ["l"]],
    ["cap_cmim", { w: "1u", l: "2m" }, ["w", "l"]],
    ["cap_rfcmim", { w: "1u" }, ["w"]],
    ["cap_rfcmim", { w: "76u", l: "76u", wfeed: "31u" }, ["w", "l", "wfeed"]],
    ["cap_rfcmim", { w: "7u", wfeed: "5.81u" }, ["wfeed"]],
    ["cap_rfcmim", { wfeed: "0.99u" }, ["wfeed"]],
    ["sg13_lv_nmos", { w: "11u", ng: "1" }, ["w"]],
    ["sg13_hv_svaricap", { w: "3u", l: "1u", Nx: "11" }, ["w", "l", "Nx"]],
  ] as const)(
    "reports the pinned SG13 PCell bounds for %s",
    (master, parameters, expected) => {
      const binding = reviewedExternalBindingForMaster(master)!;
      expect(
        reviewedParameterIssues(binding, parameters, "DUT").map(
          (issue) => issue.parameter,
        ),
      ).toEqual(expect.arrayContaining([...expected]));
      expect(
        reviewedParameterIssues(binding, {}, "DUT").map(
          ({ parameter }) => parameter,
        ),
      ).toEqual(master === "sg13_hv_svaricap" ? ["w"] : []);
      expect(
        reviewedParameterIssues(
          binding,
          { w: "{width}", l: "{length}" },
          "DUT",
        ),
      ).toEqual([]);
    },
  );
  it("bounds an SG13 MOS width per finger, as its subcircuit divides w by ng (#2865)", () => {
    const binding = reviewedExternalBindingForMaster("sg13_hv_nmos")!;
    const issues = (w: string, ng: string) =>
      reviewedParameterIssues(binding, { w, l: "450n", ng }, "M1");
    expect(issues("40u", "4")).toEqual([
      expect.objectContaining({
        code: "REVIEWED_PCELL_GUIDANCE",
        parameter: "w",
        message: expect.stringMatching(/total W.*PCell.*10 µm/iu),
      }),
    ]);
    expect(issues("44u", "4")).toEqual([
      expect.objectContaining({
        code: "REVIEWED_SIZE_OUT_OF_RANGE",
        parameter: "w",
        message: expect.stringMatching(/W\/ng = 11 µm.*characterized.*10 µm/iu),
      }),
    ]);
  });
  it("offers the advertised SG13 gate strengths while keeping Process and function compatibility", () => {
    expect(
      reviewedExternalModelSuggestions(
        "nand-gate",
        "sg13g2_pr",
        sg13.cellLibraries,
      ),
    ).toEqual(["sg13g2_nand2_1", "sg13g2_nand2_2"]);
    expect(
      reviewedExternalModelSuggestions(
        "nand-gate",
        "sky130_fd_pr",
        sg13.cellLibraries,
      ),
    ).toEqual(["sky130_fd_sc_hd__nand2_1"]);
    for (const master of sg13.cellLibraries[0]!.masters) {
      const binding = standardCellBindingForMaster(master)!;
      expect(
        reviewedExternalModelSuggestions(
          binding.symbolId,
          "sg13g2_pr",
          sg13.cellLibraries,
        ),
        master,
      ).toContain(master);
    }
  });
  it("offers generic poly on a resistor only with its exact two-terminal interface", () => {
    const binding = resolveReviewedExternalBinding(
      "sky130_fd_pr__res_generic_po",
      ["t1", "t2"],
    );
    expect(binding).toMatchObject({
      id: "sky130-res-generic-po",
      symbolId: "resistor",
      terminals: [
        { targetName: "t1", pinName: "1", interaction: "canvas" },
        { targetName: "t2", pinName: "2", interaction: "canvas" },
      ],
    });
    expect(reviewedExternalModelSuggestions("resistor")).toContain(
      "sky130_fd_pr__res_generic_po",
    );
    for (const terminals of [
      ["t2", "t1"],
      ["t1", "t2", "B"],
    ])
      expect(
        resolveReviewedExternalBinding(
          "sky130_fd_pr__res_generic_po",
          terminals,
        ),
      ).toBeUndefined();
  });

  it.each(["sky130_fd_pr__res_high_po", "sky130_fd_pr__res_xhigh_po"])(
    "requires positive poly dimensions and mismatch count for %s",
    (master) => {
      const binding = reviewedExternalBindingForMaster(master)!;
      expect(
        reviewedParameterIssues(
          binding,
          { w: "0", l: "-1u", mult: "0" },
          "XR",
        ).map((i) => i.parameter),
      ).toEqual(["w", "l", "mult"]);
      for (const args of [{}, { w: "{w1}", l: "{l1}", mult: "{copies}" }])
        expect(reviewedParameterIssues(binding, args, "XR")).toEqual([]);
    },
  );

  it("distinguishes native passive omission from placement presets", () => {
    for (const master of [
      "sky130_fd_pr__res_high_po",
      "sky130_fd_pr__res_xhigh_po",
      "rsil",
      "rhigh",
      "rppd",
      "cap_cmim",
      "cap_rfcmim",
    ]) {
      const binding = reviewedExternalBindingForMaster(master)!;
      expect(
        binding.parameters.filter((p) => p.required),
        master,
      ).toEqual([]);
      expect(binding.nativeSource).toBeDefined();
    }
    const rf = reviewedExternalBindingForMaster("cap_rfcmim")!;
    expect(
      reviewedParameterIssues(rf, { w: "7u", l: "75u", wfeed: "5.8u" }, "XC"),
    ).toEqual([]);
    expect(
      reviewedParameterIssues(rf, { w: "{size}", wfeed: "20u" }, "XC"),
    ).toEqual([]);
  });

  it("recognizes only exact reviewed names and exact public interfaces", () => {
    expect(
      resolveReviewedExternalBinding("sky130_fd_pr__res_high_po", [
        "R0",
        "R1",
        "B",
      ]),
    ).toMatchObject({
      id: "sky130-res-high-po",
      symbolId: "resistor",
      terminals: [
        { targetName: "R0", pinName: "1", interaction: "canvas" },
        { targetName: "R1", pinName: "2", interaction: "canvas" },
        { targetName: "B", pinName: "B", interaction: "property" },
      ],
    });
    expect(
      resolveReviewedExternalBinding("sky130_fd_pr__res_high_po", [
        "R1",
        "R0",
        "B",
      ]),
    ).toBeUndefined();
    expect(
      reviewedExternalBindingForMaster("sky130_fd_pr__nfet_g5v0d10v5"),
    ).toMatchObject({
      id: "sky130-nfet-g5v0d10v5",
      symbolId: "nmos",
      deviceClass: "mos",
    });
    expect(
      resolveReviewedExternalBinding("sky130_fd_pr__cap_var_lvt", [
        "C0",
        "C1",
        "B",
      ]),
    ).toMatchObject({
      id: "sky130-cap-var-lvt",
      symbolId: "capacitor",
    });
    expect(
      resolveReviewedExternalBinding("sky130_fd_pr__ind_05_220", [
        "A",
        "B",
        "CT",
        "SUB",
      ]),
    ).toMatchObject({
      id: "sky130-ind-05-220",
      symbolId: "center-tap-inductor",
      terminals: [
        { pinName: "1", interaction: "canvas" },
        { pinName: "2", interaction: "canvas" },
        { pinName: "3", interaction: "canvas" },
        { pinName: "SUB", interaction: "property", role: "substrate" },
      ],
    });
    // A part drawn as the plain inductor before #1832 keeps its device, with
    // the tap in Properties; no new one is offered it.
    expect(
      resolveReviewedExternalBinding(
        "sky130_fd_pr__ind_05_220",
        ["A", "B", "CT", "SUB"],
        "inductor",
      ),
    ).toMatchObject({
      id: "sky130-ind-05-220-two-pin",
      symbolId: "inductor",
      terminals: [
        { pinName: "1", interaction: "canvas" },
        { pinName: "2", interaction: "canvas" },
        { pinName: "CT", interaction: "property", role: "floating" },
        { pinName: "SUB", interaction: "property", role: "substrate" },
      ],
    });
    expect(reviewedExternalModelSuggestions("inductor")).toEqual([]);
    expect(reviewedExternalModelSuggestions("center-tap-inductor")).toEqual([
      "sky130_fd_pr__ind_03_90",
      "sky130_fd_pr__ind_05_125",
      "sky130_fd_pr__ind_05_220",
    ]);
    // Both vertical PNP sizes, the larger one for currents past the smaller
    // one's high-injection knee (#1614).
    for (const [masterName, id] of [
      ["sky130_fd_pr__pnp_05v5_W0p68L0p68", "sky130-pnp-05v5-w0p68l0p68"],
      ["sky130_fd_pr__pnp_05v5_W3p40L3p40", "sky130-pnp-05v5-w3p40l3p40"],
    ] as const)
      expect(
        resolveReviewedExternalBinding(masterName, ["C", "B", "E"]),
        masterName,
      ).toMatchObject({
        id,
        symbolId: "pnp",
        deviceClass: "bjt",
        invocationKind: "external-subcircuit",
        terminals: [
          { pinName: "C", interaction: "canvas", role: "substrate" },
          { pinName: "B", interaction: "canvas" },
          { pinName: "E", interaction: "canvas" },
        ],
      });
    expect(
      resolveReviewedExternalBinding("sky130_fd_pr__npn_05v5_W1p00L1p00", [
        "C",
        "B",
        "E",
        "S",
      ]),
    ).toMatchObject({
      id: "sky130-npn-05v5-w1p00l1p00",
      symbolId: "npn",
      deviceClass: "bjt",
    });
    expect(
      resolveReviewedExternalBinding("sky130_fd_pr__pnp_05v5_W0p68L0p68", [
        "C",
        "B",
        "E",
        "S",
      ]),
    ).toBeUndefined();
  });

  it("offers the varactor on the plain capacitor and no model on the generic Var Cap (#1298)", () => {
    // A Var Cap is any tunable capacitance — a switched MOM or MIM bank, MOS
    // capacitors, or a varactor — and its pins are P1/P2, which the
    // varactor's C0/C1 (pins 1/2) are not.
    const varactor = reviewedExternalBindingForMaster(
      "sky130_fd_pr__cap_var_lvt",
    )!;
    expect(reviewedExternalModelSuggestions("capacitor")).toContain(
      "sky130_fd_pr__cap_var_lvt",
    );
    expect(reviewedExternalBindingSupportsSymbol(varactor, "capacitor")).toBe(
      true,
    );
    expect(reviewedExternalModelSuggestions("variable-capacitor")).toEqual([]);
    expect(
      reviewedExternalBindingSupportsSymbol(varactor, "variable-capacitor"),
    ).toBe(false);
  });

  it("draws SKY130's drain-extended devices as DMOS", () => {
    expect(reviewedExternalModelSuggestions("ndmos")).toEqual([
      "sky130_fd_pr__nfet_g5v0d16v0",
      "sky130_fd_pr__nfet_20v0",
      "sky130_fd_pr__nfet_20v0_nvt",
      "sky130_fd_pr__nfet_20v0_zvt",
    ]);
    expect(reviewedExternalModelSuggestions("pdmos")).toEqual([
      "sky130_fd_pr__pfet_g5v0d16v0",
      "sky130_fd_pr__pfet_20v0",
    ]);
    // 16 V keeps binned geometry and nests its MOSFET one level down.
    expect(
      resolveReviewedExternalBinding("sky130_fd_pr__nfet_g5v0d16v0", [
        "D",
        "G",
        "S",
        "B",
      ]),
    ).toMatchObject({
      id: "sky130-nfet-g5v0d16v0",
      deviceClass: "mos",
      nativeElement: "xmain1.msky130_fd_pr__nfet_g5v0d16v0__base",
      parameters: [
        { name: "w", defaultValue: "5u", targetDefaultValue: "5" },
        { name: "l", defaultValue: "700n", targetDefaultValue: "0.7" },
        { name: "nf" },
        { name: "m" },
      ],
    });
    // 20 V fixes its channel inside the wrapper: only the count is offered.
    expect(
      reviewedExternalBindingForMaster("sky130_fd_pr__pfet_20v0"),
    ).toMatchObject({
      symbolId: "pdmos",
      nativeElement: "m1",
      parameters: [{ name: "m", defaultValue: "1" }],
    });
    // The plain MOS symbols keep only the core and 10.5 V models.
    expect(reviewedExternalModelSuggestions("nmos")).not.toContain(
      "sky130_fd_pr__nfet_g5v0d16v0",
    );
  });

  it("knows the only sizes SKY130 models its 16 V devices at (#1483)", () => {
    const nfet = reviewedExternalBindingForMaster(
      "sky130_fd_pr__nfet_g5v0d16v0",
    )!;
    const pfet = reviewedExternalBindingForMaster(
      "sky130_fd_pr__pfet_g5v0d16v0",
    )!;
    // Sizes among the bins of sky130_fd_pr__{n,p}fet_g5v0d16v0.pm3.spice,
    // including the wrapper's own when none is given.
    expect(reviewedSizeModelled(nfet, { w: "5u", l: "700n" })).toBe(true);
    expect(reviewedSizeModelled(nfet, { w: "60u", l: "0.7u" })).toBe(true);
    expect(reviewedSizeModelled(nfet, {})).toBe(true);
    expect(reviewedSizeModelled(pfet, { w: "30u", l: "2.16u" })).toBe(true);
    // ngspice 46 takes either bin edge: W 5u / L 2.25u and W 50.1u / L 660n run.
    expect(reviewedSizeModelled(nfet, { w: "5u", l: "2.25u" })).toBe(true);
    expect(reviewedSizeModelled(pfet, { w: "50.1u", l: "660n" })).toBe(true);
    // Sizes with no model, where ngspice stops; a missing W is the 5 µm default.
    expect(reviewedSizeModelled(nfet, { w: "1u", l: "150n" })).toBe(false);
    expect(reviewedSizeModelled(nfet, { w: "10u", l: "700n" })).toBe(false);
    expect(reviewedSizeModelled(nfet, { l: "150n" })).toBe(false);
    expect(reviewedSizeModelled(pfet, { w: "60u", l: "660n" })).toBe(false);
    // An expression leaves it open, unless the other size has no bin at all.
    expect(
      reviewedSizeModelled(nfet, { w: "{wd}", l: "700n" }),
    ).toBeUndefined();
    expect(reviewedSizeModelled(nfet, { w: "{wd}", l: "150n" })).toBe(false);
    // A device modelled over a range declares no sizes.
    expect(
      reviewedSizeModelled(
        reviewedExternalBindingForMaster("sky130_fd_pr__nfet_01v8")!,
        { w: "1u", l: "150n" },
      ),
    ).toBeUndefined();
  });

  it("accepts starting sizes and flags out-of-range native omission values", () => {
    for (const binding of reviewedExternalDeviceBindings) {
      const placed = Object.fromEntries(
        binding.parameters.flatMap((p) =>
          p.defaultValue === undefined ? [] : [[p.name, p.defaultValue]],
        ),
      );
      expect(
        reviewedSizeOutOfRange(binding, placed),
        binding.masterName,
      ).toEqual([]);
      const nativeOutsideBounds: Record<
        string,
        { parameter: string; bound: string; text: string }
      > = {
        sky130_fd_pr__nfet_03v3_nvt: {
          parameter: "l",
          bound: "maximum",
          text: "1u",
        },
        sg13_hv_nmos: { parameter: "l", bound: "minimum", text: "0.34u" },
        sg13_hv_pmos: { parameter: "l", bound: "minimum", text: "0.28u" },
        sg13_hv_svaricap: { parameter: "w", bound: "minimum", text: "3u" },
      };
      const omitted = nativeOutsideBounds[binding.masterName];
      expect(
        reviewedSizeOutOfRange(binding, {}),
        binding.masterName,
      ).toMatchObject(omitted ? [omitted] : []);
    }
  });

  it("gives a part the device's own W or L in place of one SKY130 does not model (#1483, #1485)", () => {
    const nfet = reviewedExternalBindingForMaster(
      "sky130_fd_pr__nfet_g5v0d16v0",
    )!;
    const pfet = reviewedExternalBindingForMaster(
      "sky130_fd_pr__pfet_g5v0d16v0",
    )!;
    const fit = (
      binding: typeof nfet,
      parameters: Record<string, string>,
      kept: readonly ("width" | "length")[] = [],
    ) => reviewedModelledSizeChanges(binding, parameters, kept);
    // A modelled size, or one an expression leaves open, stays.
    expect(fit(nfet, { w: "5u", l: "700n" })).toEqual({});
    expect(fit(nfet, { w: "{wd}", l: "700n" })).toEqual({});
    // Only the size that has no model with the other changes, to the
    // device's own: W 10 µm is no 16 V width, L 1 µm no length.
    expect(fit(nfet, { w: "10u", l: "2.2u" })).toEqual({ w: "5u" });
    expect(fit(nfet, { w: "20u", l: "1u" })).toEqual({ l: "700n" });
    // Both when neither alone will do; an expression never changes.
    expect(fit(pfet, { w: "1u", l: "150n" })).toEqual({ w: "5u", l: "660n" });
    expect(fit(nfet, { w: "{wd}", l: "150n" })).toEqual({ l: "700n" });
    // What an edit just set stays where the device has a model with it.
    expect(fit(nfet, { w: "55u", l: "2.2u" }, ["width"])).toEqual({
      l: "700n",
    });
    expect(fit(nfet, { w: "55u", l: "2.2u" }, ["length"])).toEqual({
      w: "5u",
    });
    expect(fit(nfet, { w: "10u", l: "700n" }, ["width"])).toEqual({ w: "5u" });
    // The part's own parameter names are kept.
    expect(fit(nfet, { W: "1u", L: "150n" })).toEqual({ W: "5u", L: "700n" });
  });

  it("converts reviewed geometry in both directions without aliasing counts", () => {
    expect(projectLengthToSky130Micrometres("150n")).toBe("0.15");
    expect(projectLengthToSky130Micrometres("{WIDTH}")).toBe("{(WIDTH) / 1u}");
    expect(sky130MicrometresToProjectLength("{WIDTH}")).toBe("{(WIDTH) * 1u}");
    expect(
      projectLengthToSky130Micrometres(
        sky130MicrometresToProjectLength("{WIDTH * 2}"),
      ),
    ).toBe("{WIDTH * 2}");
    expect(
      sky130MicrometresToProjectLength(
        projectLengthToSky130Micrometres("{WIDTH * 2}"),
      ),
    ).toBe("{WIDTH * 2}");
    expect(projectLengthToSky130Micrometres("5.5u")).toBe("5.5");
    expect(projectLengthToSky130Micrometres("1mil")).toBe("25.4");
    expect(sky130MicrometresToProjectLength("0.15")).toBe("150n");
    expect(sky130MicrometresToProjectLength("5.5")).toBe("5.5u");
    expect(() => sky130MicrometresToProjectLength("150n")).toThrow(
      /plain micrometre/u,
    );
    expect(
      reviewedExternalBindingForMaster(
        "sky130_fd_pr__nfet_01v8",
      )?.parameters.map((parameter) => parameter.name),
    ).toEqual(["w", "l", "nf", "m", "ad", "as", "pd", "ps", "nrd", "nrs"]);
    expect(
      reviewedExternalBindingForMaster(
        "sky130_fd_pr__nfet_01v8",
      )?.parameters.map((parameter) => [
        parameter.name,
        parameter.targetDefaultValue,
      ]),
    ).toEqual([
      ["w", "1"],
      ["l", "1"],
      ["nf", "1"],
      ["m", "1"],
      ["ad", "0"],
      ["as", "0"],
      ["pd", "0"],
      ["ps", "0"],
      ["nrd", "{0.14/w}"],
      ["nrs", "{0.14/w}"],
    ]);
    expect(
      reviewedExternalBindingForMaster(
        "sky130_fd_pr__pfet_01v8_lvt",
      )?.parameters.map((parameter) => [
        parameter.name,
        parameter.defaultValue,
        parameter.targetDefaultValue,
      ]),
    ).toEqual([
      ["w", "3u", "1"],
      ["l", "350n", "1"],
      ["nf", "1", "1"],
      ["m", "1", "1"],
      ["ad", undefined, "0"],
      ["as", undefined, "0"],
      ["pd", undefined, "0"],
      ["ps", undefined, "0"],
      ["nrd", undefined, "{0.14/w}"],
      ["nrs", undefined, "{0.14/w}"],
    ]);
  });

  it("calls SKY130's junction diodes as the subcircuits its library defines", () => {
    for (const [master, id] of [
      ["sky130_fd_pr__diode_pw2nd_05v5", "sky130-diode-pw2nd-05v5"],
      ["sky130_fd_pr__diode_pd2nw_05v5", "sky130-diode-pd2nw-05v5"],
    ] as const) {
      const binding = resolveReviewedExternalBinding(master, ["a", "c"]);
      expect(binding).toMatchObject({
        id,
        libraryId: "sky130_fd_pr",
        symbolId: "diode",
        deviceClass: "diode",
        terminals: [
          { targetName: "a", pinName: "A", interaction: "canvas" },
          { targetName: "c", pinName: "K", interaction: "canvas" },
        ],
      });
      // `.subckt <name> a c mult=1 area=1 perim=1` under scale=1.0u: plain
      // square micrometres and micrometres, passed through unconverted.
      expect(
        binding?.parameters.map((parameter) => [
          parameter.name,
          parameter.defaultValue,
          parameter.targetDefaultValue,
          parameter.targetUnit,
        ]),
      ).toEqual([
        ["area", "1", "1", undefined],
        ["perim", "1", "1", undefined],
        ["m", "1", "1", undefined],
      ]);
      expect(
        resolveReviewedExternalBinding(master, ["c", "a"]),
      ).toBeUndefined();
      // An area written in m², a unit slip, is named.
      expect(
        reviewedParameterIssues(binding!, { area: "100p", perim: "40" }, "XD1"),
      ).toEqual([
        expect.objectContaining({
          code: "REVIEWED_PARAMETER_OUT_OF_RANGE",
          parameter: "area",
        }),
      ]);
      expect(
        reviewedParameterIssues(binding!, { area: "100", perim: "40" }, "XD1"),
      ).toEqual([]);
    }
    expect(reviewedExternalModelSuggestions("diode", "sky130_fd_pr")).toEqual([
      "sky130_fd_pr__diode_pw2nd_05v5",
      "sky130_fd_pr__diode_pd2nw_05v5",
    ]);
    // Only the plain 5 V pair is reviewed; the LVT and 11 V diodes are not.
    expect(
      reviewedExternalBindingForMaster("sky130_fd_pr__diode_pw2nd_05v5_lvt"),
    ).toBeUndefined();
  });

  it("binds IHP SG13G2 devices with the interfaces of the PDK's own ngspice models", () => {
    // Wrapper ports and accepted Canvas parameters for IHP-Open-PDK
    // ihp-sg13g2/libs.tech (5e6d592e, 2026-09-01).
    const mosParameters = ["w", "l", "ng", "m", "ad", "as", "pd", "ps"];
    const pdk: Record<string, [string, string[], string[]]> = {
      sg13_lv_nmos: ["nmos", ["d", "g", "s", "b"], mosParameters],
      sg13_lv_pmos: ["pmos", ["d", "g", "s", "b"], mosParameters],
      sg13_hv_nmos: ["nmos", ["d", "g", "s", "b"], mosParameters],
      sg13_hv_pmos: ["pmos", ["d", "g", "s", "b"], mosParameters],
      npn13G2: ["npn", ["c", "b", "e", "bn"], ["le", "we", "Nx"]],
      npn13G2l: ["npn", ["c", "b", "e", "bn"], ["le", "we", "Nx"]],
      npn13G2v: ["npn", ["c", "b", "e", "bn"], ["le", "we", "Nx"]],
      pnpMPA: ["pnp", ["c", "b", "e"], ["a", "p", "m"]],
      ptap1: ["resistor", ["1", "2"], ["r", "w", "l", "m"]],
      ntap1: ["resistor", ["1", "2"], ["r", "w", "l", "m"]],
      rsil: ["resistor", ["1", "2", "bn"], ["w", "l", "m"]],
      rppd: ["resistor", ["1", "2", "bn"], ["w", "l", "b", "m"]],
      rhigh: ["resistor", ["1", "2", "bn"], ["w", "l", "b", "m"]],
      cap_cmim: ["capacitor", ["PLUS", "MINUS"], ["w", "l", "m"]],
      cap_rfcmim: [
        "capacitor",
        ["PLUS", "MINUS", "bn"],
        ["w", "l", "wfeed", "m"],
      ],
      sg13_hv_svaricap: [
        "mos-varactor",
        ["G1", "W", "G2", "bn"],
        ["w", "l", "Nx", "m"],
      ],
      diodevdd_2kv: ["diode", ["VDD", "PAD", "VSS"], ["m"]],
      diodevdd_4kv: ["diode", ["VDD", "PAD", "VSS"], ["m"]],
      diodevss_2kv: ["diode", ["VDD", "PAD", "VSS"], ["m"]],
      diodevss_4kv: ["diode", ["VDD", "PAD", "VSS"], ["m"]],
      nmoscl_2: ["diode", ["VDD", "VSS"], ["m"]],
      nmoscl_4: ["diode", ["VDD", "VSS"], ["m"]],
    };
    for (const [master, [symbolId, terminals, parameters]] of Object.entries(
      pdk,
    )) {
      const binding = resolveReviewedExternalBinding(master, terminals);
      expect(binding, master).toMatchObject({
        libraryId: "sg13g2_pr",
        symbolId,
        invocationKind: "external-subcircuit",
      });
      expect(
        binding!.parameters
          .toSorted((left, right) => left.spiceOrder - right.spiceOrder)
          .map((parameter) => parameter.name),
        master,
      ).toEqual(parameters);
      // Metres in the Project and in the PDK: nothing is converted.
      expect(
        binding!.parameters.every((parameter) => !parameter.targetUnit),
        master,
      ).toBe(true);
      // The substrate is a property terminal, never a drawn pin.
      for (const terminal of binding!.terminals.filter(
        (item) => item.targetName === "bn",
      ))
        expect(terminal).toMatchObject({
          interaction: "property",
          role: "substrate",
        });
    }
    expect(
      reviewedExternalBindingForMaster("sg13_lv_nmos")!.terminals.map(
        (terminal) => terminal.pinName,
      ),
    ).toEqual(["D", "G", "S", "B"]);
    expect(
      reviewedExternalBindingForMaster("npn13G2")!.parameters.map((item) => [
        item.name,
        item.defaultValue,
      ]),
    ).toEqual([
      ["le", "900n"],
      ["we", "70n"],
      ["Nx", "1"],
    ]);
    // Use the wrapper's documented lower bounds for placement. Var Cap
    // stays an ideal capacitor (#1298).
    const varicap = reviewedExternalBindingForMaster("sg13_hv_svaricap")!;
    expect(varicap.terminals.map((terminal) => terminal.pinName)).toEqual([
      "G1",
      "W",
      "G2",
      "B",
    ]);
    expect(
      varicap.parameters.map((item) => [item.name, item.defaultValue]),
    ).toEqual([
      ["w", "3.74u"],
      ["l", "300n"],
      ["Nx", "1"],
      ["m", "1"],
    ]);
    expect(reviewedExternalModelSuggestions("mos-varactor")).toEqual([
      "sg13_hv_svaricap",
    ]);
    expect(reviewedExternalModelSuggestions("variable-capacitor")).toEqual([]);
  });

  it("draws IHP's ESD cells as diodes from anode to cathode (#3210)", () => {
    // As the PDK's own xschem symbols: the pad diodes stand between the pad
    // and one rail, the clamps between the rails. The rail a pad diode does
    // not reach still ties its well or substrate, so it stays selectable.
    const drawn = {
      diodevdd: ["VDD:K", "PAD:A", "VSS:VSS:substrate"],
      diodevss: ["VDD:VDD:VDD", "PAD:K", "VSS:A"],
      nmoscl: ["VDD:K", "VSS:A"],
    };
    const masters = [
      ["diodevdd", "_2kv"],
      ["diodevdd", "_4kv"],
      ["diodevss", "_2kv"],
      ["diodevss", "_4kv"],
      ["nmoscl", "_2"],
      ["nmoscl", "_4"],
    ] as const;
    for (const [family, size] of masters) {
      const binding = reviewedExternalBindingForMaster(family + size)!;
      expect(
        binding.terminals.map((terminal) =>
          [
            terminal.targetName,
            terminal.pinName,
            terminal.role ?? terminal.supply,
          ]
            .filter(Boolean)
            .join(":"),
        ),
        family + size,
      ).toEqual(drawn[family]);
      // A call in another order is another circuit.
      expect(
        resolveReviewedLibraryInterface(
          family + size,
          binding.terminals.map((terminal) => terminal.targetName).toReversed(),
        ),
      ).toBeUndefined();
    }
    expect(reviewedExternalModelSuggestions("diode", "sg13g2_pr")).toEqual(
      masters.map((parts) => parts.join("")),
    );
  });

  it("suggests the models of one PDK library when asked", () => {
    expect(reviewedExternalModelSuggestions("nmos", "sg13g2_pr")).toEqual([
      "sg13_lv_nmos",
      "sg13_hv_nmos",
    ]);
    expect(
      reviewedExternalModelSuggestions("nmos", "sky130_fd_pr"),
    ).not.toContain("sg13_lv_nmos");
    expect(reviewedExternalModelSuggestions("nmos")).toEqual(
      expect.arrayContaining(["sky130_fd_pr__nfet_01v8", "sg13_lv_nmos"]),
    );
  });
});

describe("standard cells behind Library gates (#1450)", () => {
  const order = (name: string) =>
    standardCellBindingForMaster(name)?.terminals.map((terminal) =>
      [terminal.targetName, terminal.pinName, terminal.supply ?? ""].join(":"),
    );

  it("reads each library's pin order from the cell name alone", () => {
    expect(order("sky130_fd_sc_hd__nand2_1")).toEqual([
      "A:A:",
      "B:B:",
      "VGND:VSS:VSS",
      "VNB:VSS:VSS",
      "VPB:VDD:VDD",
      "VPWR:VDD:VDD",
      "Y:Y:",
    ]);
    // SKY130 names xnor3's output X although xnor2's is Y.
    expect(order("sky130_fd_sc_hd__xnor3_4")?.at(-1)).toBe("X:Y:");
    expect(order("sky130_fd_sc_hd__xnor2_1")?.at(-1)).toBe("Y:Y:");
    expect(order("sg13g2_or3_2")).toEqual([
      "X:Y:",
      "A:A:",
      "B:B:",
      "C:C:",
      "VDD:VDD:VDD",
      "VSS:VSS:VSS",
    ]);
    expect(order("CKND2D1BWP12T30P140LVT")).toEqual([
      "A1:A:",
      "A2:B:",
      "ZN:Y:",
      "VDD:VDD:VDD",
      "VSS:VSS:VSS",
    ]);
    expect(order("INVD1P25BWP12T30P140")?.slice(0, 2)).toEqual([
      "I:A:",
      "ZN:Y:",
    ]);
    expect(order("XOR3OPTND2BWP12T30P140")?.at(3)).toBe("Z:Y:");
  });

  it("stands each cell behind the gate of its function and input count", () => {
    const gate = (name: string) => standardCellBindingForMaster(name)?.symbolId;
    expect(gate("sky130_fd_sc_hd__inv_16")).toBe("inverter");
    expect(gate("sg13g2_buf_8")).toBe("buffer");
    expect(gate("CKBD4BWP12T30P140")).toBe("buffer");
    // Clock, delay, ECO and level-shifting cells are inverters and buffers.
    for (const name of [
      "sky130_fd_sc_hd__clkinv_2",
      "sky130_fd_sc_hd__clkinvlp_4",
      "sky130_fd_sc_hd__bufinv_8",
      "DCCKND4BWP12T30P140",
      "GINVMCOD1BWP12T30P140LVT",
    ])
      expect(gate(name), name).toBe("inverter");
    for (const name of [
      "sky130_fd_sc_hd__clkbuf_16",
      "sky130_fd_sc_hd__clkdlybuf4s50_1",
      "sky130_fd_sc_hd__dlygate4sd3_1",
      "sky130_fd_sc_hd__dlymetal6s2s_1",
      "sg13g2_dlygate4sd1_1",
      "DEL250D1BWP12T30P140",
      "LVLHLD2BWP12T30P140",
    ])
      expect(gate(name), name).toBe("buffer");
    expect(gate("NR4D2BWP12T30P140")).toBe("nor-gate-4");
    expect(gate("AN2XD16BWP12T30P140LVT")).toBe("and-gate");
    expect(gate("XNR4D1BWP12T30P140")).toBe("xnor-gate-4");
    // Inverted inputs, enables and complex functions have no gate, nor do
    // functions a library does not build, nor a name of the wrong shape.
    for (const name of [
      "sky130_fd_sc_hd__nand2b_1",
      "sky130_fd_sc_hd__xor4_1",
      "sky130_fd_sc_hd__nand_1",
      "sky130_fd_sc_hd__inv2_1",
      "sg13g2_a21oi_1",
      "sg13g2_xor3_1",
      "IND2D1BWP12T30P140",
      "ND1BWP12T30P140",
      "ND2D1BWP12T30P140HVT",
      "LVLHLCD1BWP12T30P140",
    ])
      expect(gate(name), name).toBeUndefined();
  });

  it("reviews a cell only behind its own gate", () => {
    // Imported or drawn as a block, a cell is an ordinary subcircuit.
    expect(
      reviewedExternalBindingForMaster("sky130_fd_sc_hd__nand2_1"),
    ).toBeUndefined();
    expect(
      reviewedExternalBindingForMaster("sky130_fd_sc_hd__nand2_1", "nor-gate"),
    ).toBeUndefined();
    const pins = ["A", "B", "VGND", "VNB", "VPB", "VPWR", "Y"];
    expect(
      resolveReviewedExternalBinding("sky130_fd_sc_hd__nand2_1", pins),
    ).toBeUndefined();
    expect(
      resolveReviewedExternalBinding(
        "sky130_fd_sc_hd__nand2_1",
        pins,
        "nand-gate",
      )?.symbolId,
    ).toBe("nand-gate");
    // Its library supplies the body whichever symbol draws it.
    expect(
      resolveReviewedLibraryInterface("sky130_fd_sc_hd__nand2_1", pins)
        ?.symbolId,
    ).toBe("nand-gate");
    expect(
      resolveReviewedLibraryInterface(
        "sky130_fd_sc_hd__nand2_1",
        pins.toReversed(),
      ),
    ).toBeUndefined();
    expect(
      reviewedExternalBindingForMaster("sky130_fd_pr__nfet_01v8", "nand-gate"),
    ).toBeDefined();
  });

  it("reviews every SKY130 transistor inside the hosted standard cells (#2498)", () => {
    // A Project that imports these cells declares each device they call; an
    // unreviewed one blocks its netlist as an unverified legacy declaration.
    const cells = readFileSync(
      new URL(
        "../../../packages/devices/src/processes/installed/cells/sky130/sky130_fd_sc_hd.spice",
        import.meta.url,
      ),
      "utf8",
    );
    const masters = new Set(cells.match(/\bsky130_fd_pr__\w*fet\w*/g));
    expect(masters).toContain("sky130_fd_pr__special_nfet_01v8");
    for (const master of masters)
      expect(
        resolveReviewedLibraryInterface(master, ["D", "G", "S", "B"]),
        master,
      ).toBeDefined();
    const special = reviewedExternalBindingForMaster(
      "sky130_fd_pr__special_nfet_01v8",
    )!;
    // The cells' own size runs; one outside the model bins is flagged.
    expect(reviewedSizeOutOfRange(special, { w: "360n", l: "150n" })).toEqual(
      [],
    );
    expect(reviewedSizeOutOfRange(special, { w: "1u", l: "500n" })).not.toEqual(
      [],
    );
  });

  it("matches names in any case and finds a netlisted cell by its id", () => {
    const cell = standardCellBindingForMaster("nd2d1bwp12t30p140lvt")!;
    expect(cell.masterName).toBe("ND2D1BWP12T30P140LVT");
    expect(standardCellBindingForMaster("SG13G2_NOR2_1")?.masterName).toBe(
      "sg13g2_nor2_1",
    );
    expect(reviewedExternalBindingById(cell.id)).toBe(cell);
    expect(reviewedExternalBindingById("sky130-nfet-01v8")?.masterName).toBe(
      "sky130_fd_pr__nfet_01v8",
    );
    expect(reviewedExternalBindingById(undefined)).toBeUndefined();
  });

  it("suggests the weakest cell of each library, within the Process", () => {
    expect(reviewedExternalModelSuggestions("nand-gate")).toEqual([
      "sky130_fd_sc_hd__nand2_1",
      "sg13g2_nand2_1",
    ]);
    expect(
      reviewedExternalModelSuggestions("inverter", "sky130_fd_pr"),
    ).toEqual(["sky130_fd_sc_hd__inv_1"]);
    expect(reviewedExternalModelSuggestions("xor-gate-3", "sg13g2_pr")).toEqual(
      [],
    );
    // TSMC 28's cells, of a retired process, are read for saved Projects but
    // never suggested; no other library builds an XOR4.
    expect(reviewedExternalModelSuggestions("xor-gate-4")).toEqual([]);
    expect(
      reviewedExternalModelSuggestions(
        "nand-gate",
        "tcbn28hpcplusbwp12t30p140",
      ),
    ).toEqual([]);
  });

  // Opt-in: ICM_STD_CELL_SPICE lists library netlists (sky130_fd_sc_hd.spice,
  // sg13g2_stdcell.spice, the tcbn28hpcplusbwp12t30p140 .spi), which are not in
  // the repository. Every cell a rule accepts must have exactly the rule's
  // pins, and every suggestion must be a cell of its library.
  it.skipIf(!process.env.ICM_STD_CELL_SPICE)(
    "agrees with every cell of the libraries' own netlists",
    () => {
      const suggestions = [
        "inverter",
        "buffer",
        ...["nand", "nor", "and", "or", "xor", "xnor"].flatMap((fn) => [
          `${fn}-gate`,
          `${fn}-gate-3`,
          `${fn}-gate-4`,
        ]),
      ].flatMap((symbolId) => reviewedExternalModelSuggestions(symbolId));
      for (const path of process.env.ICM_STD_CELL_SPICE!.split(delimiter)) {
        const cells = new Map(
          [
            ...readFileSync(path, "utf8")
              .replace(/\n\+/gu, " ")
              .matchAll(/^\.subckt\s+(\S+)\s+([^\n]*)$/gimu),
          ].map((match) => [
            match[1]!.toLowerCase(),
            match[2]!.trim().split(/\s+/u),
          ]),
        );
        const libraries = new Set<string>();
        let accepted = 0;
        for (const [name, pins] of cells) {
          const binding = standardCellBindingForMaster(name);
          if (!binding) continue;
          accepted += 1;
          libraries.add(binding.libraryId);
          expect(
            binding.terminals.map((terminal) => terminal.targetName),
            name,
          ).toEqual(pins);
        }
        expect(accepted, path).toBeGreaterThan(20);
        for (const suggestion of suggestions)
          if (
            libraries.has(standardCellBindingForMaster(suggestion)!.libraryId)
          )
            expect(cells.has(suggestion.toLowerCase()), suggestion).toBe(true);
        console.log(`${path}: ${accepted} gate cells agree`);
      }
    },
  );

  // The SKY130 HD netlist the hosted simulator mounts is vendored (#1596):
  // checked on every run, not only when a library is supplied.
  it("agrees with the vendored SKY130 HD netlist the hosted simulator runs", () => {
    const text = readFileSync(
      new URL(
        "../../../packages/devices/src/processes/installed/cells/sky130/sky130_fd_sc_hd.spice",
        import.meta.url,
      ),
      "utf8",
    );
    const cells = [
      ...text.matchAll(/^\.subckt\s+(\S+)\s+([^\n]*)\n([\s\S]*?)^\.ends/gmu),
    ].map(([, name, pins, body]) => ({
      name: name!,
      pins: pins!.trim().split(/\s+/u),
      primitives: new Set(body!.match(/sky130_fd_pr__\w+/gu)),
    }));
    expect(cells.length).toBeGreaterThan(400);
    let gates = 0;
    for (const cell of cells) {
      expect(standardCellLibraryOfName(cell.name), cell.name).toBe(
        "sky130_fd_sc_hd",
      );
      const binding = standardCellBindingForMaster(cell.name);
      if (!binding) continue;
      gates += 1;
      expect(
        binding.terminals.map((terminal) => terminal.targetName),
        cell.name,
      ).toEqual(cell.pins);
      // Only the primitives the hosted Profile qualifies.
      expect(
        [...cell.primitives].every((primitive) =>
          ["sky130_fd_pr__nfet_01v8", "sky130_fd_pr__pfet_01v8_hvt"].includes(
            primitive,
          ),
        ),
        cell.name,
      ).toBe(true);
    }
    expect(gates).toBeGreaterThan(0);
  });
});
