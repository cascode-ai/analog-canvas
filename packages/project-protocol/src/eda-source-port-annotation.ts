import type { Point, SchematicDocument } from "@icm/model";

/** An annotation-owned Cell Pin is drawn as a port on a short stub. */
export function edaSourcePortAnnotationPlacement(
  annotation: SchematicDocument["annotations"][number],
  anchorPoint: Point | undefined,
) {
  const anchor = annotation.anchor;
  const fallback =
    anchor.kind === "free" ? anchor.position : anchor.fallbackPosition;
  const start = anchorPoint ?? fallback;
  const outward =
    fallback.x !== start.x
      ? Math.sign(fallback.x - start.x)
      : annotation.alignment === "end"
        ? -1
        : 1;
  return {
    start,
    end: { x: start.x + 20 * outward, y: start.y },
    sourceTransform: {
      rotation: 0 as const,
      mirror: outward >= 0 ? ("horizontal" as const) : ("none" as const),
    },
  };
}
