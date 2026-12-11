import { expect, it } from "vitest";
import {
  createEmptyDocument,
  createEmptyProject,
  createRoutePath,
  SUPPLY_PINS_HIDDEN_VARIANT_ID,
  hierarchicalSymbolId,
  type SchematicDocument,
} from "@icm/model";
import { createDesignNetlistExport } from "./export.js";
import { addOwnSubcircuit } from "./own-subcircuit.test-support.js";

function declare(document: SchematicDocument, name: string, symbolId = "port") {
  const id = "marker-" + name;
  document.instances.push({ id, symbolId, placement: null });
  const net = {
    id: "net-" + name,
    terminals: [{ instanceId: id, pinName: "P" }],
  };
  document.nets.push(net);
  document.netlist!.terminals.push({
    id: "pin-" + name,
    name,
    direction: "passive",
    netId: net.id,
    interfaceInstanceIds: [id],
  });
  return net;
}

function hierarchy(ports: string[], symbolId = hierarchicalSymbolId("child")) {
  const project = createEmptyProject("test", "dut", "parent");
  const parent = project.documents[0]!;
  const child = createEmptyDocument("child", "child");
  for (const port of ports)
    declare(
      child,
      port,
      port === "gnd" ? "named-ground" : port === "VDD" ? "vdd-port" : "port",
    );
  project.documents.push(child);
  parent.instances.push({
    id: "x",
    reference: "X1",
    placement: null,
    symbolId,
    ...(symbolId === hierarchicalSymbolId("child")
      ? { symbolVariantId: SUPPLY_PINS_HIDDEN_VARIANT_ID }
      : {}),
    netlist: {
      binding: { kind: "subcircuit", childDocumentId: child.id },
      parameters: {},
    },
  });
  return { project, parent };
}

it("reports both named returns on the hidden formal until that instance selects one", () => {
  const { project, parent } = hierarchy(["gnd"]);
  declare(parent, "AGND", "named-ground");
  const dgnd = declare(parent, "DGND", "named-ground");
  for (const format of ["spice", "spectre"] as const) {
    const result = createDesignNetlistExport(project, { format });
    expect(result.status).toBe("blocked");
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "MISSING_BLOCK_SUPPLY",
        message: expect.stringMatching(/X1\.gnd.*AGND.*DGND/),
      }),
    );
  }
  dgnd.terminals.push({ instanceId: "x", pinName: "gnd" });
  for (const [format, card] of [
    ["spice", "X1 DGND child"],
    ["spectre", "X1 (DGND) child"],
  ] as const) {
    const result = createDesignNetlistExport(project, { format });
    expect(result).toMatchObject({
      status: "ready",
      file: { text: expect.stringContaining(card) },
    });
  }
});

it.each(["route", "no-connect"])(
  "rejects a %s on a hidden formal instead of exporting it",
  (kind) => {
    const { parent, project } = hierarchy(["VDD"]);
    const endpoint = {
      kind: "terminal",
      instanceId: "x",
      pinName: "VDD",
    } as const;
    if (kind === "no-connect") parent.noConnects.push({ id: "nc", endpoint });
    else {
      const net = declare(parent, "AVDD");
      net.terminals.push({ instanceId: "x", pinName: "VDD" });
      parent.routes.push(
        createRoutePath({
          id: "lead",
          netId: net.id,
          start: endpoint,
          end: { kind: "terminal", instanceId: "marker-AVDD", pinName: "P" },
          bends: [],
          modes: ["auto"],
        }),
      );
    }
    for (const format of ["spice", "spectre"] as const) {
      const result = createDesignNetlistExport(project, { format });
      expect(result.status).toBe("blocked");
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          code:
            kind === "route"
              ? "PROPERTY_TERMINAL_ON_CANVAS"
              : "PROPERTY_TERMINAL_NO_CONNECT",
          message: expect.stringContaining("X1.VDD"),
        }),
      );
    }
  },
);

it("accepts the selected substrate on a three-pin Library winding implemented by a Project Cell", () => {
  const { project, parent } = hierarchy(["a", "b", "ct", "sub"], "tcoil");
  for (const [pinName, name] of [
    ["1", "A"],
    ["2", "B"],
    ["3", "CT"],
    ["VSS", "VSUB"],
  ] as const)
    declare(parent, name).terminals.push({ instanceId: "x", pinName });
  for (const [format, card] of [
    ["spice", "X1 A B CT VSUB child"],
    ["spectre", "X1 (A B CT VSUB) child"],
  ] as const) {
    expect(createDesignNetlistExport(project, { format })).toMatchObject({
      status: "ready",
      file: { text: expect.stringContaining(card) },
    });
  }
});

it.each([true, false])(
  "uses the default artwork variant's actual contact when validating No Connect (relocated: %s)",
  (relocated) => {
    const { parent, project } = hierarchy(["in"]);
    const child = project.documents[1]!;
    delete parent.instances[0]!.symbolVariantId;
    const contact = {
      name: "A",
      at: { x: -20, y: 0 },
      direction: "west" as const,
    };
    child.presentation.cellSymbol = {
      artwork: {
        symbol: {
          schemaVersion: 1,
          id: "drawing",
          name: "Drawing",
          viewBox: { x: -20, y: -20, width: 40, height: 40 },
          pins: [
            {
              ...contact,
              role: "input",
              presentation: { visibility: "visible" },
            },
          ],
          primitives: [],
          defaultVariantId: "reposition",
          variants: [
            {
              id: "reposition",
              hiddenPinNames: ["A"],
              ...(relocated
                ? { auxiliaryPins: [{ ...contact, at: { x: -20, y: 10 } }] }
                : {}),
            },
          ],
        },
        terminals: [{ terminalId: "pin-in", pinName: "A" }],
      },
    };
    parent.noConnects.push({
      id: "unused",
      endpoint: { kind: "terminal", instanceId: "x", pinName: "in" },
    });
    for (const format of ["spice", "spectre"] as const) {
      const result = createDesignNetlistExport(project, { format });
      expect(result.status).toBe(relocated ? "ready" : "blocked");
      expect(
        result.diagnostics.some(
          ({ code }) => code === "PROPERTY_TERMINAL_NO_CONNECT",
        ),
      ).toBe(!relocated);
    }
  },
);

it.each([
  ["a", "b", "sub"],
  ["A", "B", "SUB"],
  ["p", "n"],
])(
  "reads older external passive calls whose actual Nets name the original formals, starting with %s",
  (...ports) => {
    const project = createEmptyProject("legacy", "dut", "parent");
    addOwnSubcircuit(project, "custom_res", ports);
    const parent = project.documents[0]!;
    parent.instances.push({
      id: "x",
      reference: "X1",
      symbolId: "resistor",
      placement: null,
      netlist: {
        binding: {
          kind: "external-subcircuit",
          definitionId: project.externalSubcircuitDefinitions[0]!.id,
        },
        parameters: {},
      },
    });
    const nets = ["A", "B", "VSUB"].slice(0, ports.length);
    for (const [index, pinName] of ports.entries())
      declare(parent, nets[index]!).terminals.push({
        instanceId: "x",
        pinName,
      });
    const original = structuredClone(project);
    for (const [format, card] of [
      ["spice", `X1 ${nets.join(" ")} custom_res`],
      ["spectre", `X1 (${nets.join(" ")}) custom_res`],
    ] as const) {
      expect(createDesignNetlistExport(project, { format })).toMatchObject({
        status: "ready",
        file: { text: expect.stringContaining(card) },
      });
    }
    expect(project).toEqual(original);
    declare(parent, "OTHER").terminals.push({ instanceId: "x", pinName: "1" });
    expect(
      createDesignNetlistExport(project).diagnostics.map(({ code }) => code),
    ).toContain("MULTIPLY_ASSIGNED_TERMINAL");
  },
);
