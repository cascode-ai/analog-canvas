import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  createEmptyDocument,
  createEmptyProject,
  type CircuitProject,
  type SchematicDocument,
} from "@icm/model";
import { deviceDescriptor } from "@icm/devices";
import { externalSubcircuitSymbolId, hierarchicalSymbolId } from "@icm/symbols";

import { parseProject, serializeProject } from "./index.js";
import {
  createEdaSourceExport,
  edaSourceJsonSchema,
  type EdaSourceDiagnosticCode,
  type EdaSourceExport,
} from "./eda-source.js";

const folder = new URL("../../../fixtures/eda-source/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, folder), "utf8");
const GOLDEN_CELL = "document-ota-5t";
const TESTBENCH = "document-ota-5t-testbench";
const COMPARATOR = "document-comparator";

/** A mutable copy of the golden Project, the SKY130 five-transistor OTA. */
function golden(): CircuitProject {
  return structuredClone(
    parseProject(read("eda-source-v2-golden.icproj.json")),
  );
}

function ready(result: EdaSourceExport) {
  if (result.status !== "ready")
    throw new Error(JSON.stringify(result.diagnostics));
  return result;
}

describe("eda-source export", () => {
  it("writes the golden Cell as the published golden file", () => {
    const result = ready(createEdaSourceExport(golden(), GOLDEN_CELL));
    expect(result.file.text).toBe(read("eda-source-v2-golden.json"));
  });

  it("publishes the JSON Schema of the format in code", () => {
    expect(`${JSON.stringify(edaSourceJsonSchema(), null, 2)}\n`).toBe(
      read("eda-source-v2.schema.json"),
    );
  });

  it("places each Unicode Cell Pin on its resolved net", () => {
    const project = cellOf(
      ["R1", "R2"].map((id) => ({
        id,
        symbolId: "resistor",
        netlist: {
          binding: { kind: "primitive", deviceClass: "resistor" },
          parameters: { value: "1k" },
        },
      })),
    );
    const terminals = project.documents[0]!.netlist!.terminals;
    Object.assign(terminals[0]!, { name: "φ1", direction: "input" });
    Object.assign(terminals[1]!, { name: "φ2", direction: "output" });
    Object.assign(terminals[2]!, { name: "φ1", direction: "input" });
    const document = project.documents[0]!;
    const alias = "z-phi1-marker";
    document.instances.push({
      id: alias,
      symbolId: "port",
      placement: { position: { x: 420, y: 100 }, rotation: 0, mirror: "none" },
    });
    document.nets.push({
      id: alias,
      terminals: [{ instanceId: alias, pinName: "P" }],
    });
    terminals.push({
      id: "terminal-phi1-marker",
      name: "φ1",
      netId: alias,
      direction: "input",
      interfaceInstanceIds: [alias],
    });

    const [circuit] = ready(createEdaSourceExport(project, "dut")).source
      .circuits;
    const [positive, negative] = circuit!.instances[0]!.nodes;
    expect(positive!.netName).not.toBe(negative!.netName);
    expect(circuit!.sourceGeometry.portOccurrences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          occurrenceId: "r10",
          direction: "input",
          netName: positive!.netName,
        }),
        expect.objectContaining({
          occurrenceId: "r11",
          direction: "output",
          netName: negative!.netName,
        }),
        expect.objectContaining({
          occurrenceId: "r20",
          direction: "input",
          netName: positive!.netName,
        }),
        expect.objectContaining({
          occurrenceId: alias,
          direction: "input",
          netName: positive!.netName,
        }),
      ]),
    );
    expect(circuit!.instances[1]!.nodes[0]!.netName).toBe(positive!.netName);
  });

  it("resolves each device, port and bulk the drawing shows", () => {
    const [circuit] = ready(createEdaSourceExport(golden(), GOLDEN_CELL)).source
      .circuits;
    expect(circuit!.cellName).toBe("ota_5t");
    const m1 = circuit!.instances.find((item) => item.id === "M1")!;
    expect(m1).toMatchObject({
      deviceClass: "mos",
      kind: "nmos",
      sourcePosition: { x: 370, y: 280 },
      sourceTransform: { rotation: 0, mirror: "none" },
      // The SKY130 wrapper takes plain micrometres: 96u wide, 1u long.
      sourceParameters: { w: "96", l: "1", nf: "12" },
      sourceLengthUnit: "um",
      sourceReviewedBinding: "sky130-nfet-01v8",
    });
    expect(
      Object.fromEntries(m1.nodes.map((node) => [node.pinName, node.netName])),
    ).toEqual({ D: "nleft", G: "vinp", S: "tail", B: "vss" });
    expect(
      circuit!.instances
        .filter((item) => item.kind === "pmos")
        .map((item) => item.id),
    ).toEqual(["M3", "M4"]);
    expect(circuit!.ports.find((port) => port.name === "vout")).toEqual({
      name: "vout",
      netName: "vout",
      sourceDirection: "output",
      direction: "output",
    });
    expect(circuit!.ports.find((port) => port.name === "vdd")).toMatchObject({
      sourceDirection: "passive",
      direction: "inout",
    });
    const geometry = circuit!.sourceGeometry;
    // No wire reaches a bulk: M1 and M2 sit on vss away from their sources.
    expect(geometry.localBulkLabels.map((item) => item.reference)).toEqual([
      "XM1",
      "XM2",
    ]);
    expect(geometry.localBulkShorts.map((item) => item.reference)).toEqual([
      "XM3",
      "XM4",
      "XM5",
      "XM6",
    ]);
    expect(
      geometry.portOccurrences.map((item) => item.occurrenceId).sort(),
    ).toEqual(["PIBIAS", "PVDD", "PVINN", "PVINP", "PVOUT", "PVSS"]);
    expect(geometry.routes).toHaveLength(24);
    // The two net labels name nets the file carries by name.
    expect(geometry.omittedDrawing).toEqual([
      expect.objectContaining({
        objectId: "net-label-dut-nleft-trunk-route",
        kind: "net-label",
      }),
      expect.objectContaining({
        objectId: "net-label-dut-tail-m1s-route",
        kind: "net-label",
      }),
    ]);
  });

  it("writes the passives and DC sources of an RLC Cell", () => {
    const project = parseProject(
      readFileSync(
        new URL(
          "../../../apps/editor/src/examples/simulation-rlc.icproj.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const copy = structuredClone(project);
    copy.documents[0]!.instances.find(
      (item) => item.id === "V1",
    )!.netlist!.parameters = { dc: "1", waveform: "dc" };
    const [circuit] = ready(createEdaSourceExport(copy, "cell-rlc-filter"))
      .source.circuits;
    const byId = new Map(circuit!.instances.map((item) => [item.id, item]));
    expect(byId.get("R1")).toMatchObject({
      deviceClass: "resistor",
      sourceParameters: { value: "200" },
    });
    expect(byId.get("L1")!.deviceClass).toBe("inductor");
    expect(byId.get("C1")!.deviceClass).toBe("capacitor");
    const v1 = byId.get("V1")!;
    expect(v1.deviceClass).toBe("voltage-source");
    expect(v1.nodes.map((node) => [node.sourcePinName, node.pinName])).toEqual([
      ["+", "P"],
      ["-", "N"],
    ]);
    for (const item of circuit!.instances)
      expect(Object.keys(item.sourcePinPositions).sort()).toEqual(
        item.nodes.map((node) => node.pinName).sort(),
      );
  });
});

describe("eda-source subcircuit calls", () => {
  /** The golden comparator: the OTA Cell, a SKY130 inverter and a DFF. */
  const comparator = () => {
    const [circuit] = ready(createEdaSourceExport(golden(), COMPARATOR)).source
      .circuits;
    const byId = new Map(circuit!.instances.map((item) => [item.id, item]));
    const net = (id: string, pin: string) =>
      byId.get(id)!.nodes.find((node) => node.pinName === pin)!.netName;
    return { circuit: circuit!, byId, net };
  };

  it("writes each standard cell as a call of its subcircuit, in that subcircuit's terminal order", () => {
    const { byId, net } = comparator();
    // The SKY130 HD library's netlist order.
    expect(byId.get("XINV")).toMatchObject({
      deviceClass: "subcircuit",
      sourceTarget: "sky130_fd_sc_hd__inv_1",
      sourceInvocationKind: "subcircuit",
      sourceSubcircuit: {
        kind: "external",
        name: "sky130_fd_sc_hd__inv_1",
        definitionId: "external-subcircuit-sky130-fd-sc-hd-inv-1",
        terminals: ["A", "VGND", "VNB", "VPB", "VPWR", "Y"],
      },
      sourceParameters: {},
      sourceReviewedBinding: null,
    });
    const xdff = byId.get("XDFF")!;
    expect(xdff.sourceSubcircuit).toEqual({
      kind: "external",
      name: "sky130_fd_sc_hd__dfxtp_1",
      definitionId: "external-subcircuit-sky130-fd-sc-hd-dfxtp-1",
      terminals: ["CLK", "D", "VGND", "VNB", "VPB", "VPWR", "Q"],
    });
    expect(xdff.nodes.map((node) => node.pinName)).toEqual(
      xdff.sourceSubcircuit!.terminals,
    );
    expect(Object.keys(xdff.sourcePinPositions).sort()).toEqual(
      [...xdff.sourceSubcircuit!.terminals].sort(),
    );
    // The OTA drives the inverter, which drives the flip-flop's D.
    expect(net("XINV", "A")).toBe(net("XOTA", "vout"));
    expect(net("XINV", "Y")).toBe(net("XDFF", "D"));
    for (const id of ["XINV", "XDFF"]) {
      expect([net(id, "VPWR"), net(id, "VPB")]).toEqual(["vdd", "vdd"]);
      expect([net(id, "VGND"), net(id, "VNB")]).toEqual(["vss", "vss"]);
    }
    expect([net("XDFF", "CLK"), net("XDFF", "Q")]).toEqual(["clk", "q"]);
  });

  it("writes a Cell call with the Cell it calls, in that Cell's own port order", () => {
    const { byId } = comparator();
    const xota = byId.get("XOTA")!;
    expect(xota).toMatchObject({
      deviceClass: "subcircuit",
      sourceTarget: "ota_5t",
      sourceSubcircuit: {
        kind: "cell",
        name: "ota_5t",
        documentId: GOLDEN_CELL,
        terminals: ["vdd", "vss", "ibias", "vinn", "vinp", "vout"],
      },
    });
    // The called Cell's own file lists the same ports in the same order.
    const [ota] = ready(createEdaSourceExport(golden(), GOLDEN_CELL)).source
      .circuits;
    expect(ota!.cellName).toBe(xota.sourceSubcircuit!.name);
    expect(ota!.sourceDocumentId).toBe(xota.sourceSubcircuit!.documentId);
    expect(ota!.ports.map((port) => port.name)).toEqual(
      xota.sourceSubcircuit!.terminals,
    );
    expect(
      Object.fromEntries(
        xota.nodes.map((node) => [node.pinName, node.netName]),
      ),
    ).toEqual({
      vdd: "vdd",
      vss: "vss",
      ibias: "ibias",
      vinn: "vinn",
      vinp: "vinp",
      vout: expect.any(String),
    });
  });

  /** A Cell of one call of a declared external subcircuit. */
  const callOf = (
    symbolId: string,
    pins: readonly string[],
    name: string,
    terminals: readonly string[],
  ) => {
    const project = cellOf([
      {
        id: "X1",
        symbolId,
        pins,
        netlist: {
          binding: { kind: "external-subcircuit", definitionId: "cell" },
          parameters: {},
        },
      },
    ]);
    project.externalSubcircuitDefinitions.push({
      id: "cell",
      name,
      terminals: terminals.map((terminal) => ({
        id: `cell-${terminal}`,
        name: terminal,
        direction: "passive",
      })),
      formalParameters: [],
      interfaceStatus: "declared",
    });
    return project;
  };

  it("writes a Library gate bound to a standard cell as its call, each supply on the gate's own pin", () => {
    const project = callOf(
      "nand-gate",
      ["A", "B", "Y"],
      "sky130_fd_sc_hd__nand2_1",
      ["A", "B", "VGND", "VNB", "VPB", "VPWR", "Y"],
    );
    const [circuit] = ready(createEdaSourceExport(project, "dut")).source
      .circuits;
    const [x1] = circuit!.instances;
    expect(x1).toMatchObject({
      deviceClass: "subcircuit",
      sourceSubcircuit: {
        kind: "external",
        name: "sky130_fd_sc_hd__nand2_1",
        terminals: ["A", "B", "VGND", "VNB", "VPB", "VPWR", "Y"],
      },
    });
    expect(x1!.nodes.map((node) => [node.pinName, node.sourcePinName])).toEqual(
      [
        ["A", "A"],
        ["B", "B"],
        ["VGND", "VSS"],
        ["VNB", "VSS"],
        ["VPB", "VDD"],
        ["VPWR", "VDD"],
        ["Y", "Y"],
      ],
    );
    expect(x1!.sourcePinPositions.VNB).toEqual(x1!.sourcePinPositions.VGND);
    expect(x1!.sourcePinPositions.VPB).toEqual(x1!.sourcePinPositions.VPWR);
  });

  it("writes a call's parameter overrides as the netlist writes them", () => {
    const project = callOf(
      externalSubcircuitSymbolId("cell"),
      ["A", "Y"],
      "buffer",
      ["A", "Y"],
    );
    project.externalSubcircuitDefinitions[0]!.formalParameters = [
      { name: "m", defaultValue: "1" },
    ];
    project.documents[0]!.instances[0]!.netlist!.parameters = { m: "2*k" };
    const [circuit] = ready(createEdaSourceExport(project, "dut")).source
      .circuits;
    expect(circuit!.instances[0]!.sourceParameters).toEqual({ m: "2*k" });
  });

  it("names a called Cell's supply that its call does not draw", () => {
    // A Ground marker alone in the OTA makes ground a port the netlist adds;
    // the comparator's call of the OTA has no pin for it.
    const project = golden();
    const ota = project.documents.find((item) => item.id === GOLDEN_CELL)!;
    addGeneratedGround(ota);
    expect(
      ready(createEdaSourceExport(project, GOLDEN_CELL)).source.circuits[0]!
        .ports,
    ).toContainEqual(
      expect.objectContaining({
        name: "GND",
        sourceDirection: "generated-supply",
      }),
    );
    const result = createEdaSourceExport(project, COMPARATOR);
    expect(result).not.toHaveProperty("file");
    if (result.status !== "blocked") throw new Error("exported");
    expect(result.diagnostics).toEqual([
      {
        code: "EDA_SOURCE_UNDRAWN_SUPPLY",
        objectIds: ["XOTA"],
        message:
          "XOTA.GND: ota_5t takes GND as a supply port its call does not draw; give ota_5t a Cell Pin for it",
      },
    ]);
  });

  it("names a call terminal the drawing does not show", () => {
    // The box drawn is another subcircuit's, with no pin for Z: nothing can
    // reach Z, so the netlist already refuses the Cell.
    const project = callOf(
      externalSubcircuitSymbolId("other"),
      ["A", "Y"],
      "buffer_en",
      ["A", "Y", "Z"],
    );
    project.externalSubcircuitDefinitions.push({
      id: "other",
      name: "buffer",
      terminals: ["A", "Y"].map((terminal) => ({
        id: `other-${terminal}`,
        name: terminal,
        direction: "passive",
      })),
      formalParameters: [],
      interfaceStatus: "declared",
    });
    const result = createEdaSourceExport(project, "dut");
    expect(result).not.toHaveProperty("file");
    if (result.status !== "blocked") throw new Error("exported");
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "EDA_SOURCE_NETLIST_ERROR",
        objectIds: ["X1"],
        message: expect.stringMatching(
          /^Required pin X1\.Z is not connected .*\(netlist MISSING_PIN_NET\)$/u,
        ),
      }),
    ]);
  });
});

/** A Cell of the given devices, each pin on a Port of its own. */
function cellOf(
  devices: readonly {
    id: string;
    symbolId: string;
    netlist?: NonNullable<
      CircuitProject["documents"][number]["instances"][number]["netlist"]
    >;
    /** The drawn pins, when the Symbol is not a device's. */
    pins?: readonly string[];
  }[],
): CircuitProject {
  const project = createEmptyProject("cell", "Cell", "dut");
  const document = project.documents[0]!;
  document.netlist!.name = "dut";
  devices.forEach(
    ({ id, symbolId, netlist = { parameters: {} }, pins }, column) => {
      document.instances.push({
        id,
        symbolId,
        reference: id,
        placement: {
          position: { x: 200 * column, y: 0 },
          rotation: 0,
          mirror: "none",
        },
        netlist,
      });
      for (const [row, pin] of (
        pins ?? deviceDescriptor(symbolId)!.pinOrder
      ).entries()) {
        const port = `${id.toLowerCase()}${row}`;
        document.instances.push({
          id: port,
          symbolId: "port",
          placement: {
            position: { x: 200 * column + 100, y: 100 * row + 100 },
            rotation: 0,
            mirror: "none",
          },
        });
        document.nets.push({
          id: port,
          terminals: [
            { instanceId: id, pinName: pin },
            { instanceId: port, pinName: "P" },
          ],
        });
        document.netlist!.terminals.push({
          id: `terminal-${port}`,
          name: port,
          netId: port,
          direction: "inout",
          interfaceInstanceIds: [port],
        });
      }
    },
  );
  return project;
}

function addGeneratedGround(document: SchematicDocument) {
  document.instances.push({
    id: "GNDX",
    symbolId: "ground",
    placement: { position: { x: 290, y: 600 }, rotation: 0, mirror: "none" },
  });
  document.nets.push({
    id: "net-gndx",
    terminals: [{ instanceId: "GNDX", pinName: "0" }],
  });
  document.connectivityEvidence.push({
    id: "gndx-claim",
    kind: "name-claim",
    name: "0",
    netId: "net-gndx",
    scope: "global",
    powerDomain: "ground",
    owner: { kind: "power-marker", objectId: "GNDX" },
  });
}

function projectWithVectorPin(): CircuitProject {
  const project = createEmptyProject("vector-pin", "Vector Pin", "dut");
  addVectorPin(project.documents[0]!);
  return project;
}

function addVectorPin(document: SchematicDocument, id = "data") {
  const members = [1, 0].map((bit) => ({
    id: `${id}-${bit}`,
    name: `DATA<${bit}>`,
    netId: `net-${id}-${bit}`,
  }));
  document.instances.push({
    id,
    symbolId: "port",
    placement: {
      position: { x: id === "data" ? 0 : 100, y: 0 },
      rotation: 0,
      mirror: "none",
    },
  });
  document.netlist!.terminals.push({
    id: `${id}-pin`,
    name: "DATA<1:0>",
    direction: "input",
    netId: members[0]!.netId,
    interfaceInstanceIds: [id],
    signal: { expression: "DATA<1:0>", members },
  });
  for (const member of members)
    document.nets.push({
      id: member.netId,
      terminals: [{ instanceId: id, pinName: "P", memberId: member.id }],
    });
}

describe("eda-source refusals", () => {
  const refusal = (project: CircuitProject, documentId: string) => {
    const result = createEdaSourceExport(project, documentId);
    // A refusal carries no file text at all.
    expect(result).not.toHaveProperty("file");
    if (result.status !== "blocked") throw new Error("exported");
    return result.diagnostics;
  };
  const named = (code: EdaSourceDiagnosticCode, objectId: string) =>
    expect.objectContaining({
      code,
      objectIds: expect.arrayContaining([objectId]),
    });

  it("names a non-DC source, and not the Cell call beside it", () => {
    expect(refusal(golden(), TESTBENCH)).toEqual([
      {
        code: "EDA_SOURCE_UNSUPPORTED_WAVEFORM",
        objectIds: ["VINP"],
        message: "VINP is a pulse source, not DC",
      },
    ]);
  });

  it("names a device class the format has no form for", () => {
    const diode = cellOf([
      {
        id: "D1",
        symbolId: "diode",
        netlist: {
          binding: { kind: "model", deviceClass: "diode", name: "DMOD" },
          parameters: {},
        },
      },
    ]);
    expect(refusal(diode, "dut")).toEqual([
      named("EDA_SOURCE_UNSUPPORTED_DEVICE", "D1"),
    ]);
  });

  it("names a library part whose body only Canvas generates", () => {
    const gate = cellOf([
      { id: "X1", symbolId: "and-gate", pins: ["A", "B", "Y"] },
    ]);
    expect(refusal(gate, "dut")).toEqual([
      {
        code: "EDA_SOURCE_UNSUPPORTED_DEVICE",
        objectIds: ["X1"],
        message: "X1 calls and_gate, whose body only Canvas generates",
      },
    ]);
  });

  it("names a device whose pins are not its class's terminals", () => {
    // A varactor drawn as a capacitor, calling a declared three-pin model.
    const project = cellOf([
      {
        id: "C1",
        symbolId: "mos-varactor",
        netlist: {
          binding: { kind: "external-subcircuit", definitionId: "varactor" },
          parameters: {},
        },
      },
    ]);
    project.externalSubcircuitDefinitions.push({
      id: "varactor",
      name: "varactor3",
      interfaceStatus: "declared",
      terminals: ["G1", "W", "G2"].map((name) => ({
        id: `varactor-${name}`,
        name,
        direction: "passive" as const,
      })),
      formalParameters: [],
    });
    expect(refusal(project, "dut")).toEqual([
      named("EDA_SOURCE_UNSUPPORTED_TERMINALS", "C1"),
    ]);
  });

  it("names each netlist error", () => {
    // A diode with no model has no netlist line to read.
    const [diagnostic] = refusal(
      cellOf([{ id: "D1", symbolId: "diode" }]),
      "dut",
    );
    expect(diagnostic).toEqual(named("EDA_SOURCE_NETLIST_ERROR", "D1"));
    expect(diagnostic!.message).toContain("MISSING_MODEL_TARGET");
  });

  it("names an unplaced device, and the wires it leaves unresolved", () => {
    const project = golden();
    project.documents
      .find((item) => item.id === GOLDEN_CELL)!
      .instances.find((item) => item.id === "M1")!.placement = null;
    expect(refusal(project, GOLDEN_CELL)).toEqual(
      expect.arrayContaining([
        named("EDA_SOURCE_UNPLACED", "M1"),
        // The wires to its pins have no end to draw to.
        named("EDA_SOURCE_UNRESOLVED_GEOMETRY", "M1"),
      ]),
    );
  });

  it.each([false, true])(
    "names an undrawn internal bulk with a bus present = %s",
    (withBus) => {
      const project = golden();
      const cell = project.documents.find((item) => item.id === GOLDEN_CELL)!;
      for (const net of cell.nets)
        net.terminals = net.terminals.filter(
          (ref) => !(ref.instanceId === "M1" && ref.pinName === "B"),
        );
      cell.nets
        .find((net) => net.id === "net-dut-nleft")!
        .terminals.push({ instanceId: "M1", pinName: "B" });
      if (withBus) addVectorPin(cell);
      const expected = [named("EDA_SOURCE_UNDRAWN_BULK", "M1")];
      if (withBus)
        expected.push(named("EDA_SOURCE_UNSUPPORTED_BUS", "data-pin"));
      expect(refusal(project, GOLDEN_CELL)).toEqual(
        expect.arrayContaining(expected),
      );
    },
  );

  it("names a bus Cell Pin with no bus wires", () => {
    const project = parseProject(serializeProject(projectWithVectorPin()));
    expect(refusal(project, "dut")).toEqual([
      {
        code: "EDA_SOURCE_UNSUPPORTED_BUS",
        objectIds: ["data-pin"],
        message: "Cell Pin DATA<1:0> is a bus",
      },
    ]);
  });

  it.each([
    "Cell",
    "external subcircuit",
    "Cell with repeated Pins",
    "Cell with generated ground",
  ] as const)("names a bus terminal on the %s call", (kind) => {
    const project = projectWithVectorPin();
    const child = project.documents[0]!;
    const members = child.netlist!.terminals[0]!.signal!.members;
    if (kind === "Cell with repeated Pins")
      addVectorPin(child, "duplicate-data");
    if (kind === "Cell with generated ground") addGeneratedGround(child);
    if (kind === "external subcircuit")
      project.externalSubcircuitDefinitions.push({
        id: "external",
        name: "external",
        interfaceStatus: "declared",
        terminals: [
          {
            id: "data-pin",
            name: "DATA<1:0>",
            direction: "input",
            signal: {
              members: members.map(({ id, name }) => ({ id, name })),
            },
          },
        ],
        formalParameters: [],
      });
    const caller = createEmptyDocument("caller", "caller");
    const binding =
      kind !== "external subcircuit"
        ? { kind: "subcircuit" as const, childDocumentId: "dut" }
        : { kind: "external-subcircuit" as const, definitionId: "external" };
    caller.instances.push({
      id: "call",
      reference: "X1",
      symbolId:
        kind !== "external subcircuit"
          ? hierarchicalSymbolId("dut")
          : externalSubcircuitSymbolId("external"),
      placement: { position: { x: 300, y: 0 }, rotation: 0, mirror: "none" },
      netlist: { binding, parameters: {} },
    });
    caller.nets.push(
      ...members.map((member) => ({
        id: member.netId,
        terminals: [
          {
            instanceId: "call",
            pinName: "DATA<1:0>",
            memberId: member.id,
          },
        ],
      })),
    );
    project.documents.push(caller);
    project.topDocumentId = caller.id;

    const expected = [
      {
        code: "EDA_SOURCE_UNSUPPORTED_BUS",
        objectIds: ["call", "data-pin"],
        message: "X1.DATA<1:0> is a bus terminal",
      },
    ];
    if (kind === "Cell with generated ground")
      expected.push({
        code: "EDA_SOURCE_UNDRAWN_SUPPLY",
        objectIds: ["call"],
        message:
          "X1.VSS: dut takes VSS as a supply port its call does not draw; give dut a Cell Pin for it",
      });
    expect(refusal(parseProject(serializeProject(project)), caller.id)).toEqual(
      expected,
    );
  });

  it("names an instance group and a bus", () => {
    const project = golden();
    const cell = project.documents.find((item) => item.id === GOLDEN_CELL)!;
    cell.instanceGroups = [
      { id: "group-m1-m2", memberIds: ["M1", "M2"], collapsed: false },
    ];
    const wire = cell.routes[0]!;
    wire.members = [
      {
        id: "bit-0",
        netId: wire.netId,
        startMemberId: "a0",
        endMemberId: "b0",
      },
      {
        id: "bit-1",
        netId: wire.netId,
        startMemberId: "a1",
        endMemberId: "b1",
      },
    ];
    expect(refusal(project, GOLDEN_CELL)).toEqual(
      expect.arrayContaining([
        named("EDA_SOURCE_UNSUPPORTED_BUS", "group-m1-m2"),
        named("EDA_SOURCE_UNSUPPORTED_BUS", wire.id),
      ]),
    );
  });

  it("names an inductor coupling", () => {
    const project = cellOf([
      {
        id: "L1",
        symbolId: "inductor",
        netlist: { parameters: { value: "1u" } },
      },
      {
        id: "L2",
        symbolId: "inductor",
        netlist: { parameters: { value: "1u" } },
      },
    ]);
    project.documents[0]!.inductorCouplings = [
      {
        id: "coupling-1",
        name: "K1",
        members: [
          { instanceId: "L1", dotPin: "1" },
          { instanceId: "L2", dotPin: "1" },
        ],
        k: "0.9",
      },
    ];
    expect(refusal(project, "dut")).toEqual(
      expect.arrayContaining([
        named("EDA_SOURCE_UNSUPPORTED_COUPLING", "coupling-1"),
      ]),
    );
  });
});

describe("eda-source markers and drawing", () => {
  it("draws Ground as the ground port and a Named Ground as its own supply net", () => {
    // R1 from Ground to a Named Ground that claims AGND, as Canvas draws one.
    const project = createEmptyProject("named-ground", "Named ground", "dut");
    const cell = project.documents[0]!;
    const at = (x: number, y: number) => ({
      position: { x, y },
      rotation: 0 as const,
      mirror: "none" as const,
    });
    cell.instances.push(
      {
        id: "R1",
        symbolId: "resistor",
        reference: "R1",
        netlist: { parameters: { value: "1k" } },
        placement: at(200, 200),
      },
      { id: "GND1", symbolId: "ground", placement: at(200, 300) },
      { id: "VSS1", symbolId: "named-ground", placement: at(200, 100) },
    );
    cell.nets.push(
      {
        id: "net-gnd",
        terminals: [
          { instanceId: "GND1", pinName: "0" },
          { instanceId: "R1", pinName: "1" },
        ],
      },
      {
        id: "net-agnd",
        terminals: [
          { instanceId: "VSS1", pinName: "P" },
          { instanceId: "R1", pinName: "2" },
        ],
      },
    );
    cell.connectivityEvidence.push(
      {
        id: "gnd-claim",
        kind: "name-claim",
        netId: "net-gnd",
        name: "0",
        scope: "global",
        powerDomain: "ground",
        owner: { kind: "power-marker", objectId: "GND1" },
      },
      {
        id: "agnd-claim",
        kind: "name-claim",
        netId: "net-agnd",
        name: "AGND",
        scope: "global",
        powerDomain: "vdd",
        owner: { kind: "power-marker", objectId: "VSS1" },
      },
    );
    const geometry = ready(createEdaSourceExport(project, "dut")).source
      .circuits[0]!.sourceGeometry;
    expect(
      [...geometry.portOccurrences, ...geometry.internalNetMarkers].map(
        (item) => [item.occurrenceId, item.netName],
      ),
    ).toEqual(
      expect.arrayContaining([
        ["GND1", expect.any(String)],
        ["VSS1", "AGND"],
      ]),
    );
  });

  it("lists drawing with no electrical meaning and still writes the file", () => {
    const project = golden();
    const cell = project.documents.find((item) => item.id === GOLDEN_CELL)!;
    // The Testbench's title text, and a current arrow on a wire.
    const title = project.documents.find((item) => item.id === TESTBENCH)!
      .drafting!.objects[0]!;
    cell.drafting = { objects: [{ ...title, id: "title-text" }] };
    const wire = cell.routes[0]!;
    cell.annotations.push({
      id: "current-arrow",
      kind: "route-marker",
      markerKind: "current",
      content: { runs: [{ kind: "text", value: "I" }] },
      anchor: {
        kind: "route",
        routeId: wire.id,
        legId: wire.legs[0]!.id,
        t: 0.5,
        normalOffset: 10,
        direction: "forward",
        orientation: "follow",
        fallbackPosition: { x: 0, y: 0 },
      },
      alignment: "middle",
      rotation: 0,
      locked: false,
    } as (typeof cell.annotations)[number]);
    const result = ready(createEdaSourceExport(project, GOLDEN_CELL));
    expect(
      result.source.circuits[0]!.sourceGeometry.omittedDrawing.map((item) => [
        item.objectId,
        item.kind,
      ]),
    ).toEqual([
      ["net-label-dut-nleft-trunk-route", "net-label"],
      ["net-label-dut-tail-m1s-route", "net-label"],
      ["current-arrow", "route-marker"],
      ["title-text", "drafting"],
    ]);
  });

  it("lists a no-connect mark and writes the pin it leaves open", () => {
    const project = cellOf([
      {
        id: "R1",
        symbolId: "resistor",
        netlist: { parameters: { value: "1k" } },
      },
    ]);
    const cell = project.documents[0]!;
    // Pin 2 leaves its Port and is marked as meant to stay open.
    cell.instances = cell.instances.filter((item) => item.id !== "r11");
    cell.nets = cell.nets.filter((net) => net.id !== "r11");
    cell.netlist!.terminals = cell.netlist!.terminals.filter(
      (item) => item.netId !== "r11",
    );
    cell.noConnects = [
      {
        id: "nc-r1-2",
        endpoint: { kind: "terminal", instanceId: "R1", pinName: "2" },
      },
    ];
    const [circuit] = ready(createEdaSourceExport(project, "dut")).source
      .circuits;
    expect(circuit!.sourceGeometry.omittedDrawing).toEqual([
      expect.objectContaining({ objectId: "nc-r1-2", kind: "no-connect" }),
    ]);
    expect(circuit!.instances[0]!.nodes.map((node) => node.pinName)).toEqual([
      "P",
      "N",
    ]);
  });
});
