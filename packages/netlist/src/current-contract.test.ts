import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  reviewedExternalBindingById,
  type ReviewedExternalBindingId,
} from "@icm/devices";
import {
  createEmptyDocument,
  createEmptyProject,
  deriveStableId,
  type CircuitProject,
  type RichTextDocument,
} from "@icm/model";
import { externalSubcircuitSymbolId } from "@icm/symbols";

import {
  analyzeDesignNetlist as analyzeCurrentDesignNetlist,
  createDesignNetlistExport,
  designExtractsNetlist,
  printSpiceNetlist,
  printSpiceWithLocations,
  type DesignNetlistAnalysisOptions,
} from "./index.js";

function analyzeDesignNetlist(
  project: CircuitProject,
  options?: DesignNetlistAnalysisOptions,
) {
  return analyzeCurrentDesignNetlist(project, options);
}

function claimNet(
  document: CircuitProject["documents"][number],
  netId: string,
  name: string,
  scope: "local" | "global" = "local",
  powerDomain?: "vdd" | "ground",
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
    kind: powerDomain ? "power-label" : "net-label",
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
    ...(powerDomain ? { powerDomain } : {}),
  });
}

function resistorProject(parameters: Record<string, string>) {
  const project = createEmptyProject("project", "Project");
  const document = project.documents[0]!;
  document.instances.push({
    id: "R1",
    symbolId: "resistor",
    placement: null,
    reference: "R1",
    netlist: {
      binding: { kind: "primitive", deviceClass: "resistor" },
      parameters,
    },
  });
  document.nets.push(
    {
      id: "net-in",

      terminals: [{ instanceId: "R1", pinName: "1" }],
    },
    {
      id: "net-out",

      terminals: [{ instanceId: "R1", pinName: "2" }],
    },
  );
  claimNet(document, "net-in", "VIN");
  claimNet(document, "net-out", "VOUT");
  return project;
}

describe("current formal cell interface", () => {
  it.each(["spice", "spectre"] as const)(
    "allocates collision-free %s references for unnamed legacy devices without editing the drawing",
    (format) => {
      const project = resistorProject({ value: "1k" });
      const document = project.documents[0]!;
      document.instances.push({
        ...structuredClone(document.instances[0]!),
        id: "unnamed-device",
      });
      delete document.instances[1]!.reference;
      for (const net of document.nets)
        net.terminals.push({
          ...net.terminals[0]!,
          instanceId: "unnamed-device",
        });
      const before = structuredClone(project);
      const result = analyzeDesignNetlist(project, { format });
      expect(
        result.diagnostics.filter((item) => item.severity === "error"),
      ).toEqual([]);
      expect(
        result.ir?.cells[0]?.instances.map((instance) => instance.reference),
      ).toEqual(["R1", "R2"]);
      expect(project).toEqual(before);
    },
  );

  it("uses the same derived Cell identifier in hierarchy definitions and calls", () => {
    const project = createEmptyProject("project", "Project", "top");
    const top = project.documents[0]!;
    top.name = "top level";
    top.netlist!.name = "top level";
    const child = createEmptyDocument("child", "cascode current mirror");
    project.documents.push(child);
    top.instances.push({
      id: "X1",
      symbolId: "cascode-current-mirror-symbol",
      reference: "X1",
      placement: null,
      netlist: {
        binding: { kind: "subcircuit", childDocumentId: child.id },
        parameters: {},
      },
    });

    const before = structuredClone(project);

    const result = analyzeDesignNetlist(project);

    expect(
      result.diagnostics.filter((item) => item.severity === "error"),
    ).toEqual([]);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "CELL_NAME_NORMALIZED",
        severity: "warning",
        message: "Cell name top level exports as top_level",
      }),
    );
    expect(result.ir?.cells.map((cell) => cell.name)).toEqual([
      "cascode_current_mirror",
      "top_level",
    ]);
    expect(
      result.ir?.cells.find((cell) => cell.id === "top")?.instances[0],
    ).toMatchObject({ target: "cascode_current_mirror" });
    expect(printSpiceNetlist(result.ir!)).toContain(
      "X1 cascode_current_mirror",
    );
    expect(printSpiceNetlist(result.ir!)).toContain(
      ".subckt cascode_current_mirror",
    );
    expect(project).toEqual(before);
  });

  it("blocks ambiguous Cell identifiers after portable normalization", () => {
    const project = createEmptyProject("project", "Project", "top");
    const top = project.documents[0]!;
    top.name = "gain stage";
    top.netlist!.name = "gain stage";
    const child = createEmptyDocument("child", "gain-stage");
    child.netlist!.name = "gain-stage";
    project.documents.push(child);
    top.instances.push({
      id: "X1",
      symbolId: "gain-stage-symbol",
      reference: "X1",
      placement: null,
      netlist: {
        binding: { kind: "subcircuit", childDocumentId: child.id },
        parameters: {},
      },
    });

    const result = analyzeDesignNetlist(project);

    expect(result.ir).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "DUPLICATE_CELL_NAME",
        message:
          "Cell names gain-stage and gain stage both export as gain_stage under case folding",
      }),
    );
  });

  it("names an unlabeled internal Net from a connected reference and pin", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push(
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
      {
        id: "R2",
        symbolId: "resistor",
        placement: null,
        reference: "R2",
        netlist: {
          binding: { kind: "primitive", deviceClass: "resistor" },
          parameters: { value: "2k" },
        },
      },
    );
    document.nets.push(
      {
        id: "net-in",
        terminals: [{ instanceId: "R1", pinName: "1" }],
      },
      {
        id: "net-mid",
        terminals: [
          { instanceId: "R1", pinName: "2" },
          { instanceId: "R2", pinName: "1" },
        ],
      },
      {
        id: "net-ground",
        terminals: [{ instanceId: "R2", pinName: "2" }],
      },
    );
    claimNet(document, "net-in", "IN");
    claimNet(document, "net-ground", "0", "global", "ground");

    const result = analyzeDesignNetlist(project);

    expect(
      result.diagnostics.filter((item) => item.severity === "error"),
    ).toEqual([]);
    expect(printSpiceNetlist(result.ir!)).toContain("R1 IN net0 1k");
    expect(printSpiceNetlist(result.ir!)).toContain("R2 net0 0 2k");
  });

  it("allocates stable ordinal names without inferring device-pin meaning", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    const mos = (reference: string) => ({
      id: reference,
      symbolId: "nmos",
      placement: null,
      reference,
      netlist: {
        binding: {
          kind: "model" as const,
          deviceClass: "mos" as const,
          name: "NMOS",
        },
        parameters: { w: "1u", l: "150n" },
      },
    });
    document.instances.push(mos("M2"), mos("M7"), mos("M8"), mos("M9"));
    document.nets.push({
      id: "body",
      terminals: ["M2", "M7", "M8", "M9"].map((instanceId) => ({
        instanceId,
        pinName: "B",
      })),
    });
    claimNet(document, "body", "BODY");
    document.nets.push(
      {
        id: "net-tail",
        terminals: [
          { instanceId: "M2", pinName: "S" },
          { instanceId: "M9", pinName: "D" },
        ],
      },
      {
        id: "net-mirror",
        terminals: [
          { instanceId: "M2", pinName: "D" },
          { instanceId: "M7", pinName: "D" },
          { instanceId: "M7", pinName: "G" },
          { instanceId: "M8", pinName: "G" },
        ],
      },
    );
    for (const [instanceId, pinNames] of [
      ["M2", ["G"]],
      ["M7", ["S"]],
      ["M8", ["D", "S"]],
      ["M9", ["G", "S"]],
    ] as const) {
      for (const pinName of pinNames) {
        document.noConnects.push({
          id: `nc-${instanceId}-${pinName}`,
          endpoint: { kind: "terminal", instanceId, pinName },
        });
      }
    }

    const result = analyzeDesignNetlist(project);

    expect(
      result.diagnostics.filter((item) => item.severity === "error"),
    ).toEqual([]);
    const spice = printSpiceNetlist(result.ir!);
    expect(spice).toContain("M2 net0 NC0001 net1 BODY");
    expect(spice).toContain("M7 net0 net0 NC0002 BODY");
    expect(spice).toContain("M9 net1 NC0005 NC0006 BODY");
    expect(spice).not.toMatch(/M[79]_[DG]/u);
  });

  it("skips ordinal names already reserved by an authored Net", () => {
    const project = resistorProject({ value: "10k" });
    const document = project.documents[0]!;
    document.annotations = [];
    document.connectivityEvidence = [];
    claimNet(document, "net-in", "NET0");

    const result = analyzeDesignNetlist(project);

    expect(
      result.diagnostics.filter((item) => item.severity === "error"),
    ).toEqual([]);
    expect(printSpiceNetlist(result.ir!)).toContain("R1 NET0 net1 10k");
  });

  it("maps formal Cell Pin Instances to the ordered exported interface", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.netlist = {
      name: "inverter",
      formalParameters: [],
      terminals: [
        {
          id: "cell-terminal-in",
          name: "VIN",
          netId: "net-in",
          direction: "input",
          interfaceInstanceIds: ["P1"],
        },
        {
          id: "cell-terminal-out",
          name: "VOUT",
          netId: "net-out",
          direction: "output",
          interfaceInstanceIds: ["P2"],
        },
      ],
    };
    document.instances.push(
      { id: "P1", symbolId: "port", placement: null },
      { id: "P2", symbolId: "port", placement: null },
    );
    document.nets.push(
      {
        id: "net-in",

        terminals: [{ instanceId: "P1", pinName: "P" }],
      },
      {
        id: "net-out",

        terminals: [{ instanceId: "P2", pinName: "P" }],
      },
    );

    const result = analyzeDesignNetlist(project);
    expect(result.diagnostics).toEqual([]);
    expect(result.ir?.cells[0]?.ports).toEqual([
      { id: "net-in", name: "VIN", netName: "VIN" },
      { id: "net-out", name: "VOUT", netName: "VOUT" },
    ]);
    expect(result.ir?.cells[0]?.nets.map((net) => net.name)).toEqual([
      "VIN",
      "VOUT",
    ]);
  });

  it.each(["spice", "spectre"] as const)(
    "preserves authored multi-domain interfaces and caller order in %s",
    (format) => {
      const project = createEmptyProject("project", "Project");
      const top = project.documents[0]!;
      const child = createEmptyDocument("child", "child");
      project.documents.push(child);
      top.instances.push({
        id: "X1",
        symbolId: "child-symbol",
        reference: "X1",
        placement: null,
        netlist: {
          binding: { kind: "subcircuit", childDocumentId: child.id },
          parameters: {},
        },
      });
      const names = ["IN", "AVDD", "DVDD", "VDD"];
      child.netlist = { name: "child", terminals: [], formalParameters: [] };
      for (const name of names) {
        child.instances.push({ id: name, symbolId: "port", placement: null });
        child.nets.push({
          id: name,
          terminals: [{ instanceId: name, pinName: "P" }],
        });
        child.netlist.terminals.push({
          id: `terminal-${name}`,
          name,
          netId: name,
          direction: "inout",
          interfaceInstanceIds: [name],
        });
        top.nets.push({
          id: name,
          terminals: [{ instanceId: "X1", pinName: name }],
        });
        claimNet(top, name, `TB_${name}`);
      }
      for (const [id, domain] of [
        ["M1", "AVDD"],
        ["M2", "DVDD"],
      ] as const) {
        child.instances.push({
          id,
          reference: id,
          symbolId: "pmos",
          placement: null,
          mosBulkBinding: { netId: domain, origin: "instance-override" },
          netlist: {
            binding: { kind: "model", deviceClass: "mos", name: "PMOS" },
            parameters: { w: "1u", l: "150n" },
          },
        });
        child.nets
          .find((net) => net.id === domain)!
          .terminals.push(
            ...["D", "S", "B"].map((pinName) => ({ instanceId: id, pinName })),
          );
        child.nets
          .find((net) => net.id === "IN")!
          .terminals.push({ instanceId: id, pinName: "G" });
      }
      const before = structuredClone(project);
      const result = analyzeDesignNetlist(project, { format });
      // The NMOS stand-in card is information, as a run's missing card is.
      expect(
        result.diagnostics.filter(
          (item) =>
            !["GENERIC_MODEL_UNDEFINED", "GENERIC_MOS_MODEL"].includes(
              item.code,
            ),
        ),
      ).toEqual([]);
      const cell = result.ir!.cells.find((item) => item.id === child.id)!;
      expect(cell.ports.map((port) => port.name)).toEqual(names);
      expect(
        cell.instances.map((instance) => instance.nodes[3]?.netName),
      ).toEqual(["AVDD", "DVDD"]);
      const caller = result.ir!.cells.find((item) => item.id === top.id)!;
      expect(caller.ports).toEqual([]);
      expect(caller.instances[0]!.nodes).toEqual(
        names.map((name) => ({ pinName: name, netName: `TB_${name}` })),
      );
      expect(result.ir!.globals).toEqual([]);
      expect(
        result
          .ir!.cells.flatMap((item) => item.nets)
          .some((net) => net.name === "VSS"),
      ).toBe(false);
      expect(project).toEqual(before);
    },
  );

  it("groups same-name independent Pins only in the exported interface", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.netlist = {
      name: "same_name_ports",
      formalParameters: [],
      terminals: [
        {
          id: "terminal-vin-a",
          name: "VIN",
          netId: "net-vin-a",
          direction: "input",
          interfaceInstanceIds: ["P1"],
        },
        {
          id: "terminal-vin-b",
          name: "vin",
          netId: "net-vin-b",
          direction: "input",
          interfaceInstanceIds: ["P2"],
        },
      ],
    };
    document.instances.push(
      { id: "P1", symbolId: "port", placement: null },
      { id: "P2", symbolId: "port-filled", placement: null },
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
    document.nets.push(
      {
        id: "net-vin-a",
        terminals: [
          { instanceId: "P1", pinName: "P" },
          { instanceId: "R1", pinName: "1" },
        ],
      },
      {
        id: "net-vin-b",
        terminals: [
          { instanceId: "P2", pinName: "P" },
          { instanceId: "R1", pinName: "2" },
        ],
      },
    );
    const before = structuredClone(project);

    const result = analyzeDesignNetlist(project);

    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "NET_NAME_SPELLING_NORMALIZED",
        severity: "warning",
        message: "local Net spellings [VIN, vin] export as VIN",
      }),
    ]);
    expect(result.ir?.cells[0]?.ports).toEqual([
      {
        id: "net-vin-a",
        name: "VIN",
        netName: "VIN",
      },
    ]);
    expect(result.ir?.cells[0]?.instances[0]?.nodes).toEqual([
      { pinName: "1", netName: "VIN" },
      { pinName: "2", netName: "VIN" },
    ]);
    expect(result.ir?.cells[0]?.nets).toEqual([
      { id: "net-vin-a", name: "VIN", scope: "local" },
    ]);
    expect(printSpiceNetlist(result.ir!)).toContain(
      ".subckt same_name_ports VIN\nR1 VIN VIN 1k",
    );
    expect(project).toEqual(before);
  });

  it("blocks export when a Net Label aliases a formal Port under a different name", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push({ id: "P1", symbolId: "port", placement: null });
    document.nets.push({
      id: "net-port",
      terminals: [{ instanceId: "P1", pinName: "P" }],
    });
    document.netlist!.terminals.push({
      id: "terminal-vin",
      name: "Vin",
      netId: "net-port",
      direction: "input",
      interfaceInstanceIds: ["P1"],
    });
    claimNet(document, "net-port", "Bias");

    const result = analyzeDesignNetlist(project);
    expect(result.ir).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "CONFLICTING_LOGICAL_NET_NAME" }),
    );
  });

  it("exports matching-name Base Nets as one logical node", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push({
      id: "R1",
      symbolId: "resistor",
      placement: null,
      reference: "R1",
      netlist: {
        binding: { kind: "primitive", deviceClass: "resistor" },
        parameters: { value: "10k" },
      },
    });
    document.nets.push(
      {
        id: "net-a",

        terminals: [{ instanceId: "R1", pinName: "1" }],
      },
      {
        id: "net-b",

        terminals: [{ instanceId: "R1", pinName: "2" }],
      },
    );
    claimNet(document, "net-a", "BIAS");
    claimNet(document, "net-b", "BIAS");

    const result = analyzeDesignNetlist(project);
    expect(result.diagnostics).toEqual([]);
    expect(result.ir?.cells[0]?.nets).toEqual([
      { id: "net-a", name: "BIAS", scope: "local" },
    ]);
    expect(result.ir?.cells[0]?.instances[0]?.nodes).toEqual([
      { pinName: "1", netName: "BIAS" },
      { pinName: "2", netName: "BIAS" },
    ]);
  });

  it("keeps copied source-name hints electrically separate and disambiguates export", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push({
      id: "R1",
      symbolId: "resistor",
      placement: null,
      reference: "R1",
      netlist: {
        binding: { kind: "primitive", deviceClass: "resistor" },
        parameters: { value: "10k" },
      },
    });
    document.nets.push(
      {
        id: "net-a",
        terminals: [{ instanceId: "R1", pinName: "1" }],
      },
      {
        id: "net-b",
        terminals: [{ instanceId: "R1", pinName: "2" }],
      },
    );
    document.connectivityEvidence.push(
      {
        id: "hint-a",
        kind: "net-name-hint",
        netId: "net-a",
        sourceName: "OUT",
        origin: "spice-import",
      },
      {
        id: "hint-b",
        kind: "net-name-hint",
        netId: "net-b",
        sourceName: "out",
        origin: "spice-import",
      },
    );

    const result = analyzeDesignNetlist(project);

    expect(result.ir?.cells[0]?.instances[0]?.nodes).toEqual([
      { pinName: "1", netName: "OUT" },
      { pinName: "2", netName: "out__2" },
    ]);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "DISAMBIGUATED_SOURCE_NET_NAME",
        severity: "warning",
      }),
    );
  });

  it("keeps current authored spelling authoritative after source correspondence changes", () => {
    const project = resistorProject({ value: "10k" });
    const document = project.documents[0]!;
    document.sourceStatus = "connectivity-modified";
    document.connectivityEvidence.push({
      id: "old-source-name",
      kind: "net-name-hint",
      netId: "net-in",
      sourceName: "old_input",
      origin: "spice-import",
    });

    const result = analyzeDesignNetlist(project);

    expect(result.ir?.cells[0]?.instances[0]?.nodes[0]).toEqual({
      pinName: "1",
      netName: "VIN",
    });
    expect(result.ir?.cells[0]?.nets).toContainEqual({
      id: "net-in",
      name: "VIN",
      scope: "local",
    });
  });

  it("exports explicit NoConnect terminals through deterministic floating nodes", () => {
    const project = resistorProject({ value: "10k" });
    const document = project.documents[0]!;
    document.nets[1]!.terminals = [];
    document.nets.push({
      id: "occupied-no-connect-name",

      terminals: [],
    });
    claimNet(document, "occupied-no-connect-name", "NC0001");
    document.noConnects.push({
      id: "no-connect-r1-2",
      endpoint: { kind: "terminal", instanceId: "R1", pinName: "2" },
    });

    const result = analyzeDesignNetlist(project);

    expect(result.ir?.cells[0]?.instances[0]?.nodes).toEqual([
      { pinName: "1", netName: "VIN" },
      { pinName: "2", netName: "NC0002" },
    ]);
    expect(result.ir?.cells[0]?.nets).toContainEqual({
      id: "no-connect-r1-2",
      name: "NC0002",
      scope: "local",
    });
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "GENERATED_NO_CONNECT_NODE",
        severity: "info",
        objectIds: ["no-connect-r1-2", "R1"],
      }),
    ]);
  });

  it("blocks required-only Cell formals that structural dialects cannot declare", () => {
    const project = createEmptyProject("project", "Project");
    project.documents[0]!.netlist!.formalParameters = [{ name: "required" }];

    const result = analyzeDesignNetlist(project);

    expect(result.ir).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "UNREPRESENTABLE_REQUIRED_FORMAL_PARAMETER",
      }),
    );
  });

  it("uses the same case-folded parameter identity as the deterministic printers", () => {
    const result = analyzeDesignNetlist(resistorProject({ Value: "10k" }));
    expect(result.diagnostics).toEqual([]);
    expect(result.ir?.cells[0]?.instances).toEqual([
      {
        id: "R1",
        reference: "R1",
        invocationKind: "primitive",
        deviceClass: "resistor",
        target: null,
        nodes: [
          { pinName: "1", netName: "VIN" },
          { pinName: "2", netName: "VOUT" },
        ],
        parameters: [{ name: "Value", rawValue: "10k" }],
      },
    ]);
  });

  it("derives a missing built-in voltage-source target from the device registry", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push({
      id: "V6",
      symbolId: "voltage-source",
      placement: null,
      reference: "V1",
      netlist: { parameters: { dc: "1.8" } },
    });
    document.nets.push(
      {
        id: "net-out",
        terminals: [{ instanceId: "V6", pinName: "+" }],
      },
      {
        id: "net-ground",
        terminals: [{ instanceId: "V6", pinName: "-" }],
      },
    );
    claimNet(document, "net-out", "VOUT");
    claimNet(document, "net-ground", "0", "global", "ground");

    const result = analyzeDesignNetlist(project);

    expect(result.diagnostics).toEqual([]);
    expect(printSpiceNetlist(result.ir!)).toContain("V1 VOUT 0 DC 1.8");
  });

  it("projects legacy Digital Clock instances onto explicit PULSE intent", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push({
      id: "VCLK",
      symbolId: "pulse-voltage-source",
      placement: null,
      reference: "VCLK",
      netlist: {
        parameters: {
          low: "0",
          high: "1",
          delay: "1ns",
          rise: "1ps",
          fall: "1ps",
          width: "5ns",
          period: "10ns",
          dutyCycle: "50",
          initial: "0",
        },
      },
    });
    document.nets.push(
      {
        id: "net-clock",
        terminals: [{ instanceId: "VCLK", pinName: "+" }],
      },
      {
        id: "net-ground",
        terminals: [{ instanceId: "VCLK", pinName: "-" }],
      },
    );
    claimNet(document, "net-clock", "CLK");
    claimNet(document, "net-ground", "0", "global", "ground");
    const before = JSON.stringify(project);

    const result = analyzeDesignNetlist(project);

    expect(result.diagnostics).toEqual([]);
    expect(result.ir?.cells[0]?.instances[0]?.parameters).toContainEqual({
      name: "waveform",
      rawValue: "pulse",
    });
    expect(printSpiceNetlist(result.ir!)).toContain(
      "VCLK CLK 0 PULSE(0 1 1ns 1ps 1ps 5ns 10ns)",
    );
    expect(JSON.stringify(project)).toBe(before);
  });

  it("uses explicit waveform intent and diagnoses incomplete sources", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push({
      id: "I1",
      symbolId: "current-source",
      placement: null,
      reference: "I1",
      netlist: {
        parameters: {
          dc: "1u",
          waveform: "pulse",
          period: "10ns",
        },
      },
    });
    document.nets.push(
      {
        id: "net-out",
        terminals: [{ instanceId: "I1", pinName: "+" }],
      },
      {
        id: "net-ground",
        terminals: [{ instanceId: "I1", pinName: "-" }],
      },
    );
    claimNet(document, "net-out", "OUT");
    claimNet(document, "net-ground", "0", "global", "ground");

    const result = analyzeDesignNetlist(project);

    expect(result.ir).toBeNull();
    expect(
      result.diagnostics.filter(
        (item) => item.code === "MISSING_SOURCE_WAVEFORM_PARAMETER",
      ),
    ).toHaveLength(6);
    expect(result.diagnostics[0]).toMatchObject({ objectIds: ["I1"] });
  });

  it("still rejects an explicitly incompatible built-in binding", () => {
    const project = resistorProject({ value: "10k" });
    project.documents[0]!.instances[0]!.netlist!.binding = {
      kind: "primitive",
      deviceClass: "capacitor",
    };

    const result = analyzeDesignNetlist(project);

    expect(result.ir).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "DEVICE_CLASS_MISMATCH" }),
    );
  });

  it("preserves the Project top when analyzing an explicit Testbench root", () => {
    const project = createEmptyProject("project", "Project", "dut");
    const dut = project.documents[0]!;
    dut.netlist!.name = "dut";
    const testbench = createEmptyDocument("tb", "Testbench");
    testbench.netlist!.name = "testbench";
    testbench.instances.push({
      id: "X_DUT",
      symbolId: "dut-symbol",
      placement: null,
      reference: "X_DUT",
      netlist: {
        binding: { kind: "subcircuit", childDocumentId: dut.id },
        parameters: {},
      },
    });
    const unrelated = createEmptyDocument("unrelated", "Unrelated");
    for (const [document, netId, spelling] of [
      [dut, "net-dut-vdd", "VDD"],
      [testbench, "net-tb-vdd", "vdd"],
      [unrelated, "net-unrelated-vdd", "VDd"],
    ] as const) {
      document.nets.push({ id: netId, terminals: [] });
      claimNet(document, netId, spelling, "global");
    }
    project.documents.push(testbench, unrelated);
    const before = JSON.stringify(project);

    const result = analyzeDesignNetlist(project, { rootDocumentId: "tb" });

    expect(
      result.diagnostics.filter((item) => item.severity === "error"),
    ).toEqual([]);
    expect(result.ir?.topCellId).toBe("tb");
    expect(result.ir?.cells.map((cell) => cell.id)).toEqual(["dut", "tb"]);
    expect(result.ir?.globals).toEqual(["vdd"]);
    expect(
      result.ir?.cells.map(
        (cell) => cell.nets.find((net) => net.scope === "global")?.name,
      ),
    ).toEqual(["vdd", "vdd"]);
    expect(result.ir?.cells.some((cell) => cell.id === "unrelated")).toBe(
      false,
    );
    expect(project.topDocumentId).toBe("dut");
    expect(JSON.stringify(project)).toBe(before);
  });

  it("diagnoses an unknown explicit root without throwing", () => {
    const project = createEmptyProject("project", "Project");

    const result = analyzeDesignNetlist(project, {
      rootDocumentId: "missing-testbench",
    });

    expect(result.ir).toBeNull();
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "MISSING_ROOT_CELL",
        documentId: project.topDocumentId,
        objectIds: [],
        message:
          "Simulation root references unknown Document missing-testbench",
        primary: expect.objectContaining({
          documentId: project.topDocumentId,
          kind: "document",
          objectId: project.topDocumentId,
        }),
      }),
    ]);
  });

  it("rejects parameters that would become ambiguous under case folding", () => {
    const result = analyzeDesignNetlist(
      resistorProject({ value: "10k", Value: "20k" }),
    );
    expect(result.ir).toBeNull();
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "DUPLICATE_PARAMETER_NAME",
        objectIds: ["R1"],
        message: expect.stringContaining("parameter value"),
      }),
    ]);
    expect(result.diagnostics[0]?.primary).toMatchObject({
      documentId: result.diagnostics[0]?.documentId,
      objectId: "R1",
    });
  });

  it("exports same-name local/global claims on one physical Net as global", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.nets.push({
      id: "net-global",

      terminals: [],
    });
    claimNet(document, "net-global", "BIAS", "local");
    claimNet(document, "net-global", "BIAS", "global");

    const result = analyzeDesignNetlist(project);

    expect(result.diagnostics).toEqual([]);
    expect(result.ir?.globals).toEqual(["BIAS"]);
    expect(result.ir?.cells[0]?.nets).toEqual([
      { id: "net-global", name: "BIAS", scope: "global" },
    ]);
  });

  it("blocks distinct local and global Nets that encode to the same node token", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.nets.push(
      { id: "net-local-vdd", terminals: [] },
      { id: "net-global-vdd", terminals: [] },
    );
    claimNet(document, "net-local-vdd", "VDD", "local");
    claimNet(document, "net-global-vdd", "vdd", "global");

    const result = analyzeDesignNetlist(project);

    expect(result.ir).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "DIALECT_NAME_COLLISION",
        objectIds: expect.arrayContaining(["net-local-vdd", "net-global-vdd"]),
      }),
    );
  });

  it.each(["spice", "spectre"] as const)(
    "writes Greek letters in %s Net, device and Cell names as their standard names",
    (format) => {
      const project = resistorProject({ value: "1k" });
      const document = project.documents[0]!;
      document.netlist!.name = "Φgen";
      document.instances[0]!.reference = "Rθ";
      for (const evidence of document.connectivityEvidence)
        if (evidence.kind === "name-claim")
          evidence.name = evidence.netId === "net-in" ? "φ1" : "Ω";
      const before = structuredClone(project);

      const result = analyzeDesignNetlist(project, { format });

      expect(
        result.diagnostics.filter((item) => item.severity === "error"),
      ).toEqual([]);
      const cell = result.ir!.cells[0]!;
      expect(cell.name).toBe("PHIgen");
      expect(cell.instances.map((instance) => instance.reference)).toEqual([
        "Rtheta",
      ]);
      expect(cell.instances[0]!.nodes.map((node) => node.netName)).toEqual([
        "phi1",
        "OMEGA",
      ]);
      expect(project).toEqual(before);
    },
  );

  it("blocks names that only differ until their Greek letters are written out", () => {
    const project = resistorProject({ value: "1k" });
    const document = project.documents[0]!;
    document.instances.push({
      ...structuredClone(document.instances[0]!),
      id: "R2",
      reference: "Rtheta",
    });
    document.instances[0]!.reference = "Rθ";
    document.nets.push(
      { id: "net-greek", terminals: [] },
      { id: "net-latin", terminals: [] },
    );
    claimNet(document, "net-greek", "φ1");
    claimNet(document, "net-latin", "phi1");

    const result = analyzeDesignNetlist(project);

    expect(result.ir).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "DIALECT_NAME_COLLISION",
        objectIds: expect.arrayContaining(["net-greek", "net-latin"]),
      }),
    );
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "DUPLICATE_INSTANCE_REFERENCE",
        message: "References Rtheta and Rθ both export as Rtheta",
        objectIds: ["R2", "R1"],
      }),
    );
  });

  it("says an unconnected pin can be connected or marked No Connect (#1305)", () => {
    // A PFD's unused QBAR outputs blocked its netlist, and the message did
    // not say that a No Connect mark resolves an unused pin.
    const project = resistorProject({ value: "1k" });
    const document = project.documents[0]!;
    document.nets[1]!.terminals = [];

    const result = analyzeDesignNetlist(project, { format: "spice" });

    expect(result.ir).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "MISSING_PIN_NET",
        severity: "error",
        message:
          "Required pin R1.2 is not connected to an exportable Net: connect it, or mark it No Connect if it is unused",
      }),
    );
  });

  it("says a pin on a Net it cannot spell is on that Net, not unconnected", () => {
    const project = resistorProject({ value: "1k" });
    const document = project.documents[0]!;
    const claim = document.connectivityEvidence.find(
      (evidence) => evidence.kind === "name-claim" && evidence.name === "VIN",
    )!;
    if (claim.kind === "name-claim") claim.name = "V IN";

    const result = analyzeDesignNetlist(project, { format: "spice" });

    expect(result.ir).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "MISSING_PIN_NET",
        message:
          "Pin R1.1 is on Net V IN, a name the netlist cannot write; rename that Net",
        objectIds: ["R1"],
      }),
    );
  });

  it("projects one preferred global spelling through every reachable Cell", () => {
    const project = createEmptyProject("project", "Project", "top");
    const top = project.documents[0]!;
    const child = createEmptyProject("child-project", "Child", "child")
      .documents[0]!;
    child.netlist!.name = "child";
    project.documents.push(child);
    top.instances.push({
      id: "X1",
      symbolId: "child-symbol",
      placement: null,
      reference: "X1",
      netlist: {
        binding: { kind: "subcircuit", childDocumentId: "child" },
        parameters: {},
      },
    });
    for (const [document, reference, netId, spelling] of [
      [top, "R1", "net-top-vdd", "VDD"],
      [child, "R2", "net-child-vdd", "vdd"],
    ] as const) {
      document.instances.push({
        id: reference,
        symbolId: "resistor",
        placement: null,
        reference,
        netlist: {
          binding: { kind: "primitive", deviceClass: "resistor" },
          parameters: { value: "1k" },
        },
      });
      document.nets.push({
        id: netId,
        terminals: [{ instanceId: reference, pinName: "1" }],
      });
      document.noConnects.push({
        id: `nc-${reference}`,
        endpoint: { kind: "terminal", instanceId: reference, pinName: "2" },
      });
      claimNet(document, netId, spelling, "global");
    }

    const result = analyzeDesignNetlist(project);

    expect(
      result.diagnostics.filter((item) => item.severity === "error"),
    ).toEqual([]);
    expect(result.ir?.globals).toEqual(["VDD"]);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "GLOBAL_NAME_SPELLING_NORMALIZED",
        message: "global Net spellings [VDD, vdd] export as VDD",
      }),
    );
    expect(
      result.ir?.cells.map(
        (cell) => cell.nets.find((net) => net.scope === "global")?.name,
      ),
    ).toEqual(["VDD", "VDD"]);
    expect(printSpiceNetlist(result.ir!)).toContain("R2 VDD NC0001 1k");
  });

  it("exports a ground net marker without inventing a netlist record", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push({
      id: "GND",
      symbolId: "ground",
      placement: null,
    });
    document.nets.push({
      id: "net-ground",

      terminals: [{ instanceId: "GND", pinName: "0" }],
    });
    claimNet(document, "net-ground", "0", "global", "ground");

    const result = analyzeDesignNetlist(project);

    expect(result.diagnostics).toEqual([]);
    expect(result.ir?.cells[0]?.instances).toEqual([]);
    expect(result.ir?.globals).toEqual(["0"]);
  });

  it("recovers unnamed visible Ground markers as global node 0", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    for (const suffix of ["1", "2"]) {
      document.instances.push(
        {
          id: `GND${suffix}`,
          symbolId: "ground",
          placement: null,
        },
        {
          id: `R${suffix}`,
          symbolId: "resistor",
          placement: null,
          reference: `R${suffix}`,
          netlist: {
            binding: { kind: "primitive", deviceClass: "resistor" },
            parameters: { value: `${suffix}k` },
          },
        },
      );
      document.nets.push({
        id: `net-ground-${suffix}`,
        terminals: [
          { instanceId: `GND${suffix}`, pinName: "0" },
          { instanceId: `R${suffix}`, pinName: "1" },
        ],
      });
      document.noConnects.push({
        id: `nc-R${suffix}`,
        endpoint: { kind: "terminal", instanceId: `R${suffix}`, pinName: "2" },
      });
    }

    const result = analyzeDesignNetlist(project);

    expect(
      result.diagnostics.filter((item) => item.severity === "error"),
    ).toEqual([]);
    expect(result.ir?.globals).toEqual(["0"]);
    expect(printSpiceNetlist(result.ir!)).toMatch(/R1 0 NC0001 1k/u);
    expect(printSpiceNetlist(result.ir!)).toMatch(/R2 0 NC0002 2k/u);
  });

  it("recovers an unnamed visible VDD marker as global node VDD", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push(
      {
        id: "VDD1",
        symbolId: "vdd-port",
        placement: null,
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
    document.nets.push({
      id: "net-vdd",
      terminals: [
        { instanceId: "VDD1", pinName: "P" },
        { instanceId: "R1", pinName: "1" },
      ],
    });
    document.noConnects.push({
      id: "nc-R1",
      endpoint: { kind: "terminal", instanceId: "R1", pinName: "2" },
    });

    const result = analyzeDesignNetlist(project);

    expect(
      result.diagnostics.filter((item) => item.severity === "error"),
    ).toEqual([]);
    expect(result.ir?.globals).toEqual(["VDD"]);
    expect(printSpiceNetlist(result.ir!)).toMatch(/R1 VDD NC0001 1k/u);
  });

  it("exports a global named VDD Port Net without inventing a marker record", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push({
      id: "VDD1",
      symbolId: "vdd-port",
      placement: null,
    });
    document.nets.push({
      id: "net-vdd",

      terminals: [{ instanceId: "VDD1", pinName: "P" }],
    });
    claimNet(document, "net-vdd", "VDD", "global", "vdd");

    const result = analyzeDesignNetlist(project);

    expect(result.diagnostics).toEqual([]);
    expect(result.ir?.cells[0]?.instances).toEqual([]);
    expect(result.ir?.cells[0]?.nets).toContainEqual({
      id: "net-vdd",
      name: "VDD",
      scope: "global",
    });
    expect(result.ir?.globals).toEqual(["VDD"]);
    expect(result.ir?.cells[0]?.ports).toEqual([]);
    expect(printSpiceNetlist(result.ir!)).toContain(".subckt dut");
  });

  it("exports formal VDD Power as a local Cell Pin and preserves its connected PMOS bulk", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push(
      { id: "VDD1", symbolId: "vdd-port", placement: null },
      {
        id: "M1",
        symbolId: "pmos",
        placement: null,
        reference: "M1",
        netlist: {
          binding: { kind: "model", deviceClass: "mos", name: "PMOS_MODEL" },
          parameters: { w: "1u", l: "150n", m: "1", nf: "1" },
        },
      },
    );
    document.nets.push({
      id: "net-vdd",
      terminals: [
        { instanceId: "VDD1", pinName: "P" },
        { instanceId: "M1", pinName: "B" },
      ],
    });
    document.netlist!.terminals.push({
      id: "terminal-vdd1",
      name: "VDD",
      netId: "net-vdd",
      direction: "inout",
      interfaceInstanceIds: ["VDD1"],
    });
    for (const pinName of ["D", "G", "S"] as const) {
      const netId = `net-${pinName.toLowerCase()}`;
      document.nets.push({
        id: netId,
        terminals: [{ instanceId: "M1", pinName }],
      });
      claimNet(document, netId, pinName);
    }

    const result = analyzeDesignNetlist(project);

    expect(result.diagnostics).toEqual([]);
    expect(result.ir?.globals).toEqual([]);
    expect(result.ir?.cells[0]?.ports).toEqual([
      { id: "net-vdd", name: "VDD", netName: "VDD" },
    ]);
    expect(result.ir?.cells[0]?.instances[0]?.nodes[3]).toEqual({
      pinName: "B",
      netName: "VDD",
    });
    expect(printSpiceNetlist(result.ir!)).not.toContain(".global VDD");
  });

  it("joins a VDD Power Pin and a plain VDD Port into one Pin, whatever their directions", () => {
    // As drawn in the Gallery's Floating Charge-Transferer: VDD Power markers
    // on a bias branch, and plain VDD Ports beside the switches.
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push(
      { id: "VDD1", symbolId: "vdd-port", placement: null },
      { id: "P1", symbolId: "port", placement: null },
      {
        id: "M1",
        symbolId: "pmos",
        placement: null,
        reference: "M1",
        netlist: {
          binding: { kind: "model", deviceClass: "mos", name: "PMOS_MODEL" },
          parameters: { w: "1u", l: "150n", m: "1", nf: "1" },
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
    document.nets.push(
      {
        id: "net-vdd-marker",
        terminals: [
          { instanceId: "VDD1", pinName: "P" },
          { instanceId: "M1", pinName: "S" },
          { instanceId: "M1", pinName: "B" },
        ],
      },
      {
        id: "net-vdd-port",
        terminals: [
          { instanceId: "P1", pinName: "P" },
          { instanceId: "R1", pinName: "1" },
        ],
      },
    );
    document.netlist!.terminals.push(
      {
        id: "terminal-vdd1",
        name: "VDD",
        netId: "net-vdd-marker",
        direction: "inout",
        interfaceInstanceIds: ["VDD1"],
      },
      {
        id: "terminal-p1",
        name: "VDD",
        netId: "net-vdd-port",
        direction: "passive",
        interfaceInstanceIds: ["P1"],
      },
    );
    for (const [instanceId, pinName, name] of [
      ["M1", "D", "OUT"],
      ["M1", "G", "IN"],
      ["R1", "2", "OUT"],
    ] as const) {
      const netId = `net-${instanceId}-${pinName}`.toLowerCase();
      document.nets.push({ id: netId, terminals: [{ instanceId, pinName }] });
      claimNet(document, netId, name);
    }

    const result = analyzeDesignNetlist(project);

    expect(
      result.diagnostics.filter((item) => item.severity === "error"),
    ).toEqual([]);
    expect(result.ir?.cells[0]?.ports).toEqual([
      { id: "net-vdd-marker", name: "VDD", netName: "VDD" },
    ]);
    const spice = printSpiceNetlist(result.ir!);
    expect(spice).toMatch(/^M1 OUT IN VDD VDD PMOS_MODEL /mu);
    expect(spice).toMatch(/^R1 VDD OUT 1k$/mu);
  });

  it("lets a Cell state its supply as its own Pin", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push({
      id: "VDD1",
      symbolId: "vdd-port",
      placement: null,
    });
    document.nets.push({
      id: "net-vdd",
      terminals: [{ instanceId: "VDD1", pinName: "P" }],
    });
    document.netlist!.terminals.push({
      id: "terminal-vdd1",
      name: "VDD",
      netId: "net-vdd",
      direction: "inout",
      interfaceInstanceIds: ["VDD1"],
    });
    claimNet(document, "net-vdd", "VDD", "global", "vdd");

    const result = analyzeDesignNetlist(project);

    // A supply marker is a global connector wherever it is drawn, so exposing
    // one as a Cell Pin does not take it out of its supply: the Pin and the
    // global node are one thing under one name. Every other formal Pin on a
    // global Net is still the accident FORMAL_PORT_GLOBAL_NET_CONFLICT names.
    expect(
      result.diagnostics.filter(
        (item) => item.code === "FORMAL_PORT_GLOBAL_NET_CONFLICT",
      ),
    ).toEqual([]);
    expect(result.ir?.cells[0]?.ports.map((port) => port.name)).toContain(
      "VDD",
    );
  });

  it("rejects a VDD Port attached to a named non-VDD Net", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push({
      id: "VDD1",
      symbolId: "vdd-port",
      placement: null,
    });
    document.nets.push({
      id: "net-signal",

      terminals: [{ instanceId: "VDD1", pinName: "P" }],
    });
    claimNet(document, "net-signal", "SIGNAL");

    const result = analyzeDesignNetlist(project);

    expect(result.ir).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "INVALID_NET_MARKER",
        objectIds: ["VDD1", "net-signal"],
      }),
    );
  });

  it("emits a resolved shared external interface without inventing an empty Cell", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    project.externalSubcircuitDefinitions.push({
      id: "external-ota",
      name: "OTA",
      terminals: [
        { id: "external-ota-inp", name: "INP", direction: "passive" },
        { id: "external-ota-inn", name: "INN", direction: "passive" },
        { id: "external-ota-out", name: "OUT", direction: "passive" },
      ],
      formalParameters: [{ name: "gain", defaultValue: "10" }],
      interfaceStatus: "declared",
    });
    document.instances.push({
      id: "X1",
      symbolId: "external-ota-symbol",
      placement: null,
      reference: "X1",
      netlist: {
        binding: { kind: "external-subcircuit", definitionId: "external-ota" },
        parameters: {},
      },
    });
    for (const [id, name, pinName] of [
      ["net-inp", "INP", "INP"],
      ["net-inn", "INN", "INN"],
      ["net-out", "OUT", "OUT"],
    ] as const) {
      document.nets.push({
        id,

        terminals: [{ instanceId: "X1", pinName }],
      });
      claimNet(document, id, name);
    }

    const result = analyzeDesignNetlist(project);

    expect(result.diagnostics).toEqual([]);
    expect(result.ir?.cells).toHaveLength(1);
    expect(result.ir?.cells[0]?.instances).toEqual([
      expect.objectContaining({
        reference: "X1",
        target: "OTA",
        nodes: [
          { pinName: "INP", netName: "INP" },
          { pinName: "INN", netName: "INN" },
          { pinName: "OUT", netName: "OUT" },
        ],
      }),
    ]);
    expect(result.ir?.externalMasters).toEqual([
      expect.objectContaining({
        id: "external-ota",
        name: "OTA",
        terminals: [
          expect.objectContaining({ name: "INP" }),
          expect.objectContaining({ name: "INN" }),
          expect.objectContaining({ name: "OUT" }),
        ],
        formalParameters: [{ name: "gain", defaultValue: "10" }],
      }),
    ]);
  });

  it("requires an override only for formals without a definition default", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    project.externalSubcircuitDefinitions.push({
      id: "external-gain",
      name: "GAIN",
      terminals: [{ id: "external-gain-in", name: "IN", direction: "passive" }],
      formalParameters: [{ name: "gain" }],
      interfaceStatus: "declared",
    });
    document.instances.push({
      id: "X1",
      symbolId: "external-gain-symbol",
      placement: null,
      reference: "X1",
      netlist: {
        binding: { kind: "external-subcircuit", definitionId: "external-gain" },
        parameters: {},
      },
    });
    document.nets.push({
      id: "net-in",

      terminals: [{ instanceId: "X1", pinName: "IN" }],
    });
    claimNet(document, "net-in", "IN");

    const result = analyzeDesignNetlist(project);

    expect(result.ir).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "MISSING_REQUIRED_SUBCIRCUIT_PARAMETER",
        objectIds: ["X1"],
      }),
    );
  });

  it("permits an external caller to retain raw library-specific parameters", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    project.externalSubcircuitDefinitions.push({
      id: "external-library",
      name: "LIBRARY_MASTER",
      terminals: [
        { id: "external-library-p1", name: "P1", direction: "passive" },
      ],
      formalParameters: [],
      interfaceStatus: "inferred-positional",
    });
    document.instances.push({
      id: "X1",
      symbolId: "external-library-symbol",
      placement: null,
      reference: "X1",
      netlist: {
        binding: {
          kind: "external-subcircuit",
          definitionId: "external-library",
        },
        parameters: { l: "150n", w: "2u", nf: "4" },
      },
    });
    document.nets.push({
      id: "net-in",

      terminals: [{ instanceId: "X1", pinName: "P1" }],
    });
    claimNet(document, "net-in", "IN");

    const result = analyzeDesignNetlist(project);

    expect(result.diagnostics).toEqual([]);
    expect(result.ir?.cells[0]!.instances[0]!.parameters).toEqual([
      { name: "l", rawValue: "150n" },
      { name: "nf", rawValue: "4" },
      { name: "w", rawValue: "2u" },
    ]);
  });

  it("uses external terminal array order for X nodes while retaining terminal identities", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    project.externalSubcircuitDefinitions.push({
      id: "external-order",
      name: "ORDERED",
      terminals: [
        { id: "terminal-b", name: "B", direction: "passive" },
        { id: "terminal-a", name: "A", direction: "passive" },
      ],
      formalParameters: [],
      interfaceStatus: "declared",
    });
    document.instances.push({
      id: "X1",
      symbolId: "external-order-symbol",
      placement: null,
      reference: "X1",
      netlist: {
        binding: {
          kind: "external-subcircuit",
          definitionId: "external-order",
        },
        parameters: {},
      },
    });
    document.nets.push(
      {
        id: "net-a",

        terminals: [{ instanceId: "X1", pinName: "A" }],
      },
      {
        id: "net-b",

        terminals: [{ instanceId: "X1", pinName: "B" }],
      },
    );
    claimNet(document, "net-a", "NET_A");
    claimNet(document, "net-b", "NET_B");

    const result = analyzeDesignNetlist(project);

    expect(result.diagnostics).toEqual([]);
    expect(result.ir?.cells[0]!.instances[0]!.nodes).toEqual([
      { pinName: "B", netName: "NET_B" },
      { pinName: "A", netName: "NET_A" },
    ]);
  });

  it.each(["spice", "spectre"] as const)(
    "defaults missing schematic MOS bodies in %s while preserving explicit domains",
    (format) => {
      const project = createEmptyProject("project", "Project");
      const document = project.documents[0]!;
      for (const [id, symbolId, model] of [
        ["M1", "nmos", "NMOS_MODEL"],
        ["M2", "pmos", "PMOS_MODEL"],
        ["M3", "nmos", "NMOS_MODEL"],
        ["M4", "pmos", "PMOS_MODEL"],
      ] as const) {
        document.instances.push({
          id,
          symbolId,
          placement: null,
          reference: id,
          netlist: {
            binding: { kind: "model", deviceClass: "mos", name: model },
            parameters: { w: "1u", l: "150n", m: "1", nf: "1" },
          },
        });
        for (const pinName of ["D", "G", "S"] as const) {
          const netId = `${id}-${pinName}`;
          document.nets.push({
            id: netId,
            terminals: [{ instanceId: id, pinName }],
          });
          claimNet(document, netId, `${id}_${pinName}`);
        }
      }
      document.nets.push(
        {
          id: "nmos-body",
          terminals: [{ instanceId: "M3", pinName: "B" }],
        },
        {
          id: "pmos-body",
          terminals: [{ instanceId: "M4", pinName: "B" }],
        },
      );
      claimNet(document, "nmos-body", "VSSB");
      claimNet(document, "pmos-body", "VBP");

      const result = analyzeDesignNetlist(project, { format });

      expect(result.ir).not.toBeNull();
      expect(
        result.diagnostics.filter((item) => item.severity === "error"),
      ).toEqual([]);
      expect(
        result.ir?.cells[0]?.instances.map((instance) => instance.nodes[3]),
      ).toEqual([
        { pinName: "B", netName: "0" },
        { pinName: "B", netName: "VDD" },
        { pinName: "B", netName: "VSSB" },
        { pinName: "B", netName: "VBP" },
      ]);
      // Explicit body wiring overrides the conventional default supplies.
      document.nets
        .find((net) => net.id === "nmos-body")!
        .terminals.push({ instanceId: "M1", pinName: "B" });
      document.nets
        .find((net) => net.id === "pmos-body")!
        .terminals.push({ instanceId: "M2", pinName: "B" });
      const connected = analyzeDesignNetlist(project, { format });
      expect(connected.diagnostics).toEqual([]);
      expect(connected.ir?.cells[0]?.ports).toEqual([]);
      expect(connected.ir?.globals).toEqual([]);
      expect(
        connected.ir?.cells[0]?.instances.map((instance) => instance.nodes[3]),
      ).toEqual([
        { pinName: "B", netName: "VSSB" },
        { pinName: "B", netName: "VBP" },
        { pinName: "B", netName: "VSSB" },
        { pinName: "B", netName: "VBP" },
      ]);
    },
  );
});

describe("voltage-controlled switch", () => {
  it("extracts and prints the four-node S card the simulator reads", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push({
      id: "S1",
      symbolId: "voltage-controlled-switch",
      placement: null,
      reference: "S1",
      netlist: {
        binding: { kind: "model", deviceClass: "switch", name: "SW_RLY" },
        parameters: {},
      },
    });
    // Two switched nodes then two control nodes, in the descriptor's pin
    // order, which is the order SPICE reads them.
    const wire = (netId: string, name: string, pinName: string) => {
      document.nets.push({
        id: netId,
        terminals: [{ instanceId: "S1", pinName }],
      });
      claimNet(document, netId, name);
    };
    wire("net-a", "vout", "P");
    wire("net-b", "0", "N");
    wire("net-c", "vctrl", "CP");
    wire("net-d", "vcm", "CN");

    const analysis = analyzeDesignNetlist(project);
    expect(
      analysis.diagnostics.filter(
        (diagnostic) => diagnostic.severity === "error",
      ),
    ).toEqual([]);
    expect(analysis.ir).not.toBeNull();
    expect(printSpiceNetlist(analysis.ir!)).toContain(
      "S1 vout 0 vctrl vcm SW_RLY",
    );
  });

  // A two-terminal switch takes its control from the clock phase its label
  // names. While the label shows only the switch's own name, that name is its
  // phase, so a freshly placed switch prints a whole card at once.
  it("clocks a two-terminal switch with no phase by its own name", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push({
      id: "S1",
      symbolId: "ideal-switch",
      placement: null,
      reference: "S1",
      netlist: { parameters: {} },
    });
    document.nets.push({
      id: "net-a",
      terminals: [{ instanceId: "S1", pinName: "1" }],
    });
    claimNet(document, "net-a", "vout");
    document.nets.push({
      id: "net-b",
      terminals: [{ instanceId: "S1", pinName: "2" }],
    });
    claimNet(document, "net-b", "0");

    // Printed as a subcircuit, the Cell takes the phase S1 as a pin (#1475).
    const analysis = analyzeDesignNetlist(project);
    expect(analysis.diagnostics).toEqual([]);
    const text = printSpiceNetlist(analysis.ir!);
    expect(text).toMatch(/^\.subckt \S+ S1$/mu);
    expect(text).toContain("S1 vout 0 S1 0 ideal_switch");
    // At a deck's top, the testbench, it is a node its own text drives.
    const top = analyzeDesignNetlist(project, { rootAsTopLevel: true });
    expect(top.diagnostics).toEqual([]);
    expect(printSpiceNetlist(top.ir!)).toContain("S1 vout 0 S1 0 ideal_switch");
  });

  it("projects the reviewed SKY130 MOS and physical passives in production", () => {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    const definitions = [
      {
        id: "sky-nfet",
        name: "sky130_fd_pr__nfet_01v8",
        symbolId: "nmos",
        reference: "XM1",
        terminalNames: ["D", "G", "S", "B"],
        pinNames: ["D", "G", "S", "B"],
        parameters: { w: "1u", l: "150n", nf: "1", m: "2" },
      },
      {
        id: "sky-res",
        name: "sky130_fd_pr__res_high_po",
        symbolId: "resistor",
        reference: "XR1",
        terminalNames: ["R0", "R1", "B"],
        pinNames: ["1", "2", "B"],
        parameters: { w: "1u", l: "5.5u", mult: "3" },
      },
      {
        id: "sky-cap",
        name: "sky130_fd_pr__cap_mim_m3_1",
        symbolId: "capacitor",
        reference: "XC1",
        terminalNames: ["C0", "C1"],
        pinNames: ["1", "2"],
        parameters: { w: "5u", l: "5u", mf: "4" },
      },
      {
        id: "sky-pnp",
        name: "sky130_fd_pr__pnp_05v5_W0p68L0p68",
        symbolId: "pnp",
        reference: "XQ1",
        terminalNames: ["C", "B", "E"],
        pinNames: ["C", "B", "E"],
        parameters: {},
      },
      {
        id: "sky-npn",
        name: "sky130_fd_pr__npn_05v5_W1p00L1p00",
        symbolId: "npn",
        reference: "XQ2",
        terminalNames: ["C", "B", "E", "S"],
        pinNames: ["C", "B", "E", "S"],
        parameters: {},
      },
    ] as const;
    for (const item of definitions) {
      project.externalSubcircuitDefinitions.push({
        id: item.id,
        name: item.name,
        terminals: item.terminalNames.map((name, index) => ({
          id: `${item.id}-terminal-${index}`,
          name,
          direction: "passive",
        })),
        formalParameters: [],
        interfaceStatus: "declared",
      });
      document.instances.push({
        id: item.reference,
        symbolId: item.symbolId,
        placement: null,
        reference: item.reference,
        netlist: {
          binding: { kind: "external-subcircuit", definitionId: item.id },
          parameters: { ...item.parameters },
        },
      });
      item.pinNames.forEach((pinName, index) => {
        const netId = `${item.reference}-${pinName}`;
        document.nets.push({
          id: netId,
          terminals: [{ instanceId: item.reference, pinName }],
        });
        claimNet(document, netId, `${item.reference}_${index}`);
      });
    }

    const analysis = analyzeDesignNetlist(project, { format: "spice" });
    // Every terminal is on a Net of its own here, the substrates too, and
    // each substrate off ground is a warning (#1314); nothing else is.
    expect(
      analysis.diagnostics.map((item) => [
        item.code,
        item.severity,
        item.objectIds,
      ]),
    ).toEqual([
      ["PDK_SUBSTRATE_TERMINAL", "warning", ["XQ1"]],
      ["PDK_SUBSTRATE_TERMINAL", "warning", ["XQ2"]],
      ["PDK_SUBSTRATE_TERMINAL", "warning", ["XR1"]],
    ]);
    const text = printSpiceNetlist(analysis.ir!);
    expect(text).toContain(
      "XM1 XM1_0 XM1_1 XM1_2 XM1_3 sky130_fd_pr__nfet_01v8 l=0.15 w=1 nf=1 m=2",
    );
    expect(text).toContain(
      "XR1 XR1_0 XR1_1 XR1_2 sky130_fd_pr__res_high_po w=1 l=5.5 mult=3 m=3",
    );
    expect(text).toContain(
      "XC1 XC1_0 XC1_1 sky130_fd_pr__cap_mim_m3_1 w=5 l=5 mf=4 m=4",
    );
    expect(text).toContain(
      "XQ1 XQ1_0 XQ1_1 XQ1_2 sky130_fd_pr__pnp_05v5_W0p68L0p68",
    );
    expect(text).toContain(
      "XQ2 XQ2_0 XQ2_1 XQ2_2 XQ2_3 sky130_fd_pr__npn_05v5_W1p00L1p00",
    );
    expect(
      analysis.ir?.cells[0]?.instances.map((instance) => instance.reference),
    ).toEqual(["XC1", "XM1", "XQ1", "XQ2", "XR1"]);
  });

  it("calls the SKY130 junction diodes on X lines, area in µm² and perimeter in µm", () => {
    // The continuous library defines each diode as `.subckt <name> a c`
    // under `.option scale=1.0u`, so a D card naming it finds no model.
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    const diodes = [
      [
        "sky-pw2nd",
        "sky130_fd_pr__diode_pw2nd_05v5",
        "XD1",
        { area: "100", perim: "40" },
      ],
      [
        "sky-pd2nw",
        "sky130_fd_pr__diode_pd2nw_05v5",
        "XD2",
        { perim: "4", area: "1", m: "3" },
      ],
      ["sky-pw2nd-default", "sky130_fd_pr__diode_pw2nd_05v5", "XD3", {}],
    ] as const;
    for (const [id, name, reference, parameters] of diodes) {
      project.externalSubcircuitDefinitions.push({
        id,
        name,
        terminals: ["a", "c"].map((terminal, index) => ({
          id: `${id}-terminal-${index}`,
          name: terminal,
          direction: "passive",
        })),
        formalParameters: [],
        interfaceStatus: "declared",
      });
      document.instances.push({
        id: reference,
        symbolId: "diode",
        placement: null,
        reference,
        netlist: {
          binding: { kind: "external-subcircuit", definitionId: id },
          parameters: { ...parameters },
        },
      });
      (["A", "K"] as const).forEach((pinName, index) => {
        const netId = `${reference}-${pinName}`;
        document.nets.push({
          id: netId,
          terminals: [{ instanceId: reference, pinName }],
        });
        claimNet(document, netId, `${reference}_${index}`);
      });
    }

    const analysis = analyzeDesignNetlist(project, { format: "spice" });
    expect(analysis.diagnostics).toEqual([]);
    const text = printSpiceNetlist(analysis.ir!);
    expect(text).toContain(
      "XD1 XD1_0 XD1_1 sky130_fd_pr__diode_pw2nd_05v5 area=100 perim=40",
    );
    expect(text).toContain(
      "XD2 XD2_0 XD2_1 sky130_fd_pr__diode_pd2nw_05v5 area=1 perim=4 m=3",
    );
    // A part with no size takes the wrapper's own area=1 perim=1.
    expect(text).toMatch(/^XD3 XD3_0 XD3_1 sky130_fd_pr__diode_pw2nd_05v5$/mu);
    expect(text).not.toMatch(/^D/mu);
  });

  it("extracts a pad that calls IHP's ESD cells without a body (#3210)", () => {
    // Drawn on blocks of the Project's own and called by name, as a Gallery
    // design has them: the reviewed interface alone supplies the bodies.
    const project = createEmptyProject("pad", "Pad");
    const document = project.documents[0]!;
    const cells = {
      diodevdd_2kv: ["VDD", "PAD", "VSS"],
      diodevss_2kv: ["VDD", "PAD", "VSS"],
      nmoscl_2: ["VDD", "VSS"],
    };
    for (const name of ["VDD", "PAD", "VSS"]) {
      document.nets.push({
        id: name,
        terminals: Object.entries(cells)
          .filter(([, ports]) => ports.includes(name))
          .map(([master]) => ({ instanceId: master, pinName: name })),
      });
      claimNet(document, name, name);
    }
    Object.entries(cells).forEach(([master, ports], index) => {
      project.externalSubcircuitDefinitions.push({
        id: master,
        name: master,
        interfaceStatus: "declared",
        terminals: ports.map((name) => ({
          id: `${master}-${name}`,
          name,
          direction: "passive",
        })),
        formalParameters: [{ name: "m", defaultValue: "1" }],
      });
      document.instances.push({
        id: master,
        reference: `X${index + 1}`,
        symbolId: externalSubcircuitSymbolId(master),
        placement: null,
        netlist: {
          binding: { kind: "external-subcircuit", definitionId: master },
          parameters: {},
        },
      });
    });
    for (const format of ["spice", "spectre"] as const) {
      const result = createDesignNetlistExport(project, {
        format,
        callsWithoutBodies: false,
      });
      expect(result.status, format).toBe("ready");
      if (result.status !== "ready") continue;
      expect(
        result.file.text
          .split("\n")
          .filter((line) => /^X\d/u.test(line))
          .map((line) => line.replaceAll(/[()]/gu, "")),
      ).toEqual([
        "X1 VDD PAD VSS diodevdd_2kv",
        "X2 VDD PAD VSS diodevss_2kv",
        "X3 VDD VSS nmoscl_2",
      ]);
    }
    expect(designExtractsNetlist(project)).toBe(true);
    // The library's body answers only for the library's own pin order.
    project.externalSubcircuitDefinitions[0]!.terminals.reverse();
    expect(designExtractsNetlist(project)).toBe(false);
  });

  it("gives a SKY130 count its wrapper reads only for mismatch again as m (#2447)", () => {
    const parts = [
      ["XR1", "sky130-res-high-po", { w: "1u", l: "5.5u", mult: "3" }],
      ["XR2", "sky130-res-xhigh-po", { w: "1u", l: "5.5u", mult: "{n}" }],
      ["XC1", "sky130-cap-mim-m3-1", { w: "25u", l: "25u", mf: "20" }],
      ["XC2", "sky130-cap-mim-m3-2", { w: "5u", l: "5u", mf: "1" }],
      // A part that gives its own m keeps it as it is, once.
      ["XC3", "sky130-cap-mim-m3-1", { w: "5u", l: "5u", mf: "2", m: "3" }],
      // The varactor scales by vm itself.
      ["XC4", "sky130-cap-var-lvt", { w: "5u", l: "500n", vm: "3" }],
    ] as const;
    const project = reviewedPartsProject(parts);
    const document = project.documents[0]!;
    const master = (bindingId: (typeof parts)[number][1]) =>
      reviewedExternalBindingById(bindingId)!.masterName;
    const calls = (text: string) =>
      Object.fromEntries(
        text
          .split("\n")
          .filter((line) => /^X[RC]\d/u.test(line))
          .map((line) => [line.split(" ")[0], line]),
      );

    const spice = createDesignNetlistExport(project, {
      format: "spice",
      includeLocations: true,
    });
    expect(spice.status, JSON.stringify(spice.diagnostics)).toBe("ready");
    if (spice.status !== "ready") return;
    expect(calls(spice.file.text)).toEqual({
      XR1: `XR1 XR1_R0 XR1_R1 XR1_B ${master("sky130-res-high-po")} w=1 l=5.5 mult=3 m=3`,
      XR2: `XR2 XR2_R0 XR2_R1 XR2_B ${master("sky130-res-xhigh-po")} w=1 l=5.5 mult={n} m={n}`,
      XC1: `XC1 XC1_C0 XC1_C1 ${master("sky130-cap-mim-m3-1")} w=25 l=25 mf=20 m=20`,
      XC2: `XC2 XC2_C0 XC2_C1 ${master("sky130-cap-mim-m3-2")} w=5 l=5 mf=1`,
      XC3: `XC3 XC3_C0 XC3_C1 ${master("sky130-cap-mim-m3-1")} w=5 l=5 mf=2 m=3`,
      XC4: `XC4 XC4_C0 XC4_C1 XC4_B ${master("sky130-cap-var-lvt")} w=5 l=0.5 vm=3`,
    });
    // Both appearances edit the part's one count.
    expect(
      spice.locations.fields
        .filter((field) => field.instanceId === "XC1")
        .flatMap((field) =>
          field.kind === "parameter" ? [[field.parameter, field.rawValue]] : [],
        ),
    ).toEqual([
      ["w", "25"],
      ["l", "25"],
      ["mf", "20"],
      ["mf", "20"],
    ]);
    // Stored parameters are untouched.
    expect(document.instances[2]!.netlist!.parameters).toEqual({
      w: "25u",
      l: "25u",
      mf: "20",
    });

    const spectre = createDesignNetlistExport(project, { format: "spectre" });
    expect(spectre.status, JSON.stringify(spectre.diagnostics)).toBe("ready");
    if (spectre.status !== "ready") return;
    expect(spectre.file.text).toContain(
      `XC1 (XC1_C0 XC1_C1) ${master("sky130-cap-mim-m3-1")} w=25 l=25 mf=20 m=20`,
    );
    expect(spectre.file.text).toContain(
      `XR1 (XR1_R0 XR1_R1 XR1_B) ${master("sky130-res-high-po")} w=1 l=5.5 mult=3 m=3`,
    );
  });
});

/** Reviewed devices by binding, each terminal on a Net named `<ref>_<terminal>`. */
function reviewedPartsProject(
  parts: readonly (readonly [
    reference: string,
    bindingId: ReviewedExternalBindingId,
    parameters: Readonly<Record<string, string>>,
  ])[],
): CircuitProject {
  const project = createEmptyProject("project", "Project");
  const document = project.documents[0]!;
  for (const [reference, bindingId, parameters] of parts) {
    const binding = reviewedExternalBindingById(bindingId)!;
    project.externalSubcircuitDefinitions.push({
      id: `def-${reference}`,
      name: binding.masterName,
      terminals: binding.terminals.map((terminal) => ({
        id: `def-${reference}-${terminal.targetName}`,
        name: terminal.targetName,
        direction: "passive",
      })),
      formalParameters: [],
      interfaceStatus: "declared",
    });
    document.instances.push({
      id: reference,
      symbolId: binding.symbolId,
      placement: null,
      reference,
      netlist: {
        binding: {
          kind: "external-subcircuit",
          definitionId: `def-${reference}`,
        },
        parameters: { ...parameters },
      },
    });
    for (const terminal of binding.terminals) {
      const netId = `${reference}-${terminal.pinName}`;
      document.nets.push({
        id: netId,
        terminals: [{ instanceId: reference, pinName: terminal.pinName }],
      });
      claimNet(document, netId, `${reference}_${terminal.targetName}`);
    }
  }
  return project;
}

/**
 * The open_pdks SKY130 files a MIM capacitor needs, under volare's PDK_ROOT
 * (default ~/.volare): its model and the typical R+C parameters it reads.
 */
const sky130MimFiles = (() => {
  const root = join(
    process.env.PDK_ROOT ?? join(homedir(), ".volare"),
    "sky130A",
  );
  return [
    "libs.tech/ngspice/r+c/res_typical__cap_typical.spice",
    "libs.tech/ngspice/r+c/res_typical__cap_typical__lin.spice",
    "libs.ref/sky130_fd_pr/spice/sky130_fd_pr__cap_mim_m3_1.model.spice",
  ].map((path) => join(root, path));
})();
const ngspiceWithSky130 =
  spawnSync("ngspice", ["--version"], { encoding: "utf8" }).status === 0 &&
  sky130MimFiles.every((path) => existsSync(path));

/** Skips cleanly where ngspice or the SKY130 models are absent. */
describe.skipIf(!ngspiceWithSky130)(
  "a SKY130 MIM capacitor under ngspice",
  () => {
    it("is mf times one copy, ~25 pF at W = L = 25 µm and mf 20 (#2447)", () => {
      const project = reviewedPartsProject([
        ["XC1", "sky130-cap-mim-m3-1", { w: "25u", l: "25u", mf: "20" }],
      ]);
      const result = createDesignNetlistExport(project, {
        format: "spice",
        rootAsTopLevel: true,
      });
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
      if (result.status !== "ready") return;
      const directory = mkdtempSync(join(tmpdir(), "icm-sky130-mim-"));
      try {
        writeFileSync(
          join(directory, "deck.cir"),
          [
            "* SKY130 MIM parallel count",
            ".param mc_mm_switch=0 mc_pr_switch=0",
            ...sky130MimFiles.map((path) => `.include "${path}"`),
            result.file.text.replace(/^\.end\s*$/mu, ""),
            "V1 XC1_C0 0 dc 0 ac 1",
            "V2 XC1_C1 0 0",
            ".control",
            // At 1 rad/s the current through a capacitor is its capacitance.
            "ac lin 1 0.15915494309189535 0.15915494309189535",
            "print mag(i(v1))",
            ".endc",
            ".end",
          ].join("\n"),
          "utf8",
        );
        const output = execFileSync("ngspice", ["-b", "deck.cir"], {
          cwd: directory,
          encoding: "utf8",
        });
        const farads = Number(/mag\(i\(v1\)\)\s*=\s*(\S+)/u.exec(output)?.[1]);
        // One 25 µm square is ~1.27 pF; twenty of them ~25.3 pF.
        expect(farads).toBeGreaterThan(24e-12);
        expect(farads).toBeLessThan(27e-12);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  },
);

describe("drawn switches", () => {
  // Φ over a subscript 1, as a label draws the phase Φ₁.
  const phi = (subscript: string) => ({
    runs: [
      { kind: "text" as const, value: "Φ" },
      {
        kind: "span" as const,
        style: "subscript" as const,
        children: [{ kind: "text" as const, value: subscript }],
      },
    ],
  });
  function switched(
    symbolId:
      | "ideal-switch"
      | "closed-switch"
      | "simple-switch"
      | "externally-controlled-switch",
    label?: ReturnType<typeof phi>,
  ) {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    document.instances.push({
      id: "S1",
      symbolId,
      placement: null,
      reference: "S1",
      netlist: { parameters: {} },
    });
    const pins =
      symbolId === "externally-controlled-switch"
        ? [
            ["P", "in"],
            ["N", "out"],
            ["CTRL", "clk"],
          ]
        : [
            ["1", "in"],
            ["2", "out"],
          ];
    for (const [pinName, name] of pins) {
      document.nets.push({
        id: `net-${name}`,
        terminals: [{ instanceId: "S1", pinName: pinName! }],
      });
      claimNet(document, `net-${name}`, name!);
    }
    if (label)
      document.annotations.push({
        id: "label-S1",
        kind: "instance-label",
        anchor: {
          kind: "object",
          objectId: "S1",
          localOffset: { x: 20, y: 0 },
          fallbackPosition: { x: 20, y: 0 },
        },
        content: label,
        alignment: "start",
        rotation: 0,
        locked: false,
      });
    return project;
  }

  /** Choppers, each named for the Nets of its pins, labelled to its clock. */
  function chopped(choppers: [reference: string, nets: string[]][]) {
    const project = createEmptyProject("project", "Project");
    const document = project.documents[0]!;
    for (const [reference, nets] of choppers) {
      document.instances.push({
        id: reference,
        symbolId: "chopper",
        placement: null,
        reference,
        netlist: { parameters: {} },
      });
      ["INP", "INN", "OUTP", "OUTN"].forEach((pinName, index) => {
        const name = nets[index]!;
        const net = document.nets.find((item) => item.id === `net-${name}`);
        if (net) net.terminals.push({ instanceId: reference, pinName });
        else {
          document.nets.push({
            id: `net-${name}`,
            terminals: [{ instanceId: reference, pinName }],
          });
          claimNet(document, `net-${name}`, name);
        }
      });
      document.annotations.push({
        id: `label-${reference}`,
        kind: "instance-label",
        anchor: {
          kind: "object",
          objectId: reference,
          localOffset: { x: 0, y: -40 },
          fallbackPosition: { x: 0, y: -40 },
        },
        content: phi("ch"),
        alignment: "start",
        rotation: 0,
        locked: false,
      });
    }
    return project;
  }

  it("chops on the one clock its label names, straight while high and crossed while low (#1641)", () => {
    // An input and an output chopper around an amplifier share Φ_ch.
    const project = chopped([
      ["CH1", ["inp", "inn", "ap", "an"]],
      ["CH2", ["op", "on", "outp", "outn"]],
    ]);
    const analysis = analyzeDesignNetlist(project);
    expect(analysis.diagnostics).toEqual([]);
    const text = printSpiceNetlist(analysis.ir!);
    // Nothing drives the clock, so the Cell takes it as one pin, in English.
    expect(text).toMatch(/^\.subckt dut PHIch$/mu);
    expect(text).toContain("XCH1 inp inn ap an PHIch ideal_chopper");
    expect(text).toContain("XCH2 op on outp outn PHIch ideal_chopper");
    // One body, printed once: the straight pair closes above the ideal
    // switch's threshold, the crossed pair below it.
    expect(text.match(/^\.subckt ideal_chopper /gmu)).toHaveLength(1);
    expect(text).toContain(
      [
        ".subckt ideal_chopper INP INN OUTP OUTN CK",
        "S1 INP OUTP CK 0 chopper_straight",
        "S2 INN OUTN CK 0 chopper_straight",
        "S3 INP OUTN 0 CK chopper_crossed",
        "S4 INN OUTP 0 CK chopper_crossed",
        ".model chopper_straight SW(RON=1 ROFF=1e12 VT=0.5 VH=0)",
        ".model chopper_crossed SW(RON=1 ROFF=1e12 VT=-0.5 VH=0)",
        ".ends ideal_chopper",
      ].join("\n"),
    );
    const spectre = createDesignNetlistExport(project, { format: "spectre" });
    expect(spectre.status).toBe("ready");
    if (spectre.status !== "ready") return;
    expect(spectre.file.text).toContain(
      "CH1 (inp inn ap an PHIch) ideal_chopper",
    );
    expect(spectre.file.text).toContain(
      "s1 (INP OUTP) bsource i=v(INP,OUTP)/(v(CK)>vt ? ron : roff)",
    );
    expect(spectre.file.text).toContain(
      "s3 (INP OUTN) bsource i=v(INP,OUTN)/(v(CK)>vt ? roff : ron)",
    );
  });

  it("writes the chopper's body as icm_ideal_chopper beside a Cell named ideal_chopper (#1928)", () => {
    const project = chopped([["CH1", ["inp", "inn", "ap", "an"]]]);
    const own = createEmptyDocument("own", "ideal_chopper");
    own.netlist!.name = "ideal_chopper";
    project.documents.push(own);
    const spice = createDesignNetlistExport(project);
    const spectre = createDesignNetlistExport(project, { format: "spectre" });
    if (spice.status !== "ready" || spectre.status !== "ready")
      throw new Error(JSON.stringify([spice, spectre]));
    expect(spice.file.text).toContain(
      "XCH1 inp inn ap an PHIch icm_ideal_chopper",
    );
    expect(spice.file.text).toContain(
      ".subckt icm_ideal_chopper INP INN OUTP OUTN CK",
    );
    expect(spice.file.text).toContain(".ends icm_ideal_chopper");
    expect(spectre.file.text).toContain(
      "CH1 (inp inn ap an PHIch) icm_ideal_chopper",
    );
    expect(spectre.file.text).toMatch(/^subckt icm_ideal_chopper /mu);
  });

  it.each(["spdt-switch", "simple-spdt-switch"])(
    "throws a %s's COM to A while the phase its label names is high, to B while low (#2440)",
    (symbolId) => {
      const project = createEmptyProject("project", "Project");
      const document = project.documents[0]!;
      for (const reference of ["S1", "S2"]) {
        document.instances.push({
          id: reference,
          symbolId,
          placement: null,
          reference,
          netlist: { parameters: {} },
        });
        for (const pinName of ["COM", "A", "B"]) {
          const name = `${reference}_${pinName}`.toLowerCase();
          document.nets.push({
            id: `net-${name}`,
            terminals: [{ instanceId: reference, pinName }],
          });
          claimNet(document, `net-${name}`, name);
        }
      }
      // S1 is clocked by Φ₁; S2's label shows its own name, its own phase.
      document.annotations.push({
        id: "label-S1",
        kind: "instance-label",
        anchor: {
          kind: "object",
          objectId: "S1",
          localOffset: { x: 0, y: -20 },
          fallbackPosition: { x: 0, y: -20 },
        },
        content: phi("1"),
        alignment: "start",
        rotation: 0,
        locked: false,
      });
      const analysis = analyzeDesignNetlist(project);
      expect(analysis.diagnostics).toEqual([]);
      const text = printSpiceNetlist(analysis.ir!);
      expect(text).toMatch(/^\.subckt dut PHI1 S2$/mu);
      expect(text).toContain("XS1 s1_com s1_a s1_b PHI1 ideal_spdt");
      expect(text).toContain("XS2 s2_com s2_a s2_b S2 ideal_spdt");
      expect(text.match(/^\.subckt ideal_spdt /gmu)).toHaveLength(1);
      expect(text).toContain(
        [
          ".subckt ideal_spdt COM A B CK",
          "S1 COM A CK 0 spdt_a",
          "S2 COM B 0 CK spdt_b",
          ".model spdt_a SW(RON=1 ROFF=1e12 VT=0.5 VH=0)",
          ".model spdt_b SW(RON=1 ROFF=1e12 VT=-0.5 VH=0)",
          ".ends ideal_spdt",
        ].join("\n"),
      );
      const spectre = createDesignNetlistExport(project, { format: "spectre" });
      expect(spectre.status).toBe("ready");
      if (spectre.status !== "ready") return;
      expect(spectre.file.text).toContain(
        "S1 (s1_com s1_a s1_b PHI1) ideal_spdt",
      );
      expect(spectre.file.text).toContain(
        "s1 (COM A) bsource i=v(COM,A)/(v(CK)>vt ? ron : roff)",
      );
      expect(spectre.file.text).toContain(
        "s2 (COM B) bsource i=v(COM,B)/(v(CK)>vt ? roff : ron)",
      );
    },
  );

  it("closes a two-terminal switch on the phase its label names", () => {
    const analysis = analyzeDesignNetlist(switched("ideal-switch", phi("1")));
    expect(
      analysis.diagnostics.filter((item) => item.severity === "error"),
    ).toEqual([]);
    // No Net named Φ1 is drawn, so the Cell takes the phase as a pin.
    const text = printSpiceNetlist(analysis.ir!);
    expect(text).toMatch(/^\.subckt \S+ PHI1$/mu);
    expect(text).toContain("S1 in out PHI1 0 ideal_switch");
    expect(text).toContain(
      ".model ideal_switch SW(RON=1 ROFF=1e12 VT=0.5 VH=0)",
    );
    // The card sits inside the Cell that uses it, once.
    expect(text.indexOf(".model")).toBeGreaterThan(text.indexOf(".subckt"));
    expect(text.match(/\.model/gu)).toHaveLength(1);
  });

  it("meets the clock drawn on a Net of the phase's name, in either case", () => {
    const project = switched("closed-switch", {
      runs: [{ kind: "text", value: "φ2" }],
    });
    const document = project.documents[0]!;
    document.instances.push({
      id: "V1",
      symbolId: "voltage-source",
      placement: null,
      reference: "V1",
      netlist: { parameters: { dc: "1" } },
    });
    document.nets.push({
      id: "net-clock",
      terminals: [{ instanceId: "V1", pinName: "+" }],
    });
    claimNet(document, "net-clock", "Φ2");
    document.nets.push({
      id: "net-ground",
      terminals: [{ instanceId: "V1", pinName: "-" }],
    });
    claimNet(document, "net-ground", "0", "global", "ground");
    const analysis = analyzeDesignNetlist(project);
    const text = printSpiceNetlist(analysis.ir!);
    expect(text).toContain("S1 in out PHI2 0 ideal_switch");
    expect(text).toContain("V1 PHI2 0");
  });

  it("reads a single-ended CTRL pin against the Cell's own ground pin", () => {
    const analysis = analyzeDesignNetlist(
      switched("externally-controlled-switch"),
      { groundPin: "pin" },
    );
    expect(
      analysis.diagnostics.filter((item) => item.severity === "error"),
    ).toEqual([]);
    const text = printSpiceNetlist(analysis.ir!);
    // The switch needs a reference, so the Cell states its ground as a pin.
    expect(text).toMatch(/^\.subckt \S+ .*\bVSS\b/mu);
    expect(text).toContain("S1 in out clk VSS ideal_switch");
  });

  it("prints the card at the top of a deck whose root is printed flat", () => {
    const analysis = analyzeDesignNetlist(switched("ideal-switch", phi("1")), {
      rootAsTopLevel: true,
    });
    const text = printSpiceWithLocations(analysis.ir!, true).text;
    expect(text).not.toContain(".subckt");
    expect(text.indexOf(".model ideal_switch")).toBeLessThan(
      text.indexOf("S1 in out PHI1 0 ideal_switch"),
    );
    // The testbench's text drives PHI1; the export reports nothing.
    expect(analysis.diagnostics).toEqual([]);
  });

  it("keeps the ideal switch's name out of the editable fields", () => {
    const result = createDesignNetlistExport(
      switched("ideal-switch", phi("1")),
      { includeLocations: true },
    );
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    const fields = result.locations.fields.filter(
      (field) => field.instanceId === "S1",
    );
    expect(fields.map((field) => field.kind)).toEqual(["reference"]);
  });

  it.each([
    "ideal-switch",
    "closed-switch",
    "simple-switch",
    "externally-controlled-switch",
  ] as const)(
    "includes a hard Spectre %s with the same control, defaults and source location",
    (symbol) => {
      const project = switched(symbol, phi("1"));
      const before = structuredClone(project);
      const result = createDesignNetlistExport(project, {
        format: "spectre",
        includeLocations: true,
      });
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
      if (result.status !== "ready") return;
      expect(result.file.text).toContain("subckt ideal_switch (p n cp cn)");
      expect(result.file.text).toContain("parameters ron=1 roff=1e12 vt=0.5");
      expect(result.file.text).toContain(
        "core (p n) bsource i=v(p,n)/(v(cp,cn)>vt ? ron : roff)",
      );
      const location = result.locations.instances.find(
        (i) => i.instanceId === "S1",
      )!;
      expect(
        result.file.text.slice(location.startOffset, location.endOffset),
      ).toBe(
        `S1 (in out ${symbol === "externally-controlled-switch" ? "clk" : "PHI1"} VSS) ideal_switch`,
      );
      expect(result.externalMasterCount).toBe(0);
      expect(project).toEqual(before);
    },
  );

  describe("an overbarred phase", () => {
    // EN, and E̅N̅ the way the Gallery's Chopper draws it: a bar over the
    // italic, bold name.
    const en = (overbar: boolean) => {
      const name = {
        kind: "span" as const,
        style: "italic" as const,
        children: [
          {
            kind: "span" as const,
            style: "bold" as const,
            children: [{ kind: "text" as const, value: "EN" }],
          },
        ],
      };
      return {
        runs: [
          overbar
            ? {
                kind: "span" as const,
                style: "overbar" as const,
                children: [name],
              }
            : name,
        ],
      };
    };
    /** S1 from in to a and S2 from in to b, labelled with these phases. */
    function pair(
      labels: readonly RichTextDocument[],
      clock = false,
    ): CircuitProject {
      const project = createEmptyProject("project", "Project");
      const document = project.documents[0]!;
      labels.forEach((label, index) => {
        const id = `S${index + 1}`;
        document.instances.push({
          id,
          symbolId: "ideal-switch",
          placement: null,
          reference: id,
          netlist: { parameters: {} },
        });
        document.annotations.push({
          id: `label-${id}`,
          kind: "instance-label",
          anchor: {
            kind: "object",
            objectId: id,
            localOffset: { x: 20, y: 0 },
            fallbackPosition: { x: 20, y: 0 },
          },
          content: label,
          alignment: "start",
          rotation: 0,
          locked: false,
        });
      });
      document.nets.push({
        id: "net-in",
        terminals: labels.map((_, index) => ({
          instanceId: `S${index + 1}`,
          pinName: "1",
        })),
      });
      claimNet(document, "net-in", "in");
      labels.forEach((_, index) => {
        document.nets.push({
          id: `net-out-${index}`,
          terminals: [{ instanceId: `S${index + 1}`, pinName: "2" }],
        });
        claimNet(document, `net-out-${index}`, "ab"[index]!);
      });
      if (clock) {
        document.instances.push({
          id: "V1",
          symbolId: "voltage-source",
          placement: null,
          reference: "V1",
          netlist: { parameters: { dc: "1" } },
        });
        document.nets.push({
          id: "net-clock",
          terminals: [{ instanceId: "V1", pinName: "+" }],
        });
        claimNet(document, "net-clock", "EN");
        document.nets.push({
          id: "net-ground",
          terminals: [{ instanceId: "V1", pinName: "-" }],
        });
        claimNet(document, "net-ground", "0", "global", "ground");
      }
      return project;
    }

    it("names the signal EN_bar and clocks both on the one plain switch", () => {
      const analysis = analyzeDesignNetlist(pair([en(false), en(true)]));
      expect(
        analysis.diagnostics.filter((item) => item.severity === "error"),
      ).toEqual([]);
      // Nothing here drives EN or EN_bar: both are the Cell's pins, for the
      // testbench to drive, complementary or with dead time (#1475).
      const text = printSpiceNetlist(analysis.ir!);
      expect(text).toMatch(/^\.subckt \S+ EN EN_bar$/mu);
      expect(text).toContain("S1 in a EN 0 ideal_switch\n");
      expect(text).toContain("S2 in b EN_bar 0 ideal_switch\n");
      expect(text.match(/^\.model .*$/gmu)).toEqual([
        ".model ideal_switch SW(RON=1 ROFF=1e12 VT=0.5 VH=0)",
      ]);
    });

    it("follows the drawn inverter's output, not an inverted switch", () => {
      // EN comes in; the author drew EN_bar as a Net of its own.
      const project = pair([en(false), en(true)], true);
      const document = project.documents[0]!;
      document.instances.push({
        id: "V2",
        symbolId: "voltage-source",
        placement: null,
        reference: "V2",
        netlist: { parameters: { dc: "0" } },
      });
      document.nets.push({
        id: "net-en-bar",
        terminals: [{ instanceId: "V2", pinName: "+" }],
      });
      claimNet(document, "net-en-bar", "EN_bar");
      document.nets
        .find((net) => net.id === "net-ground")!
        .terminals.push({ instanceId: "V2", pinName: "-" });
      const text = printSpiceNetlist(analyzeDesignNetlist(project).ir!);
      expect(text).not.toMatch(/^\.subckt \S+ .*\bEN/mu);
      expect(text).toContain("S1 in a EN 0 ideal_switch\n");
      expect(text).toContain("S2 in b EN_bar 0 ideal_switch\n");
    });

    it("reads a label typed EN_bar and one drawn E̅N̅ as one signal", () => {
      const typed = { runs: [{ kind: "text" as const, value: "EN_bar" }] };
      const text = printSpiceNetlist(
        analyzeDesignNetlist(pair([typed, en(true)])).ir!,
      );
      expect(text).toMatch(/^\.subckt \S+ EN_bar$/mu);
      expect(text).toContain("S1 in a EN_bar 0 ideal_switch\n");
      expect(text).toContain("S2 in b EN_bar 0 ideal_switch\n");
    });

    // Φ̄₁: the bar over Φ, the 1 a subscript, as a Net Label drawn so reads.
    const phiBar = {
      runs: [
        {
          kind: "span" as const,
          style: "overbar" as const,
          children: [{ kind: "text" as const, value: "Φ" }],
        },
        {
          kind: "span" as const,
          style: "subscript" as const,
          children: [{ kind: "text" as const, value: "1" }],
        },
      ],
    } satisfies RichTextDocument;
    it.each([
      ["E̅N̅", en(true), "EN_bar", "EN_bar"],
      ["Φ̄₁", phiBar, "Φ_1_bar", "PHI_1_bar"],
    ])("meets a Net drawn the same way as %s", (_, label, netName, node) => {
      const project = pair([label]);
      const document = project.documents[0]!;
      document.instances.push({
        id: "V2",
        symbolId: "voltage-source",
        placement: null,
        reference: "V2",
        netlist: { parameters: { dc: "1" } },
      });
      document.nets.push(
        {
          id: "net-barred",
          terminals: [{ instanceId: "V2", pinName: "+" }],
        },
        {
          id: "net-ground",
          terminals: [{ instanceId: "V2", pinName: "-" }],
        },
      );
      claimNet(document, "net-barred", netName);
      claimNet(document, "net-ground", "0", "global", "ground");
      const text = printSpiceNetlist(analyzeDesignNetlist(project).ir!);
      expect(text).toContain(`S1 in a ${node} 0 ideal_switch\n`);
      expect(text).not.toMatch(/^\.subckt \S+ \S/mu);
    });
  });

  describe("a phase nothing in its Cell drives", () => {
    /** Top calls Chop, whose switch S1 is clocked by EN. */
    function chopper() {
      const project = createEmptyProject("project", "Project");
      const child = createEmptyDocument("chop", "Chop");
      child.netlist!.name = "Chop";
      project.documents.push(child);
      child.instances.push({
        id: "S1",
        symbolId: "ideal-switch",
        placement: null,
        reference: "S1",
        netlist: { parameters: {} },
      });
      child.annotations.push({
        id: "label-S1",
        kind: "instance-label",
        anchor: {
          kind: "object",
          objectId: "S1",
          localOffset: { x: 20, y: 0 },
          fallbackPosition: { x: 20, y: 0 },
        },
        content: { runs: [{ kind: "text", value: "EN" }] },
        alignment: "start",
        rotation: 0,
        locked: false,
      });
      for (const [pinName, name] of [
        ["1", "in"],
        ["2", "out"],
      ] as const) {
        child.nets.push({
          id: `net-${name}`,
          terminals: [{ instanceId: "S1", pinName }],
        });
        claimNet(child, `net-${name}`, name);
      }
      const top = project.documents[0]!;
      top.instances.push({
        id: "X1",
        reference: "X1",
        symbolId: "block",
        placement: null,
        netlist: {
          parameters: {},
          binding: { kind: "subcircuit", childDocumentId: child.id },
        },
      });
      return { project, top };
    }

    it("is a pin of every caller up to a Net of its name", () => {
      const { project } = chopper();
      const text = printSpiceNetlist(analyzeDesignNetlist(project).ir!);
      expect(text).toMatch(/^\.subckt Chop EN$/mu);
      expect(text).toMatch(/^X1 EN Chop$/mu);
      // Top draws no EN either, so it takes the phase as its own pin.
      expect(text).toMatch(/^\.subckt dut EN$/mu);
    });

    it("is driven by the caller's Net of that name", () => {
      const { project, top } = chopper();
      top.instances.push({
        id: "V1",
        symbolId: "voltage-source",
        placement: null,
        reference: "V1",
        netlist: { parameters: { dc: "1" } },
      });
      top.nets.push(
        { id: "net-en", terminals: [{ instanceId: "V1", pinName: "+" }] },
        { id: "net-ground", terminals: [{ instanceId: "V1", pinName: "-" }] },
      );
      claimNet(top, "net-en", "EN");
      claimNet(top, "net-ground", "0", "global", "ground");
      const analysis = analyzeDesignNetlist(project);
      const text = printSpiceNetlist(analysis.ir!);
      expect(text).toMatch(/^X1 EN Chop$/mu);
      expect(text).toMatch(/^\.subckt dut$/mu);
    });

    it("is a node of its name at a deck's top, for the testbench to drive", () => {
      const { project, top } = chopper();
      const analysis = analyzeDesignNetlist(project, {
        rootAsTopLevel: true,
        rootDocumentId: top.id,
      });
      expect(analysis.diagnostics).toEqual([]);
      const text = printSpiceWithLocations(analysis.ir!, true).text;
      expect(text).toMatch(/^X1 EN Chop$/mu);
      expect(text).not.toMatch(/^\.subckt dut/mu);
    });
  });

  it("refuses a label that cannot name a node", () => {
    const analysis = analyzeDesignNetlist(
      switched("ideal-switch", { runs: [{ kind: "text", value: "Φ(1)" }] }),
    );
    expect(analysis.diagnostics.map((item) => item.code)).toContain(
      "SWITCH_PHASE_UNREADABLE",
    );
  });
});
