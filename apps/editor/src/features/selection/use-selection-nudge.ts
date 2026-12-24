import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { Point, SchematicDocument } from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";
import type { CameraPanDirection } from "../../canvas/fit-view";
import { planSelectionMove, selectionMovePitch } from "./selection-move-plan";
import type {
  createSelectionMoveController,
  ResolvedSelectionMove,
  SelectionMovePreview,
} from "./selection-move-controller";
import type { VisualSelection } from "./visual-selection";

type MoveController = ReturnType<typeof createSelectionMoveController>;

const directionVector: Record<CameraPanDirection, Point> = {
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
};

interface NudgeSession {
  key: string;
  document: SchematicDocument;
  selection: VisualSelection;
  controller: MoveController;
  preview: SelectionMovePreview;
  step: Point;
  frame: ResolvedSelectionMove | null;
}

/** Auto-repeat previews a single translation. Key release commits it once. */
export function useSelectionNudge({
  document,
  resolver,
  getDocument,
  selection,
  controller,
  annotationGrid,
  setPreview,
  setStatus,
}: {
  document: SchematicDocument;
  resolver: SymbolResolver;
  getDocument(): SchematicDocument;
  selection: VisualSelection;
  controller: MoveController;
  annotationGrid: number;
  setPreview(document: SchematicDocument | null): void;
  setStatus(status: string): void;
}): readonly [
  (event: KeyboardEvent, direction: CameraPanDirection) => void,
  () => void,
] {
  const session = useRef<NudgeSession | null>(null);
  const currentDocument = useRef(getDocument);
  currentDocument.current = getDocument;

  const cancel = useCallback(() => {
    const active = session.current;
    if (!active) return;
    session.current = null;
    active.controller.dispose();
    setPreview(null);
  }, [setPreview]);
  useLayoutEffect(() => {
    const active = session.current;
    if (
      active &&
      (active.document !== document || active.selection !== selection)
    )
      cancel();
  }, [document, selection, cancel]);
  useEffect(() => {
    const onKeyUp = (event: KeyboardEvent) => {
      const active = session.current;
      if (!active || event.key !== active.key) return;
      const frame = active.frame;
      cancel();
      if (!frame || currentDocument.current() !== active.document) return;
      active.controller.completeSelectionMove(
        active.preview,
        active.preview.pointerStart,
        0,
        false,
        undefined,
        { document: active.document, prefixEdits: [], resolvedMove: frame },
      );
    };
    const onOtherKey = (event: KeyboardEvent) => {
      if (session.current && event.key !== session.current.key) cancel();
    };
    const onFocus = (event: FocusEvent) => {
      if (
        !(event.target instanceof SVGSVGElement) ||
        !event.target.classList.contains("schematic-canvas")
      )
        cancel();
    };
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("keydown", onOtherKey, true);
    window.addEventListener("pointerdown", cancel, true);
    window.addEventListener("focusin", onFocus, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("keydown", onOtherKey, true);
      window.removeEventListener("pointerdown", cancel, true);
      window.removeEventListener("focusin", onFocus, true);
      window.removeEventListener("blur", cancel);
      cancel();
    };
  }, [cancel]);

  return [
    (event, direction) => {
      if (getDocument() !== document) return;
      let active = session.current;
      if (!active) {
        if (event.repeat) return;
        const movePlan = planSelectionMove(document, selection, resolver);
        if (movePlan.previewObjectIds.length === 0) {
          setStatus("Selected objects are attached or locked and cannot move");
          return;
        }
        const pitch = selectionMovePitch(movePlan, document, annotationGrid);
        const vector = directionVector[direction];
        const originalPositions = Object.fromEntries(
          document.instances.flatMap(({ id, placement }) =>
            placement && movePlan.instanceIds.includes(id)
              ? [[id, placement.position]]
              : [],
          ),
        );
        active = {
          key: event.key,
          document,
          selection,
          controller,
          preview: {
            instanceIds: movePlan.instanceIds,
            primaryInstanceId: movePlan.instanceIds[0] ?? null,
            originalPositions,
            pointerStart: { x: 0, y: 0 },
            movePlan,
          },
          step: { x: vector.x * pitch, y: vector.y * pitch },
          frame: null,
        };
        session.current = active;
      }
      const prior = active.frame?.snap.delta ?? { x: 0, y: 0 };
      active.frame = active.controller.resolveTranslation(active.preview, {
        x: prior.x + active.step.x,
        y: prior.y + active.step.y,
      });
      setPreview(active.frame.prepared?.previewDocument ?? null);
    },
    cancel,
  ];
}
