import { readSyncJson } from "./project-sync-http";
import type { GalleryEntrySummary } from "./gallery-store";

/** Each presentation field: its row column, summary key and stored value. */
const PRESENTATION_FIELDS = {
  // A pin records when it was made; clearing it leaves NULL.
  pinned: {
    column: "pinned_at",
    summary: "pinnedAt",
    stored: (enabled: boolean) => (enabled ? new Date().toISOString() : null),
  },
  highlighted: {
    column: "highlighted",
    summary: "highlighted",
    stored: (enabled: boolean) => Number(enabled),
  },
} as const;

type GalleryPresentationField = keyof typeof PRESENTATION_FIELDS;

/** One presentation field of an entry, set on or off. */
export type GalleryPresentationChange = {
  field: GalleryPresentationField;
  enabled: boolean;
};

/**
 * A presentation body names exactly one field and its value,
 * `{"pinned": true}` or `{"highlighted": false}`; any other body is refused.
 */
export function galleryPresentationChange(
  value: unknown,
): GalleryPresentationChange | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const fields = Object.entries(value);
  if (fields.length !== 1) return null;
  const [field, enabled] = fields[0]!;
  return Object.hasOwn(PRESENTATION_FIELDS, field) &&
    typeof enabled === "boolean"
    ? { field: field as GalleryPresentationField, enabled }
    : null;
}

/** The body a writer forwards: the change as its request named it. */
export function presentationBody({
  field,
  enabled,
}: GalleryPresentationChange): Record<string, boolean> {
  return { [field]: enabled };
}

/** Whether an entry already shows the change. */
export function presentationHas(
  entry: Pick<GalleryEntrySummary, "pinnedAt" | "highlighted">,
  { field, enabled }: GalleryPresentationChange,
): boolean {
  return Boolean(entry[PRESENTATION_FIELDS[field].summary]) === enabled;
}

/** The statement and value that store the change; the entry id binds last. */
export function presentationUpdate({
  field,
  enabled,
}: GalleryPresentationChange): [string, string | number | null] {
  const { column, stored } = PRESENTATION_FIELDS[field];
  return [
    `UPDATE gallery_entries SET ${column} = ? WHERE id = ?`,
    stored(enabled),
  ];
}

export async function readGalleryPresentation(request: Request) {
  return galleryPresentationChange(
    await readSyncJson(request, 1024).catch(() => null),
  );
}
