import {
  defaultVddPowerLabelPlacement,
  endpointKey,
  INSTANCE_LABEL_SIDES,
  objectStyleProfile,
  offsetFromPlacement,
  placeUprightInstanceLabel,
  projectPointToSegment,
  resolveDocumentRoutingGeometry,
  resolveNetLabelBinding,
  type InstanceLabelSide,
  type SchematicStyleProfile,
} from "@icm/derived";
import type { Annotation, Point, Rect, SchematicDocument } from "@icm/model";
import type { SchematicEdit } from "@icm/edit-engine";
import type { ResolvedSymbol, SymbolResolver } from "@icm/symbols";
import {
  draggedAnnotationAtPosition,
  type AnnotationDragGeometryContext,
} from "../text-editing/annotation-drag-model";
import {
  annotationAt,
  isCutOffFromOwner,
  isStrayedFromOwner,
  nearbyShifts,
  overlap,
  readOrder,
  rectangleGap,
  sidesOf,
  type LabelClearanceContext,
} from "./label-geometry";

const ESCAPE_REACH_STEPS = 3.5;

export interface EscapableLabel {
  readonly original: Annotation;
  readonly annotation: Annotation;
  readonly slot: "reference" | "value";
  readonly compact: boolean;
  readonly sizeScale: number;
}

function compareTuple(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function sharesOneSide(a: Rect, b: Rect, owner: Rect): boolean {
  const sa = sidesOf(a, owner);
  const sb = sidesOf(b, owner);
  return (
    (sa.left && sb.left) ||
    (sa.right && sb.right) ||
    (sa.above && sb.above) ||
    (sa.below && sb.below)
  );
}

/**
 * Last-resort collision-free placement for an instance's movable labels when
 * normal cohort and unwired-side rules fail and a drawn text still overlaps
 * another text (#2895). Relaxes `wiredSides` and row-alignment tie-breakers
 * while requiring zero text-on-text overlap, zero wire/part strike-through,
 * zero junction-dot overlap, zero crowding/run-on, single-side name-before-value
 * order, and bounded owner association within 3.5 grid steps.
 */
export function planPartTextOverlapEscape(args: {
  document: SchematicDocument;
  resolver: SymbolResolver;
  context: LabelClearanceContext;
  documentProfile: SchematicStyleProfile;
  grid: number;
  instance: SchematicDocument["instances"][number];
  resolved: ResolvedSymbol;
  body: Rect;
  movable: readonly EscapableLabel[];
  fixed: readonly Annotation[];
}): Annotation[] | null {
  const {
    document,
    resolver,
    context,
    documentProfile,
    grid,
    instance,
    resolved,
    body,
    movable,
    fixed,
  } = args;
  if (!movable.length || fixed.length > 0) return null;
  const hasOverlap = movable.some(
    (item) =>
      context.overlapsAt(
        context.measure(item.original).inkBounds,
        item.original.id,
      ).length > 0,
  );
  if (!hasOverlap) return null;

  const ignoreIds = new Set(movable.map((item) => item.original.id));
  const fixedBoxes = fixed.map((item) => context.measure(item).inkBounds);
  const fromPositions = movable.map(
    (item) => context.measure(item.original).position,
  );
  const maxOwnerGap = grid * ESCAPE_REACH_STEPS;
  const shifts: readonly Point[] = [
    { x: 0, y: 0 },
    ...nearbyShifts(grid, 18).filter(
      (s) => Math.hypot(s.x, s.y) <= maxOwnerGap + 1e-6,
    ),
  ];

  const singleValidScore = (
    cand: Annotation,
    fromPos: Point,
    siblingBoxes: readonly Rect[],
  ): readonly [number, number, number, number, number] | null => {
    const ink = context.measure(cand).inkBounds;
    const ownGap = rectangleGap(ink, body);
    if (ownGap > maxOwnerGap) return null;
    if (isStrayedFromOwner(ink, body, instance.id, context)) return null;
    if (siblingBoxes.some((s) => overlap(ink, s))) return null;
    if (context.overlapsAt(ink, cand.id).some((id) => !ignoreIds.has(id)))
      return null;
    if (context.struckAt(ink, cand.id).length > 0) return null;
    if (context.dotsAt(ink).length > 0) return null;
    if (context.enclosedAt(ink)) return null;
    if (!context.clearAt(cand, ink, ignoreIds)) return null;

    const unconflicted = !context
      .conflictsAt(ink, cand.id)
      .some((id) => !ignoreIds.has(id));
    const tier = unconflicted ? 0 : 1;
    const notNearest = context.symbols.some(
      (s) => s.id !== instance.id && rectangleGap(ink, s.bounds) <= ownGap,
    )
      ? 1
      : 0;
    const cutOff = isCutOffFromOwner(ink, body, context) ? 1 : 0;
    const pos = context.measure(cand).position;
    const dist = Math.hypot(pos.x - fromPos.x, pos.y - fromPos.y);
    return [
      tier,
      notNearest,
      cutOff,
      Math.round(ownGap * 10),
      Math.round(dist * 10),
    ] as const;
  };

  const hasValue = movable.some((l) => l.slot === "value" && !l.compact);
  const sideBase = (side: InstanceLabelSide): Annotation[] | null => {
    const built: Annotation[] = [];
    for (const label of movable) {
      const style = objectStyleProfile(documentProfile, label.original);
      const slot = label.compact
        ? "reference"
        : label.slot === "value"
          ? "value"
          : hasValue
            ? "reference-over-value"
            : "reference";
      const placed = placeUprightInstanceLabel(
        instance,
        resolved,
        style,
        { x: 0, y: 0 },
        side,
        grid,
        label.sizeScale,
        slot,
      );
      if (!placed) return null;
      built.push(annotationAt(document, resolver, label.annotation, placed));
    }
    return built;
  };

  const groupBases: Annotation[][] = [
    movable.map((l) => l.annotation),
    ...INSTANCE_LABEL_SIDES.flatMap((side) => {
      const base = sideBase(side);
      return base ? [base] : [];
    }),
  ];

  const refIdx = movable.findIndex((l) => l.slot === "reference");
  const valIdx = movable.findIndex((l) => l.slot === "value");
  const origRefInk =
    refIdx >= 0
      ? context.measure(movable[refIdx]!.original).inkBounds
      : undefined;
  const origValInk =
    valIdx >= 0
      ? context.measure(movable[valIdx]!.original).inkBounds
      : undefined;
  const maxPairGap = Math.max(
    grid,
    origRefInk && origValInk ? rectangleGap(origRefInk, origValInk) : 0,
  );

  let bestGroup: {
    cand: Annotation[];
    score: readonly [number, number, number, number, number];
  } | null = null;

  for (const base of groupBases) {
    const basePos = base.map((label) => context.measure(label).position);
    for (const shift of shifts) {
      const cand = base.map((label, idx) => {
        const bp = basePos[idx] ?? { x: 0, y: 0 };
        const target = movable[idx]?.annotation ?? label;
        return annotationAt(document, resolver, target, {
          position: { x: bp.x + shift.x, y: bp.y + shift.y },
          alignment: label.alignment,
        });
      });
      const boxes = cand.map((item) => context.measure(item).inkBounds);
      if (refIdx >= 0 && valIdx >= 0) {
        const refBox = boxes[refIdx];
        const valBox = boxes[valIdx];
        if (
          refBox &&
          valBox &&
          (!readOrder(refBox, valBox).nameFirst ||
            !sharesOneSide(refBox, valBox, body) ||
            rectangleGap(refBox, valBox) > maxPairGap + 1e-6)
        )
          continue;
      }
      let tier = 0;
      let notNearest = 0;
      let cutOff = 0;
      let maxGap = 0;
      let maxDist = 0;
      let ok = true;
      for (let i = 0; i < cand.length; i++) {
        const item = cand[i];
        const fromPos = fromPositions[i];
        if (!item || !fromPos) continue;
        const siblings = [
          ...fixedBoxes,
          ...boxes.filter((_, other) => other !== i),
        ];
        const itemScore = singleValidScore(item, fromPos, siblings);
        if (!itemScore) {
          ok = false;
          break;
        }
        tier = Math.max(tier, itemScore[0]);
        notNearest += itemScore[1];
        cutOff += itemScore[2];
        maxGap = Math.max(maxGap, itemScore[3]);
        maxDist = Math.max(maxDist, itemScore[4]);
      }
      if (!ok) continue;
      const score = [tier, notNearest, cutOff, maxGap, maxDist] as const;
      if (!bestGroup || compareTuple(score, bestGroup.score) < 0) {
        bestGroup = { cand, score };
        if (tier === 0 && notNearest === 0 && cutOff === 0 && maxDist <= 100)
          break;
      }
    }
  }
  return bestGroup ? bestGroup.cand : null;
}

function isDefaultSupplyPowerLabel(
  document: SchematicDocument,
  resolver: SymbolResolver,
  context: LabelClearanceContext,
  grid: number,
  instanceId: string,
  label: Annotation,
): boolean {
  const instance = document.instances.find((item) => item.id === instanceId);
  if (!instance) return false;
  const resolved = resolver.resolve(
    instance.symbolId,
    instance.symbolVariantId,
  );
  if (!resolved) return false;
  const current = context.measure(label);
  const place = { position: current.position, alignment: label.alignment };
  const beside = defaultVddPowerLabelPlacement(instance, resolved, grid);
  if (beside && !offsetFromPlacement(place, beside)) return true;
  if (instance.symbolId === "vdd-port") {
    const bar = context.symbols.find((s) => s.id === instanceId)?.bounds;
    if (bar) {
      const clearOfBar = bar.y - grid / 2;
      const overDraft = annotationAt(document, resolver, label, {
        position: { x: bar.x + bar.width / 2, y: clearOfBar },
        alignment: "middle",
      });
      const overInk = context.measure(overDraft).inkBounds;
      const overPos = {
        x: bar.x + bar.width / 2,
        y: clearOfBar - (overInk.y + overInk.height - clearOfBar),
      };
      if (
        !offsetFromPlacement(place, { position: overPos, alignment: "middle" })
      )
        return true;
    }
  }
  return false;
}

/**
 * Slides or nudges unlocked upright colliding `net-label` and `power-label`
 * annotations onto nearby clear spots within 3.5 grid steps of their owner
 * while preserving their exact electrical Net binding (#2895). Reads and
 * updates `edits` in place so earlier supply-name moves in the same pass are
 * never clobbered by stale pre-pass coordinates.
 */
export function applyCollidingNetAndPowerLabelRepairs(args: {
  document: SchematicDocument;
  resolver: SymbolResolver;
  context: LabelClearanceContext;
  grid: number;
  inScopeInstanceIds: ReadonlySet<string>;
  includeManual: boolean;
  edits: SchematicEdit[];
}): void {
  const {
    document,
    resolver,
    context,
    grid,
    inScopeInstanceIds,
    includeManual,
    edits,
  } = args;
  const routingGeometry = resolveDocumentRoutingGeometry(document, resolver);
  const routeGeometryRecords = document.routes.flatMap((route) => {
    const geometry = routingGeometry.routes.get(route.id);
    return geometry ? [{ route, geometry }] : [];
  });
  const dragContext: AnnotationDragGeometryContext = {
    document,
    resolver,
    annotationGrid: 1,
    routingGeometry,
    routeGeometryRecords,
  };

  const plannedIndexById = new Map<string, number>();
  const plannedById = new Map<string, Annotation>();
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (edit?.kind === "upsert_schematic_annotation") {
      plannedIndexById.set(edit.annotation.id, i);
      plannedById.set(edit.annotation.id, edit.annotation);
    }
  }

  const allPlacedInScope = document.instances.every(
    (item) => !item.placement || inScopeInstanceIds.has(item.id),
  );
  const inScopeOwnedLabelIds = new Set(
    context.visible
      .filter(
        (ann) =>
          ann.anchor.kind === "object" &&
          inScopeInstanceIds.has(ann.anchor.objectId),
      )
      .map((ann) => ann.id),
  );
  const instanceIds = new Set(document.instances.map((item) => item.id));
  const maxReach = grid * ESCAPE_REACH_STEPS;
  const boundedShifts = nearbyShifts(grid, 18).filter(
    (s) => Math.hypot(s.x, s.y) <= maxReach + 1e-6,
  );

  for (const raw of context.visible) {
    const label = plannedById.get(raw.id) ?? raw;
    if (
      (label.kind !== "net-label" && label.kind !== "power-label") ||
      !label.netId ||
      label.locked ||
      label.rotation !== 0
    )
      continue;

    if (!includeManual && label.kind === "net-label") continue;

    const ownerInstanceId =
      label.anchor.kind === "object" && instanceIds.has(label.anchor.objectId)
        ? label.anchor.objectId
        : null;
    if (ownerInstanceId !== null) {
      if (!inScopeInstanceIds.has(ownerInstanceId)) continue;
      if (
        !includeManual &&
        !plannedById.has(raw.id) &&
        !isDefaultSupplyPowerLabel(
          document,
          resolver,
          context,
          grid,
          ownerInstanceId,
          raw,
        )
      )
        continue;
    } else {
      if (!includeManual) continue;
      if (!allPlacedInScope) {
        const currentInk = context.measure(label).inkBounds;
        const overlapsScoped = context
          .overlapsAt(currentInk, label.id)
          .some((id) => inScopeOwnedLabelIds.has(id));
        if (!overlapsScoped) continue;
      }
    }

    const currentMeasured = context.measure(label);
    const currentInk = currentMeasured.inkBounds;
    if (context.overlapsAt(currentInk, label.id).length === 0) continue;

    const origPos = currentMeasured.position;
    const ownerBody = ownerInstanceId
      ? context.symbols.find((s) => s.id === ownerInstanceId)?.bounds
      : undefined;
    const origBinding = resolveNetLabelBinding(
      document,
      resolver,
      label,
      routingGeometry,
    );

    const seenPoints = new Set<string>();
    const candidates: Point[] = [];
    const pushCandidate = (pt: Point) => {
      const p = { x: Math.round(pt.x), y: Math.round(pt.y) };
      if (p.x === Math.round(origPos.x) && p.y === Math.round(origPos.y))
        return;
      const key = `${p.x},${p.y}`;
      if (seenPoints.has(key)) return;
      seenPoints.add(key);
      candidates.push(p);
    };

    for (const shift of boundedShifts) {
      pushCandidate({ x: origPos.x + shift.x, y: origPos.y + shift.y });
    }

    const attachedRouteId =
      label.anchor.kind === "route"
        ? label.anchor.routeId
        : origBinding?.routeId;
    const attachedGeom = attachedRouteId
      ? routingGeometry.routes.get(attachedRouteId)
      : undefined;
    if (attachedGeom) {
      for (const seg of attachedGeom.segments) {
        const dx = seg.to.x - seg.from.x;
        const dy = seg.to.y - seg.from.y;
        const len = Math.hypot(dx, dy);
        if (len < 1) continue;
        const ux = dx / len;
        const uy = dy / len;
        const nx = -uy;
        const ny = ux;
        const steps = Math.max(2, Math.floor(len / 5));
        for (let s = 1; s < steps; s++) {
          const t = s / steps;
          const bx = seg.from.x + dx * t;
          const by = seg.from.y + dy * t;
          for (const offset of [-6, 6, -10, 10, -14, 14, -18, 18]) {
            pushCandidate({
              x: bx + nx * offset,
              y: by + ny * offset,
            });
          }
        }
      }
    }

    candidates.sort(
      (a, b) =>
        Math.hypot(a.x - origPos.x, a.y - origPos.y) -
        Math.hypot(b.x - origPos.x, b.y - origPos.y),
    );

    let best: {
      annotation: Annotation;
      score: readonly [number, number, number];
    } | null = null;

    for (const pos of candidates) {
      const cand: Annotation = {
        ...draggedAnnotationAtPosition(dragContext, label, pos),
        alignment: label.alignment,
      };
      const measured = context.measure(cand);
      const ink = measured.inkBounds;
      if (ownerBody && ownerInstanceId) {
        const ownGap = rectangleGap(ink, ownerBody);
        if (ownGap > maxReach) continue;
        if (isStrayedFromOwner(ink, ownerBody, ownerInstanceId, context))
          continue;
      } else if (attachedGeom && attachedGeom.segments.length > 0) {
        const centerPt = {
          x: ink.x + ink.width / 2,
          y: ink.y + ink.height / 2,
        };
        const minSegDistSq = Math.min(
          ...attachedGeom.segments.map(
            (seg) =>
              projectPointToSegment(centerPt, seg.from, seg.to)
                ?.distanceSquared ?? Number.POSITIVE_INFINITY,
          ),
        );
        if (Math.sqrt(minSegDistSq) > maxReach) continue;
      } else if (
        Math.hypot(
          measured.position.x - origPos.x,
          measured.position.y - origPos.y,
        ) >
        maxReach + 1e-6
      ) {
        continue;
      }

      if (label.anchor.kind === "route") {
        if (
          cand.anchor.kind !== "route" ||
          cand.anchor.routeId !== label.anchor.routeId
        )
          continue;
      }
      if (origBinding) {
        const nextBinding = resolveNetLabelBinding(
          document,
          resolver,
          cand,
          routingGeometry,
        );
        if (
          !nextBinding ||
          nextBinding.netId !== origBinding.netId ||
          nextBinding.routeId !== origBinding.routeId ||
          endpointKey(nextBinding.endpoint) !==
            endpointKey(origBinding.endpoint)
        )
          continue;
      }
      if (context.overlapsAt(ink, cand.id).length > 0) continue;
      if (context.struckAt(ink, cand.id).length > 0) continue;
      if (context.dotsAt(ink).length > 0) continue;
      if (context.enclosedAt(ink)) continue;

      const conflictFree =
        context.conflictsAt(ink, cand.id).length === 0 ? 0 : 1;
      const keptRoute =
        label.anchor.kind !== "route" || cand.anchor.kind === "route" ? 0 : 1;
      const dist = Math.round(
        Math.hypot(
          measured.position.x - origPos.x,
          measured.position.y - origPos.y,
        ) * 10,
      );
      const score = [conflictFree, keptRoute, dist] as const;
      if (!best || compareTuple(score, best.score) < 0) {
        best = { annotation: cand, score };
        if (score[0] === 0 && score[1] === 0) break;
      }
    }

    if (best) {
      context.accept(best.annotation);
      const priorIdx = plannedIndexById.get(raw.id);
      if (JSON.stringify(best.annotation) === JSON.stringify(raw)) {
        if (priorIdx !== undefined) {
          edits.splice(priorIdx, 1);
          plannedIndexById.delete(raw.id);
          plannedById.delete(raw.id);
          // Re-index subsequent entries after removal
          for (const [k, idx] of plannedIndexById) {
            if (idx > priorIdx) plannedIndexById.set(k, idx - 1);
          }
        }
      } else if (priorIdx !== undefined) {
        edits[priorIdx] = {
          kind: "upsert_schematic_annotation",
          annotation: best.annotation,
        };
        plannedById.set(raw.id, best.annotation);
      } else {
        plannedIndexById.set(raw.id, edits.length);
        plannedById.set(raw.id, best.annotation);
        edits.push({
          kind: "upsert_schematic_annotation",
          annotation: best.annotation,
        });
      }
    }
  }
}
