import { deviceDescriptor, subcircuitDescriptor } from "@icm/devices";
import type { CircuitProject, Instance, StableId } from "@icm/model";
import type { BodyPortOrder } from "@icm/netlist";
import { builtInSymbols, type SymbolDefinition } from "@icm/symbols";

import list from "./symbol-list.json";
import {
  inlineRnlDeviceSymbols,
  inlineRnlSymbols,
  inlineRnlVariantSymbols,
} from "./inline-symbols.js";
import type { RnlOrient } from "./orientation.js";
import type { RnlPoint } from "./place.js";

/**
 * One terminal of an RNL symbol, in the instance line's node order: where a
 * body Analog Canvas writes prints it, and the position a call's terminal
 * map binds it at (11.3).
 */
export interface RnlTerminal {
  /** Position on the instance line, from 1. */
  n: number;
  /** The terminal its pin binds by name (9.2.4). */
  name: string;
  /** The symbol draws a pin for it. */
  drawn: boolean;
}

/** A pin the RNL symbol draws, and the Analog Canvas pin it stands for. */
export interface RnlPin {
  terminal: number;
  acPin: string;
  /** In the RNL symbol's own frame: registered at (0, 0), y up. */
  at: RnlPoint;
  /** Exit direction in degrees, 0 right and 90 up; null when unknown. */
  dir: number | null;
}

/**
 * An RNL symbol and the Analog Canvas symbol it is drawn from.
 *
 * The list is `symbol-list.json`, kept by hand in this repository beside
 * its component definitions. The runtime's symbol catalog is the authority
 * and this list is checked against it.
 */
export interface RnlSymbol {
  /** Defined inside the exported file instead of loaded from a package. */
  inline?: boolean;
  /** The clockwise turn already drawn into a standard diagonal symbol. */
  baseRotation?: 45;
  /** The RNL symbol, such as `$NMOS`. */
  symbol: string;
  /**
   * How Analog Canvas's drawing turns the symbol: `R0`; `MX` for the
   * variants that draw it flipped top to bottom (the op-amp kinds with − on
   * top; RNL's have + on top); `R90` or `R270` for a part RNL stands upright
   * and Analog Canvas lays across (the diodes, the transformer). The export
   * turns the part by this first.
   */
  orient: RnlOrient;
  /**
   * The row only reads other tools' files back: a standard symbol drawn
   * otherwise than Analog Canvas draws its part (the 4-input gates, the
   * 4-terminal MOSFETs, the two-terminal Delay Cell). The export uses
   * Analog Canvas's own instead. Pins are where the RNL symbol has them.
   */
  importOnly: boolean;
  /**
   * The definition whose usages the symbol draws, such as `$GROUND` for
   * `$GROUND_SYMBOL`: a virtual element, a mark or a drawing-only part. Null
   * for a device's symbol, which RNL sets on the netlist's own instance.
   */
  definition: string | null;
  /** The RNL package that defines it, such as `rnl-std-basic`. */
  package: string;
  /** The Analog Canvas symbol and variant it draws, or null for RNL-only symbols. */
  ac: string | null;
  variant: string | null;
  terminals: readonly RnlTerminal[];
  /**
   * The symbol's registration point in the Analog Canvas symbol's own frame,
   * in RNL units: RNL places the part there, Analog Canvas at its origin.
   * For a diagonal symbol the offset already includes its base rotation.
   */
  offset: RnlPoint;
  pins: readonly RnlPin[];
  /**
   * Analog Canvas pins the variant hides, with their terminals: the symbol
   * draws no pin for them, though a wire may still reach one.
   */
  undrawnPins: readonly { terminal: number; acPin: string }[];
  /**
   * The terminals in the order Analog Canvas prints its own body's ports, for
   * the parts it netlists through a body it writes itself; null otherwise.
   */
  acNetlistOrder: readonly string[] | null;
}

interface ListEntry {
  symbol: string;
  orient: RnlOrient;
  import_only?: boolean;
  definition: string | null;
  package: string;
  ac: string | null;
  variant: string | null;
  terminals: RnlTerminal[];
  offset: number[];
  pins: {
    terminal: number;
    ac_pin: string;
    at: number[];
    dir: number | null;
  }[];
  undrawn_pins: { terminal: number; ac_pin: string }[];
  ac_netlist_order: string[] | null;
}

const point = (values: readonly number[]): RnlPoint => [values[0]!, values[1]!];

const LISTED: readonly RnlSymbol[] = (list as ListEntry[]).map((entry) => ({
  symbol: entry.symbol,
  orient: entry.orient,
  importOnly: entry.import_only ?? false,
  definition: entry.definition,
  package: entry.package,
  ac: entry.ac,
  variant: entry.variant,
  terminals: entry.terminals,
  offset: point(entry.offset),
  pins: entry.pins.map((pin) => ({
    terminal: pin.terminal,
    acPin: pin.ac_pin,
    at: point(pin.at),
    dir: pin.dir,
  })),
  undrawnPins: entry.undrawn_pins.map((pin) => ({
    terminal: pin.terminal,
    acPin: pin.ac_pin,
  })),
  acNetlistOrder: entry.ac_netlist_order,
}));

const DIAGONAL_PACKAGE = "rnl-std-45deg";
type DiagonalPin = readonly [x: number, y: number, direction: number];
const DIAGONAL_UP = [2, 2, 90] as const;
const DIAGONAL_DOWN = [-2, -2, 270] as const;
const DIAGONAL_CONTROL = [-2, 2, 180] as const;
const DIAGONAL_BULK = [0, 0, 270] as const;
const DIAGONAL_PAIR = [DIAGONAL_UP, DIAGONAL_DOWN] as const;
const DIAGONAL_N = [DIAGONAL_UP, DIAGONAL_CONTROL, DIAGONAL_DOWN] as const;
const DIAGONAL_P = [DIAGONAL_DOWN, DIAGONAL_CONTROL, DIAGONAL_UP] as const;

/** The standard's pin geometry by terminal number, in the slanted artwork. */
const DIAGONAL_ARTWORK: Readonly<
  Record<
    string,
    readonly [symbol: string, pins: readonly DiagonalPin[], orient?: RnlOrient]
  >
> = {
  $RESISTOR: ["$RESISTOR_45", DIAGONAL_PAIR],
  $CAPACITOR: ["$CAPACITOR_45", DIAGONAL_PAIR],
  $INDUCTOR: ["$INDUCTOR_45", DIAGONAL_PAIR],
  $CANVAS_INDUCTOR_LARGE: ["$INDUCTOR_45", DIAGONAL_PAIR],
  $SWITCH: ["$SWITCH_45", DIAGONAL_PAIR, "R90"],
  $CANVAS_SIMPLE_SWITCH: ["$SWITCH_45", DIAGONAL_PAIR, "R90"],
  $VOLTAGE_SOURCE: ["$VOLTAGE_SOURCE_45", DIAGONAL_PAIR],
  $BATTERY: ["$VOLTAGE_SOURCE_45", DIAGONAL_PAIR],
  $CURRENT_SOURCE: ["$CURRENT_SOURCE_45", DIAGONAL_PAIR],
  $DIODE: ["$DIODE_45", DIAGONAL_PAIR],
  $ZENER_DIODE: ["$ZENER_DIODE_45", DIAGONAL_PAIR],
  $SCHOTTKY_DIODE: ["$SCHOTTKY_DIODE_45", DIAGONAL_PAIR],
  $LED: ["$LED_45", DIAGONAL_PAIR],
  $NMOS: ["$NMOS_45", DIAGONAL_N],
  $PMOS: ["$PMOS_45", DIAGONAL_P],
  $CANVAS_NMOS_4TERM: ["$NMOS_4TERM_45", [...DIAGONAL_N, DIAGONAL_BULK]],
  $CANVAS_PMOS_4TERM: ["$PMOS_4TERM_45", [...DIAGONAL_P, DIAGONAL_BULK]],
  $NPN: ["$NPN_45", DIAGONAL_N],
  $PNP: ["$PNP_45", DIAGONAL_P],
};

const diagonalSymbols = new Map(
  LISTED.flatMap((row) => {
    const artwork = DIAGONAL_ARTWORK[row.symbol];
    if (!artwork || row.importOnly) return [];
    const [symbol, pins, orient = row.orient] = artwork;
    const [x, y] = row.offset;
    const diagonal: RnlSymbol = {
      ...row,
      symbol,
      orient,
      package: DIAGONAL_PACKAGE,
      baseRotation: 45,
      offset: [Math.SQRT1_2 * (x + y), Math.SQRT1_2 * (y - x)],
      pins: row.pins.map((pin) => {
        const geometry = pins[pin.terminal - 1];
        if (!geometry) throw new Error(`${symbol} has no pin ${pin.terminal}`);
        const [x, y, dir] = geometry;
        return { ...pin, at: [x, y], dir };
      }),
    };
    return [[row.symbol, diagonal] as const];
  }),
);

/** The diagonal artwork with the same terminal binding as the regular symbol. */
export function rnlDiagonalSymbolFor(symbol: RnlSymbol): RnlSymbol | undefined {
  return diagonalSymbols.get(symbol.symbol);
}

export const RNL_SYMBOLS: readonly RnlSymbol[] = [
  ...LISTED,
  ...diagonalSymbols.values(),
  ...inlineRnlSymbols,
  ...inlineRnlDeviceSymbols,
  ...inlineRnlVariantSymbols(LISTED),
];

/** The terminal an Analog Canvas pin connects, drawn or hidden by the variant. */
export function terminalOfPin(
  symbol: RnlSymbol,
  acPin: string,
): number | undefined {
  return (
    symbol.pins.find((pin) => pin.acPin === acPin)?.terminal ??
    symbol.undrawnPins.find((pin) => pin.acPin === acPin)?.terminal
  );
}

/**
 * The RNL symbol drawing an Analog Canvas symbol in a variant. A variant with
 * no symbol of its own uses the plain row. A row that only reads files back
 * draws nothing.
 */
export function rnlSymbolFor(
  symbolId: string,
  variantId?: string | null,
): RnlSymbol | undefined {
  const drawn = RNL_SYMBOLS.filter(
    (entry) =>
      entry.ac === symbolId && !entry.importOnly && !entry.baseRotation,
  );
  return (
    drawn.find((entry) => entry.variant === (variantId ?? null)) ??
    drawn.find((entry) => entry.variant === null)
  );
}

/**
 * The device type of the `.model` card an Analog Canvas symbol calls, if it
 * calls one. RNL import and the Canvas review both read a model's type off the
 * symbol that draws it.
 */
export function symbolModelType(
  symbolId: string,
  project?: Pick<CircuitProject, "componentDefinitions">,
): "nmos" | "pmos" | "npn" | "pnp" | "njf" | "pjf" | "d" | undefined {
  const descriptor = deviceDescriptor(symbolId, project);
  if (descriptor?.mosBulkClass) return descriptor.mosBulkClass;
  if (descriptor?.deviceClass === "diode") return "d";
  if (descriptor?.deviceClass === "jfet")
    return symbolId === "njfet" || symbolId === "mesfet"
      ? "njf"
      : symbolId === "pjfet"
        ? "pjf"
        : undefined;
  return descriptor?.deviceClass === "bjt" &&
    (symbolId === "npn" || symbolId === "pnp")
    ? symbolId
    : undefined;
}

/**
 * What a primitive may carry that draws nothing: its `part`, which names it,
 * and `fillableBody`, which lets a body fill paint it (#2313) and which a
 * copy made before the Library gave it lacks.
 */
const UNDRAWN_KEYS: ReadonlySet<string> = new Set(["part", "fillableBody"]);

const stringifyDrawnGeometry = (value: unknown): string =>
  JSON.stringify(value, (_, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item)
            .filter(([key]) => !UNDRAWN_KEYS.has(key))
            .sort(([left], [right]) => (left < right ? -1 : 1)),
        )
      : item,
  );

/**
 * A symbol's pins and primitives as text, to compare two by: each object's
 * keys in order, without those that draw nothing (`UNDRAWN_KEYS`).
 */
const drawingOf = (symbol: Pick<SymbolDefinition, "pins" | "primitives">) =>
  stringifyDrawnGeometry([symbol.pins, symbol.primitives]);

const primitivesDrawing = (
  primitives: SymbolDefinition["primitives"],
  omitParts?: ReadonlySet<string>,
) =>
  stringifyDrawnGeometry(
    omitParts
      ? primitives.filter((p) => !p.part || !omitParts.has(p.part))
      : primitives,
  );

const pinGeometryKey = (pins: SymbolDefinition["pins"]) =>
  JSON.stringify(
    pins.map(({ at, direction, role, presentation }) => ({
      at,
      direction,
      role,
      presentation,
    })),
  );

const SOURCE_POLARITY_PARTS: ReadonlySet<string> = new Set([
  "upright-polarity-positive-horizontal",
  "upright-polarity-positive-vertical",
  "upright-polarity-negative",
]);

/**
 * The symbol that draws a part. A part may stand on the project's own copy of
 * a Library symbol, under an id of its own: where the copy draws what the
 * Library symbol does (including an unmarked-polarity voltage source or a
 * supply marker preserving an older pin name), the Library symbol's row draws
 * it. A call of a Cell or an external subcircuit stays the block it is.
 */
export function rnlSymbolForPart(
  instance: Pick<Instance, "symbolId" | "symbolVariantId" | "netlist">,
  project: Pick<CircuitProject, "componentDefinitions">,
): RnlSymbol | undefined {
  const own = rnlSymbolFor(instance.symbolId, instance.symbolVariantId);
  if (own) return own;
  const copy = project.componentDefinitions?.find(
    (definition) => definition.symbol.id === instance.symbolId,
  );
  const bindingKind = instance.netlist?.binding?.kind;
  const isBlockBinding =
    bindingKind === "subcircuit" ||
    bindingKind === "external-subcircuit" ||
    bindingKind === "unresolved-subcircuit";
  if (!copy?.electrical || isBlockBinding) return undefined;
  const copyElectrical = copy.electrical;
  const drawing = drawingOf(copy.symbol);
  const exact = builtInSymbols.find(
    (symbol) =>
      drawingOf(symbol) === drawing &&
      deviceDescriptor(symbol.id)?.deviceClass === copyElectrical.deviceClass,
  );
  if (exact) return rnlSymbolFor(exact.id, instance.symbolVariantId);

  const copyPrimKey = primitivesDrawing(copy.symbol.primitives);
  const copyPinGeom = pinGeometryKey(copy.symbol.pins);
  const renamedPinLibrary = builtInSymbols.find(
    (symbol) =>
      deviceDescriptor(symbol.id)?.deviceClass === copyElectrical.deviceClass &&
      symbol.pins.length === copy.symbol.pins.length &&
      pinGeometryKey(symbol.pins) === copyPinGeom &&
      (primitivesDrawing(symbol.primitives) === copyPrimKey ||
        (copyElectrical.deviceClass === "voltage-source" &&
          primitivesDrawing(symbol.primitives, SOURCE_POLARITY_PARTS) ===
            copyPrimKey)),
  );
  if (!renamedPinLibrary) return undefined;
  const mapped = rnlSymbolFor(renamedPinLibrary.id, instance.symbolVariantId);
  if (!mapped) return undefined;
  const pinMap = new Map(
    renamedPinLibrary.pins.flatMap((libPin, idx) => {
      const copyPin = copy.symbol.pins[idx];
      return copyPin ? [[libPin.name, copyPin.name] as const] : [];
    }),
  );
  if (renamedPinLibrary.pins.every((p) => pinMap.get(p.name) === p.name))
    return mapped;
  return {
    ...mapped,
    pins: mapped.pins.map((pin) => ({
      ...pin,
      acPin: pinMap.get(pin.acPin) ?? pin.acPin,
    })),
    undrawnPins: mapped.undrawnPins.map((pin) => ({
      ...pin,
      acPin: pinMap.get(pin.acPin) ?? pin.acPin,
    })),
  };
}

/**
 * The terminal each of a body's ports meets, from the terminals in the order
 * Analog Canvas prints its block's ports. A body takes every port of its
 * block, or all but supplies it does not read, as an ideal comparator's body
 * does: its supplies, VDD and VSS, then meet their terminals by name and its
 * signals the rest in order. Null when the ports fit neither.
 */
function bodyTerminals(
  ports: readonly string[],
  order: readonly string[],
): readonly string[] | null {
  if (ports.length === order.length) return order;
  const supplies: Readonly<Record<string, string>> = { VDD: "vp", VSS: "vn" };
  const signals = order.filter(
    (terminal) => !Object.values(supplies).includes(terminal),
  );
  let next = 0;
  const terminals = ports.map((port) => supplies[port] ?? signals[next++]);
  return next === signals.length &&
    terminals.every(
      (terminal): terminal is string =>
        terminal !== undefined && order.includes(terminal),
    )
    ? terminals
    : null;
}

/**
 * The netlist port order that lets RNL symbols bind to terminal positions: each
 * body Analog Canvas writes itself, printed in its symbol's terminal order.
 * The parts calling one body must agree, and a body no mapped part calls keeps
 * its order.
 */
export function rnlBodyPortOrder(project: CircuitProject): BodyPortOrder {
  // An Instance's id is unique within its Document only.
  const key = (documentId: StableId, instanceId: StableId) =>
    `${documentId}\u0000${instanceId}`;
  const parts = new Map<string, { symbolId: string; variant?: string }>();
  for (const document of project.documents)
    for (const instance of document.instances)
      parts.set(key(document.id, instance.id), {
        symbolId: instance.symbolId,
        ...(instance.symbolVariantId
          ? { variant: instance.symbolVariantId }
          : {}),
      });
  return ({ name, ports, calls }) => {
    let wanted: readonly string[] | null = null;
    for (const { cellId, instanceId } of calls) {
      const part = parts.get(key(cellId, instanceId));
      const entry = part && rnlSymbolFor(part.symbolId, part.variant);
      const order = entry?.acNetlistOrder;
      if (!entry || !order) continue;
      const terminals = bodyTerminals(ports, order);
      // A part whose optional pin has a Net (a VOCM, #2443) calls a body
      // with that port too; export refuses it with RNL_NO_SYMBOL.
      if (
        !terminals &&
        subcircuitDescriptor(part.symbolId)?.ports.some((port) => port.optional)
      )
        continue;
      if (!terminals)
        throw new Error(
          `${entry.symbol} reads ${order.length} terminals, but ${name} has ${ports.length} ports`,
        );
      const next = entry.terminals.flatMap((terminal) =>
        ports.filter((_, index) => terminals[index] === terminal.name),
      );
      if (wanted && wanted.join(" ") !== next.join(" "))
        throw new Error(
          `Parts calling ${name} read its ports in different orders`,
        );
      wanted = next;
    }
    return wanted;
  };
}
