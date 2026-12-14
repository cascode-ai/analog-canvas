import {
  createAnnotationNameClaimReader,
  flattenRichText,
  isFrozenSnapshot,
  transformPoint,
} from "@icm/model";
import type {
  Annotation,
  Point,
  Rect,
  RichTextDocument,
  SchematicDocument,
} from "@icm/model";
import { resolveInstanceSymbol, type SymbolResolver } from "@icm/symbols";
import {
  isSchematicAnnotationVisible,
  resolveAnnotationPresentation,
  type AnnotationPresentation,
} from "./annotation-presentation.js";
import { resolveAnnotationText } from "./annotation-text.js";
import {
  contactRequiresJunctionDot,
  deriveDocumentContactEvidence,
} from "./contact.js";
import { buildDocumentDerivedContext } from "./document-derived-context.js";
import { instanceLabelInkBounds } from "./instance-label-placement.js";
import {
  drawnDraftingTextInkBounds,
  drawnFreeTexts,
  resolveDraftingTextInkBounds,
} from "./drafting-geometry.js";
import { resolveDocumentLogicalNets } from "./logical-net.js";
import { resolveDocumentRoutingGeometry } from "./resolved-route-geometry.js";
import { measureLabelText, richTextMetrics } from "./rich-text-layout.js";
import { intersectSegments } from "./segment-geometry.js";
import {
  buildBoundsSpatialIndex,
  buildDocumentSpatialIndex,
  createMutableBoundsSpatialIndex,
} from "./spatial-index.js";
import {
  objectStyleProfile,
  resolveDocumentStyleProfile,
} from "./style-profile.js";
import {
  partName,
  visiblePinNameBounds,
  type VisualDiagnostic,
} from "./visual.js";

/** Least gap between two labels side by side, about a word space. */
const LABEL_WORD_SPACE = 4;
/** Least gap between two labels one above the other. */
const LABEL_LINE_SPACE = 1;
/**
 * Least white space between a part's name or value and the stroke edge of a
 * wire, rail, junction dot or part drawing (#2619). The default rule keeps
 * its ink 4 units from its own part's points, about 2.8 visible past a
 * 2.4-wide stroke, so it never warns. In the Gallery, labels under 2 units
 * read as written on the wire or the transistor's arrow at a card's size.
 */
export const LABEL_MINIMUM_CLEARANCE = 2;
/** One figure: two parts' labels closer than its width on a row run on. */
const RUN_ON_FIGURE: RichTextDocument = {
  runs: [{ kind: "text", value: "0" }],
};

/**
 * Each placed part's drawn extent as a label sees it: the ink the default
 * placement keeps its gap from (instanceLabelInkBounds), padded by one unit.
 * visibleInstanceBounds falls back to the whole viewBox when a path declares
 * no bounds, which put an inductor's coil 4 units wider than its loops and
 * reported its own default labels as drawn over it (#1299). An adder's sign
 * marks are ink too (#1324).
 */
function labelObstacleBounds(
  document: SchematicDocument,
  resolver: SymbolResolver,
): Array<{ id: string; bounds: Rect; block: boolean }> {
  const padding = 1;
  return document.instances.flatMap((instance) => {
    if (!instance.placement) return [];
    const resolved = resolveInstanceSymbol(resolver, instance);
    if (!resolved) return [];
    const ink = instanceLabelInkBounds(resolved, instance.signalFlowParameters);
    const corners = [
      { x: ink.x - padding, y: ink.y - padding },
      { x: ink.x + ink.width + padding, y: ink.y - padding },
      { x: ink.x - padding, y: ink.y + ink.height + padding },
      { x: ink.x + ink.width + padding, y: ink.y + ink.height + padding },
    ].map((point) =>
      transformPoint(point, instance.placement!.position, instance.placement!),
    );
    const xs = corners.map((point) => point.x);
    const ys = corners.map((point) => point.y);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return [
      {
        id: instance.id,
        bounds: {
          x,
          y,
          width: Math.max(...xs) - x,
          height: Math.max(...ys) - y,
        },
        block: resolved.definition.hierarchicalBlock === true,
      },
    ];
  });
}

/** One bounded read model shared by optional arrangement and Agent observations. */
export function createLabelClearanceContext(
  document: SchematicDocument,
  resolver: SymbolResolver,
) {
  const derived = isFrozenSnapshot(document)
    ? buildDocumentDerivedContext(document, resolver)
    : undefined;
  const style = resolveDocumentStyleProfile(document.presentation);
  const routing =
    derived?.routingGeometry ??
    resolveDocumentRoutingGeometry(document, resolver);
  const logical =
    derived?.logicalNetResolution ?? resolveDocumentLogicalNets(document);
  const grid = document.presentation.grid;
  const readClaims = createAnnotationNameClaimReader(document);
  const measurements = new WeakMap<Annotation, AnnotationPresentation>();
  const measure = (annotation: Annotation, text?: RichTextDocument) => {
    let measured = measurements.get(annotation);
    if (!measured) {
      measured = resolveAnnotationPresentation(
        document,
        resolver,
        annotation,
        style,
        routing,
        logical,
        text,
      );
      measurements.set(annotation, measured);
    }
    return measured;
  };
  // Drawn extents, capitals to subscripts, as VISUAL_LABEL_OVERLAP measures:
  // a line box's extra ascent reached into a label's own part.
  const labels = new Map<string, Rect>();
  const visible: Annotation[] = [];
  for (const annotation of document.annotations) {
    if (annotation.visible === false) continue;
    const text = resolveAnnotationText(
      document,
      annotation,
      logical,
      resolver,
      readClaims,
    );
    if (
      !isSchematicAnnotationVisible(
        document,
        annotation,
        logical,
        text,
        resolver,
      )
    )
      continue;
    visible.push(annotation);
    labels.set(annotation.id, measure(annotation, text).inkBounds);
  }
  // Drafting text is in the way too: a switch's or supply's name arranged onto
  // a note read as one smudge with it (#1323, #2895). Measure drawn text ink so
  // arrange-labels matches VISUAL_LABEL_OVERLAP.
  for (const item of drawnDraftingTextInkBounds(document, resolver, routing)) {
    labels.set(item.id, item.bounds);
  }
  const pinNameIndex = buildBoundsSpatialIndex(
    visiblePinNameBounds(document, resolver, style).map((pin) => ({
      bounds: pin.bounds,
      value: pin,
    })),
    grid * 8,
  );
  const pinOwnersAt = (box: Rect): string[] => [
    ...new Set(
      pinNameIndex
        .queryBounds(box)
        .filter((pin) => overlap(box, pin.bounds))
        .map((pin) => pin.id),
    ),
  ];
  const symbols = labelObstacleBounds(document, resolver);
  const symbolIndex = buildBoundsSpatialIndex(
    symbols.map((s) => ({ bounds: s.bounds, value: s })),
    grid * 8,
  );
  const labelIndex = buildBoundsSpatialIndex(
    [...labels].map(([id, bounds]) => ({ bounds, value: id })),
    grid * 8,
  );
  const segments = (
    derived?.spatialIndex ?? buildDocumentSpatialIndex(document, routing)
  ).routeSegments;
  // A junction dot is wire ink off the wire's line. In a Schmitt trigger
  // drawn through the Agent, M2's name stood 0.2 units from the dot where
  // the input trunk met its gate, and M5's W/L ran 0.4 units into the dot
  // where its output met the feedback gates. A clear label keeps a line's
  // space from a dot. Dots stay out of conflictsAt: text touching a dot
  // reads better than text struck through by a wire, and a caller weighs
  // the two.
  const railIds = new Set(
    document.routes
      .filter((route) => route.presentation === "power-rail")
      .map((route) => route.id),
  );
  const dotReach = style.nodes.junctionRadius + LABEL_LINE_SPACE;
  const contactEvidence =
    derived?.contactEvidence ??
    deriveDocumentContactEvidence(document, resolver, routing);
  const dots = contactEvidence.contacts.flatMap((contact) => {
    const routeIds = contact.incidents.flatMap((incident) =>
      incident.kind === "route" ? [incident.objectId] : [],
    );
    return contactRequiresJunctionDot(contact) &&
      !routeIds.some((id) => railIds.has(id))
      ? [
          {
            point: contact.point,
            ids: routeIds.length ? routeIds : [contact.id],
          },
        ]
      : [];
  });
  const dotIndex = buildBoundsSpatialIndex(
    dots.map((dot) => ({
      bounds: { x: dot.point.x, y: dot.point.y, width: 0, height: 0 },
      value: dot,
    })),
    grid * 8,
  );
  /** The wires whose junction dots come within a line's space of `box`. */
  const dotsAt = (box: Rect) => {
    const nearby = dotIndex.queryBounds({
      x: box.x - dotReach,
      y: box.y - dotReach,
      width: box.width + 2 * dotReach,
      height: box.height + 2 * dotReach,
    });
    const ids = new Set<string>();
    for (const dot of nearby) {
      if (
        Math.hypot(
          Math.max(0, box.x - dot.point.x, dot.point.x - box.x - box.width),
          Math.max(0, box.y - dot.point.y, dot.point.y - box.y - box.height),
        ) < dotReach
      ) {
        for (const id of dot.ids) ids.add(id);
      }
    }
    return [...ids];
  };
  // A handful of accepted moves (or hidden values) in this pass. Avoid
  // rebuilding all geometry for each candidate, and ignore stale index
  // entries for already moved or hidden text.
  const moved = new Map<string, Rect>();
  const movedIndex = createMutableBoundsSpatialIndex<string>(grid * 8);
  const hidden = new Set<string>();
  /** Wires drawn across `box`. */
  const wiresAt = (box: Rect) => {
    const ids = new Set<string>();
    for (const segment of segments.queryBounds(box))
      if (segmentCrossesBox(segment.from, segment.to, box))
        ids.add(segment.routeId);
    return [...ids].sort();
  };
  /** Other labels whose ink meets `box`, grown by `x` and `y` each way. */
  const labelsAt = (box: Rect, annotationId: string, x = 0, y = 0) => {
    const grown = {
      x: box.x - x,
      y: box.y - y,
      width: box.width + 2 * x,
      height: box.height + 2 * y,
    };
    const ids = new Set<string>();
    for (const id of labelIndex.queryBounds(grown))
      if (
        id !== annotationId &&
        !hidden.has(id) &&
        !moved.has(id) &&
        overlap(grown, labels.get(id)!)
      )
        ids.add(id);
    if (moved.size > 0) {
      for (const id of movedIndex.queryBounds(grown)) {
        const bounds = moved.get(id);
        if (
          bounds &&
          id !== annotationId &&
          !hidden.has(id) &&
          overlap(grown, bounds)
        )
          ids.add(id);
      }
    }
    return [...ids];
  };
  /** What a label's ink would meet in `box`, without measuring it there. */
  const conflictsAt = (box: Rect, annotationId: string) => {
    const ids = new Set<string>();
    for (const symbol of symbolIndex.queryBounds(box))
      if (overlap(box, symbol.bounds)) ids.add(symbol.id);
    // Two labels need a word's space between them on a line, and a little
    // between lines: an input Port's name "v_inn" two units before a
    // resistor's "2k" read as "v_inn2k".
    for (const id of labelsAt(
      box,
      annotationId,
      LABEL_WORD_SPACE,
      LABEL_LINE_SPACE,
    ))
      ids.add(id);
    for (const id of wiresAt(box)) ids.add(id);
    return [...ids].sort();
  };
  /** Wires a straight line crosses between its two ends. */
  const crossings = (from: Point, to: Point) => {
    const ids = new Set<string>();
    const span = {
      x: Math.min(from.x, to.x),
      y: Math.min(from.y, to.y),
      width: Math.abs(to.x - from.x),
      height: Math.abs(to.y - from.y),
    };
    for (const segment of segments.queryBounds(span)) {
      const hit = intersectSegments(from, to, segment.from, segment.to);
      if (
        hit?.kind === "crossing" &&
        Math.hypot(hit.point.x - from.x, hit.point.y - from.y) > 1e-6 &&
        Math.hypot(hit.point.x - to.x, hit.point.y - to.y) > 1e-6
      )
        ids.add(segment.routeId);
    }
    return [...ids].sort();
  };
  /**
   * Whether `box` sits inside a closed loop of wire: looking out from its
   * centre, every way meets a wire, or at most one way a part's body, within
   * a few grid squares past its edge. A sideways varactor's name had stood
   * inside its source–drain tie, clear of every wire and still boxed in by
   * them (#1519).
   */
  const enclosedAt = (box: Rect) => {
    const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const reach = grid * 3;
    let bodies = 0;
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const length = (dx ? box.width : box.height) / 2 + reach;
      const end = { x: centre.x + dx * length, y: centre.y + dy * length };
      const span = {
        x: Math.min(centre.x, end.x),
        y: Math.min(centre.y, end.y),
        width: Math.abs(end.x - centre.x),
        height: Math.abs(end.y - centre.y),
      };
      if (
        segments
          .queryBounds(span)
          .some((segment) =>
            intersectSegments(centre, end, segment.from, segment.to),
          )
      )
        continue;
      if (
        symbolIndex
          .queryBounds(span)
          .some((symbol) => segmentCrossesBox(centre, end, symbol.bounds)) &&
        (bodies += 1) === 1
      )
        continue;
      return false;
    }
    return true;
  };
  // What the label diagnostics count as drawn over a label: parts and wires.
  const owners = new Map(symbols.map((symbol) => [symbol.id, symbol.bounds]));
  const obstacles = new Set([
    ...owners.keys(),
    ...document.routes.map((route) => route.id),
  ]);
  const blocks = new Set(
    symbols.filter((symbol) => symbol.block).map((symbol) => symbol.id),
  );
  const byId = new Map(document.annotations.map((a) => [a.id, a]));
  /**
   * The block a label is written inside, as a block's name is centred in
   * its own box: that box is the label's place, not drawn over it. A
   * switched-capacitor DAC's "Bottem plate Ctrl", centred in its block, was
   * reported over the block and repaired out of it (#2619).
   */
  const ownBlockAround = (box: Rect, annotationId: string) => {
    const annotation = byId.get(annotationId);
    const owner =
      annotation?.anchor.kind === "object" &&
      blocks.has(annotation.anchor.objectId)
        ? annotation.anchor.objectId
        : undefined;
    const body = owner && owners.get(owner);
    return body && inside(box, body) ? owner : undefined;
  };
  /** VISUAL_LABEL_CLEARANCE's objects for text at `box`, a dot's wires too. */
  const struckAt = (box: Rect, annotationId: string) => {
    const block = ownBlockAround(box, annotationId);
    return [...new Set([...conflictsAt(box, annotationId), ...dotsAt(box)])]
      .filter((id) => obstacles.has(id) && id !== block)
      .sort();
  };
  // Stroke half-widths: what a label's clearance is measured past. A part's
  // drawing is measured from its points, so its widest stroke counts.
  const wireHalf = style.strokes.wire / 2;
  const railHalf = style.strokes.powerRail / 2;
  const symbolHalf = Math.max(style.strokes.symbol, style.strokes.emphasis) / 2;
  const reachPast =
    LABEL_MINIMUM_CLEARANCE +
    Math.max(railHalf, symbolHalf, style.nodes.junctionRadius);
  /** Whether a label keeps the minimum clearance: a part's name or value. */
  const keepsClearance = (annotationId: string) => {
    const annotation = byId.get(annotationId);
    return (
      (annotation?.kind === "instance-label" ||
        annotation?.kind === "instance-value") &&
      annotation.anchor.kind === "object" &&
      owners.has(annotation.anchor.objectId)
    );
  };
  /**
   * The wires, parts and junction dots' wires a part's name or value at
   * `box` comes within LABEL_MINIMUM_CLEARANCE of, measured from its ink to
   * their stroke edge, with the least such clearance. Those drawn over it
   * are struckAt's, not these. Other labels and free text are none.
   */
  const crowdingAt = (
    box: Rect,
    annotationId: string,
  ): { ids: string[]; clearance: number } => {
    if (!keepsClearance(annotationId)) return { ids: [], clearance: Infinity };
    const struck = new Set(struckAt(box, annotationId));
    const block = ownBlockAround(box, annotationId);
    const grown = {
      x: box.x - reachPast,
      y: box.y - reachPast,
      width: box.width + 2 * reachPast,
      height: box.height + 2 * reachPast,
    };
    const ids = new Set<string>();
    let clearance = Infinity;
    const near = (id: string, gap: number) => {
      if (
        !obstacles.has(id) ||
        struck.has(id) ||
        id === block ||
        gap >= LABEL_MINIMUM_CLEARANCE
      )
        return;
      ids.add(id);
      clearance = Math.min(clearance, Math.max(0, gap));
    };
    for (const segment of segments.queryBounds(grown))
      near(
        segment.routeId,
        segmentRectangleGap(segment.from, segment.to, box) -
          (railIds.has(segment.routeId) ? railHalf : wireHalf),
      );
    for (const symbol of symbolIndex.queryBounds(grown)) {
      const b = symbol.bounds;
      near(
        symbol.id,
        rectangleGap(box, {
          x: b.x + 1,
          y: b.y + 1,
          width: Math.max(0, b.width - 2),
          height: Math.max(0, b.height - 2),
        }) - symbolHalf,
      );
    }
    for (const dot of dotIndex.queryBounds(grown)) {
      const gap =
        Math.hypot(
          Math.max(0, box.x - dot.point.x, dot.point.x - box.x - box.width),
          Math.max(0, box.y - dot.point.y, dot.point.y - box.y - box.height),
        ) - style.nodes.junctionRadius;
      for (const id of dot.ids) near(id, gap);
    }
    return { ids: [...ids].sort(), clearance };
  };
  /** VISUAL_LABEL_OWNER_DISTANCE's gap for an attached label at `box`. */
  const ownerGapAt = (annotation: Annotation, box: Rect) => {
    const owner =
      annotation.anchor.kind === "object"
        ? owners.get(annotation.anchor.objectId)
        : undefined;
    const gap = owner ? rectangleGap(box, owner) : 0;
    return owner && gap > grid * 8 ? gap : undefined;
  };
  const parts = new Set(document.instances.map((instance) => instance.id));
  const rows = new Map<string, RowLabel | undefined>();
  /** A part's upright name or value, as VISUAL_LABEL_RUN_ON reads it. */
  const rowLabel = (annotation: Annotation) => {
    if (rows.has(annotation.id)) return rows.get(annotation.id);
    const row = runOnRowLabel(annotation, parts, style);
    rows.set(annotation.id, row);
    return row;
  };
  const visibleById = new Map(visible.map((a) => [a.id, a]));
  let reach: number | undefined;
  /** The widest figure of any part's label: no run-on reaches further. */
  const runOnReach = () =>
    (reach ??= Math.max(
      0,
      ...visible.map((annotation) => rowLabel(annotation)?.figure ?? 0),
    ));
  /** Other parts' labels `annotation` at `box` reads on into, or they into it. */
  const runsOnAt = (
    annotation: Annotation,
    box: Rect,
    ignore: ReadonlySet<string> = new Set(),
  ) => {
    const row = rowLabel(annotation);
    if (!row) return [];
    const ids = labelsAt(
      box,
      annotation.id,
      Math.max(row.figure, runOnReach()),
      Math.max(row.figure, runOnReach()),
    ).filter((id) => {
      const theirs = visibleById.get(id);
      const other = theirs && !ignore.has(id) && rowLabel(theirs);
      const ink = other && (moved.get(id) ?? labels.get(id));
      return (
        other &&
        ink &&
        other.owner !== row.owner &&
        (runOnGap({ ...row, ink: box }, { ...other, ink }) !== undefined ||
          runOnGap({ ...other, ink }, { ...row, ink: box }) !== undefined)
      );
    });
    return ids.sort();
  };
  /**
   * What the label diagnostics would report of `annotation` drawn with its
   * ink at `box`: VISUAL_LABEL_CLEARANCE's parts and wires, the labels
   * VISUAL_LABEL_OVERLAP would cluster it with, VISUAL_LABEL_OWNER_DISTANCE's
   * gap, VISUAL_LABEL_RUN_ON's labels and VISUAL_LABEL_CROWDED's wires
   * and parts. Labels in `ignore` count as not
   * drawn: a planner moving a group tests each member without the stale
   * places of the others. A spot a planner chooses where a clear one exists
   * raises none of these (#1836).
   */
  const findingsAt = (
    annotation: Annotation,
    box: Rect = measure(annotation).inkBounds,
    ignore: ReadonlySet<string> = new Set(),
  ): LabelSpotFindings => {
    const ownerGap = ownerGapAt(annotation, box);
    return {
      struck: struckAt(box, annotation.id),
      crowded: crowdingAt(box, annotation.id).ids,
      overlapped: [
        ...new Set([...labelsAt(box, annotation.id), ...pinOwnersAt(box)]),
      ]
        .filter((id) => !ignore.has(id))
        .sort(),
      ...(ownerGap === undefined ? {} : { ownerGap }),
      runsOn: runsOnAt(annotation, box, ignore),
    };
  };
  return {
    visible,
    /** The Document's wire geometry this context measured against. */
    routing,
    symbols,
    measure,
    struckAt,
    crowdingAt,
    /** The block whose box a label is written inside, or undefined. */
    ownBlockAround,
    ownerGapAt,
    runsOnAt,
    findingsAt,
    /** Whether `annotation` at `box` raises none of the label findings. */
    clearAt: (
      annotation: Annotation,
      box?: Rect,
      ignore?: ReadonlySet<string>,
    ) => isClearSpot(findingsAt(annotation, box, ignore)),
    conflicts: (annotation: Annotation) =>
      conflictsAt(measure(annotation).inkBounds, annotation.id),
    conflictsAt,
    /** Other labels drawn over `box` itself, not only too close to it. */
    overlapsAt: (box: Rect, annotationId: string) =>
      [
        ...new Set([...labelsAt(box, annotationId), ...pinOwnersAt(box)]),
      ].sort(),
    /** Other labels whose ink comes within `reach` of `box`. */
    labelsWithin: (box: Rect, annotationId: string, reach: number) =>
      labelsAt(box, annotationId, reach, reach)
        .filter((id) => {
          const bounds = hidden.has(id)
            ? undefined
            : (moved.get(id) ?? labels.get(id));
          return bounds !== undefined && rectangleGap(box, bounds) <= reach;
        })
        .sort(),
    /** Where a label or free text is drawn, as moved in this pass. */
    labelBounds: (id: string): Rect | undefined =>
      hidden.has(id) ? undefined : (moved.get(id) ?? labels.get(id)),
    wiresAt,
    dotsAt,
    enclosedAt,
    crossings,
    accept: (a: Annotation) => {
      if (a.visible === false) {
        hidden.add(a.id);
        moved.delete(a.id);
        movedIndex.delete(a.id);
      } else {
        hidden.delete(a.id);
        const inkBounds = measure(a).inkBounds;
        moved.set(a.id, inkBounds);
        movedIndex.set(a.id, inkBounds, a.id);
      }
    },
  };
}

/** Observations only; never part of GUI gestures or transaction acceptance.
 * A label drawn over a wire or a part warns as label over label does
 * (#1105); a label far from its owner is information. */
export function diagnoseLabelClearance(
  document: SchematicDocument,
  resolver: SymbolResolver,
): VisualDiagnostic[] {
  const notes = drawnFreeTexts(document);
  if (!document.annotations.some((a) => a.visible !== false) && !notes.length)
    return [];
  const context = createLabelClearanceContext(document, resolver);
  // Free drawing text struck through by a wire, as a label is (#1323). Text
  // over a part's bounds is left alone: notes inside a block's outline and
  // marks beside a terminal are drawn there on purpose.
  const struck = notes.flatMap((object): VisualDiagnostic[] => {
    const ink = resolveDraftingTextInkBounds(
      document,
      resolver,
      object,
      context.routing,
    );
    const wires = context.wiresAt(ink);
    return wires.length
      ? [
          {
            code: "VISUAL_LABEL_CLEARANCE",
            severity: "warning",
            category: "observation",
            confidence: "low",
            gateEligible: false,
            message:
              "Free text is drawn over a wire; move the text or the wire",
            objectIds: [object.id, ...wires],
            bounds: ink,
            parameters: { conflictingObjectCount: wires.length },
          },
        ]
      : [];
  });
  return [
    ...labelFindings(),
    ...runOnLabels(document, context, resolver),
    ...struck,
  ];

  function labelFindings() {
    return context.visible.flatMap((annotation) => {
      const bounds = context.measure(annotation).inkBounds;
      // Label/label overlap already has a clustered visual diagnostic. Text
      // on a junction dot is on its wires.
      const conflicts = context.struckAt(bounds, annotation.id);
      const gap = context.ownerGapAt(annotation, bounds);
      const diagnostics: VisualDiagnostic[] = [];
      const crowding = conflicts.length
        ? undefined
        : context.crowdingAt(bounds, annotation.id);
      if (crowding?.ids.length)
        diagnostics.push({
          code: "VISUAL_LABEL_CROWDED",
          severity: "warning",
          category: "observation",
          confidence: "low",
          gateEligible: false,
          message: `Label text is ${formatUnits(crowding.clearance)} from a wire or a part's drawing, under the ${LABEL_MINIMUM_CLEARANCE}-unit clearance; arrange or move the label`,
          objectIds: [annotation.id, ...crowding.ids],
          bounds,
          parameters: {
            clearance: Math.round(crowding.clearance * 100) / 100,
            minimumClearance: LABEL_MINIMUM_CLEARANCE,
            conflictingObjectCount: crowding.ids.length,
          },
        });
      if (conflicts.length)
        diagnostics.push({
          code: "VISUAL_LABEL_CLEARANCE",
          severity: "warning",
          category: "observation",
          confidence: "low",
          gateEligible: false,
          message:
            "Label text is drawn over a wire or a part's drawing; move the label or the wire",
          objectIds: [annotation.id, ...conflicts],
          bounds,
          parameters: { conflictingObjectCount: conflicts.length },
        });
      if (gap !== undefined && annotation.anchor.kind === "object")
        diagnostics.push({
          code: "VISUAL_LABEL_OWNER_DISTANCE",
          severity: "info",
          category: "observation",
          confidence: "low",
          gateEligible: false,
          message:
            "Attached label is far from its owner; this may be intentional",
          objectIds: [annotation.id, annotation.anchor.objectId],
          bounds,
          parameters: { gap, reviewThreshold: document.presentation.grid * 8 },
        });
      return diagnostics;
    });
  }
}

/** What the label diagnostics would report of one label at one spot. */
export interface LabelSpotFindings {
  /** Parts and wires drawn over it, a junction dot's wires among them. */
  readonly struck: readonly string[];
  /** Parts and wires, not drawn over it, closer than the minimum clearance. */
  readonly crowded: readonly string[];
  /** Other labels and free text its ink meets. */
  readonly overlapped: readonly string[];
  /** Its gap from its part, where that is past the review threshold. */
  readonly ownerGap?: number;
  /** Other parts' names or values it runs on with along its row. */
  readonly runsOn: readonly string[];
}

/** Whether a spot raises none of the label findings. */
function isClearSpot(findings: LabelSpotFindings): boolean {
  return (
    !findings.struck.length &&
    !findings.crowded.length &&
    !findings.overlapped.length &&
    findings.ownerGap === undefined &&
    !findings.runsOn.length
  );
}

/** A part's name or value, as a run-on reads it. */
interface RowLabel {
  readonly annotation: Annotation;
  readonly owner: string;
  /** A figure's width at the label's size: less between labels runs on. */
  readonly figure: number;
}

/** A part's upright name or value as a run-on reads it, or undefined. */
function runOnRowLabel(
  annotation: Annotation,
  parts: ReadonlySet<string>,
  style: ReturnType<typeof resolveDocumentStyleProfile>,
): RowLabel | undefined {
  const owner =
    annotation.anchor.kind === "object"
      ? annotation.anchor.objectId
      : undefined;
  if (
    (annotation.kind !== "instance-label" &&
      annotation.kind !== "instance-value") ||
    annotation.rotation !== 0 ||
    !owner ||
    !parts.has(owner)
  )
    return undefined;
  const fontSize =
    objectStyleProfile(style, annotation).typography.instanceFontSize *
    (annotation.sizeScale ?? 1);
  return {
    annotation,
    owner,
    figure: measureLabelText(RUN_ON_FIGURE, {
      ...richTextMetrics(style, "label"),
      fontSize,
    }).width,
  };
}

/**
 * The gap at which `right` follows `left` on one row closer than a figure,
 * so the two read as one string, or undefined. Labels drawn over each
 * other are VISUAL_LABEL_OVERLAP's.
 */
function runOnGap(
  left: { readonly ink: Rect; readonly figure: number },
  right: { readonly ink: Rect; readonly figure: number },
): number | undefined {
  const gap = right.ink.x - (left.ink.x + left.ink.width);
  const threshold = Math.max(left.figure, right.figure);
  const top = Math.max(left.ink.y, right.ink.y);
  const bottom = Math.min(
    left.ink.y + left.ink.height,
    right.ink.y + right.ink.height,
  );
  // One row: the two overlap by half a line or more.
  const oneRow =
    bottom - top >= Math.min(left.ink.height, right.ink.height) / 2;
  return gap < 0 || gap >= threshold || !oneRow ? undefined : gap;
}

/**
 * Two parts' names or values on one row, less than a figure apart, read as
 * one string, and a reader pairs a name with the wrong value: C3's 637pF
 * beside C5's 197pF read "637pF 197pF", and an LC ladder's values ran along
 * its bottom row as one (#1412). A part's own labels are left alone, and
 * labels drawn over each other are VISUAL_LABEL_OVERLAP's.
 */
function runOnLabels(
  document: SchematicDocument,
  context: ReturnType<typeof createLabelClearanceContext>,
  resolver: SymbolResolver,
): VisualDiagnostic[] {
  const style = resolveDocumentStyleProfile(document.presentation);
  const parts = new Set(document.instances.map((instance) => instance.id));
  const labels = new Map<string, RowLabel & { readonly ink: Rect }>();
  for (const annotation of context.visible) {
    const row = runOnRowLabel(annotation, parts, style);
    if (row)
      labels.set(annotation.id, {
        ...row,
        ink: context.measure(annotation).inkBounds,
      });
  }
  const reach = Math.max(
    0,
    ...[...labels.values()].map((label) => label.figure),
  );
  const named = ({ annotation, owner }: RowLabel) =>
    `${partName(document, owner)}'s ${
      annotation.kind === "instance-value" ? "value" : "name"
    } "${flattenRichText(resolveAnnotationText(document, annotation, undefined, resolver))}"`;
  const findings: VisualDiagnostic[] = [];
  for (const left of labels.values())
    for (const id of context.labelsWithin(
      left.ink,
      left.annotation.id,
      reach,
    )) {
      const right = labels.get(id);
      if (!right || right.owner === left.owner) continue;
      // Each pair once, read from left to right.
      const gap = runOnGap(left, right);
      if (gap === undefined) continue;
      const threshold = Math.max(left.figure, right.figure);
      const units = Math.round(gap);
      const y = Math.min(left.ink.y, right.ink.y);
      findings.push({
        code: "VISUAL_LABEL_RUN_ON",
        severity: "info",
        category: "observation",
        confidence: "low",
        gateEligible: false,
        message: `${named(left)} and ${named(right)} share a line ${units} unit${units === 1 ? "" : "s"} apart and read as one`,
        objectIds: [left.annotation.id, right.annotation.id],
        bounds: {
          x: left.ink.x,
          y,
          width: right.ink.x + right.ink.width - left.ink.x,
          height:
            Math.max(
              left.ink.y + left.ink.height,
              right.ink.y + right.ink.height,
            ) - y,
        },
        parameters: { gap, reviewThreshold: threshold },
      });
    }
  return findings;
}

function formatUnits(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return `${rounded} unit${rounded === 1 ? "" : "s"}`;
}

/** Distance between a straight segment and a box; 0 when it meets the box. */
function segmentRectangleGap(from: Point, to: Point, box: Rect): number {
  const inside = (p: Point) =>
    p.x >= box.x &&
    p.x <= box.x + box.width &&
    p.y >= box.y &&
    p.y <= box.y + box.height;
  if (inside(from) || inside(to) || segmentCrossesBox(from, to, box)) return 0;
  const corners: Point[] = [
    { x: box.x, y: box.y },
    { x: box.x + box.width, y: box.y },
    { x: box.x + box.width, y: box.y + box.height },
    { x: box.x, y: box.y + box.height },
  ];
  const edges = corners.map((corner, i) => [corner, corners[(i + 1) % 4]!]);
  // A segment along an edge crosses no open box; one through a corner meets it.
  return Math.min(
    ...corners.map((corner) => pointSegmentGap(corner, from, to)),
    ...edges.flatMap(([a, b]) => [
      pointSegmentGap(from, a!, b!),
      pointSegmentGap(to, a!, b!),
    ]),
  );
}

function pointSegmentGap(point: Point, from: Point, to: Point): number {
  const dx = to.x - from.x,
    dy = to.y - from.y;
  const length = dx * dx + dy * dy;
  const t = length
    ? Math.max(
        0,
        Math.min(
          1,
          ((point.x - from.x) * dx + (point.y - from.y) * dy) / length,
        ),
      )
    : 0;
  return Math.hypot(point.x - from.x - t * dx, point.y - from.y - t * dy);
}

/** Whether `a` lies wholly within `b`. */
function inside(a: Rect, b: Rect): boolean {
  return (
    a.x >= b.x &&
    a.y >= b.y &&
    a.x + a.width <= b.x + b.width &&
    a.y + a.height <= b.y + b.height
  );
}

function overlap(a: Rect, b: Rect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}
function rectangleGap(a: Rect, b: Rect): number {
  return Math.hypot(
    Math.max(0, a.x - b.x - b.width, b.x - a.x - a.width),
    Math.max(0, a.y - b.y - b.height, b.y - a.y - a.height),
  );
}
/** Clip any straight segment, including diagonal wires, to the open box. */
function segmentCrossesBox(from: Point, to: Point, box: Rect): boolean {
  let lo = 0,
    hi = 1;
  for (const [start, end, min, max] of [
    [from.x, to.x, box.x, box.x + box.width],
    [from.y, to.y, box.y, box.y + box.height],
  ] as const) {
    const delta = end - start;
    if (delta === 0) {
      if (start <= min || start >= max) return false;
    } else {
      const a = (min - start) / delta,
        b = (max - start) / delta;
      lo = Math.max(lo, Math.min(a, b));
      hi = Math.min(hi, Math.max(a, b));
      if (lo >= hi) return false;
    }
  }
  return lo < hi;
}
