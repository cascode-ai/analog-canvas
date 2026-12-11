import {
  galleryHiddenReadingsInput,
  sameGalleryHiddenReadings,
  storedGalleryHiddenReadings,
  type GalleryHiddenReadings,
} from "../apps/editor/src/gallery-hidden-readings";
import { readSyncJson } from "./project-sync-http";
import {
  presentationOf,
  type EntryRow,
  type GalleryEntrySummary,
  type SqlStorage,
} from "./gallery-store";

/** Each on/off presentation field: its row column, summary key and stored value. */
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
  verified: {
    column: "verified",
    summary: "verified",
    stored: (enabled: boolean) => Number(enabled),
  },
} as const;

type GalleryPresentationField = keyof typeof PRESENTATION_FIELDS;

/**
 * One presentation field of an entry: a pin or highlight set on or off, or
 * the card readings a maintainer hides (`[]` shows them all again).
 */
export type GalleryPresentationChange =
  | { field: GalleryPresentationField; enabled: boolean }
  | { field: "hiddenReadings"; readings: GalleryHiddenReadings };

export type GalleryFlagChange = Exclude<
  GalleryPresentationChange,
  { field: "hiddenReadings" }
>;

export type GalleryFlagConfirmation =
  | { pinnedAt: string | null }
  | { highlighted: boolean }
  | { verified: boolean };

/** The public fields used by a presentation row in Account Settings. */
export type GalleryPresentationEntry = Pick<
  GalleryEntrySummary,
  "id" | "name" | "author" | "pinnedAt" | "hiddenReadings"
> & {
  previewRevision?: string;
  highlighted?: boolean;
  verified?: boolean;
};

export interface GalleryPresentationList {
  entries: GalleryPresentationEntry[];
  homePinnedIds: string[];
}

/** Read only presentation metadata, including pins beyond the wall's head. */
export function managedPresentationInStore(sql: SqlStorage): Response {
  const entries: GalleryPresentationEntry[] = sql
    .exec<
      Pick<
        EntryRow,
        | "id"
        | "name"
        | "author"
        | "preview_revision"
        | "pinned_at"
        | "highlighted"
        | "verified"
        | "hidden_readings"
      >
    >(
      `SELECT id, name, author, preview_revision, pinned_at, highlighted, verified, hidden_readings
       FROM gallery_entries INDEXED BY idx_gallery_entries_card
       WHERE status = 'public' AND (pinned_at IS NOT NULL OR highlighted = 1
         OR verified = 1 OR hidden_readings IS NOT NULL)`,
    )
    .toArray()
    .map((row) => ({
      id: row.id,
      name: row.name,
      author: row.author,
      previewRevision: row.preview_revision || "legacy",
      ...presentationOf(row),
    }));
  return Response.json({ entries });
}

/**
 * A presentation body names exactly one field and its value,
 * `{"pinned": true}`, `{"highlighted": false}` or
 * `{"hiddenReadings": "all" | [name, …]}`; any other body is refused.
 */
export function galleryPresentationChange(
  value: unknown,
): GalleryPresentationChange | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const fields = Object.entries(value);
  if (fields.length !== 1) return null;
  const [field, enabled] = fields[0]!;
  if (field === "hiddenReadings") {
    const readings = galleryHiddenReadingsInput(enabled);
    return readings ? { field, readings } : null;
  }
  return Object.hasOwn(PRESENTATION_FIELDS, field) &&
    typeof enabled === "boolean"
    ? { field: field as GalleryPresentationField, enabled }
    : null;
}

/** The body a writer forwards: the change as its request named it. */
export function presentationBody(
  change: GalleryPresentationChange,
): Record<string, boolean | GalleryHiddenReadings> {
  return change.field === "hiddenReadings"
    ? { hiddenReadings: change.readings }
    : { [change.field]: change.enabled };
}

/** Whether an entry already shows the change. */
export function presentationHas(
  entry: Pick<
    GalleryEntrySummary,
    "pinnedAt" | "highlighted" | "verified" | "hiddenReadings"
  >,
  change: GalleryPresentationChange,
): boolean {
  if (change.field === "hiddenReadings")
    return sameGalleryHiddenReadings(entry.hiddenReadings, change.readings);
  return (
    Boolean(entry[PRESENTATION_FIELDS[change.field].summary]) === change.enabled
  );
}

/** Return just the field named by the command, with the writer's pin time. */
export function presentationConfirmation(
  entry: Pick<GalleryEntrySummary, "pinnedAt" | "highlighted" | "verified">,
  change: GalleryPresentationChange,
): GalleryFlagConfirmation | undefined {
  if (change.field === "pinned") return { pinnedAt: entry.pinnedAt ?? null };
  if (change.field === "highlighted")
    return { highlighted: entry.highlighted === true };
  if (change.field === "verified") return { verified: entry.verified === true };
}

/** The statement and value that store the change; the entry id binds last. */
export function presentationUpdate(
  change: GalleryPresentationChange,
): [string, string | number | null] {
  if (change.field === "hiddenReadings")
    return [
      "UPDATE gallery_entries SET hidden_readings = ? WHERE id = ?",
      storedGalleryHiddenReadings(change.readings),
    ];
  const { column, stored } = PRESENTATION_FIELDS[change.field];
  return [
    `UPDATE gallery_entries SET ${column} = ? WHERE id = ?`,
    stored(change.enabled),
  ];
}

export async function readGalleryPresentation(request: Request) {
  return galleryPresentationChange(
    await readSyncJson(request, 4096).catch(() => null),
  );
}
