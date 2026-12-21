import { describe, expect, it } from "vitest";
import {
  convertNetlist,
  MAX_CONVERSION_BYTES,
  type NetlistDialect,
} from "./conversion.js";
import { importSpiceSources } from "./importer.js";

function converted(
  text: string,
  source: NetlistDialect = "spectre",
  fragment = true,
) {
  const result = convertNetlist({
    text,
    source,
    target: source === "spectre" ? "spice" : "spectre",
    fragment,
  });
  expect(result.status, JSON.stringify(result)).toBe("converted");
  if (result.status !== "converted") throw new Error("blocked");
  return result.text;
}

describe("netlist-crawler structural conversion", () => {
  it("sweeps a source's DC value as Spectre names it, both ways", () => {
    const spectre = converted(
      "V1 a 0 DC 0\nR1 a 0 1k\n.dc V1 0 1 0.1",
      "spice",
    );
    expect(spectre).toContain("dc1 dc dev=V1 param=dc start=0 stop=1 step=0.1");
    expect(spectre).not.toContain("source=");
    expect(converted(spectre)).toContain(".dc V1 0 1 0.1");
    // The form this converter once wrote is still read.
    expect(converted("dc1 dc source=V1 start=0 stop=1 step=0.1")).toContain(
      ".dc V1 0 1 0.1",
    );
    expect(
      convertNetlist({
        text: "dc1 dc dev=R1 param=r start=1k stop=2k step=100",
        source: "spectre",
        target: "spice",
      }).status,
    ).toBe("blocked");
  });

  it("keeps a $ inside a SPICE name and drops a $ comment", () => {
    const text = converted(
      "X1 a b net$1 vss inv $ a comment\nR1 net$1 a 1k $comment\n$ whole line",
      "spice",
    );
    expect(text).toBe(
      "simulator lang=spectre\nX1 (a b net$1 vss) inv\nR1 (net$1 a) resistor r=1000\n",
    );
  });

  it("converts a call to a subcircuit with no ports, and one with one node", () => {
    // `.subckt leaf` with no ports is called as `X1 leaf` (Spectre `X1 () leaf`).
    expect(converted("X1 amp", "spice")).toContain("X1 () amp");
    expect(converted("X1 a amp", "spice")).toContain("X1 (a) amp");
  });

  it("reads the reviewed native bipolar and diode stand-ins, including arbitrary instance names", () => {
    const text = converted(
      "model PNP bjt type=pnp is=1e-16 bf=50 vaf=50\nmodel NPN bjt type=npn is=1e-16 bf=100 vaf=100\nmodel DIODE diode is=1e-14 n=1\np (c b e) PNP m=2\nn (c b e) NPN\nd (a k) DIODE",
    );
    expect(text).toContain(".model PNP pnp is=1e-16 bf=50 vaf=50");
    expect(text).toContain(".model NPN npn is=1e-16 bf=100 vaf=100");
    expect(text).toContain(".model DIODE d is=1e-14 n=1");
    expect(text).toContain("Qp c b e PNP m=2");
    expect(text).toContain("Qn c b e NPN");
    expect(text).toContain("d a k DIODE");
  });
  it("reads the reviewed native JFET stand-ins and writes a J card back", () => {
    const text = converted(
      "model NJF jfet type=n vto=-2 beta=1e-3 lambda=0.01\nmodel PJF jfet type=p vto=-2 beta=1e-3 lambda=0.01\nJ1 (d g s) NJF m=2\nhigh (d g s) PJF area=3",
    );
    expect(text).toContain(".model NJF njf vto=-2 beta=1e-3 lambda=0.01");
    expect(text).toContain(".model PJF pjf vto=-2 beta=1e-3 lambda=0.01");
    expect(text).toContain("J1 d g s NJF m=2");
    expect(text).toContain("Jhigh d g s PJF area=3");
    expect(converted("J1 d g s NJF m=2", "spice")).toContain(
      "J1 (d g s) NJF m=2",
    );
  });
  it.each([
    "model J jfet",
    "model J jfet type=npn",
    "model J jfet type=n is=1e-14",
    "model P bjt type=p",
    "model P bjt",
    "model P bjt type=pnp ikf=1",
    "model D diode bv=10",
  ])(
    "rejects native model parameters outside the reviewed stand-in mapping: %s",
    (text) => {
      expect(
        convertNetlist({
          text,
          source: "spectre",
          target: "spice",
          fragment: true,
        }).status,
      ).toBe("blocked");
    },
  );
  it.each([
    ".subckt Amp a b\nR1 a b 1k\n.ends Amp\nX1 a b amp",
    ".subckt Amp a b params: GAIN=2\nE1 a b a b {gain}\n.ends Amp",
    ".subckt Amp a b params: GAIN=2\nR1 a b {GAIN}\n.ends Amp\nX1 a b Amp gain=3",
    ".param BIAS=2\nR1 a 0 {bias*1e3}",
    ".param STEP=1n\n.tran {step} 1u",
    ".param COUPLING=0.8\nL1 a 0 1n\nL2 b 0 1n\nK1 L1 L2 {coupling}",
    ".subckt Amp a b\nR1 a b 1k\n.ends amp",
  ])(
    "blocks SPICE identifier aliases rather than changing their meaning: %s",
    (text) => {
      const result = convertNetlist({
        text,
        source: "spice",
        target: "spectre",
      });
      expect(result).toMatchObject({
        status: "blocked",
        issues: [
          expect.objectContaining({ code: "IDENTIFIER_CASE_COLLISION" }),
        ],
      });
      expect(result).not.toHaveProperty("text");
    },
  );
  it("preserves consistent case, local parameter shadowing and caller-side override expressions", () => {
    const text =
      ".param gain=2\n.subckt Amp A B params: GAIN=3\nE1 A B A B {GAIN*1e-3}\n.ends Amp\n.subckt Other A B params: gain=4\nX1 A B Amp GAIN={gain}\n.ends Other\n";
    const result = converted(text, "spice");
    expect(result).toContain("parameters GAIN=3");
    expect(result).toContain("gain=(GAIN*0.001)");
    expect(result).toContain("X1 (A B) Amp GAIN=(gain)");
  });
  it("distinguishes generated primitive names from authored subcircuit calls", () => {
    expect(
      converted(
        ".subckt Resistor A B params: R=1\nR1 A B 1k\n.ends Resistor\nX1 a b Resistor R=2",
        "spice",
      ),
    ).toContain("R1 (A B) resistor r=1000");
  });
  it.each([
    ["SINE", "SIN(0 1 1k)", "sine"],
    ["PULSE", "PULSE(0 1 0 1n 1n 1u 2u)", "pulse"],
    ["PWL", "PWL(0 0 1n 1)", "pwl"],
  ])(
    "does not interpret generated waveform type %s as a parameter",
    (name, waveform, type) => {
      expect(
        converted(`.param ${name}=1\nV1 a 0 ${waveform}\n`, "spice"),
      ).toContain(`type=${type}`);
    },
  );
  it("converts optional subcircuit port parentheses without changing order", async () => {
    for (const ports of ["(z a)", "z a"]) {
      const spice = converted(
        `simulator lang=spectre\nsubckt amp ${ports}\nparameters gain=2\nR1 (z a) resistor r=(gain*1k)\nends amp`,
      );
      expect(spice).toContain(".subckt amp z a params: gain=2\n");
      expect(spice).toContain("R1 z a {(gain*1k)}");
      const imported = await importSpiceSources(
        [{ path: "circuit.spi", bytes: new TextEncoder().encode(spice) }],
        "circuit.spi",
      );
      expect(imported.successful, JSON.stringify(imported.diagnostics)).toBe(
        true,
      );
    }
  });
  it("roundtrips hierarchy, formal defaults, node order and device parameters", () => {
    const source =
      ".subckt leaf out in params: w=2u\nM1 out in 0 0 NMOS w={w*2} l=150n\n.ends leaf\n.subckt Main z a\nX1 z a leaf w=3u\n.ends Main\n";
    const scs = converted(source, "spice");
    expect(scs).toContain("subckt leaf (out in)\nparameters w=0.000002");
    const spice = converted(scs);
    expect(spice).toContain("X1 z a leaf w=0.000003");
    expect(spice).toContain("M1 out in 0 0 NMOS w={(w*2)} l=1.5e-7");
  });
  it("converts coupled inductors both ways, as the T-coil subcircuit is written", () => {
    const tcoil = [
      ".subckt tcoil n1 n2 n3 params: l1=1n l2=1n k=1 cb=1p",
      "L1 n1 n3 {l1}",
      "L2 n3 n2 {l2}",
      "K12 L1 L2 {k}",
      "CB n1 n2 {cb}",
      ".ends tcoil",
      "",
    ].join("\n");
    const scs = converted(tcoil, "spice");
    expect(scs).toContain("L1 (n1 n3) inductor l=(l1)");
    expect(scs).toContain("K12 mutual_inductor coupling=(k) ind1=L1 ind2=L2");
    const spice = converted(scs);
    expect(spice).toContain("L1 n1 n3 {(l1)}");
    expect(spice).toContain("K12 L1 L2 {(k)}");
    // Spectre inductors need no L; SPICE spells them, and their coupling,
    // with the prefixes it requires.
    expect(
      converted(
        "W1 (a b) inductor l=1n\nW2 (c d) inductor l=2n\nM0 mutual_inductor coupling=0.5 ind1=W1 ind2=W2",
      ),
    ).toContain("LW1 a b 1n\nLW2 c d 2n\nKM0 LW1 LW2 0.5");
    for (const text of ["K1 L1 L2 L3 0.9", "K1 L1 0.9"])
      expect(
        convertNetlist({ text, source: "spice", target: "spectre" }).status,
      ).toBe("blocked");
  });
  it("keeps the digits and the suffix of a Spectre number, spelled as SPICE reads it", () => {
    const spice = converted(
      [
        "R1 (a b) resistor r=15u",
        "R2 (b c) resistor r=1.50k",
        "R3 (c d) resistor r=1M",
        "R4 (d e) resistor r=2m",
        "R5 (e f) resistor r=3K",
        "R6 (f g) resistor r=4T",
        "R7 (g h) resistor r=5G",
        "R8 (h i) resistor r=1e-12",
        "R9 (i j) resistor r=-5m",
        "R10 (j k) resistor r=7p",
        "R11 (k l) resistor r=1f",
        "R12 (l m) resistor r=6n",
        "R13 (m n) resistor r=1a",
      ].join("\n"),
    );
    for (const card of [
      "R1 a b 15u",
      "R2 b c 1.50k",
      // Spectre's M is mega, which SPICE spells Meg; its m is milli in both.
      "R3 c d 1Meg",
      "R4 d e 2m",
      "R5 e f 3k",
      "R6 f g 4T",
      "R7 g h 5G",
      "R8 h i 1e-12",
      "R9 i j -5m",
      "R10 j k 7p",
      "R11 k l 1f",
      "R12 l m 6n",
      // SPICE has no atto: that number is written out.
      "R13 m n 1e-18",
    ])
      expect(spice).toContain(card);
    // Inside an expression, and in a parameter.
    expect(converted("M1 (d g s b) NMOS w=(size*2u) l=150n m=2M")).toContain(
      "w={(size*2u)} l=150n m=2Meg",
    );
    // Back to Spectre, SPICE's Meg is mega and its M is milli.
    expect(converted("R1 a b 1Meg\nR2 b 0 1M", "spice")).toContain(
      "r=1000000\nR2 (b 0) resistor r=0.001",
    );
  });
  it.each([
    ["V1 a 0 DC 1 AC 2 90", "vsource dc=1 mag=2 phase=90"],
    ["V1 a 0 PULSE(0 1 0 1n 2n 3n 6n)", "type=pulse"],
    ["I1 a 0 SIN(0 1m 1k 0 2 45)", "damp=2 sinephase=45"],
    ["V1 a 0 PWL(0 0 1n 1)", "wave=[0 0 1e-9 1]"],
  ])("preserves independent source intent: %s", (spice, expected) => {
    const scs = converted(spice, "spice");
    expect(scs).toContain(expected);
    const output = converted(scs);
    expect(output).toMatch(new RegExp(`\\n${spice[0]}1 a 0 `));
    expect(output).not.toContain("DC 0");
  });
  it("handles continuations and comments around quoted includes", () => {
    const spice = converted(
      'include "models/a//b.scs" section=tt // local library\nM1 (d g s b) NMOS w=2u \\\n l=150n',
    );
    expect(spice).toContain('.lib "models/a//b.scs" tt');
    expect(spice).toContain("w=2u l=150n");
    expect(
      converted(
        "M1 d g s b NMOS\n* comment between continuation\n+ w=2u l=150n",
        "spice",
      ),
    ).toContain("NMOS w=0.000002 l=1.5e-7");
  });
  it("retains a SPICE-language section, including its library and control script", () => {
    const text =
      '// wrapper\nsimulator lang=spice\n.lib "sky130.lib.spice" tt\nR1 a 0 1k\n.control\nlet a = 1\nlet b = 2\nprint a b\n.endc\n.end';
    const result = converted(text);
    expect(result).toContain('.lib "sky130.lib.spice" tt');
    expect(result).toContain("let a = 1\nlet b = 2\nprint a b\n.endc\n.end");
  });
  it("uses X for declared subcircuits and reviewed PDK wrappers", () => {
    const text =
      "subckt child (a b)\nR1 (a b) resistor r=1k\nends child\nM1 (a b) child\nM2 (d g s b) sky130_fd_pr__nfet_01v8 w=1 l=0.15";
    expect(converted(text)).toContain(
      "XM1 a b child\nXM2 d g s b sky130_fd_pr__nfet_01v8 w=1 l=0.15",
    );
  });
  it.each([
    ["R1 a b 1k tc1=0.1", "spice"],
    ["R1 (a b) resistor", "spectre"],
    ["V1 (a 0) vsource type=pulse val0=0 val1=1", "spectre"],
    ["V1 (a 0) vsource type=unknown dc=1", "spectre"],
    ["V1 (a 0) vsource dc=1 weird=2", "spectre"],
    ["B1 (a 0) bsource v=1", "spectre"],
    ["U1 (a 0) unknown_master", "spectre"],
    ["M1 (d g s b) N w=1u W=2u", "spectre"],
    ["R1 (a b) resistor r=sin(time)", "spectre"],
    [".control\nprint v(a)\n.endc", "spice"],
    [".tran 1n 1u uic", "spice"],
    ["simulator lang=veriloga", "spectre"],
    ["subckt a (a b)\nends b", "spectre"],
    ["R1 (a b resistor r=1k", "spectre"],
    ["r (a b) resistor r=1k\nR (b 0) resistor r=2k", "spectre"],
    ["foo (a b) resistor r=1k\nRfoo (b 0) resistor r=2k", "spectre"],
  ] as const)(
    "blocks unsupported or ambiguous input without partial output: %s",
    (text, source) => {
      const result = convertNetlist({
        text,
        source,
        target: source === "spice" ? "spectre" : "spice",
      });
      expect(result.status).toBe("blocked");
      expect(result).not.toHaveProperty("text");
      expect(result.issues[0]?.line).toBeGreaterThan(0);
    },
  );
  it("reads Spectre's escapes in names, so the SPICE it becomes names the net Vin+", () => {
    const spice = converted(
      [
        "global vdd!",
        "subckt amp (Vin\\+ Vin\\- D\\<3\\> D\\[4\\] a\\.b x\\/y p\\:q vdd!)",
        "R\\+1 (Vin\\+ D\\<3\\>) resistor r=1k",
        "R2 (Vin\\- vdd!) resistor r=2k",
        "ends amp",
        "X1 (a b c d e f g vdd!) amp",
      ].join("\n"),
    );
    expect(spice).toContain(".global vdd!");
    expect(spice).toContain(".subckt amp Vin+ Vin- D<3> D[4] a.b x/y p:q vdd!");
    expect(spice).toContain("R+1 Vin+ D<3> 1k");
    expect(spice).toContain("R2 Vin- vdd! 2k");
    expect(spice).not.toContain("\\");
  });
  it("leaves quoted text as written", () => {
    const spice = converted(
      [String.raw`include "C:\models\a\+b.scs"`, "R1 (a b) resistor r=1k"].join(
        "\n",
      ),
    );
    expect(spice).toContain(String.raw`.include "C:\models\a\+b.scs"`);
    expect(spice).toContain("R1 a b 1k");
  });
  it("preserves SPICE model/library dialects and the editor's sine offset", () => {
    const model =
      '.lib "models.lib" tt\n.model N nmos level=1\nM1 d g 0 0 N w=2u l=150n';
    const scs = converted(model, "spice");
    expect(scs).toContain(
      'simulator lang=spice\n.lib "models.lib" tt\nsimulator lang=spectre',
    );
    expect(converted(scs)).toContain(".model N nmos level=1");
    // Spectre's own BSIM4, as the editor writes a MOS stand-in, is SPICE's
    // level 54, and its instances are MOS.
    const bsim4 = converted(
      [
        "model NMOS bsim4 type=n",
        "model PMOS bsim4 type=p vth0=-0.4",
        "M1 (d g 0 0) NMOS w=2u l=150n nf=2",
      ].join("\n"),
    );
    expect(bsim4).toContain(".model NMOS nmos level=54");
    expect(bsim4).toContain(".model PMOS pmos level=54 vth0=-0.4");
    expect(bsim4).toContain("M1 d g 0 0 NMOS w=2u l=150n nf=2");
    expect(
      convertNetlist({
        text: "model N bsim3v3 type=n",
        source: "spectre",
        target: "spice",
      }),
    ).toMatchObject({ status: "blocked" });
    expect(
      converted(
        "V1 (a 0) vsource type=sine dc=0.5 ampl=0.1 freq=1k damp=2 sinephase=45",
      ),
    ).toContain("DC 0.5 SIN(0.5 0.1 1k 0 2 45)");
  });
  it("keeps an unconverted native MOS model as an external model of its type for the editor's import", () => {
    const text = [
      "model nch bsim3v3 type=n vth0=0.4",
      "model pch.1 psp103 type=p lmin=30n",
      "model pch.2 psp103 type=p lmin=1u",
      "M1 (d g 0 0) nch w=2u l=150n",
      "p1 (d g vdd vdd) pch w=4u l=150n",
    ].join("\n");
    const result = convertNetlist({
      text,
      source: "spectre",
      target: "spice",
      fragment: true,
      externalNativeModels: true,
    });
    expect(result.status, JSON.stringify(result)).toBe("converted");
    if (result.status !== "converted") return;
    expect(result.text).not.toMatch(/\.model/u);
    expect(result.text).toContain("M1 d g 0 0 nch w=2u l=150n");
    expect(result.text).toContain("Mp1 d g vdd vdd pch w=4u l=150n");
    expect(result.externalModels).toEqual([
      { name: "nch", type: "nmos", native: "bsim3v3", line: 1 },
      { name: "pch.1", type: "pmos", native: "psp103", line: 2 },
      { name: "pch", type: "pmos", native: "psp103", line: 2 },
      { name: "pch.2", type: "pmos", native: "psp103", line: 3 },
    ]);
    // Without its type a model is not guessed, and the public conversion
    // still refuses what it does not translate.
    expect(
      convertNetlist({
        text: "model nch bsim3v3 vth0=0.4",
        source: "spectre",
        target: "spice",
        externalNativeModels: true,
      }),
    ).toMatchObject({ status: "blocked" });
    expect(
      convertNetlist({ text, source: "spectre", target: "spice" }),
    ).toMatchObject({ status: "blocked" });
    // Calling a binned card by its group's name is the editor's reading
    // alone: the public conversion still asks how to call it.
    expect(
      convertNetlist({
        text: "model nch.1 bsim4 type=n\np1 (d g 0 0) nch w=1u l=1u",
        source: "spectre",
        target: "spice",
      }),
    ).toMatchObject({
      status: "blocked",
      issues: [{ code: "TARGET_KIND_REQUIRED" }],
    });
  });
  it.each([
    ["R1 (Out 0) resistor r=1k\nR2 (out 0) resistor r=2k", "spectre"],
    [".subckt cell Out in\nR1 out in 1k\n.ends cell", "spice"],
    ["global VDD\nR1 (vdd 0) resistor r=1k", "spectre"],
  ] as const)(
    "refuses node case aliases before changing dialect: %j",
    (text, source) => {
      expect(
        convertNetlist({
          text,
          source,
          target: source === "spice" ? "spectre" : "spice",
        }),
      ).toMatchObject({
        status: "blocked",
        issues: [{ code: "NODE_CASE_COLLISION" }],
      });
    },
  );
  it("handles the first-line title only for an explicitly complete SPICE deck", () => {
    const result = convertNetlist({
      text: "A deck title\nR1 a 0 1k\n.end",
      source: "spice",
      target: "spectre",
      fragment: false,
    });
    expect(result).toMatchObject({
      status: "converted",
      text: expect.stringContaining("R1 (a 0) resistor r=1000"),
    });
    expect(
      convertNetlist({ text: ".subckt", source: "spice", target: "spectre" })
        .status,
    ).toBe("blocked");
  });
  it("adds a deck terminator only when requested and bounds input size", () => {
    expect(converted("R1 (a 0) resistor r=1k")).not.toContain(".end");
    expect(converted("R1 (a 0) resistor r=1k", "spectre", false)).toContain(
      ".end\n",
    );
    expect(
      convertNetlist({
        text: "*".repeat(MAX_CONVERSION_BYTES + 1),
        source: "spice",
        target: "spectre",
      }).status,
    ).toBe("blocked");
  });
  it("leaves a Spectre source's SPICE sections out of its limits only when asked (#1933)", () => {
    const resistors = Array.from(
      { length: 40_000 },
      (_, index) => `R${index} a${index} 0 1k`,
    );
    const text = [
      "subckt top (a)",
      "X1 (a) lib",
      "ends top",
      "simulator lang=spice",
      ".subckt lib a",
      ...resistors,
      ".ends lib",
      "simulator lang=spectre",
    ].join("\n");
    const convert = (uncountedSpiceSections: boolean) =>
      convertNetlist({
        text,
        source: "spectre",
        target: "spice",
        uncountedSpiceSections,
      });
    const bounded = convert(false);
    expect(bounded.status).toBe("blocked");
    expect(bounded.status === "blocked" && bounded.issues[0]!.code).toBe(
      "RESOURCE_LIMIT",
    );
    const passed = convert(true);
    expect(passed.status).toBe("converted");
    expect(passed.status === "converted" && passed.text).toContain(
      "\nR39999 a39999 0 1k\n",
    );
  });

  it("calls an external subcircuit no model declares, whatever its name's letter", () => {
    const convert = (externalSubcircuitCalls: string[]) =>
      convertNetlist({
        text: "subckt top (a b)\nM13 (a b a a) pch_mac l=30n w=1u\nends top\n",
        source: "spectre",
        target: "spice",
        externalSubcircuitNames: ["pch_mac"],
        externalSubcircuitCalls,
      });
    const called = convert(["pch_mac"]);
    expect(called.status === "converted" && called.text).toContain(
      "\nXM13 a b a a pch_mac l=30n w=1u\n",
    );
    // Not named a call, M stays a MOS card, as before.
    const card = convert([]);
    expect(card.status === "converted" && card.text).toContain(
      "\nM13 a b a a pch_mac l=30n w=1u\n",
    );
  });

  it("reads a whole design, past the endpoint's limits, for a local import", () => {
    // 40,000 Spectre resistors: past 10,000 statements and 512 KiB.
    const text = Array.from(
      { length: 40000 },
      (_, k) => `R${k} (a${k} 0) resistor r=1k`,
    ).join("\n");
    const convert = (unbounded: boolean) =>
      convertNetlist({ text, source: "spectre", target: "spice", unbounded });
    expect(convert(false).status).toBe("blocked");
    const whole = convert(true);
    expect(whole.status).toBe("converted");
    expect(whole.status === "converted" && whole.text).toContain(
      "\nR39999 a39999 0 1k",
    );
  });
});
