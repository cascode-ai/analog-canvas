import {
  createEmptyDocument,
  createEmptyProject,
  deriveStableId,
} from "@icm/model";
import type { CircuitProject } from "@icm/model";
import {
  compareCircuitIR,
  compileSpiceSources,
  importSpiceSources,
} from "@icm/spice";
import { describe, expect, it } from "vitest";

import type { DesignNetlistIR } from "./ir.js";
import { analyzeDesignNetlist } from "./extract.js";
import { createDesignNetlistExport } from "./export.js";
import { printSpectreNetlist, printSpiceNetlist } from "./printers.js";

function claimNet(
  document: CircuitProject["documents"][number],
  netId: string,
  name: string,
  scope: "local" | "global" = "local",
): void {
  const labelId = deriveStableId(
    "fixture-net-label",
    document.id,
    netId,
    name,
    scope,
  );
  document.annotations.push({
    id: labelId,
    kind: "net-label",
    binding: { kind: "net-name", netId },
    netId,
    anchor: { kind: "free", position: { x: 0, y: 0 } },
    alignment: "start",
    rotation: 0,
    locked: false,
  });
  document.connectivityEvidence.push({
    id: deriveStableId("fixture-net-name", document.id, netId),
    kind: "name-claim",
    netId,
    name,
    owner: { kind: "net-label", annotationId: labelId },
    scope,
  });
}

function structuralProject(): CircuitProject {
  const project = createEmptyProject("roundtrip-project", "Roundtrip", "top");
  const top = project.documents[0]!;
  top.name = "top";
  top.netlist = {
    name: "top",
    formalParameters: [],
    terminals: [
      {
        id: "top-terminal-vin",
        name: "VIN",
        netId: "top-net-vin",
        direction: "input",
        interfaceInstanceIds: ["top-port-vin"],
      },
      {
        id: "top-terminal-vout",
        name: "VOUT",
        netId: "top-net-vout",
        direction: "output",
        interfaceInstanceIds: ["top-port-vout"],
      },
    ],
  };
  top.instances.push(
    { id: "top-port-vin", symbolId: "port", placement: null },
    { id: "top-port-vout", symbolId: "port", placement: null },
    {
      id: "I1",
      symbolId: "current-source",
      placement: null,
      reference: "I1",
      netlist: {
        binding: { kind: "primitive", deviceClass: "current-source" },
        parameters: { dc: "10u" },
      },
    },
    {
      id: "X1",
      symbolId: "leaf-symbol",
      placement: null,
      reference: "X1",
      netlist: {
        binding: { kind: "subcircuit", childDocumentId: "leaf" },
        parameters: { scale: "2" },
      },
    },
    {
      id: "X2",
      symbolId: "external-symbol",
      placement: null,
      reference: "X2",
      netlist: {
        binding: {
          kind: "external-subcircuit",
          definitionId: "external-master",
        },
        parameters: { l: "1u", nf: "4" },
      },
    },
  );
  top.nets.push(
    {
      id: "top-net-vin",

      terminals: [
        { instanceId: "top-port-vin", pinName: "P" },
        { instanceId: "X1", pinName: "A" },
        { instanceId: "X2", pinName: "P2" },
      ],
    },
    {
      id: "top-net-vout",

      terminals: [
        { instanceId: "top-port-vout", pinName: "P" },
        { instanceId: "X1", pinName: "B" },
        { instanceId: "X2", pinName: "P1" },
      ],
    },
    {
      id: "top-net-vdd",

      terminals: [{ instanceId: "I1", pinName: "+" }],
    },
    {
      id: "top-net-ground",

      terminals: [{ instanceId: "I1", pinName: "-" }],
    },
  );
  claimNet(top, "top-net-vin", "VIN");
  claimNet(top, "top-net-vout", "VOUT");
  claimNet(top, "top-net-vdd", "VDD", "global");
  claimNet(top, "top-net-ground", "0", "global");

  const leaf = createEmptyDocument("leaf", "leaf");
  leaf.netlist = {
    name: "leaf",
    formalParameters: [{ name: "scale", defaultValue: "1" }],
    terminals: [
      {
        id: "leaf-terminal-a",
        name: "A",
        netId: "leaf-net-a",
        direction: "input",
        interfaceInstanceIds: ["leaf-port-a"],
      },
      {
        id: "leaf-terminal-b",
        name: "B",
        netId: "leaf-net-b",
        direction: "output",
        interfaceInstanceIds: ["leaf-port-b"],
      },
    ],
  };
  leaf.instances.push(
    { id: "leaf-port-a", symbolId: "port", placement: null },
    { id: "leaf-port-b", symbolId: "port", placement: null },
    {
      id: "C1",
      symbolId: "capacitor",
      placement: null,
      reference: "C1",
      netlist: {
        binding: { kind: "primitive", deviceClass: "capacitor" },
        parameters: { value: "2p" },
      },
    },
    {
      id: "R1",
      symbolId: "resistor",
      placement: null,
      reference: "R1",
      netlist: {
        binding: { kind: "primitive", deviceClass: "resistor" },
        parameters: { value: "1k" },
      },
    },
  );
  leaf.nets.push(
    {
      id: "leaf-net-a",

      terminals: [
        { instanceId: "leaf-port-a", pinName: "P" },
        { instanceId: "C1", pinName: "1" },
        { instanceId: "R1", pinName: "1" },
      ],
    },
    {
      id: "leaf-net-b",

      terminals: [
        { instanceId: "leaf-port-b", pinName: "P" },
        { instanceId: "C1", pinName: "2" },
      ],
    },
  );
  claimNet(leaf, "leaf-net-a", "A");
  claimNet(leaf, "leaf-net-b", "B");
  leaf.noConnects.push({
    id: "leaf-r1-open",
    endpoint: { kind: "terminal", instanceId: "R1", pinName: "2" },
  });
  project.documents.push(leaf);
  project.externalSubcircuitDefinitions.push({
    id: "external-master",
    name: "EXT_MASTER",
    terminals: [
      { id: "external-p1", name: "P1", direction: "passive" },
      { id: "external-p2", name: "P2", direction: "passive" },
    ],
    formalParameters: [],
    interfaceStatus: "declared",
  });
  return project;
}

function normalizedSemantics(ir: DesignNetlistIR) {
  const topCellName = ir.cells.find((cell) => cell.id === ir.topCellId)?.name;
  return {
    topCellName,
    globals: ir.globals,
    externalMasters: (ir.externalMasters ?? []).map((master) => ({
      name: master.name,
      terminals: master.terminals.map((terminal) => ({
        name: terminal.name,
        direction: terminal.direction,
      })),
      formalParameters: master.formalParameters,
    })),
    cells: ir.cells.map((cell) => ({
      name: cell.name,
      ports: cell.ports.map((port) => ({
        name: port.name,
        netName: port.netName,
      })),
      nets: cell.nets
        .map((net) => ({ name: net.name, scope: net.scope }))
        .toSorted((left, right) => left.name.localeCompare(right.name)),
      formalParameters: cell.formalParameters ?? [],
      instances: cell.instances.map((instance) => ({
        reference: instance.reference,
        deviceClass: instance.deviceClass,
        target: instance.target,
        nodes: instance.nodes,
        parameters: instance.parameters,
      })),
    })),
  };
}

describe("structural SPICE round trip", () => {
  it("re-exports an imported reviewed SKY130 X call with omitted count defaults", async () => {
    const source = [
      "SKY130 reviewed round trip",
      ".subckt amp D G S B",
      "XMBIASN D G S B sky130_fd_pr__nfet_01v8 l=0.15 w=1",
      ".ends amp",
      ".end",
      "",
    ].join("\n");
    const imported = await importSpiceSources(
      [
        {
          path: "sky130-roundtrip.spi",
          bytes: new TextEncoder().encode(source),
        },
      ],
      "sky130-roundtrip.spi",
    );

    expect(imported.successful).toBe(true);
    const project = imported.project!;
    const instance = project.documents
      .flatMap((document) => document.instances)
      .find((candidate) => candidate.reference === "XMBIASN")!;
    expect(instance).toMatchObject({
      reference: "XMBIASN",
      symbolId: "nmos",
      netlist: {
        binding: { kind: "external-subcircuit" },
        parameters: { l: "150n", w: "1u" },
      },
    });
    expect(project.externalSubcircuitDefinitions[0]!.formalParameters).toEqual([
      { name: "w", defaultValue: "1" },
      { name: "l", defaultValue: "1" },
      { name: "nf", defaultValue: "1" },
      { name: "m", defaultValue: "1" },
      ...["ad", "as", "pd", "ps"].map((name) => ({ name, defaultValue: "0" })),
      { name: "nrd", defaultValue: "{0.14/w}" },
      { name: "nrs", defaultValue: "{0.14/w}" },
    ]);

    const analysis = analyzeDesignNetlist(project, { format: "spice" });
    expect(analysis.diagnostics).toEqual([]);
    expect(analysis.ir).not.toBeNull();
    const printed = printSpiceNetlist(analysis.ir!);
    expect(printed).toContain(
      "XMBIASN D G S B sky130_fd_pr__nfet_01v8 l=0.15 w=1",
    );
    expect(printed).not.toContain("XXMBIASN");
    expect(printed).not.toMatch(/\b(?:nrd|nrs)=/u);
    expect(printed).not.toMatch(/\bnf=/u);
    expect(printed).not.toMatch(/\bm=/u);

    const reparsed = await importSpiceSources(
      [
        {
          path: "sky130-reexport.spi",
          bytes: new TextEncoder().encode(printed),
        },
      ],
      "sky130-reexport.spi",
    );
    expect(reparsed.successful).toBe(true);
    const reanalysis = analyzeDesignNetlist(reparsed.project!, {
      format: "spice",
    });
    expect(reanalysis.diagnostics).toEqual([]);
    expect(reanalysis.ir).not.toBeNull();
    expect(normalizedSemantics(reanalysis.ir!)).toEqual(
      normalizedSemantics(analysis.ir!),
    );
  });

  it("imports an IHP SG13G2 xschem netlist as its reviewed devices and writes it back the same", async () => {
    // Device lines as IHP-Open-PDK's xschem symbols write them.
    const lines = [
      "XM1 vout vin vss vss sg13_lv_nmos w=2u l=0.13u ng=1 m=1",
      "XM2 vout vin vdd vdd sg13_lv_pmos w=4u l=0.13u ng=2 m=1",
      "XQ1 vdd vin vout vss npn13G2 le=900e-9 we=70.0n Nx=4",
      "XQ2 vss vss vout pnpMPA a=1.4e-12 p=5.4e-06 m=1",
      "XR1 vout vss vss rsil w=0.5e-6 l=5e-6 m=1",
      "XC1 vout vss cap_cmim w=7.0e-6 l=7.0e-6 m=1",
      "XV1 vin vss vout vss sg13_hv_svaricap w=9.74u l=0.8u Nx=3",
    ];
    const source = [
      "IHP SG13G2 round trip",
      ".subckt amp vin vout vdd vss",
      ...lines,
      ".ends amp",
      ".end",
      "",
    ].join("\n");
    const imported = await importSpiceSources(
      [{ path: "sg13g2.spi", bytes: new TextEncoder().encode(source) }],
      "sg13g2.spi",
    );
    expect(imported.successful, JSON.stringify(imported.diagnostics)).toBe(
      true,
    );
    const project = imported.project!;
    const instance = (reference: string) =>
      project.documents
        .flatMap((document) => document.instances)
        .find((candidate) => candidate.reference === reference)!;
    for (const [reference, symbolId] of [
      ["XM1", "nmos"],
      ["XM2", "pmos"],
      ["XQ1", "npn"],
      ["XQ2", "pnp"],
      ["XR1", "resistor"],
      ["XC1", "capacitor"],
      ["XV1", "mos-varactor"],
    ] as const)
      expect(instance(reference), reference).toMatchObject({
        symbolId,
        netlist: { binding: { kind: "external-subcircuit" } },
      });
    // Geometry stays in the metres it was written in.
    expect(instance("XM1").netlist?.parameters).toMatchObject({
      w: "2u",
      l: "0.13u",
    });

    const analysis = analyzeDesignNetlist(project, { format: "spice" });
    expect(analysis.diagnostics).toEqual([]);
    const printed = printSpiceNetlist(analysis.ir!);
    for (const line of lines) expect(printed).toContain(line);
  });

  it("re-imports its own M-card export of a SKY130 MOS as the X call the SKY130 profile runs (#1249)", async () => {
    // As the Gallery entry's netlist reads: no .model card for either part.
    const source = [
      "SKY130 M-card round trip",
      ".subckt amp D G S B VDD",
      "M1 D G S B sky130_fd_pr__nfet_01v8 l=150n m=1 nf=1 w=1u",
      "M2 D G VDD VDD sky130_fd_pr__pfet_01v8 l=150n m=1 nf=1 w=2u",
      ".ends amp",
      ".end",
      "",
    ].join("\n");
    const imported = await importSpiceSources(
      [{ path: "m-card.spi", bytes: new TextEncoder().encode(source) }],
      "m-card.spi",
    );
    expect(imported.successful, JSON.stringify(imported.diagnostics)).toBe(
      true,
    );
    const analysis = analyzeDesignNetlist(imported.project!, {
      format: "spice",
    });
    expect(analysis.diagnostics).toEqual([]);
    const printed = printSpiceNetlist(analysis.ir!);
    // The SKY130 library defines both names as subcircuits: the M cards come
    // back as the reviewed X calls, in micrometres.
    expect(printed).toContain(
      "XM1 D G S B sky130_fd_pr__nfet_01v8 l=0.15 w=1 nf=1 m=1",
    );
    expect(printed).toContain(
      "XM2 D G VDD VDD sky130_fd_pr__pfet_01v8 l=0.15 w=2 nf=1 m=1",
    );
    expect(printed).not.toMatch(/^M\S* /mu);

    const reparsed = await importSpiceSources(
      [
        {
          path: "m-card-reexport.spi",
          bytes: new TextEncoder().encode(printed),
        },
      ],
      "m-card-reexport.spi",
    );
    expect(reparsed.successful).toBe(true);
    const reanalysis = analyzeDesignNetlist(reparsed.project!, {
      format: "spice",
    });
    expect(normalizedSemantics(reanalysis.ir!)).toEqual(
      normalizedSemantics(analysis.ir!),
    );
    // What `verify` with expectedNetlist does: against the M-card file it
    // came from, the topology is equal; the only differences are the two
    // devices' binding style, a card there and a call here.
    const compile = (text: string) =>
      compileSpiceSources(
        [{ path: "comparison.cir", bytes: new TextEncoder().encode(text) }],
        "comparison.cir",
      );
    const [actual, expected] = await Promise.all([
      compile(printed),
      compile(source),
    ]);
    const comparison = compareCircuitIR(actual.ir!, expected.ir!, "amp");
    expect(comparison.topology).toBe("equal");
    expect(
      comparison.differences.map(({ kind, object }) => [kind, object]),
    ).toEqual([
      ["binding", "m1"],
      ["binding", "m2"],
    ]);
    expect(
      compareCircuitIR(actual.ir!, expected.ir!, "amp", undefined, {
        bindings: false,
      }).status,
    ).toBe("equal");
  });

  it("keeps Cadence bang spelling separate from global electrical identity", async () => {
    const imported = await importSpiceSources(
      [
        {
          path: "cadence.spi",
          bytes: new TextEncoder().encode(
            "Cadence bang\nV1 vdd! 0 DC 1.8\n.end\n",
          ),
        },
      ],
      "cadence.spi",
      {},
      { namingProfile: "cadence-bang" },
    );
    expect(imported.successful).toBe(true);

    const native = analyzeDesignNetlist(imported.project!, {
      format: "spice",
      namingProfile: "native",
    });
    const cadence = analyzeDesignNetlist(imported.project!, {
      format: "spice",
      namingProfile: "cadence-bang",
    });

    expect(native.ir?.globals).toEqual(["0", "vdd"]);
    expect(cadence.ir?.globals).toEqual(["0", "vdd!"]);
    expect(printSpiceNetlist(native.ir!)).toContain(".global vdd");
    expect(printSpiceNetlist(cadence.ir!)).toContain(".global vdd!");
    expect(imported.project!.documents[0]!.connectivityEvidence).toContainEqual(
      expect.objectContaining({
        kind: "net-name-hint",
        sourceName: "vdd!",
      }),
    );

    imported.project!.documents[0]!.sourceStatus = "connectivity-modified";
    expect(
      analyzeDesignNetlist(imported.project!, {
        format: "spice",
        namingProfile: "cadence-bang",
      }).ir,
    ).toEqual(cadence.ir);
  });

  it("writes a subcircuit that met ground as global 0 so again only where asked as read", async () => {
    const text = [
      "* tow-thomas",
      ".subckt opamp inp inn out",
      "E1 out 0 inp inn 1e5",
      ".ends opamp",
      "X1 0 n1 bp opamp",
      "R1 n1 bp 10k",
      ".end",
      "",
    ].join("\n");
    const imported = await importSpiceSources(
      [{ path: "tt.sp", bytes: new TextEncoder().encode(text) }],
      "tt.sp",
    );
    expect(imported.successful, JSON.stringify(imported.diagnostics)).toBe(
      true,
    );
    const print = (groundPin: "pin" | "as-read") => {
      const result = createDesignNetlistExport(imported.project!, {
        format: "spice",
        groundPin,
        rootAsTopLevel: true,
      });
      if (result.status !== "ready")
        throw new Error(JSON.stringify(result.diagnostics));
      return result.file.text;
    };
    // A netlist handed out states the subcircuit's ground as its pin.
    expect(print("pin")).toContain(".subckt opamp VSS inp inn out\n");
    expect(print("pin")).toMatch(/^X1 0 0 n1 bp opamp$/mu);
    // An interchange file writes it as the file did.
    const asRead = print("as-read");
    expect(asRead).toContain(".subckt opamp inp inn out\nE1 out 0 inp inn 1e5");
    expect(asRead).toMatch(/^X1 0 n1 bp opamp$/mu);
  });

  it("keeps capacitor plate pin order independent of schematic orientation", () => {
    const project = structuralProject();
    const capacitor = project.documents
      .find((document) => document.id === "leaf")
      ?.instances.find((instance) => instance.id === "C1");
    if (!capacitor) throw Error("Missing C1");
    capacitor.placement = {
      position: { x: 120, y: 80 },
      rotation: 90,
      mirror: "none",
    };

    const analysis = analyzeDesignNetlist(project);
    expect(analysis.diagnostics).toEqual([
      expect.objectContaining({ code: "GENERATED_NO_CONNECT_NODE" }),
    ]);
    const exported = analysis.ir?.cells
      .find((cell) => cell.name === "leaf")
      ?.instances.find((instance) => instance.reference === "C1");
    expect(exported?.nodes).toEqual([
      { pinName: "1", netName: "A" },
      { pinName: "2", netName: "B" },
    ]);
    expect(printSpiceNetlist(analysis.ir!)).toContain("C1 A B 2p");
    expect(printSpectreNetlist(analysis.ir!)).toContain(
      "C1 (A B) capacitor c=2p",
    );
    expect(exported?.nodes).toHaveLength(2);
  });

  it("preserves a real Project's hierarchy, interfaces, globals, opens, and parameters", async () => {
    const beforeAnalysis = analyzeDesignNetlist(structuralProject());
    expect(beforeAnalysis.ir).not.toBeNull();
    expect(beforeAnalysis.diagnostics).toEqual([
      expect.objectContaining({ code: "GENERATED_NO_CONNECT_NODE" }),
    ]);
    const before = beforeAnalysis.ir!;
    const text = printSpiceNetlist(before);
    expect(text).toContain(".subckt leaf A B params: scale=1");
    expect(text).toContain("R1 A NC0001 1k");

    const imported = await importSpiceSources(
      [
        {
          path: "roundtrip.spi",
          bytes: new TextEncoder().encode(text),
        },
      ],
      "roundtrip.spi",
    );

    expect(imported.successful).toBe(true);
    expect(imported.project).not.toBeNull();
    const after = analyzeDesignNetlist(imported.project!);
    expect(after.diagnostics).toEqual([]);
    expect(after.ir).not.toBeNull();
    expect(normalizedSemantics(after.ir!)).toEqual(normalizedSemantics(before));
  });
});

/** A file imported and exported again, by the public import and export. */
async function reexported(
  body: string,
  format: "spice" | "spectre" = "spice",
  files: Record<string, string> = {},
) {
  const imported = await importSpiceSources(
    Object.entries({ "deck.sp": `* deck\n${body}\n`, ...files }).map(
      ([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }),
    ),
    "deck.sp",
  );
  expect(imported.successful, JSON.stringify(imported.diagnostics)).toBe(true);
  const project = imported.project!;
  const result = createDesignNetlistExport(project, {
    format,
    callsWithoutBodies: true,
  });
  return {
    project,
    diagnostics: result.diagnostics,
    text: result.status === "ready" ? result.file.text : null,
  };
}

const cellOf = (body: string) => `.subckt top a b c vss\n${body}\n.ends top`;

describe("an imported netlist exported again", () => {
  it("keeps a $ inside a name and drops a $ comment", async () => {
    const { text, project } = await reexported(
      cellOf(
        [
          "X1 a b net$1 vss inv",
          "M$1 net$1 b c vss nch w=1u l=1u $ a comment",
          "R1 net$1 a 1k $comment without a space",
          "R2 net$1 b 2k,$ after a comma",
          "$ a whole line",
        ].join("\n"),
      ),
    );
    expect(text).toBeNull();
    // Only the reference M$1 is outside the names an export writes.
    expect(
      project.documents[0]!.instances.flatMap((item) => item.reference ?? []),
    ).toEqual(["X1", "M$1", "R1", "R2"]);
    const { text: nets } = await reexported(
      cellOf("X1 a b net$1 vss inv\nR1 net$1 a 1k $comment"),
    );
    expect(nets).toContain("X1 a b net$1 vss inv\n");
    expect(nets).toContain("R1 net$1 a 1k\n");
    // The netlist the export wrote reads back as itself.
    expect((await reexported(nets!)).text).toBe(nets);
  });

  it("keeps what a controlled source's card gives beside its gain", async () => {
    const cards = cellOf(
      [
        "V1 a b 0",
        "G1 a b c vss 1m m=4",
        "E1 a c b vss 10",
        "F1 a b V1 2 m=3",
        "H1 a c V1 50",
      ].join("\n"),
    );
    const { text } = await reexported(cards);
    expect(text).toContain("G1 a b c vss 1m m=4\n");
    expect(text).toContain("F1 a b V1 2 m=3\n");
    expect(text).toContain("E1 a c b vss 10\n");
    // Spectre's current-output sources take the same multiplier by the same name.
    const { text: spectre } = await reexported(cards, "spectre");
    expect(spectre).toContain("G1 (a b c vss) vccs gm=1m m=4\n");
    expect(spectre).toContain("F1 (a b) cccs gain=2 probe=V1 m=3\n");
  });

  it("refuses a controlled source's parameter Spectre has no reviewed form for", async () => {
    const cards = cellOf("E1 a b c vss 10 max=1.8\nR1 a c 1k");
    expect((await reexported(cards)).text).toContain(
      "E1 a b c vss 10 max=1.8\n",
    );
    const { text, diagnostics } = await reexported(cards, "spectre");
    expect(text).toBeNull();
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "UNTRANSLATABLE_CONTROLLED_SOURCE_PARAMETER",
        severity: "error",
        parameter: "max",
      }),
    );
  });

  it("keeps a sine source's DC value apart from its offset in Spectre", async () => {
    const { text } = await reexported(
      cellOf(
        "V1 a b DC 1 AC 1 SIN(0 1 1k)\nV2 a c DC 0.9 SIN(900m 1 1k)\nV3 c vss SIN(0.5 1 1k)",
      ),
      "spectre",
    );
    expect(text).toContain(
      "V1 (a b) vsource type=sine dc=1 sinedc=0 ampl=1 freq=1k",
    );
    // One value where the two agree, or where the card gives no DC value.
    expect(text).toContain("V2 (a c) vsource type=sine dc=900m ampl=1");
    expect(text).toContain("V3 (c vss) vsource type=sine dc=0.5 ampl=1");
  });

  it("reads an R, C or L value given by name as the part's value", async () => {
    const { text } = await reexported(
      cellOf(
        "R1 a b R=1k tc1=1m\nC1 a b c = 1p\nL1 a b L=1n\nR2 a b resistance={rv}\nR3 a c rmod L=1u W=2u",
      ),
    );
    expect(text).toContain("R1 a b 1k tc1=1m\n");
    expect(text).toContain("C1 a b 1p\n");
    expect(text).toContain("L1 a b 1n\n");
    expect(text).toContain("R2 a b {rv}\n");
    // A length and width beside a model stay what they are.
    expect(text).toContain("R3 a c rmod l=1u w=2u\n");
  });

  it.each([
    ["0 EXP(0 1 1n 1n 5n 1n)", "DC 0 EXP(0 1 1n 1n 5n 1n)"],
    ["0 PULSE(0 1.8 0 1n 1n)", "DC 0 PULSE(0 1.8 0 1n 1n)"],
    ["vcm AC 1", "DC vcm AC 1"],
    // A card with no DC value gains none: ngspice's is then the waveform's
    // value at time zero.
    ["PULSE(1 1.8 0 1n 1n)", "PULSE(1 1.8 0 1n 1n)"],
    ["PULSE(0 vdd 0 1n 1n 5n 10n) AC 1", "PULSE(0 vdd 0 1n 1n 5n 10n) AC 1"],
    ["EXP(0 1 1n 1n 5n 1n)", "EXP(0 1 1n 1n 5n 1n)"],
  ])("exports the source tail %s", async (tail, written) => {
    const { text } = await reexported(cellOf(`V1 a b ${tail}\nR1 a b 1k`));
    expect(text).toContain(`V1 a b ${written}\n`);
  });

  it.each([
    "E1 a b POLY(1) c vss 0 10",
    "E1 a b POLY (1) c vss 0 10",
    "E1 a b LAPLACE {V(c)} {1/(1+s)}",
    "E1 a b VCVS c vss 10",
    "G1 a b VCCS c vss 1m",
    "V1 a b 0\nF1 a b POLY(1) V1 0 2",
    "V1 a b 0\nH1 a b CCVS V1 50",
  ])(
    "refuses a controlled source that is not the linear form: %s",
    async (cards) => {
      const imported = await importSpiceSources(
        [
          {
            path: "deck.sp",
            bytes: new TextEncoder().encode(`* deck\n${cellOf(cards)}\n`),
          },
        ],
        "deck.sp",
      );
      expect(imported.project).toBeNull();
      expect(imported.diagnostics).toContainEqual(
        expect.objectContaining({
          severity: "error",
          message: expect.stringMatching(/not a linear controlled source/u),
        }),
      );
    },
  );

  it("keeps a linear source whose control node starts with a form's name", async () => {
    const { text } = await reexported(
      cellOf(
        "R1 poly_sense vss 1k\nR2 value vss 1k\nE1 a b poly_sense vss 10\nG1 a c value vss 1m",
      ),
    );
    expect(text).toContain("E1 a b poly_sense vss 10\n");
    expect(text).toContain("G1 a c value vss 1m\n");
  });

  it("reads .inc as .include", async () => {
    const { text } = await reexported(
      ".inc 'inv.sp'\nX1 a b inv\nR1 a b 1k",
      "spice",
      { "inv.sp": ".subckt inv i o\nR1 i o 5k\n.ends\n" },
    );
    expect(text).toContain(".subckt inv i o\nR1 i o 5k\n.ends inv");
  });

  it("gives each Cell the file-level parameters it reads, where no top Cell holds them", async () => {
    const file = [
      ".param wn='4*lmin' lmin=0.15u unused=1",
      ".subckt inv a y vss",
      "M1 y a vss vss nch W=wn L=lmin",
      ".ends inv",
      ".subckt buf a y vss rl={2*rl0}",
      "X1 a y vss inv",
      "R1 y vss {rl}",
      ".ends buf",
      ".param rl0=1k",
      ".model nch nmos level=1",
    ].join("\n");
    const { text } = await reexported(file);
    // In reading order, each name before what reads it.
    expect(text).toContain(
      ".subckt inv a y vss params: lmin=0.15u wn='4*lmin'\n",
    );
    expect(text).toContain(".subckt buf a y vss params: rl0=1k rl={2*rl0}\n");
    expect(text).not.toContain("unused");
    expect((await reexported(file, "spectre")).text).toContain(
      "subckt inv (a y vss)\nparameters lmin=0.15u wn=4*lmin\n",
    );
    expect((await reexported(text!)).text).toContain(
      ".subckt inv a y vss params: lmin=0.15u wn='4*lmin'\n",
    );
  });

  it("says which file-level parameter a Cell or a model card cannot take", async () => {
    const imported = await importSpiceSources(
      [
        {
          path: "deck.sp",
          bytes: new TextEncoder().encode(
            [
              "* deck",
              ".param lmin=0.15u wn={4*lmin} vt0=0.5",
              // Its own lmin would change what wn is.
              ".subckt inv a y vss lmin=0.3u",
              "M1 y a vss vss nch W={wn} L={lmin}",
              ".ends inv",
              ".model nch nmos level=1 vto={vt0}",
              "",
            ].join("\n"),
          ),
        },
      ],
      "deck.sp",
    );
    expect(imported.successful).toBe(true);
    expect(imported.project!.documents[0]!.netlist!.formalParameters).toEqual([
      { name: "lmin", defaultValue: "0.3u" },
    ]);
    expect(
      imported.diagnostics.flatMap((item) =>
        item.code === "SPICE_IMPORT_FILE_PARAMETER_LOST"
          ? [`${item.severity} ${item.message}`]
          : [],
      ),
    ).toEqual([
      expect.stringMatching(/^warning .*\bwn\b.*\binv\b.*\blmin\b/u),
      expect.stringMatching(/^warning .*\bvt0\b.*\bnch\b/u),
    ]);
  });
});
