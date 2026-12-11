import { describe, expect, it } from "vitest";

import {
  createEmptyDocument,
  createEmptyProject,
  hierarchicalSymbolId,
  type CircuitProject,
} from "@icm/model";
import { builtInSymbols, createProjectSymbolResolver } from "@icm/symbols";

import { componentSupplyPins } from "./component-visual-variants";
import { hiddenTerminals } from "./hidden-terminals";

/** One part X1 in the top Cell, bound to external definition `name`. */
function boundPart(
  symbolId: string,
  name: string,
  terminals: readonly string[],
): CircuitProject {
  const project = createEmptyProject("hidden", "Hidden terminals");
  project.externalSubcircuitDefinitions.push({
    id: "definition",
    name,
    interfaceStatus: "declared",
    formalParameters: [],
    terminals: terminals.map((terminal) => ({
      id: `definition-${terminal}`,
      name: terminal,
      direction: "passive" as const,
    })),
  });
  project.documents[0]!.instances.push({
    id: "X1",
    reference: "X1",
    symbolId,
    placement: null,
    netlist: {
      binding: { kind: "external-subcircuit", definitionId: "definition" },
      parameters: {},
    },
  });
  return project;
}

const part = (project: CircuitProject) =>
  project.documents[0]!.instances.find((instance) => instance.id === "X1")!;
const terminalsOf = (project: CircuitProject) =>
  hiddenTerminals(
    project,
    part(project),
    createProjectSymbolResolver(project, builtInSymbols),
  );

/** X1, a block in the top Cell, its supplies shown or hidden. */
function amplifier(
  symbolVariantId?: string,
  symbolId = "opamp",
): CircuitProject {
  const project = createEmptyProject("hidden", "Hidden terminals");
  project.documents[0]!.instances.push({
    id: "X1",
    reference: "X1",
    symbolId,
    ...(symbolVariantId ? { symbolVariantId } : {}),
    placement: null,
    netlist: {
      binding: {
        kind: "unresolved-subcircuit",
        name: symbolId.replaceAll("-", "_"),
      },
      parameters: {},
    },
  });
  return project;
}

/** Blocks that may draw their supplies (#1833, #1941). */
const BLOCKS = ["opamp", "inverter", "d-flip-flop-reset", "adder"];

describe("the terminals a part draws no pin for (#1833)", () => {
  it("offers the hidden substrate on a Library winding bound to a Cell and on that Cell's custom variant", () => {
    const project = createEmptyProject("winding", "Winding");
    const child = createEmptyDocument("coil", "coil");
    project.documents.push(child);
    const names = ["a", "b", "ct", "sub"];
    for (const name of names) {
      child.nets.push({ id: name, terminals: [] });
      child.netlist!.terminals.push({
        id: name,
        name,
        direction: "passive",
        netId: name,
        interfaceInstanceIds: [],
      });
    }
    project.documents[0]!.instances.push({
      id: "X1",
      reference: "X1",
      symbolId: "tcoil",
      placement: null,
      netlist: {
        binding: { kind: "subcircuit", childDocumentId: child.id },
        parameters: {},
      },
    });
    expect(terminalsOf(project)).toContainEqual({
      pinName: "VSS",
      formalName: "sub",
      label: "sub",
      rail: "VSS",
    });
    const symbol = structuredClone(
      builtInSymbols.find(({ id }) => id === "tcoil")!,
    );
    symbol.pins.push({ ...symbol.pins[0]!, name: "BODY", at: { x: 0, y: 50 } });
    symbol.variants = [{ id: "three-lead", hiddenPinNames: ["BODY"] }];
    child.presentation.cellSymbol = {
      artwork: {
        symbol,
        terminals: names.map((terminalId, index) => ({
          terminalId,
          pinName: ["1", "2", "3", "BODY"][index]!,
        })),
      },
    };
    part(project).symbolId = hierarchicalSymbolId("coil");
    part(project).symbolVariantId = "three-lead";
    expect(terminalsOf(project)).toEqual([{ pinName: "sub", label: "sub" }]);
  });
  it("lists every own terminal of a reviewed device, not only the first", () => {
    const project = boundPart("inductor", "sky130_fd_pr__ind_05_125", [
      "A",
      "B",
      "CT",
      "SUB",
    ]);
    expect(terminalsOf(project)).toEqual([
      { pinName: "CT", label: "CT" },
      { pinName: "SUB", label: "Substrate" },
    ]);
  });

  it.each(BLOCKS)(
    "lists %s's supplies, which take Auto while unset",
    (symbolId) => {
      expect(terminalsOf(amplifier(undefined, symbolId))).toEqual([
        { pinName: "VDD", label: "VDD", rail: "VDD" },
        { pinName: "VSS", label: "VSS", rail: "VSS" },
      ]);
    },
  );

  it.each(BLOCKS)(
    "lists none of %s's supplies while it draws their pins",
    (symbolId) => {
      expect(terminalsOf(amplifier("supply-pins", symbolId))).toEqual([]);
    },
  );

  it("lists the pins a Circuit Component's op-amp artwork maps and hides", () => {
    // Made from the op-amp's current artwork, VDD and VSS pins included.
    const project = boundPart("opamp", "EA", [
      "VDD",
      "VSS",
      "VIP",
      "VIN",
      "VOUT",
    ]);
    project.componentDefinitions = [
      {
        symbol: structuredClone(
          builtInSymbols.find((symbol) => symbol.id === "opamp")!,
        ),
        circuitBinding: {
          definitionId: "definition",
          terminals: [
            { terminalId: "definition-VDD", pinName: "VDD" },
            { terminalId: "definition-VSS", pinName: "VSS" },
            { terminalId: "definition-VIP", pinName: "IN+" },
            { terminalId: "definition-VIN", pinName: "IN-" },
            { terminalId: "definition-VOUT", pinName: "OUT" },
          ],
        },
      },
    ];
    expect(terminalsOf(project)).toEqual([
      { pinName: "VDD", label: "VDD" },
      { pinName: "VSS", label: "VSS" },
    ]);
    const resolver = createProjectSymbolResolver(project, builtInSymbols);
    expect(componentSupplyPins(part(project), resolver)).toBe(false);
    part(project).symbolVariantId = "supply-pins";
    expect(terminalsOf(project)).toEqual([]);
    expect(componentSupplyPins(part(project), resolver)).toBe(true);
  });

  it("lists the supplies a Circuit Component on the op-amp artwork leaves on their rails", () => {
    // VDD and VSS pins unmapped: they draw nothing, shown or not.
    const project = boundPart("opamp", "EA", [
      "VDD",
      "VSS",
      "VIP",
      "VIN",
      "VOUT",
    ]);
    const artwork = (supplies: boolean) => ({
      symbol: structuredClone(
        builtInSymbols.find((symbol) => symbol.id === "opamp")!,
      ),
      circuitBinding: {
        definitionId: "definition",
        terminals: [
          ...(supplies
            ? [
                { terminalId: "definition-VDD", supply: "VDD" as const },
                { terminalId: "definition-VSS", supply: "VSS" as const },
              ]
            : []),
          { terminalId: "definition-VIP", pinName: "IN+" },
          { terminalId: "definition-VIN", pinName: "IN-" },
          { terminalId: "definition-VOUT", pinName: "OUT" },
        ],
      },
    });
    project.componentDefinitions = [artwork(true)];
    const resolver = createProjectSymbolResolver(project, builtInSymbols);
    expect(terminalsOf(project)).toEqual([
      { pinName: "VDD", label: "VDD", rail: "VDD" },
      { pinName: "VSS", label: "VSS", rail: "VSS" },
    ]);
    // Showing them would draw no more pins, so Properties offers no switch.
    expect(componentSupplyPins(part(project), resolver)).toBeUndefined();

    // A model with no supplies binds the same artwork and has no Net row.
    project.externalSubcircuitDefinitions[0]!.terminals =
      project.externalSubcircuitDefinitions[0]!.terminals.filter(
        (terminal) => !["VDD", "VSS"].includes(terminal.name),
      );
    project.componentDefinitions = [artwork(false)];
    expect(terminalsOf(project)).toEqual([]);
  });

  it("lists the supplies a Circuit Component maps to no pin of its artwork", () => {
    // A Gallery LDO's error amplifier: IN+, IN- and OUT on VIP, VIN and VOUT.
    const project = boundPart("opamp", "LDO_TEACH_EA", [
      "VDD",
      "VSS",
      "VIP",
      "VIN",
      "VOUT",
    ]);
    project.componentDefinitions = [
      {
        symbol: {
          schemaVersion: 1,
          id: "opamp",
          name: "Operational Amplifier",
          viewBox: { x: -40, y: -30, width: 80, height: 60 },
          pins: (
            [
              ["IN+", -40, 10, "west", "non-inverting-input"],
              ["IN-", -40, -10, "west", "inverting-input"],
              ["OUT", 30, 0, "east", "output"],
            ] as const
          ).map(([name, x, y, direction, role]) => ({
            name,
            at: { x, y },
            direction,
            role,
            presentation: { leadLength: 10, visibility: "visible" as const },
          })),
          primitives: [],
          variants: [],
        },
        circuitBinding: {
          definitionId: "definition",
          terminals: [
            { terminalId: "definition-VDD", supply: "VDD" },
            { terminalId: "definition-VSS", supply: "VSS" },
            { terminalId: "definition-VIP", pinName: "IN+" },
            { terminalId: "definition-VIN", pinName: "IN-" },
            { terminalId: "definition-VOUT", pinName: "OUT" },
          ],
        },
      },
    ];
    expect(terminalsOf(project)).toEqual([
      { pinName: "VDD", label: "VDD", rail: "VDD" },
      { pinName: "VSS", label: "VSS", rail: "VSS" },
    ]);
  });

  it("lists none for a part whose terminals are all pins", () => {
    const project = createEmptyProject("hidden", "Hidden terminals");
    project.documents[0]!.instances.push({
      id: "X1",
      reference: "R1",
      symbolId: "resistor",
      placement: null,
      netlist: {
        binding: { kind: "primitive", deviceClass: "resistor" },
        parameters: { value: "1k" },
      },
    });
    expect(terminalsOf(project)).toEqual([]);
  });
});
