import {
  CellSymbolPresentationSchema,
  equalJsonValue,
  type CellSymbolPinPlacement,
  type CellSymbolPresentation,
  type CellSymbolSide,
  type Point,
} from "@icm/model";
import {
  createBlockSymbol,
  hierarchicalBlockBodySize,
  hierarchicalBlockPinSlots,
  type BlockSymbolLayout,
  type CellSymbolPinPitch,
} from "@icm/symbols";

export type { CellSymbolPinPitch };
export type CellSymbolBodySize = NonNullable<
  CellSymbolPresentation["minimumBodySize"]
>;
export type CellSymbolGrip =
  CellSymbolSide | "north-west" | "north-east" | "south-west" | "south-east";
export type BlockSymbolLayoutAction =
  | { kind: "resize"; grip: CellSymbolGrip; point: Point }
  | {
      kind: "move-pins";
      terminalIds: readonly string[];
      delta: Point;
      side?: CellSymbolSide;
      pitch?: CellSymbolPinPitch;
    }
  | {
      kind: "arrange-pins";
      terminalIds: readonly string[];
      side: CellSymbolSide;
    }
  | { kind: "space-pins"; terminalIds: readonly string[] }
  | {
      kind: "pack-pins";
      terminalIds?: readonly string[];
      pitch?: CellSymbolPinPitch;
    };
export type BlockSymbolLayoutProposal =
  | { ok: true; changed: boolean; presentation: CellSymbolPresentation }
  | { ok: false; reason: string };

const snap = (value: number, grid = 10) => Math.round(value / grid) * grid + 0;
const vertical = (side: CellSymbolSide) => side === "west" || side === "east";

/**
 * Infer a Cell symbol's active side-pin pitch: 40 only when at least one side
 * has three or more pins uniformly spaced 40 apart and no side has a tighter
 * adjacent gap (so a 2-pin 40-unit gap on a 20-pitch block still defaults to
 * closing the gap at 20; #2886).
 */
export function inferCellSymbolPinPitch(
  slots: readonly Pick<CellSymbolPinPlacement, "side" | "offset">[],
): CellSymbolPinPitch {
  const bySide = new Map<CellSymbolSide, number[]>();
  for (const slot of slots) {
    const offsets = bySide.get(slot.side);
    if (offsets) offsets.push(slot.offset);
    else bySide.set(slot.side, [slot.offset]);
  }
  let hasUniformFortySide = false;
  for (const offsets of bySide.values()) {
    if (offsets.length < 2) continue;
    offsets.sort((a, b) => a - b);
    let allForty = offsets.length >= 3;
    for (let index = 1; index < offsets.length; index++) {
      const prev = offsets[index - 1] ?? 0;
      const curr = offsets[index] ?? 0;
      const gap = curr - prev;
      if (gap < 40) return 20;
      if (gap !== 40) allForty = false;
    }
    if (allForty) hasUniformFortySide = true;
  }
  return hasUniformFortySide ? 40 : 20;
}

function fitBoundsAxis(
  center: number,
  targetSpan: number,
  offsets: readonly number[],
): [number, number] {
  const half = snap(targetSpan / 2, 10);
  const mid = snap(center, 10);
  let low = mid - half;
  let high = low + targetSpan;
  for (const offset of offsets) {
    if (offset - 10 < low) low = offset - 10;
    if (offset + 10 > high) high = offset + 10;
  }
  return [low, high];
}

/** One geometry proposal for pointer feedback and atomic Project commits. */
export function proposeBlockSymbolLayout(
  layout: BlockSymbolLayout,
  action: BlockSymbolLayoutAction,
): BlockSymbolLayoutProposal {
  const symbol = createBlockSymbol(layout);
  const polygon = symbol.primitives.find((item) => item.kind === "polygon");
  if (!polygon || polygon.kind !== "polygon")
    return { ok: false, reason: "Cell has no editable body" };
  const hadExplicitBounds = Boolean(layout.presentation?.bodyBounds);
  let useExplicitBounds = hadExplicitBounds || action.kind !== "pack-pins";
  const bodyBounds = {
    left: Math.min(...polygon.points.map((point) => point.x)),
    right: Math.max(...polygon.points.map((point) => point.x)),
    top: Math.min(...polygon.points.map((point) => point.y)),
    bottom: Math.max(...polygon.points.map((point) => point.y)),
  };
  const initialWidth = bodyBounds.right - bodyBounds.left;
  const initialHeight = bodyBounds.bottom - bodyBounds.top;
  let minimumBodySize = layout.presentation?.minimumBodySize;
  let pinPlacements = hierarchicalBlockPinSlots(
    layout.terminals,
    layout.presentation,
  );
  if (action.kind === "resize") {
    const { grip, point } = action;
    if (grip.includes("west")) bodyBounds.left = snap(point.x);
    if (grip.includes("east")) bodyBounds.right = snap(point.x);
    if (grip.includes("north")) bodyBounds.top = snap(point.y);
    if (grip.includes("south")) bodyBounds.bottom = snap(point.y);
  } else if (action.kind === "pack-pins") {
    const pitch = action.pitch ?? 20;
    if (pitch !== 20 && pitch !== 40)
      return { ok: false, reason: "Pin pitch must be 20 or 40" };
    let targetSides: readonly CellSymbolSide[];
    if (action.terminalIds?.length) {
      const ids = new Set(action.terminalIds);
      const selected = pinPlacements.filter((pin) => ids.has(pin.terminalId));
      if (selected.length !== ids.size)
        return { ok: false, reason: "Select existing Cell pins first" };
      targetSides = [...new Set(selected.map((pin) => pin.side))];
    } else {
      targetSides = ["west", "east", "north", "south"];
    }
    const centerX = hadExplicitBounds
      ? snap((bodyBounds.left + bodyBounds.right) / 2, 10)
      : 0;
    const centerY = hadExplicitBounds
      ? snap((bodyBounds.top + bodyBounds.bottom) / 2, 10)
      : 0;
    const packedById = new Map<
      string,
      { terminalId: string; side: CellSymbolSide; offset: number }
    >();
    for (const side of targetSides) {
      const sidePins = pinPlacements
        .filter((pin) => pin.side === side)
        .sort((a, b) => a.offset - b.offset);
      if (!sidePins.length) continue;
      const center = vertical(side) ? centerY : centerX;
      const start = snap(center - ((sidePins.length - 1) * pitch) / 2);
      sidePins.forEach((pin, index) => {
        packedById.set(pin.terminalId, {
          ...pin,
          offset: start + index * pitch,
        });
      });
    }
    pinPlacements = pinPlacements.map(
      (pin) => packedById.get(pin.terminalId) ?? pin,
    );
    const {
      minimumBodySize: _oldMin,
      bodyBounds: _oldBounds,
      ...unsized
    } = layout.presentation ?? {};
    const centeredPlacements = pinPlacements.map((pin) => ({
      ...pin,
      offset: pin.offset - (vertical(pin.side) ? centerY : centerX),
    }));
    const fitted = hierarchicalBlockBodySize(
      layout.terminals,
      { ...unsized, pinPlacements: centeredPlacements },
      { fitNames: true },
    );
    const packedVertical = targetSides.some(vertical);
    const packedHorizontal = targetSides.some((side) => !vertical(side));
    if (!hadExplicitBounds) {
      useExplicitBounds = false;
      minimumBodySize = {
        width: packedHorizontal ? fitted.width : initialWidth,
        height: packedVertical ? fitted.height : initialHeight,
      };
    } else {
      if (packedVertical) {
        const vertOffsets = pinPlacements
          .filter((pin) => vertical(pin.side))
          .map((pin) => pin.offset);
        const [top, bottom] = fitBoundsAxis(
          centerY,
          fitted.height,
          vertOffsets,
        );
        bodyBounds.top = top;
        bodyBounds.bottom = bottom;
      }
      if (packedHorizontal) {
        const horizOffsets = pinPlacements
          .filter((pin) => !vertical(pin.side))
          .map((pin) => pin.offset);
        const [left, right] = fitBoundsAxis(
          centerX,
          fitted.width,
          horizOffsets,
        );
        bodyBounds.left = left;
        bodyBounds.right = right;
      }
      if (minimumBodySize) {
        minimumBodySize = {
          width: bodyBounds.right - bodyBounds.left,
          height: bodyBounds.bottom - bodyBounds.top,
        };
      }
    }
  } else {
    const ids = new Set(action.terminalIds);
    const selected = pinPlacements.filter((pin) => ids.has(pin.terminalId));
    if (!selected.length || selected.length !== ids.size)
      return { ok: false, reason: "Select existing Cell pins first" };
    if (action.kind === "move-pins") {
      if (action.side && new Set(selected.map((pin) => pin.side)).size > 1)
        return {
          ok: false,
          reason: "Arrange mixed-side pins on an explicit side first",
        };
      const groupStep = selected.length > 1 ? (action.pitch ?? 10) : 10;
      pinPlacements = pinPlacements.map((pin) => {
        if (!ids.has(pin.terminalId)) return pin;
        const side = action.side ?? pin.side;
        const sameSide = side === pin.side;
        const rawDelta = vertical(side) ? action.delta.y : action.delta.x;
        return {
          ...pin,
          side,
          offset: pin.offset + snap(rawDelta, sameSide ? groupStep : 10),
        };
      });
    } else {
      const sides = new Set(selected.map((pin) => pin.side));
      if (
        action.kind === "space-pins" &&
        (sides.size !== 1 || selected.length < 3)
      )
        return {
          ok: false,
          reason: "Equal spacing needs at least three pins on one side",
        };
      const order = ["west", "north", "east", "south"];
      selected.sort(
        (a, b) =>
          order.indexOf(a.side) - order.indexOf(b.side) || a.offset - b.offset,
      );
      const first = selected[0];
      const last = selected.at(-1);
      if (!first || !last)
        return { ok: false, reason: "Select existing Cell pins first" };
      const side = action.kind === "arrange-pins" ? action.side : first.side;
      const span =
        sides.size === 1
          ? last.offset - first.offset
          : (selected.length - 1) * 20;
      const start =
        action.kind === "arrange-pins"
          ? snap(
              (vertical(side)
                ? bodyBounds.top + bodyBounds.bottom
                : bodyBounds.left + bodyBounds.right) /
                2 -
                span / 2,
            )
          : first.offset;
      const step =
        action.kind === "arrange-pins"
          ? 20
          : (last.offset - start) / (selected.length - 1);
      if (step < 10 || step % 10 !== 0)
        return {
          ok: false,
          reason:
            "Equal spacing must leave distinct 10-unit grid slots; adjust the outer pins first",
        };
      const arranged = new Map(
        selected.map((pin, index) => [
          pin.terminalId,
          {
            ...pin,
            side,
            offset:
              action.kind === "arrange-pins" && sides.size === 1
                ? start + pin.offset - first.offset
                : start + index * step,
          },
        ]),
      );
      pinPlacements = pinPlacements.map(
        (pin) => arranged.get(pin.terminalId) ?? pin,
      );
    }
  }
  const occupied = new Set<string>();
  for (const pin of pinPlacements) {
    const key = `${pin.side}:${pin.offset}`;
    if (occupied.has(key))
      return {
        ok: false,
        reason: `Pin slot ${key} is occupied; nothing changed`,
      };
    occupied.add(key);
  }
  const {
    bodyBounds: _prevBounds,
    minimumBodySize: _prevMin,
    ...rest
  } = layout.presentation ?? {};
  const presentation: CellSymbolPresentation = {
    ...rest,
    ...(minimumBodySize ? { minimumBodySize } : {}),
    ...(useExplicitBounds ? { bodyBounds } : {}),
    pinPlacements,
  };
  const parsed = CellSymbolPresentationSchema.safeParse(presentation);
  if (!parsed.success)
    return {
      ok: false,
      reason: parsed.error.issues[0]?.message ?? "Invalid Cell symbol layout",
    };
  const changed = !equalJsonValue(parsed.data, layout.presentation);
  return { ok: true, changed, presentation: parsed.data };
}

/**
 * A block resized to `size` (the editor's resize and the Agent's
 * set-cell-symbol-size, #1879): the size is stored as the body's minimum, and
 * explicit edges keep their top-left corner.
 */
export function resizeCellSymbolPresentation(
  presentation: CellSymbolPresentation | undefined,
  size: CellSymbolBodySize,
): CellSymbolPresentation {
  const { width, height } = size;
  return {
    ...presentation,
    ...(presentation?.bodyBounds
      ? {
          bodyBounds: {
            ...presentation.bodyBounds,
            right: presentation.bodyBounds.left + width,
            bottom: presentation.bodyBounds.top + height,
          },
        }
      : {}),
    minimumBodySize: { width, height },
  };
}
