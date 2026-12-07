import type { GalleryCardFields } from "../../../worker/gallery-card";

/**
 * The readings a maintainer hid on a circuit's card: every one, or those
 * with these names. Hiding goes by name, so a reading the card writer
 * chooses again stays hidden.
 */
export type GalleryHiddenReadings = "all" | string[];

/** More names than a card could ever show is a malformed request. */
const MAX_HIDDEN_NAMES = 12;
const MAX_NAME_LENGTH = 80;

const key = (name: string) => name.trim().toLowerCase();

/** A request's value: `"all"`, or distinct reading names (`[]` shows them all). */
export function galleryHiddenReadingsInput(
  value: unknown,
): GalleryHiddenReadings | null {
  if (value === "all") return "all";
  if (!Array.isArray(value) || value.length > MAX_HIDDEN_NAMES) return null;
  const names: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    const name = item.trim().replace(/\s+/gu, " ");
    if (!name || name.length > MAX_NAME_LENGTH) return null;
    if (!names.some((other) => key(other) === key(name))) names.push(name);
  }
  return names;
}

/** The stored column: NULL when nothing is hidden. */
export function storedGalleryHiddenReadings(
  value: GalleryHiddenReadings,
): string | null {
  return value === "all" || value.length ? JSON.stringify(value) : null;
}

/** The column as read; anything unreadable hides nothing. */
export function galleryHiddenReadingsOf(
  stored: string | null | undefined,
): GalleryHiddenReadings | undefined {
  if (!stored) return undefined;
  try {
    const value = galleryHiddenReadingsInput(JSON.parse(stored));
    return value === null || (value !== "all" && !value.length)
      ? undefined
      : value;
  } catch {
    return undefined;
  }
}

/** Whether two answers hide the same readings, whatever their order or case. */
export function sameGalleryHiddenReadings(
  a: GalleryHiddenReadings | undefined,
  b: GalleryHiddenReadings | undefined,
): boolean {
  const names = (value: GalleryHiddenReadings | undefined) =>
    value === "all"
      ? "all"
      : [...new Set((value ?? []).map(key))].sort().join("\n");
  return names(a) === names(b);
}

/**
 * A card without what a maintainer hid. Hiding every reading takes the card
 * away; a reading hidden by name goes with its own conditions, and the
 * shared conditions go once no reading is left. A stated feature stays.
 */
export function withoutHiddenReadings<T extends GalleryCardFields>(
  fields: T,
  hidden: GalleryHiddenReadings | undefined,
): T {
  if (!hidden || !fields.card) return fields;
  const { card: _card, cardReadings: _readings, ...rest } = fields;
  if (hidden === "all") return rest as T;
  const names = new Set(hidden.map(key));
  const { card, cardReadings } = fields;
  const kept = card.metrics.flatMap((metric, index) => {
    const reading = cardReadings?.[index];
    const name = reading?.label ?? metric;
    const hiddenName = reading
      ? names.has(key(name))
      : [...names].some((other) => key(metric).startsWith(`${other} `));
    return hiddenName ? [] : [{ metric, reading }];
  });
  if (kept.length === card.metrics.length) return fields;
  if (!kept.length && !card.feature) return rest as T;
  const readings = kept.flatMap(({ reading }) => (reading ? [reading] : []));
  return {
    ...rest,
    card: {
      ...card,
      metrics: kept.map(({ metric }) => metric),
      conditions: kept.length ? card.conditions : [],
    },
    ...(cardReadings && readings.length ? { cardReadings: readings } : {}),
  } as T;
}
