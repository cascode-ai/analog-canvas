import type { Instance, SchematicDocument } from "@icm/model";

type Placement = NonNullable<Instance["placement"]>;

const SHELF_MARGIN = 80;
const SHELF_PITCH_X = 180;
const SHELF_PITCH_Y = 140;
const SHELF_MAX_COLUMNS = 8;

export interface UndrawnInstancePlacement {
  readonly instanceId: string;
  readonly placement: Placement;
}

export interface UndrawnInstancePlacementOptions {
  /** Leave followers' first placement to the collapsed group's expand command. */
  readonly preserveCollapsedMemberPlacements?: boolean;
}

/** Draws off-sheet Instances on a deterministic shelf below the drawing. */
export function planUndrawnInstancePlacements(
  document: SchematicDocument,
  { preserveCollapsedMemberPlacements }: UndrawnInstancePlacementOptions = {},
): UndrawnInstancePlacement[] {
  const collapsedFollowers = preserveCollapsedMemberPlacements
    ? new Set(
        (document.instanceGroups ?? [])
          .filter((group) => group.collapsed)
          .flatMap((group) => group.memberIds.slice(1)),
      )
    : undefined;
  const undrawn = document.instances.filter(
    (instance) =>
      instance.placement === null && !collapsedFollowers?.has(instance.id),
  );
  if (undrawn.length === 0) return [];

  const grid = document.presentation.grid;
  const pitchX = snapUp(SHELF_PITCH_X, grid);
  const pitchY = snapUp(SHELF_PITCH_Y, grid);
  const drawn = document.instances.flatMap((instance) =>
    instance.placement ? [instance.placement.position] : [],
  );
  const startX = snapUp(
    drawn.length > 0
      ? Math.min(...drawn.map((point) => point.x))
      : SHELF_MARGIN,
    grid,
  );
  const startY = snapUp(
    drawn.length > 0
      ? Math.max(...drawn.map((point) => point.y)) + pitchY
      : SHELF_MARGIN,
    grid,
  );
  const columns = Math.min(
    SHELF_MAX_COLUMNS,
    Math.max(1, Math.ceil(Math.sqrt(undrawn.length))),
  );

  return undrawn.map((instance, index) => ({
    instanceId: instance.id,
    placement: {
      position: {
        x: startX + (index % columns) * pitchX,
        y: startY + Math.floor(index / columns) * pitchY,
      },
      rotation: 0 as const,
      mirror: "none" as const,
    },
  }));
}

function snapUp(value: number, grid: number): number {
  return Math.ceil(value / grid) * grid;
}
