import type { Rect } from "@icm/model";

export function formalPdfPageSize(bounds: Pick<Rect, "width" | "height">): {
  width: number;
  height: number;
} {
  const width = bounds.width * 0.75;
  const height = bounds.height * 0.75;
  // PDF's default user space is limited to 200 inches on either axis.
  if (
    [width, height].some(
      (side) => !Number.isFinite(side) || side <= 0 || side > 14400,
    )
  )
    throw new Error(
      "PDF page exceeds the 200-inch size limit. Reduce the margin or export SVG.",
    );
  return { width, height };
}
