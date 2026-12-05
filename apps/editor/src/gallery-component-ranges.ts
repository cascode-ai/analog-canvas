import taxonomy from "../../../config/gallery-taxonomy.json";

/**
 * A size the Gallery wall narrows by: how many parts a circuit's top Cell
 * draws. Ports and supply and ground markers are not parts. The taxonomy is
 * the one list the Worker counts and filters by; a reader may choose any
 * number of sizes and sees circuits of any of them.
 */
export interface GalleryComponentRange {
  key: string;
  min: number;
  /** Absent for the open-ended largest size. */
  max: number | null;
  /** As the sidebar shows it: ≤ 10, 11–20, 31+. */
  label: string;
}

export const GALLERY_COMPONENT_RANGES: readonly GalleryComponentRange[] =
  taxonomy.componentRanges.map((range) => {
    const min = "min" in range && typeof range.min === "number" ? range.min : 0;
    const max =
      "max" in range && typeof range.max === "number" ? range.max : null;
    return {
      key: range.key,
      min,
      max,
      label:
        max === null ? `${min}+` : min === 0 ? `≤ ${max}` : `${min}–${max}`,
    };
  });

/**
 * Size keys as the taxonomy spells them now. A key an earlier taxonomy wrote
 * into a link or a tab (`41-`, before 31+ took it in) names the size that
 * holds its lower bound, as the Worker reads it, so its chip shows pressed;
 * one no size holds is dropped, as the Worker ignores it.
 */
export function currentGalleryComponentRanges(
  keys: readonly string[],
): string[] {
  const current = keys.flatMap((key) => {
    const min = Number(/^(\d+)-/u.exec(key)?.[1]);
    const range = GALLERY_COMPONENT_RANGES.find(
      (each) => each.min <= min && (each.max === null || min <= each.max),
    );
    return range ? [range.key] : [];
  });
  return [...new Set(current)];
}
