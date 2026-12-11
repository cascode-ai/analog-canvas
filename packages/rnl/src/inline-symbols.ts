import {
  DIFFERENTIAL_COMPARATOR_TARGET,
  deviceDescriptor,
  reviewedExternalBindingForMaster,
  subcircuitDescriptor,
} from "@icm/devices";
import {
  builtInSymbols,
  relocatedPin,
  type SymbolDefinition,
  type SymbolVariant,
} from "@icm/symbols";
import { razaviTextbookProfile, visibleSymbolInkBounds } from "@icm/derived";

import { toRnlPoint } from "./place.js";
import { rnlLength, symbolShapes } from "./shapes.js";
import type { RnlSymbol } from "./symbol-map.js";
import type { RnlSymbolDefinitionView } from "./rnl-snapshot.js";

/**
 * The bodies no RNL package draws a symbol for. The first stencils list the
 * supplies last, as files written with them already do; the others keep
 * their body's own port order, which a call-only Spectre body cannot change.
 */
const SUPPLIES_LAST_TARGETS = new Set([
  DIFFERENTIAL_COMPARATOR_TARGET,
  "delay_cell",
  "fully_differential_transconductance",
]);
const INLINE_TARGETS = new Set([
  ...SUPPLIES_LAST_TARGETS,
  "adc_differential",
  "dac_differential",
  // The generic blocks (#2445).
  "impedance",
  "two_port",
]);
const WIDE_GATES = new Set([
  "and-gate-3-wide",
  "nand-gate-3-wide",
  "nor-gate-3-wide",
  "or-gate-3-wide",
]);

/** The pins a symbol's default variant hides. */
const hiddenByDefault = (symbol: (typeof builtInSymbols)[number]) =>
  new Set(
    symbol.variants.find(
      (candidate) => candidate.id === symbol.defaultVariantId,
    )?.hiddenPinNames,
  );

/** Define artwork the packages do not provide, including the wider gate contacts. */
export const inlineRnlSymbols: readonly RnlSymbol[] = builtInSymbols.flatMap(
  (symbol): RnlSymbol[] => {
    const descriptor = subcircuitDescriptor(symbol.id);
    const wideGate = WIDE_GATES.has(symbol.id);
    if (!descriptor || (!wideGate && !INLINE_TARGETS.has(descriptor.target)))
      return [];
    const ports =
      wideGate || SUPPLIES_LAST_TARGETS.has(descriptor.target)
        ? [
            ...descriptor.ports.filter((port) => !port.supply),
            ...descriptor.ports.filter((port) => port.supply),
          ]
        : descriptor.ports;
    const terminalName = (port: (typeof ports)[number]) =>
      port.supply === "VDD"
        ? "vp"
        : port.supply === "VSS"
          ? "vn"
          : port.name.toLowerCase();
    return [
      {
        symbol: `$CANVAS_${symbol.id.toUpperCase().replaceAll("-", "_")}`,
        package: "",
        inline: true,
        ac: symbol.id,
        variant: null,
        orient: "R0",
        importOnly: false,
        definition: null,
        offset: [0, 0],
        terminals: ports.map((port, index) => ({
          n: index + 1,
          name: terminalName(port),
          drawn: !port.supply,
        })),
        // A supply pin the default variant hides is its supply's undrawn
        // terminal, as on a library symbol (#1941).
        pins: symbol.pins
          .filter((pin) => !hiddenByDefault(symbol).has(pin.name))
          .map((pin) => ({
            terminal: ports.findIndex((port) => port.pinName === pin.name) + 1,
            acPin: pin.name,
            at: toRnlPoint(pin.at),
            dir: { east: 0, north: 90, west: 180, south: 270 }[pin.direction],
          })),
        undrawnPins: symbol.pins
          .filter((pin) => hiddenByDefault(symbol).has(pin.name))
          .flatMap((pin) => {
            const terminal =
              ports.findIndex((port) => port.supply === pin.name) + 1;
            return terminal ? [{ terminal, acPin: pin.name }] : [];
          }),
        acNetlistOrder: descriptor.ports.map(terminalName),
      },
    ];
  },
);

/**
 * Device symbols no RNL package draws whose netlist form is a PDK device's
 * X line alone: the MOS Varactor, as IHP's `sg13_hv_svaricap` (#2321). The
 * file defines the artwork; its terminals are the device's, in the PDK's
 * order, a property terminal (the substrate) undrawn.
 */
const DIRECTION_DEGREES = { east: 0, north: 90, west: 180, south: 270 };

const shiftCoord = (value: number, delta: number): number =>
  delta === 0 ? value : Math.round((value - delta) * 1e6) / 1e6 + 0;

function buildInlineDeviceSymbol(
  symbol: SymbolDefinition,
  offset: [number, number],
  terminals: RnlSymbol["terminals"],
  terminalIndex: (pinName: string) => number,
): RnlSymbol {
  return {
    symbol: `$CANVAS_${symbol.id.toUpperCase().replaceAll("-", "_")}`,
    package: "",
    inline: true,
    ac: symbol.id,
    variant: null,
    orient: "R0",
    importOnly: false,
    definition: null,
    offset,
    terminals,
    pins: symbol.pins.map((pin) => {
      const [px, py] = toRnlPoint(pin.at);
      return {
        terminal: terminalIndex(pin.name),
        acPin: pin.name,
        at: [shiftCoord(px, offset[0]), shiftCoord(py, offset[1])],
        dir: DIRECTION_DEGREES[pin.direction],
      };
    }),
    undrawnPins: [],
    acNetlistOrder: null,
  };
}

const INLINE_DEVICES: Readonly<Record<string, string>> = {
  "mos-varactor": "sg13_hv_svaricap",
};

const INLINE_PRIMITIVE_DEVICES: readonly {
  symbolId: string;
  offset: [number, number];
}[] = [
  { symbolId: "varactor-diode", offset: [0, 0] },
  { symbolId: "mesfet", offset: [1, 0] },
];

export const inlineRnlDeviceSymbols: readonly RnlSymbol[] = [
  ...Object.entries(INLINE_DEVICES).map(([symbolId, master]) => {
    const symbol = builtInSymbols.find(
      (candidate) => candidate.id === symbolId,
    );
    const binding = reviewedExternalBindingForMaster(master, symbolId);
    if (!symbol || binding?.symbolId !== symbolId)
      throw new Error(`No reviewed device to draw ${symbolId} from`);
    return buildInlineDeviceSymbol(
      symbol,
      [0, 0],
      binding.terminals.map((terminal, index) => ({
        n: index + 1,
        name: terminal.targetName.toLowerCase(),
        drawn: terminal.interaction === "canvas",
      })),
      (pinName) =>
        binding.terminals.findIndex(
          (terminal) => terminal.pinName === pinName,
        ) + 1,
    );
  }),
  ...INLINE_PRIMITIVE_DEVICES.map(({ symbolId, offset }) => {
    const symbol = builtInSymbols.find(
      (candidate) => candidate.id === symbolId,
    );
    const descriptor = deviceDescriptor(symbolId);
    if (!symbol || !descriptor)
      throw new Error(`No primitive device to draw ${symbolId} from`);
    return buildInlineDeviceSymbol(
      symbol,
      offset,
      descriptor.pinOrder.map((pinName, index) => ({
        n: index + 1,
        name: pinName.toLowerCase(),
        drawn: true,
      })),
      (pinName) => descriptor.pinOrder.indexOf(pinName) + 1,
    );
  }),
];

/** The reviewed device an inline device symbol's terminals are. */
export function inlineRnlDeviceMaster(row: RnlSymbol): string | undefined {
  return row.inline && row.ac ? INLINE_DEVICES[row.ac] : undefined;
}

/**
 * The variants a package row draws in their base form, defined in the file
 * itself instead, since the published package is fixed: the wide chopper
 * (#2170). Each keeps its row's terminals, its pins where the variant moves
 * them.
 */
const INLINE_VARIANTS: Readonly<Record<string, readonly string[]>> = {
  chopper: ["wide"],
};

function variantOf(row: Pick<RnlSymbol, "ac" | "variant">): {
  symbol: SymbolDefinition;
  variant: SymbolVariant | undefined;
} {
  const symbol = builtInSymbols.find((candidate) => candidate.id === row.ac)!;
  return {
    symbol,
    variant: row.variant
      ? symbol.variants.find((candidate) => candidate.id === row.variant)
      : undefined,
  };
}

export function inlineRnlVariantSymbols(
  rows: readonly RnlSymbol[],
): RnlSymbol[] {
  return Object.entries(INLINE_VARIANTS).flatMap(([ac, variants]) => {
    const base = rows.find(
      (row) => row.ac === ac && row.variant === null && !row.importOnly,
    );
    if (
      !base ||
      base.offset.some((value) => value !== 0) ||
      base.orient !== "R0"
    )
      throw new Error(`No plain RNL row to draw ${ac}'s variants from`);
    return variants.map((id) => {
      const { variant } = variantOf({ ac, variant: id });
      if (!variant) throw new Error(`Unknown variant ${ac}/${id}`);
      return {
        ...base,
        symbol: `$CANVAS_${ac.toUpperCase().replaceAll("-", "_")}_${id.toUpperCase().replaceAll("-", "_")}`,
        package: "",
        inline: true,
        variant: id,
        pins: base.pins.map((pin) => {
          const moved = relocatedPin(variant, pin.acPin);
          return moved
            ? {
                ...pin,
                at: toRnlPoint(moved.at),
                dir: DIRECTION_DEGREES[moved.direction],
              }
            : pin;
        }),
      };
    });
  });
}

/**
 * A symbol the file defines for a body's own interface, binding the call's
 * terminals in its own order; a package row's variant binds them as its row
 * does.
 */
export function inlineInterface(row: RnlSymbol): boolean {
  return (
    row.inline === true &&
    row.variant === null &&
    !INLINE_PRIMITIVE_DEVICES.some((item) => item.symbolId === row.ac)
  );
}

/**
 * Exact candidate artwork and positional pins, using the existing define-symbol
 * op: the artwork as the row's variant draws it, with no lead of a hidden
 * supply. A variant the file defines in its own right, as the wide chopper,
 * draws its own art in its own box (#2170).
 */
export function inlineRnlDefinition(row: RnlSymbol) {
  const { symbol, variant } = variantOf(row);
  const own =
    variant && INLINE_VARIANTS[symbol.id]?.includes(variant.id)
      ? variant
      : undefined;
  const hidden = own
    ? (own.hiddenPrimitiveParts ?? [])
    : (symbol.variants.find(
        (candidate) =>
          candidate.id === (row.variant ?? symbol.defaultVariantId),
      )?.hiddenPrimitiveParts ?? []);
  const drawn = [
    ...symbol.primitives,
    ...(own?.additionalPrimitives ?? []),
  ].filter((primitive) => !primitive.part || !hidden.includes(primitive.part));
  const [ox, oy] = row.offset;
  const prims = drawn.flatMap((primitive) => {
    const shapes = symbolShapes([primitive]);
    if (!shapes)
      throw new Error(`Cannot define inline RNL symbol ${symbol.id}`);
    const width =
      primitive.style?.strokeWidth ??
      razaviTextbookProfile.strokes[primitive.style?.strokeRole ?? "normal"];
    return shapes.map((shape) => ({
      ...shape,
      ...(ox !== 0 || oy !== 0
        ? {
            points: shape.points.map(
              ([px, py]) =>
                [shiftCoord(px, ox), shiftCoord(py, oy)] as [number, number],
            ),
          }
        : {}),
      style: { ...shape.style, linewidth: rnlLength(width) },
    }));
  });
  // A variant's box is its ink with its symbol's own viewBox margin.
  const { x, y, width, height } = own
    ? variantBox(symbol, own)
    : symbol.viewBox;
  const [left, top] = toRnlPoint({ x, y });
  const [right, bottom] = toRnlPoint({ x: x + width, y: y + height });
  const dirNames: Record<number, "right" | "up" | "left" | "down"> = {
    0: "right",
    90: "up",
    180: "left",
    270: "down",
  };
  return {
    name: row.symbol,
    box: [
      shiftCoord(left, ox),
      shiftCoord(bottom, oy),
      shiftCoord(right, ox),
      shiftCoord(top, oy),
    ] as [number, number, number, number],
    pins: row.pins.map((pin) => ({
      terminals: [pin.terminal],
      at: pin.at,
      direction: dirNames[pin.dir ?? 0] ?? "right",
    })),
    prims,
  };
}

/** A local name alone is not evidence that an edited stencil is our symbol. */
export function matchesInlineRnlSymbol(
  row: RnlSymbol,
  actual: RnlSymbolDefinitionView | null | undefined,
): boolean {
  if (!actual) return false;
  return matches(row, inlineRnlDefinition(row), actual);
}

function matches(
  row: RnlSymbol,
  expected: ReturnType<typeof inlineRnlDefinition>,
  actual: RnlSymbolDefinitionView,
): boolean {
  return (
    actual.pins.length === expected.pins.length &&
    actual.prims.length === expected.prims.length &&
    expected.pins.every((pin, index) => {
      const found = actual.pins[index]!;
      return (
        JSON.stringify(found.terminals) ===
          JSON.stringify(pin.terminals.map(String)) &&
        JSON.stringify(found.at) === JSON.stringify(pin.at) &&
        found.dir === row.pins[index]!.dir
      );
    }) &&
    expected.prims.every((primitive, index) => {
      const found = actual.prims[index]!;
      return (
        primitive.shape === found.shape &&
        JSON.stringify(primitive.points) === JSON.stringify(found.points) &&
        sameProperties(primitive.params, found.params) &&
        sameProperties(primitive.style, found.style)
      );
    })
  );
}

/** Snapshot records may reorder keys or represent absent properties as {}. */
function sameProperties(
  expected: Readonly<Record<string, string | number | boolean>> | undefined,
  actual: Readonly<Record<string, string | number | boolean>> | undefined,
): boolean {
  const entries = Object.entries(expected ?? {});
  return (
    entries.length === Object.keys(actual ?? {}).length &&
    entries.every(([key, value]) => actual?.[key] === value)
  );
}

/** A variant's ink, its pins included, inside its symbol's viewBox margin. */
function variantBox(symbol: SymbolDefinition, variant: SymbolVariant) {
  const ink = visibleSymbolInkBounds({ definition: symbol, variant });
  const base = visibleSymbolInkBounds({ definition: symbol });
  const left = base.x - symbol.viewBox.x;
  const top = base.y - symbol.viewBox.y;
  const right = symbol.viewBox.x + symbol.viewBox.width - (base.x + base.width);
  const bottom =
    symbol.viewBox.y + symbol.viewBox.height - (base.y + base.height);
  return {
    x: ink.x - left,
    y: ink.y - top,
    width: ink.width + left + right,
    height: ink.height + top + bottom,
  };
}
