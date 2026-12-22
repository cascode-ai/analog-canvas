import { resolveDocumentLogicalNets } from "@icm/derived";
import type {
  CircuitProject,
  Instance,
  SchematicDocument,
  StableId,
} from "@icm/model";
import type {
  DesignNetlistCell,
  DesignNetlistIR,
  NetlistFormat,
} from "@icm/netlist";
import {
  hierarchicalSymbolId,
  type SymbolDefinition,
  type SymbolResolver,
} from "@icm/symbols";
import type { Op, SymbolPin } from "@rich-netlist/runtime/core";

import { toRnlPoint } from "./place.js";
import { rnlName } from "./rnl-name.js";
import { symbolShapes } from "./shapes.js";
import { RNL_SYMBOLS, rnlSymbolForPart } from "./symbol-map.js";
import { plainLines, rnlTextLines } from "./text.js";

/** A symbol an edit transaction defines, in its own frame (9.2). */
export type RnlSymbolDefinition = Omit<
  Extract<Op, { op: "define-symbol" }>,
  "op" | "level"
>;

const DIRECTION = {
  west: "left",
  east: "right",
  north: "up",
  south: "down",
} as const;

/**
 * For a block with no RNL symbol of its own — a drawn Cell or an external
 * subcircuit — the terminal each pin connects: its port's position in the
 * printed `.subckt`, whose ports RNL reads from the netlist.
 */
export function blockTerminals(
  instance: Instance,
  project: CircuitProject,
  ir: DesignNetlistIR,
): ((pin: string) => number | undefined) | undefined {
  const binding = instance.netlist?.binding;
  if (binding?.kind === "subcircuit") {
    const child = project.documents.find(
      (document) => document.id === binding.childDocumentId,
    );
    const printed = ir.cells.find(
      (cell) => cell.id === binding.childDocumentId,
    );
    return child && printed ? cellPorts(child, printed) : undefined;
  }
  if (binding?.kind === "external-subcircuit") {
    const master = ir.externalMasters?.find(
      (item) => item.id === binding.definitionId,
    );
    if (!master) return undefined;
    // A bus terminal prints one port per member, so later ports move on.
    const positions = new Map<string, number>();
    let next = 1;
    for (const terminal of master.terminals) {
      positions.set(terminal.name, next);
      next += terminal.members?.length ?? 1;
    }
    return (pin) => positions.get(pin);
  }
  return undefined;
}

/** For a drawn Cell's block, the printed port each Cell Pin's pin is. */
function cellPorts(
  child: SchematicDocument,
  printed: DesignNetlistCell,
): (pin: string) => number | undefined {
  // A printed port is keyed by one Net of its logical Net, the block's pin
  // by its Cell Pin; a pin drawn twice joins two Nets, and the port may be
  // keyed by either, so both sides are compared as logical Nets.
  const logical = resolveDocumentLogicalNets(child);
  const logicalOf = (netId: string) => logical.byBaseNetId.get(netId)?.id;
  return (pin) => {
    const terminal = child.netlist?.terminals.find((item) => item.name === pin);
    const net = terminal && logicalOf(terminal.netId);
    const index = printed.ports.findIndex((port) =>
      net ? (logicalOf(port.id) ?? port.id) === net : port.name === pin,
    );
    return index < 0 ? undefined : index + 1;
  };
}

/**
 * A block's Analog Canvas symbol as RNL defines it: its outline and leads,
 * and a pin for each port, labelled with the port's name as the block shows
 * it. Null when its artwork has a shape RNL cannot take yet.
 */
function definedSymbol(
  name: string,
  definition: SymbolDefinition,
  terminal: (
    pin: string,
  ) => number | string | readonly (number | string)[] | undefined,
): RnlSymbolDefinition | null {
  const prims = symbolShapes(definition.primitives);
  if (!prims) return null;
  const taken = new Set<number | string>();
  const pins = definition.pins.flatMap((pin): SymbolPin[] => {
    const found = terminal(pin.name);
    // A bus pin binds the port each of its members prints as (9.2.4).
    const keys =
      found === undefined ? [] : Array.isArray(found) ? found : [found];
    // A port has one pin (9.2.4); a pin no port prints draws nothing.
    if (!keys.length || keys.some((key) => taken.has(key))) return [];
    for (const key of keys) taken.add(key);
    // As Analog Canvas draws a pin's name: only one set to show.
    const shown =
      pin.presentation.showName === true &&
      pin.presentation.visibility === "visible";
    const label = pin.presentation.nameContent
      ? rnlTextLines(pin.presentation.nameContent).lines
      : plainLines(pin.presentation.displayName ?? pin.name);
    return [
      {
        terminals: [...keys],
        ...(keys.length > 1 ? { bus: true } : {}),
        at: toRnlPoint(pin.at),
        direction: DIRECTION[pin.direction],
        ...(shown ? { label: { lines: label } } : {}),
      },
    ];
  });
  const { x, y, width, height } = definition.viewBox;
  const [left, top] = toRnlPoint({ x, y });
  const [right, bottom] = toRnlPoint({ x: x + width, y: y + height });
  return { name, box: [left, bottom, right, top], pins, prims };
}

/**
 * The symbols of the blocks the printed Cells place, and of each printed
 * Cell no call draws whose block the author laid out, such as the top. A
 * drawn Cell's goes in its own level, where `# @SET-SYMBOL` makes it how
 * every call is drawn (9.2.6); its pins name the printed ports. An external
 * subcircuit has no level in the file, so its symbol goes in the file level,
 * where every Cell sees it (6.8), and each call sets it; its pins number the
 * ports. A name the standard or Analog Canvas package already has takes a
 * number.
 */
export function blockSymbols(
  project: CircuitProject,
  ir: DesignNetlistIR,
  resolver: SymbolResolver,
  format: NetlistFormat = "spice",
): {
  cells: Map<StableId, RnlSymbolDefinition>;
  externals: Map<StableId, RnlSymbolDefinition>;
} {
  const cells = new Map<StableId, RnlSymbolDefinition>();
  const externals = new Map<StableId, RnlSymbolDefinition>();
  const names = new Set(RNL_SYMBOLS.map((symbol) => symbol.symbol));
  const cellSymbol = (
    printed: DesignNetlistCell,
    definition: SymbolDefinition,
    terminalOf: (pin: string) => number | undefined,
    child: SchematicDocument | undefined,
  ) =>
    definedSymbol(rnlName("%", `${printed.name}_SYMBOL`), definition, (pin) => {
      // A Spectre netlist escapes a port's other characters (`Vin\+`); the
      // pin shows the name it means.
      const portName = (index: number) => {
        const name = printed.ports[index]!.name;
        return format === "spectre" ? name.replace(/\\(.)/gu, "$1") : name;
      };
      // A bus Pin prints each member as a port of its own, keyed by the
      // member's Net.
      const members = child?.netlist?.terminals.find(
        (terminal) => terminal.name === pin,
      )?.signal?.members;
      if (members && members.length > 1) {
        const indices = members.map((member) =>
          printed.ports.findIndex((port) => port.id === member.netId),
        );
        return indices.every((index) => index >= 0)
          ? indices.map(portName)
          : undefined;
      }
      const index = terminalOf(pin);
      return index === undefined ? undefined : portName(index - 1);
    });
  const unique = (name: string) => {
    let candidate = name;
    for (let count = 2; names.has(rnlName("$", candidate)); count++)
      candidate = `${name}_${count}`;
    names.add(rnlName("$", candidate));
    return rnlName("$", candidate);
  };
  for (const cell of ir.cells) {
    const document = project.documents.find((item) => item.id === cell.id);
    for (const instance of document?.instances ?? []) {
      // A call drawn with a mapped symbol, such as a PDK MOS, is no block.
      if (rnlSymbolForPart(instance, project)) continue;
      const binding = instance.netlist?.binding;
      const definition = resolver.resolve(instance.symbolId)?.definition;
      const terminalOf = blockTerminals(instance, project, ir);
      if (!definition || !terminalOf) continue;
      if (
        binding?.kind === "subcircuit" &&
        !cells.has(binding.childDocumentId)
      ) {
        const printed = ir.cells.find(
          (item) => item.id === binding.childDocumentId,
        )!;
        const symbol = cellSymbol(
          printed,
          definition,
          terminalOf,
          project.documents.find((item) => item.id === binding.childDocumentId),
        );
        if (symbol) cells.set(binding.childDocumentId, symbol);
      }
      if (
        binding?.kind === "external-subcircuit" &&
        !externals.has(binding.definitionId)
      ) {
        const master = ir.externalMasters!.find(
          (item) => item.id === binding.definitionId,
        )!;
        const symbol = definedSymbol(
          unique(`${master.name}_SYMBOL`),
          definition,
          (pin) => {
            // A bus terminal's pin binds each of its members' ports, as a
            // bus Cell Pin's does (#2728).
            const first = terminalOf(pin);
            const members = master.terminals.find(
              (terminal) => terminal.name === pin,
            )?.members;
            return first !== undefined && members
              ? members.map((_, index) => first + index)
              : first;
          },
        );
        if (symbol) externals.set(binding.definitionId, symbol);
      }
    }
  }
  // A Cell no call draws, such as the top, whose block the author laid out:
  // its own level carries that block, as the editor shows it.
  for (const printed of ir.cells) {
    const document = project.documents.find((item) => item.id === printed.id);
    if (
      cells.has(printed.id) ||
      !document?.presentation.cellSymbol ||
      !document.netlist
    )
      continue;
    const definition = resolver.resolve(
      hierarchicalSymbolId(document.netlist.name),
    )?.definition;
    const symbol =
      definition &&
      cellSymbol(printed, definition, cellPorts(document, printed), document);
    if (symbol) cells.set(printed.id, symbol);
  }
  return { cells, externals };
}
