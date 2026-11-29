import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createEmptyProject, type CircuitProject } from "@icm/model";
import { deviceDescriptor } from "@icm/devices";

import { parseProject } from "./index.js";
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

/** A mutable copy of the golden Project, the SKY130 five-transistor OTA. */
function golden(): CircuitProject {
  return structuredClone(
    parseProject(read("eda-source-v1-golden.icproj.json")),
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
    expect(result.file.text).toBe(read("eda-source-v1-golden.json"));
  });

  it("publishes the JSON Schema of the format in code", () => {
    expect(`${JSON.stringify(edaSourceJsonSchema(), null, 2)}\n`).toBe(
      read("eda-source-v1.schema.json"),
    );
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

/** A Cell of the given devices, each pin on a Port of its own. */
function cellOf(
  devices: readonly {
    id: string;
    symbolId: string;
    netlist?: NonNullable<
      CircuitProject["documents"][number]["instances"][number]["netlist"]
    >;
  }[],
): CircuitProject {
  const project = createEmptyProject("cell", "Cell", "dut");
  const document = project.documents[0]!;
  document.netlist!.name = "dut";
  devices.forEach(({ id, symbolId, netlist = { parameters: {} } }, column) => {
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
    for (const [row, pin] of deviceDescriptor(symbolId)!.pinOrder.entries()) {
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
  });
  return project;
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

  it("names a Cell call and a non-DC source", () => {
    const diagnostics = refusal(golden(), TESTBENCH);
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        named("EDA_SOURCE_UNSUPPORTED_DEVICE", "XDUT"),
        named("EDA_SOURCE_UNSUPPORTED_WAVEFORM", "VINP"),
      ]),
    );
    expect(
      diagnostics.find((item) => item.code === "EDA_SOURCE_UNSUPPORTED_DEVICE")!
        .message,
    ).toContain("XDUT is a call of ota_5t");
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

  it("names an unplaced device", () => {
    const project = golden();
    project.documents
      .find((item) => item.id === GOLDEN_CELL)!
      .instances.find((item) => item.id === "M1")!.placement = null;
    expect(refusal(project, GOLDEN_CELL)).toEqual(
      expect.arrayContaining([named("EDA_SOURCE_UNPLACED", "M1")]),
    );
  });

  it("names a bulk left undrawn on a net that is neither its source nor a port", () => {
    const project = golden();
    const cell = project.documents.find((item) => item.id === GOLDEN_CELL)!;
    for (const net of cell.nets)
      net.terminals = net.terminals.filter(
        (ref) => !(ref.instanceId === "M1" && ref.pinName === "B"),
      );
    cell.nets
      .find((net) => net.id === "net-dut-nleft")!
      .terminals.push({ instanceId: "M1", pinName: "B" });
    expect(refusal(project, GOLDEN_CELL)).toEqual(
      expect.arrayContaining([named("EDA_SOURCE_UNDRAWN_BULK", "M1")]),
    );
  });

  it("names an instance group and a bus", () => {
    const project = golden();
    const cell = project.documents.find((item) => item.id === GOLDEN_CELL)!;
    cell.instanceGroups = [
      { id: "group-m1-m2", memberIds: ["M1", "M2"], collapsed: false },
    ];
    expect(refusal(project, GOLDEN_CELL)).toEqual(
      expect.arrayContaining([
        named("EDA_SOURCE_UNSUPPORTED_BUS", "group-m1-m2"),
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
