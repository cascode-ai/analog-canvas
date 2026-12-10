import type { SchematicEdit } from "@icm/edit-engine";
import {
  resolveAnnotationPresentation,
  resolveDraftingObjectGeometry,
} from "@icm/derived";
import type { SchematicStyleProfile } from "@icm/derived";
import type {
  DraftingObject,
  Point,
  Rect,
  SchematicDocument,
} from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";

import {
  canMoveDraftingIndependently,
  translateDraftingMove,
} from "../drafting/drafting-move";
import { draftingPlacementGrid } from "../drafting/placement-grid";
import { draggedAnnotationAtPosition } from "../text-editing/annotation-drag-model";
import type { RouteGeometryRecord } from "../wiring/route-interaction-geometry";
import { instanceHitBox } from "../wiring/route-interaction-geometry";
import type { VisualSelection } from "./visual-selection";

export type EdgeAlignmentMode =
  "left" | "h-center" | "right" | "top" | "v-center" | "bottom";
export type SelectionAlignmentMode =
  EdgeAlignmentMode | "distribute-horizontal" | "distribute-vertical";

export const EDGE_ALIGNMENT_MODES: readonly {
  mode: EdgeAlignmentMode;
  label: string;
}[] = [
  { mode: "left", label: "Align left" },
  { mode: "h-center", label: "Align horizontal center" },
  { mode: "right", label: "Align right" },
  { mode: "top", label: "Align top" },
  { mode: "v-center", label: "Align vertical center" },
  { mode: "bottom", label: "Align bottom" },
];

export const SELECTION_ALIGNMENT_ACTIONS: readonly {
  mode: SelectionAlignmentMode;
  label: string;
}[] = [
  ...EDGE_ALIGNMENT_MODES,
  { mode: "distribute-horizontal", label: "Distribute horizontally" },
  { mode: "distribute-vertical", label: "Distribute vertically" },
];

function isDistribution(mode: SelectionAlignmentMode): boolean {
  return mode === "distribute-horizontal" || mode === "distribute-vertical";
}

export function minimumAlignmentParticipants(
  mode: SelectionAlignmentMode,
): number {
  return isDistribution(mode) ? 3 : 2;
}

export interface SelectionAlignmentContext {
  document: SchematicDocument;
  resolver: SymbolResolver;
  styleProfile: SchematicStyleProfile;
  routeGeometryRecords: readonly RouteGeometryRecord[];
  annotationGrid: number;
  selection: VisualSelection;
}

export interface SelectionAlignmentPlan {
  participantCount: number;
  edits: SchematicEdit[];
  blockingMessage?: string;
}

interface AlignmentParticipant {
  id: string;
  bounds: Rect;
  locked: boolean;
  pitch: number;
  editForDelta(delta: Point): SchematicEdit | null;
}

// Explicit text alignment uses the model's finest placement precision. The
// drag grid must not round a remaining edge difference to zero or move the
// untouched axis; electrical Instances still use the Document grid below.
const TEXT_ALIGNMENT_GRID = 1;

function isIndependentDrawing(
  object: DraftingObject | undefined,
  selectedHosts: ReadonlySet<string>,
): object is DraftingObject {
  return Boolean(
    object &&
    canMoveDraftingIndependently(object) &&
    !(
      object.kind === "text" &&
      object.anchor.kind === "object" &&
      selectedHosts.has(object.anchor.objectId)
    ),
  );
}

function alignmentParticipants({
  document,
  resolver,
  styleProfile,
  routeGeometryRecords,
  annotationGrid,
  selection,
}: SelectionAlignmentContext): AlignmentParticipant[] {
  const selectedInstanceIds = new Set(selection.instanceIds);
  const instances = selection.instanceIds.flatMap(
    (instanceId): AlignmentParticipant[] => {
      const instance = document.instances.find(
        (candidate) => candidate.id === instanceId,
      );
      if (!instance?.placement) return [];
      const bounds = instanceHitBox(instance, resolver);
      if (!bounds) return [];
      return [
        {
          id: instance.id,
          bounds,
          locked: false,
          pitch: document.presentation.grid,
          editForDelta: (delta) => ({
            kind: "move_instance",
            instanceId: instance.id,
            position: {
              x: instance.placement!.position.x + delta.x,
              y: instance.placement!.position.y + delta.y,
            },
          }),
        },
      ];
    },
  );
  const annotations = selection.annotationIds.flatMap(
    (annotationId): AlignmentParticipant[] => {
      const annotation = document.annotations.find(
        (candidate) => candidate.id === annotationId,
      );
      if (!annotation) return [];
      // A label selected together with its host is a follower. Making it a
      // second participant would apply the host delta twice.
      if (
        annotation.anchor.kind === "object" &&
        selectedInstanceIds.has(annotation.anchor.objectId)
      ) {
        return [];
      }
      const presentation = resolveAnnotationPresentation(
        document,
        resolver,
        annotation,
        styleProfile,
      );
      return [
        {
          id: annotation.id,
          bounds: presentation.bounds,
          locked: annotation.locked,
          pitch: TEXT_ALIGNMENT_GRID,
          editForDelta: (delta) => ({
            kind: "upsert_schematic_annotation",
            annotation: draggedAnnotationAtPosition(
              {
                document,
                annotationGrid: TEXT_ALIGNMENT_GRID,
                resolver,
                routeGeometryRecords,
              },
              annotation,
              {
                x: presentation.position.x + delta.x,
                y: presentation.position.y + delta.y,
              },
            ),
          }),
        },
      ];
    },
  );
  const selectedHosts = new Set([
    ...selection.instanceIds,
    ...selection.draftingIds,
  ]);
  const drawings = selection.draftingIds.flatMap(
    (objectId): AlignmentParticipant[] => {
      const object = document.drafting?.objects.find(
        (candidate) => candidate.id === objectId,
      );
      if (!isIndependentDrawing(object, selectedHosts)) return [];
      const geometry = resolveDraftingObjectGeometry(
        document,
        resolver,
        object,
      );
      return [
        {
          id: object.id,
          bounds: geometry.bounds,
          locked: object.locked,
          pitch:
            object.kind === "text"
              ? TEXT_ALIGNMENT_GRID
              : draftingPlacementGrid(
                  object.kind,
                  annotationGrid,
                  document.presentation.grid,
                ),
          editForDelta: (delta) => ({
            kind: "upsert_drafting_object",
            object: translateDraftingMove(document, resolver, object, delta),
          }),
        },
      ];
    },
  );
  return [...instances, ...annotations, ...drawings];
}

function measure(bounds: Rect, mode: EdgeAlignmentMode): number {
  switch (mode) {
    case "left":
      return bounds.x;
    case "h-center":
      return bounds.x + bounds.width / 2;
    case "right":
      return bounds.x + bounds.width;
    case "top":
      return bounds.y;
    case "v-center":
      return bounds.y + bounds.height / 2;
    case "bottom":
      return bounds.y + bounds.height;
  }
}

export function selectionAlignmentParticipantCount({
  document,
  selection,
}: SelectionAlignmentContext): number {
  const selectedInstanceIds = new Set(selection.instanceIds);
  const placedInstances = selection.instanceIds.filter((id) =>
    document.instances.some(
      (instance) => instance.id === id && instance.placement !== null,
    ),
  ).length;
  const independentAnnotations = selection.annotationIds.filter((id) => {
    const annotation = document.annotations.find(
      (candidate) => candidate.id === id,
    );
    return (
      annotation !== undefined &&
      !(
        annotation.anchor.kind === "object" &&
        selectedInstanceIds.has(annotation.anchor.objectId)
      )
    );
  }).length;
  const selectedHosts = new Set([
    ...selection.instanceIds,
    ...selection.draftingIds,
  ]);
  const independentDrawings = selection.draftingIds.filter((id) => {
    const object = document.drafting?.objects.find(
      (candidate) => candidate.id === id,
    );
    return isIndependentDrawing(object, selectedHosts);
  }).length;
  return placedInstances + independentAnnotations + independentDrawings;
}

function plannedEdit(
  participant: AlignmentParticipant,
  delta: number,
  axis: "x" | "y",
): SchematicEdit[] {
  const step = Math.round(delta / participant.pitch) * participant.pitch;
  if (step === 0) return [];
  const edit = participant.editForDelta(
    axis === "x" ? { x: step, y: 0 } : { x: 0, y: step },
  );
  return edit ? [edit] : [];
}

function distribute(
  participants: AlignmentParticipant[],
  axis: "x" | "y",
): SchematicEdit[] {
  const size = axis === "x" ? "width" : "height";
  // Fix the first and last objects in visual order, even if the selection was
  // made in another order. Equal gaps are between edges, including mixed widths.
  const ordered = participants.toSorted(
    (a, b) => a.bounds[axis] - b.bounds[axis] || a.id.localeCompare(b.id, "en"),
  );
  const first = ordered[0];
  const last = ordered.at(-1);
  if (!first || !last) return [];
  const middle = ordered.slice(1, -1);
  const start = first.bounds[axis] + first.bounds[size];
  const middleSize = middle.reduce(
    (total, { bounds }) => total + bounds[size],
    0,
  );
  const gap = (last.bounds[axis] - start - middleSize) / (ordered.length - 1);
  let next = start + gap;
  return middle.flatMap((participant) => {
    const delta = next - participant.bounds[axis];
    next += participant.bounds[size] + gap;
    return plannedEdit(participant, delta, axis);
  });
}

/**
 * One editor-local visual alignment plan for parts and text. It deliberately
 * expands to ordinary movement edits, so route following, annotation
 * constraints, transaction history, and Undo stay on established paths.
 */
export function planSelectionAlignment(
  context: SelectionAlignmentContext,
  mode: SelectionAlignmentMode,
): SelectionAlignmentPlan {
  const participants = alignmentParticipants(context);
  if (participants.length < minimumAlignmentParticipants(mode)) {
    return { participantCount: participants.length, edits: [] };
  }
  const locked = participants.find((participant) => participant.locked);
  if (locked) {
    return {
      participantCount: participants.length,
      edits: [],
      blockingMessage: `Cannot ${isDistribution(mode) ? "distribute" : "align"} locked object ${locked.id}`,
    };
  }
  if (mode === "distribute-horizontal" || mode === "distribute-vertical") {
    return {
      participantCount: participants.length,
      edits: distribute(
        participants,
        mode === "distribute-horizontal" ? "x" : "y",
      ),
    };
  }
  const measures = participants.map((participant) =>
    measure(participant.bounds, mode),
  );
  const target =
    mode === "left" || mode === "top"
      ? Math.min(...measures)
      : mode === "right" || mode === "bottom"
        ? Math.max(...measures)
        : measures.reduce((sum, value) => sum + value, 0) / measures.length;
  const axis =
    mode === "left" || mode === "h-center" || mode === "right" ? "x" : "y";
  const edits = participants.flatMap((participant) =>
    plannedEdit(participant, target - measure(participant.bounds, mode), axis),
  );
  return { participantCount: participants.length, edits };
}
