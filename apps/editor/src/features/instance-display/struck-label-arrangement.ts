import {
  buildDocumentDerivedContext,
  createLabelClearanceContext,
  resolveDocumentRoutingGeometry,
} from "@icm/derived";
import { executeTransaction, type SchematicEdit } from "@icm/edit-engine";
import {
  isFrozenSnapshot,
  junctionElectricalEndpoints,
  routeElectricalConnections,
  routeEnd,
  type Annotation,
  type Rect,
  type SchematicDocument,
} from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";

import {
  arrangeInstanceLabels,
  partLabelOf,
  type ArrangeInstanceLabelsOptions,
} from "./arrange-instance-labels";
import {
  isIsolatedInstanceNeighborhood,
  placedInstanceEnvelope,
  pointsEnvelope,
  rectsOverlap,
} from "./instance-neighborhood";

/** The part a label belongs to: a part's name or value, or a Pin's name. */
function ownerOf(
  label: Annotation,
  visible: readonly Annotation[],
): string | null {
  if (label.binding?.kind === "cell-terminal-name")
    return label.anchor.kind === "object" ? label.anchor.objectId : null;
  return partLabelOf(label, visible)?.instanceId ?? null;
}

/**
 * The labels a wire or a part is drawn over, or crowds, as
 * VISUAL_LABEL_CLEARANCE and VISUAL_LABEL_CROWDED report them, with the
 * parts they belong to. A part counts as well as a
 * wire: a Cell whose Pins moved can draw its block taller, over the name
 * that stood under it.
 */
function isLabelStruck(
  context: ReturnType<typeof createLabelClearanceContext>,
  label: Annotation,
): boolean {
  const ink = context.measure(label).inkBounds;
  return (
    context.struckAt(ink, label.id).length > 0 ||
    context.crowdingAt(ink, label.id).ids.length > 0
  );
}

/**
 * Labels a change newly draws a wire or a part over, arranged clear as
 * `arrange-labels` would place them (#1366).
 */
export function arrangeNewlyStruckLabels(
  before: { document: SchematicDocument; resolver: SymbolResolver },
  after: SchematicDocument,
  resolver: SymbolResolver,
  options: Pick<ArrangeInstanceLabelsOptions, "rowsOnly"> = {},
): SchematicEdit[] {
  if (!after.annotations.some((annotation) => annotation.visible !== false)) {
    return [];
  }
  const sameResolver = before.resolver === resolver;
  const dirtyBounds: Rect[] = [];
  const changedObjectIds = new Set<string>();
  const changedAnnotationIds = new Set<string>();
  const beforeAnnById = new Map(
    before.document.annotations.map((ann) => [ann.id, ann]),
  );

  if (sameResolver) {
    const pad = 20;
    const beforeInstById = new Map(
      before.document.instances.map((inst) => [inst.id, inst]),
    );
    const afterInstIds = new Set<string>();
    for (const inst of after.instances) {
      afterInstIds.add(inst.id);
      const prev = beforeInstById.get(inst.id);
      if (prev !== inst) {
        changedObjectIds.add(inst.id);
        const afterBox = placedInstanceEnvelope(inst, resolver, pad);
        if (afterBox) dirtyBounds.push(afterBox);
        if (prev) {
          const prevBox = placedInstanceEnvelope(prev, before.resolver, pad);
          if (prevBox) dirtyBounds.push(prevBox);
        }
      }
    }
    for (const prev of before.document.instances) {
      if (!afterInstIds.has(prev.id)) {
        changedObjectIds.add(prev.id);
        const prevBox = placedInstanceEnvelope(prev, before.resolver, pad);
        if (prevBox) dirtyBounds.push(prevBox);
      }
    }

    const beforeJuncById = new Map(
      before.document.junctions.map((junc) => [junc.id, junc]),
    );
    const afterJuncIds = new Set<string>();
    for (const junc of after.junctions) {
      afterJuncIds.add(junc.id);
      const prev = beforeJuncById.get(junc.id);
      if (prev !== junc) {
        changedObjectIds.add(junc.id);
        const afterBox = pointsEnvelope([junc.position], pad);
        if (afterBox) dirtyBounds.push(afterBox);
        if (prev) {
          const prevBox = pointsEnvelope([prev.position], pad);
          if (prevBox) dirtyBounds.push(prevBox);
        }
      }
    }
    for (const prev of before.document.junctions) {
      if (!afterJuncIds.has(prev.id)) {
        changedObjectIds.add(prev.id);
        const prevBox = pointsEnvelope([prev.position], pad);
        if (prevBox) dirtyBounds.push(prevBox);
      }
    }

    const routeTouchesChangedEndpoint = (
      route: SchematicDocument["routes"][number],
    ) =>
      [
        route.start,
        routeEnd(route),
        ...routeElectricalConnections(route).flatMap((edge) => edge.endpoints),
      ].some((ep) =>
        ep.kind === "terminal"
          ? changedObjectIds.has(ep.instanceId)
          : changedObjectIds.has(ep.junctionId),
      );

    const beforeRouteById = new Map(
      before.document.routes.map((route) => [route.id, route]),
    );
    let beforeRouting:
      ReturnType<typeof resolveDocumentRoutingGeometry> | undefined;
    const getBeforeRouting = () => {
      beforeRouting ??= isFrozenSnapshot(before.document)
        ? buildDocumentDerivedContext(before.document, before.resolver)
            .routingGeometry
        : resolveDocumentRoutingGeometry(before.document, before.resolver);
      return beforeRouting;
    };
    const changedAfterRouteIds: string[] = [];
    const afterRouteIds = new Set<string>();
    for (const route of after.routes) {
      afterRouteIds.add(route.id);
      const prev = beforeRouteById.get(route.id);
      if (prev !== route || routeTouchesChangedEndpoint(route)) {
        changedObjectIds.add(route.id);
        changedAfterRouteIds.push(route.id);
        if (prev) {
          const pts = getBeforeRouting().routes.get(prev.id)?.centerline;
          const prevBox = pts ? pointsEnvelope(pts, pad) : undefined;
          if (prevBox) dirtyBounds.push(prevBox);
        }
      }
    }
    for (const prev of before.document.routes) {
      if (!afterRouteIds.has(prev.id)) {
        changedObjectIds.add(prev.id);
        const pts = getBeforeRouting().routes.get(prev.id)?.centerline;
        const prevBox = pts ? pointsEnvelope(pts, pad) : undefined;
        if (prevBox) dirtyBounds.push(prevBox);
      }
    }

    for (const ann of after.annotations) {
      const prev = beforeAnnById.get(ann.id);
      if (
        prev !== ann ||
        (ann.anchor.kind === "object" &&
          changedObjectIds.has(ann.anchor.objectId)) ||
        (ann.anchor.kind === "route" &&
          changedObjectIds.has(ann.anchor.routeId))
      ) {
        changedAnnotationIds.add(ann.id);
      }
    }

    if (
      dirtyBounds.length === 0 &&
      changedAfterRouteIds.length === 0 &&
      changedAnnotationIds.size === 0
    ) {
      return [];
    }

    const afterContext = createLabelClearanceContext(after, resolver);
    for (const routeId of changedAfterRouteIds) {
      const pts = afterContext.routing.routes.get(routeId)?.centerline;
      const box = pts ? pointsEnvelope(pts, pad) : undefined;
      if (box) dirtyBounds.push(box);
    }

    const now = new Map<string, string>();
    for (const label of afterContext.visible) {
      const owner = ownerOf(label, afterContext.visible);
      if (!owner) continue;
      if (!changedAnnotationIds.has(label.id)) {
        const ink = afterContext.measure(label).inkBounds;
        if (!dirtyBounds.some((rect) => rectsOverlap(rect, ink))) continue;
      }
      if (isLabelStruck(afterContext, label)) {
        now.set(label.id, owner);
      }
    }
    if (!now.size) return [];

    const was = new Set<string>();
    const preExistingCandidates = [...now.keys()].filter((id) =>
      beforeAnnById.has(id),
    );
    if (preExistingCandidates.length > 0) {
      const beforeContext = createLabelClearanceContext(
        before.document,
        before.resolver,
      );
      const beforeVisibleById = new Map(
        beforeContext.visible.map((ann) => [ann.id, ann]),
      );
      for (const id of preExistingCandidates) {
        const prevLabel = beforeVisibleById.get(id);
        if (
          prevLabel &&
          ownerOf(prevLabel, beforeContext.visible) &&
          isLabelStruck(beforeContext, prevLabel)
        ) {
          was.add(id);
        }
      }
    }

    const owners = new Set(
      [...now]
        .filter(([id]) => !was.has(id))
        .map(([, owner]) => owner)
        .filter((owner) => after.instances.some((item) => item.id === owner)),
    );
    return owners.size
      ? arrangeInstanceLabels(after, resolver, [...owners], {
          ...options,
          compact: false,
        })
      : [];
  }

  const afterContext = createLabelClearanceContext(after, resolver);
  const now = new Map<string, string>();
  for (const label of afterContext.visible) {
    const owner = ownerOf(label, afterContext.visible);
    if (owner && isLabelStruck(afterContext, label)) {
      now.set(label.id, owner);
    }
  }
  if (!now.size) return [];
  const beforeContext = createLabelClearanceContext(
    before.document,
    before.resolver,
  );
  const was = new Set<string>();
  for (const label of beforeContext.visible) {
    if (
      now.has(label.id) &&
      ownerOf(label, beforeContext.visible) &&
      isLabelStruck(beforeContext, label)
    ) {
      was.add(label.id);
    }
  }
  const owners = new Set(
    [...now]
      .filter(([id]) => !was.has(id))
      .map(([, owner]) => owner)
      .filter((owner) => after.instances.some((item) => item.id === owner)),
  );
  return owners.size
    ? arrangeInstanceLabels(after, resolver, [...owners], {
        ...options,
        compact: false,
      })
    : [];
}

/** Edits that move parts, turn them or change their pins, so their wires. */
const GEOMETRY_EDITS = new Set<SchematicEdit["kind"]>([
  "move_instance",
  "rotate_instance",
  "mirror_instance",
  "align_instances",
  "set_instance_symbol",
  "set_instance_signal_flow_parameters",
  "set_route_path",
]);

/** Whether an edit shows a part's label that was hidden or did not exist. */
function showsPartLabel(
  document: SchematicDocument,
  edit: SchematicEdit,
): boolean {
  if (edit.kind !== "upsert_schematic_annotation") return false;
  const { annotation } = edit;
  if (
    annotation.visible === false ||
    !annotation.binding ||
    !("instanceId" in annotation.binding)
  )
    return false;
  const before = document.annotations.find((item) => item.id === annotation.id);
  return !before || before.visible === false;
}

function instanceHasNoRoutingOrJunctions(
  document: SchematicDocument,
  instanceId: string,
): boolean {
  for (const route of document.routes) {
    for (const ep of [
      route.start,
      routeEnd(route),
      ...routeElectricalConnections(route).flatMap((edge) => edge.endpoints),
    ]) {
      if (ep.kind === "terminal" && ep.instanceId === instanceId) return false;
    }
  }
  for (const junction of document.junctions) {
    if (junction.contactAnchor?.instanceId === instanceId) return false;
    for (const item of junctionElectricalEndpoints(junction)) {
      if (
        item.endpoint.kind === "terminal" &&
        item.endpoint.instanceId === instanceId
      )
        return false;
    }
  }
  return true;
}

/**
 * `edits`, then the label moves their result calls for: a part moved or
 * changed by typing, in Properties or by an Agent, redraws its stretched
 * wires (#1344), and labels those wires newly strike move clear (#1366). So
 * does a name or value switched on where a wire runs (#3161). Other edits are
 * returned as they are.
 */
export function withStruckLabelsArranged(
  document: SchematicDocument,
  resolver: SymbolResolver,
  edits: readonly SchematicEdit[],
): SchematicEdit[] {
  if (
    !edits.some(
      (edit) => GEOMETRY_EDITS.has(edit.kind) || showsPartLabel(document, edit),
    )
  )
    return [...edits];
  if (
    edits.length === 1 &&
    edits[0]?.kind === "move_instance" &&
    instanceHasNoRoutingOrJunctions(document, edits[0].instanceId)
  ) {
    const moveEdit = edits[0];
    const current = document.instances.find(
      (item) => item.id === moveEdit.instanceId,
    );
    if (current?.placement) {
      const reach = Math.max(200, document.presentation.grid * 20);
      const fromBox = placedInstanceEnvelope(current, resolver, reach);
      const toBox = placedInstanceEnvelope(
        {
          ...current,
          placement: { ...current.placement, position: moveEdit.position },
        },
        resolver,
        reach,
      );
      if (
        fromBox &&
        toBox &&
        isIsolatedInstanceNeighborhood(document, resolver, current.id, [
          fromBox,
          toBox,
        ])
      ) {
        return [...edits];
      }
    }
  }
  return [...edits, ...newlyStruckLabelEdits(document, resolver, edits)];
}

/**
 * An Agent's placement, then the label moves it calls for: a part placed
 * over a neighbour's name or value moves that label clear, as a part moved
 * there does (#1366), to its part's rows only, so a later arrangement still
 * moves it (#1836). A W/L placed in its default row had stood under the
 * next transistor placed beside it.
 */
export function withLabelsClearOfPlacedParts(
  document: SchematicDocument,
  resolver: SymbolResolver,
  edits: readonly SchematicEdit[],
): SchematicEdit[] {
  const added = edits.filter(
    (edit): edit is Extract<SchematicEdit, { kind: "add_instance" }> =>
      edit.kind === "add_instance",
  );
  if (added.length === 0) return [...edits];
  const singleAdded = added.length === 1 ? added[0]?.instance : undefined;
  if (
    singleAdded &&
    edits.every(
      (edit) =>
        edit.kind === "add_instance" ||
        edit.kind === "upsert_schematic_annotation" ||
        edit.kind === "set_mos_bulk_defaults" ||
        edit.kind === "reconcile_mos_bulk" ||
        edit.kind === "set_property_terminal_net",
    )
  ) {
    const reach = Math.max(200, document.presentation.grid * 20);
    const box = placedInstanceEnvelope(singleAdded, resolver, reach);
    if (
      box &&
      isIsolatedInstanceNeighborhood(document, resolver, singleAdded.id, [box])
    ) {
      return [...edits];
    }
  }
  const moves = newlyStruckLabelEdits(document, resolver, edits, {
    rowsOnly: true,
  });
  return [...edits, ...moves];
}

/** The label moves `edits` call for, previewed on `document`. */
function newlyStruckLabelEdits(
  document: SchematicDocument,
  resolver: SymbolResolver,
  edits: readonly SchematicEdit[],
  options: Pick<ArrangeInstanceLabelsOptions, "rowsOnly"> = {},
): SchematicEdit[] {
  const result = executeTransaction(
    document,
    {
      transactionId: "struck-label-preview",
      documentId: document.id,
      expectedRevision: document.revision,
      actor: { kind: "human", id: "struck-label-preview" },
      edits: [...edits],
    },
    { symbolResolver: resolver },
  );
  if (!result.ok) return [];
  return arrangeNewlyStruckLabels(
    { document, resolver },
    result.document,
    resolver,
    options,
  );
}
