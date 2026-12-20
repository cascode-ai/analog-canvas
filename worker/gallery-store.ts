import { publicName } from "./open-circuit";
import { galleryRights } from "./usage-policy";
// What every part of the Gallery store shares: the storage handle and the
// Worker's bindings, limits, circuit ids and previews, and entry rows with
// their public summaries.

import {
  galleryHiddenReadingsOf,
  type GalleryHiddenReadings,
} from "../apps/editor/src/gallery-hidden-readings";
import type { GalleryCardFields } from "./gallery-card";
import { COMPONENT_COUNT_RULE_VERSION } from "./gallery-components";
import { readGalleryCuration, type GalleryAttention } from "./gallery-curation";
import { AI_ACCOUNT_PROVIDER, AI_SEATS, type AuthNamespaceLike } from "./auth";
import {
  classifyGalleryEntry,
  galleryAliasTagGroups,
  GALLERY_MAX_TAGS,
  normalizeGalleryTag,
  readGalleryPlatformClassification,
  type GalleryClassification,
  type GalleryPlatformClassification,
} from "../apps/editor/src/gallery-concepts";
import {
  galleryTagConcepts,
  type GalleryTagConcept,
} from "./gallery-tag-concepts";

/**
 * A circuit's id is its address, so it is short enough to read out loud and
 * type. Ten characters of this alphabet carry ~50 bits — far more than the
 * wall will ever hold — and the alphabet drops the characters that get
 * misread when someone copies a link off a screen: no 0/o, 1/l/i, or u.
 *
 * Existing entries keep the UUIDs they were given. This shortens what new
 * links look like; it never rewrites an address someone may have shared.
 */
const SHORT_ID_ALPHABET = "23456789abcdefghjkmnpqrstvwxyz";
export const SHORT_ID_LENGTH = 10;

export function shortId(length = SHORT_ID_LENGTH): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let id = "";
  for (const byte of bytes)
    id += SHORT_ID_ALPHABET[byte % SHORT_ID_ALPHABET.length];
  return id;
}

export const GALLERY_MAX_PROJECT_BYTES = 2 * 1024 * 1024;
export const GALLERY_MAX_REJECT_REASON_LENGTH = 500;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const GALLERY_MAX_NAME_LENGTH = 120;
export const GALLERY_MAX_AUTHOR_LENGTH = 40;
/** Room for notes and a full citation, DOI included; tiles show three lines. */
export const GALLERY_MAX_DESCRIPTION_LENGTH = 1000;
/**
 * Publishes one account may make in a UTC day. Anti-garbage protection, not a
 * pace limit: ten stopped an ordinary afternoon of posting a chapter's worth
 * of figures. It counted by IP before it counted by account, so one shared
 * campus or office exit spent the allowance for everyone behind it.
 */
export const GALLERY_DAILY_SUBMISSION_LIMIT = 100;
/** Publishes an AI account (an Owner's seat) may make in a UTC day. */
export const GALLERY_AI_SEAT_DAILY_LIMIT = 500;

/**
 * Whether an entry is an AI account's: its owner is listed in AI_SEATS and
 * its byline is that seat's name, now or before it became one. A person's
 * account under a listed id, which AuthDO leaves alone, keeps its own.
 */
export function isAiSeatEntry(
  ownerUserId: string | null | undefined,
  author: string | null | undefined,
): boolean {
  return AI_SEATS.some(
    ({ userId, displayName, formerName }) =>
      userId === ownerUserId &&
      (author === displayName || author === formerName),
  );
}

/**
 * The AI account a session is signed in as, or undefined: a person's account
 * under a listed id is not one.
 */
export function aiSeatOf(user: { id: string; provider: string } | null) {
  return user?.provider === AI_ACCOUNT_PROVIDER
    ? AI_SEATS.find((seat) => seat.userId === user.id)
    : undefined;
}

/** The day's allowance of the account a session belongs to. */
export function dailySubmissionLimit(user: { provider: string }): number {
  return user.provider === AI_ACCOUNT_PROVIDER
    ? GALLERY_AI_SEAT_DAILY_LIMIT
    : GALLERY_DAILY_SUBMISSION_LIMIT;
}

export interface SvgPreviewDimensions {
  width: number;
  height: number;
}

/** Read the renderer-owned SVG viewBox without parsing or trusting its body. */
export function svgPreviewDimensions(
  svgText: string,
): SvgPreviewDimensions | null {
  const root = /<svg\b[^>]*>/iu.exec(svgText)?.[0];
  const value = root
    ? /\bviewBox\s*=\s*(["'])(.*?)\1/iu.exec(root)?.[2]
    : undefined;
  if (!value) return null;
  const parts = value
    .trim()
    .split(/[\s,]+/u)
    .map(Number);
  if (
    parts.length !== 4 ||
    !parts.every(Number.isFinite) ||
    parts[2]! <= 0 ||
    parts[3]! <= 0
  ) {
    return null;
  }
  return { width: parts[2]!, height: parts[3]! };
}

type SqlResult<T> = {
  toArray(): T[];
  one(): T;
};

export type SqlStorage = {
  exec<T>(query: string, ...bindings: unknown[]): SqlResult<T>;
};

export type DurableObjectStateLike = {
  waitUntil?(promise: Promise<unknown>): void;
  storage: {
    sql: SqlStorage;
    transactionSync<T>(callback: () => T): T;
  };
};

export type GalleryNamespaceLike = {
  getByName(name: string): {
    fetch(input: string, init?: RequestInit): Promise<Response>;
  };
};

export type GalleryEnv = {
  /**
   * Read-only, Gallery-only credential for the private off-site backup job
   * and for reading the public Gallery's netlists by script.
   */
  GALLERY_BACKUP_TOKEN?: string;
  /**
   * Read-only credential for the private, manually started whole-store backup:
   * the backup pages with private Cloud Projects, nothing else.
   */
  STORE_BACKUP_TOKEN?: string;
  GALLERY: GalleryNamespaceLike;
  /** Opt-in formal regional Project store; never the disposable login dataset. */
  PROJECTS?: GalleryNamespaceLike;
  /** Set only for the fixed entrance's private regional create route. */
  regionalProjectCreateTicket?: string;
  PROJECTS_STORE_NAME?: "projects" | "gallery";
  PROJECT_WRITES_ENABLED?: string;
  PROJECT_REGION?: "cn" | "overseas";
  /** Optional JSON list of accounts admitted to the regional Project trial. */
  PROJECT_REGION_USERS?: string;
  PROJECT_SYNC_EXPANSION?: string;
  PROJECT_SYNC_TOKEN?: string;
  PROJECT_SYNC_PEER_URL?: string;
  PROJECT_SYNC_PEER_TOKEN?: string;
  PROJECT_SYNC_ADMIN_TOKEN?: string;
  /** The private region initiates both directions when its peer cannot dial in. */
  PROJECT_SYNC_PULL?: string;
  PROJECT_SYNC_COMPRESS_JOURNAL?: string;
  PROJECT_IDENTITY_URL?: string;
  PROJECT_IDENTITY_TOKEN?: string;
  /** Sessions are the only identity: publishing requires one. */
  AUTH?: AuthNamespaceLike;
  /** Regional authorization leases must be checked locally on every request. */
  AUTH_REGIONAL_CLIENT?: string;
  AUTH_REGIONAL_AUTHORITY?: string;
  ADMIN_EMAILS?: string;
  ADMIN_EMAILS_EXTRA?: string;
};

/** Another Gallery entry linked as parent or extracted subcomponent (#2658). */
export interface GalleryRelatedEntry {
  id: string;
  name: string;
}

export interface GalleryEntrySummary extends GalleryCardFields {
  rights?: ReturnType<typeof galleryRights>;
  revisionId?: string;
  publicationRevision?: number;
  hasSimulationMaterials?: true;
  publicSimulation?: boolean;
  /** When a maintainer pinned it; pinned circuits head the wall (`pinned=1`). */
  pinnedAt?: string;
  highlighted?: true;
  /** Human-verified by a maintainer via PATCH /api/gallery/<id>/presentation. */
  verified?: true;
  /** Card readings a maintainer hid; the card already leaves them out. */
  hiddenReadings?: GalleryHiddenReadings;
  curationRevision: number;
  attention?: GalleryAttention;
  assessedPreviewRevision?: string;
  id: string;
  name: string;
  author: string;
  /** Stable identity behind the mutable public byline; null for legacy rows. */
  ownerUserId: string | null;
  /** Who fixed a dataset's drawing in the editor, first first: a second byline. */
  fixedBy?: string[];
  description: string;
  createdAt: string;
  /**
   * Content revision of the stored SVG. The public URL includes this so a
   * changed rendering gets a new cache key while identical bytes reuse the
   * existing immutable response.
   */
  previewRevision: string;
  /** Intrinsic preview ratio; absent only for an invalid or legacy SVG. */
  previewWidth?: number;
  previewHeight?: number;
  schemaVersion: number;
  tags: string[];
  /**
   * Its effective classification (#2756): concept ids from its tags or a
   * platform classification, and which of them supplied the function.
   */
  classification: GalleryClassification;
  /**
   * The platform classification recorded on it, in details only, so a
   * curation receipt can restore it.
   */
  platformClassification?: GalleryPlatformClassification;
  /**
   * The concept group of each tag spelled as an alias (#2756), so a first
   * paint without the alias chunk still groups it.
   */
  tagGroups?: Record<string, string>;
  /**
   * Each tag that names a concept its classification holds, with that
   * concept's id and canonical tag (#2751): the card shows the canonical name
   * and filters by the concept, so the wall still holds the card.
   */
  tagConcepts?: Record<string, GalleryTagConcept>;
  /**
   * Whether this circuit currently extracts to a design netlist. A schematic
   * is allowed to be abbreviated, so this is a mark of extra completeness and
   * never a gate: circuits without it are published and browsed alike.
   */
  netlistable: boolean;
  /**
   * The publisher's AI mark: true when they say an AI made the circuit,
   * absent otherwise. The author may change it with any later update.
   */
  aiGenerated?: boolean;
  /**
   * How many parts the top Cell draws (see `galleryComponentCount`); absent
   * until the scheduled refresh has counted an older entry.
   */
  componentCount?: number;
  /** A current passing testbench check visible to this reader. */
  simVerified?: boolean;
  /** Its author gave a reference image, the figure it was drawn from (#2129). */
  hasReference?: boolean;
  /** Parent circuit id when this entry is an extracted subcomponent (#2658). */
  parentEntryId?: string;
  /** Public parent circuit summary when this entry is a subcomponent (#2658). */
  parentEntry?: GalleryRelatedEntry;
  /** Public extracted subcomponents of this parent entry (detail reads). */
  subcomponents?: GalleryRelatedEntry[];
  /** Number of public extracted subcomponents on this parent entry (wall tiles). */
  subcomponentCount?: number;
  likes: number;
  /** Browsers that viewed it since counting began, once a day each (#3095). */
  views?: number;
  /** Whether the requesting account has liked it; false when signed out. */
  likedByViewer: boolean;
}

/**
 * Tags as stored or filtered by, without canonicalizing: each normalized
 * (`normalizeGalleryTag`), capped in count, deduplicated. Writes store
 * `canonicalGalleryTags` instead.
 */
export function sanitizeGalleryTags(
  value: unknown,
  limit = GALLERY_MAX_TAGS,
): string[] {
  if (!Array.isArray(value)) return [];
  const tags: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") continue;
    const tag = normalizeGalleryTag(raw);
    if (tag.length === 0 || tags.includes(tag)) continue;
    tags.push(tag);
    if (tags.length === limit) break;
  }
  return tags;
}

/** Storage form: `,a,b,` so `LIKE '%,a,%'` matches exactly one tag. */
export function wrapTags(tags: string[]): string {
  return tags.length === 0 ? "" : `,${tags.join(",")},`;
}

export function unwrapTags(stored: string | null): string[] {
  if (!stored) return [];
  return stored.split(",").filter((tag) => tag.length > 0);
}

export interface EntryRow {
  open_circuit?: string | null;
  /** A platform classification, written at the owning region (#2756). */
  classification_json?: string | null;
  public_simulation: number | null;
  pinned_at: string | null;
  highlighted: number;
  verified: number;
  hidden_readings: string | null;
  curation_json: string;
  id: string;
  name: string;
  author: string;
  description: string;
  created_at: string;
  schema_version: number;
  status: string;
  recycled_at: string | null;
  owner_user_id: string | null;
  submitter_email: string | null;
  submitter_provider: string | null;
  tags: string | null;
  reject_reason: string | null;
  reviewed_at: string | null;
  reviewed_by: string | null;
  project_text: string;
  /** The private testbench taken out of project_text (gallery-testbench.ts). */
  testbench_text: string | null;
  /** Its latest simulation check (gallery-store-simulation-checks.ts). */
  simulation_check_json: string | null;
  svg_text: string;
  netlistable: number;
  ai_generated: number;
  component_count: number;
  component_count_version: number;
  preview_revision: string;
  preview_width: number | null;
  preview_height: number | null;
  parent_entry_id?: string | null;
}

/**
 * Whether a curator withdrew the entry, a rejection apart (which says so with
 * its reason): the withdrawal recorded its reviewer at that moment, as the
 * Owner's Withdraw and duplicate cleanup do. Only a curator puts it back, not
 * its owner (#1540). A legacy approval's reviewer predates the withdrawal
 * and does not count.
 */
export function withdrawnByCurator(
  row: Pick<
    EntryRow,
    "status" | "reject_reason" | "reviewed_by" | "reviewed_at" | "recycled_at"
  >,
): boolean {
  return (
    row.status === "recycled" &&
    row.reject_reason === null &&
    row.reviewed_by !== null &&
    row.reviewed_at === row.recycled_at
  );
}

export type EntrySummaryRow = Pick<
  EntryRow,
  | "id"
  | "pinned_at"
  | "highlighted"
  | "verified"
  | "name"
  | "author"
  | "description"
  | "created_at"
  | "owner_user_id"
  | "schema_version"
  | "tags"
  | "curation_json"
  | "netlistable"
  | "preview_revision"
  | "preview_width"
  | "preview_height"
> &
  Partial<
    Pick<
      EntryRow,
      | "open_circuit"
      | "public_simulation"
      | "ai_generated"
      | "component_count"
      | "component_count_version"
      | "parent_entry_id"
      | "hidden_readings"
      | "classification_json"
    >
  > & {
    /** The local index's current classification (CLASSIFICATION_COLUMNS), when read. */
    classification?: string | null;
  };

/**
 * An entry's effective classification: the one the local index holds, else
 * (still pending) the one its tags and platform classification give now.
 */
export function classificationOf(
  row: Pick<EntrySummaryRow, "tags" | "classification" | "classification_json">,
): GalleryClassification {
  if (row.classification)
    return JSON.parse(row.classification) as GalleryClassification;
  return classifyGalleryEntry(
    unwrapTags(row.tags),
    readGalleryPlatformClassification(row.classification_json ?? null),
  );
}

/**
 * A part count as stored: with this build's rule version when the writer
 * counted it, or unversioned, so the scheduled refresh counts it, when not.
 */
export function countedParts(value: unknown): [number, number] {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? [value, COMPONENT_COUNT_RULE_VERSION]
    : [0, 0];
}

export function presentationOf(
  row: Pick<EntryRow, "pinned_at" | "highlighted" | "verified"> &
    Partial<Pick<EntryRow, "hidden_readings">>,
): Pick<
  GalleryEntrySummary,
  "pinnedAt" | "highlighted" | "verified" | "hiddenReadings"
> {
  const hiddenReadings = galleryHiddenReadingsOf(row.hidden_readings);
  return {
    ...(row.pinned_at ? { pinnedAt: row.pinned_at } : {}),
    ...(row.highlighted === 1 ? { highlighted: true } : {}),
    ...(row.verified === 1 ? { verified: true } : {}),
    ...(hiddenReadings ? { hiddenReadings } : {}),
  };
}

export function summaryOf(
  row: EntrySummaryRow & {
    likes?: number;
    views?: number;
    liked_by_viewer?: number;
  },
  details = false,
): GalleryEntrySummary {
  const curation = readGalleryCuration(row.curation_json);
  const rights = galleryRights(row.id, row.open_circuit);
  const platformClassification = readGalleryPlatformClassification(
    row.classification_json ?? null,
  );
  const tags = unwrapTags(row.tags);
  const tagGroups = galleryAliasTagGroups(tags);
  const classification = classificationOf(row);
  const tagConcepts = galleryTagConcepts(tags, classification);
  return {
    ...presentationOf(row),
    rights,
    ...("revision" in rights && rights.scope.includes("drawing")
      ? { revisionId: rights.revision }
      : {}),
    ...(row.public_simulation !== undefined
      ? { publicSimulation: row.public_simulation === 1 }
      : {}),
    curationRevision: curation?.revision ?? 0,
    ...(details && curation?.attention
      ? {
          attention: curation.attention,
          assessedPreviewRevision: curation.assessedPreviewRevision,
        }
      : {}),
    id: row.id,
    name: row.name,
    author: publicName(row.author),
    ownerUserId: row.owner_user_id,
    description: row.description,
    createdAt: row.created_at,
    // Existing rows receive the additive column as empty. "legacy" moves
    // them off the formerly mutable URL once; their next SVG write stores a
    // content hash like every new row.
    previewRevision: row.preview_revision || "legacy",
    ...(row.preview_width !== null && row.preview_height !== null
      ? {
          previewWidth: row.preview_width,
          previewHeight: row.preview_height,
        }
      : {}),
    schemaVersion: row.schema_version,
    tags,
    ...(tagGroups ? { tagGroups } : {}),
    ...(tagConcepts ? { tagConcepts } : {}),
    classification,
    ...(details && platformClassification ? { platformClassification } : {}),
    netlistable: row.netlistable === 1,
    ...(row.ai_generated === 1 ? { aiGenerated: true } : {}),
    ...(row.component_count_version && row.component_count !== undefined
      ? { componentCount: row.component_count }
      : {}),
    ...(row.parent_entry_id ? { parentEntryId: row.parent_entry_id } : {}),
    likes: row.likes ?? 0,
    ...(row.views !== undefined ? { views: row.views } : {}),
    likedByViewer: (row.liked_by_viewer ?? 0) === 1,
  };
}

/** Republication invalidates in-flight metadata writes even if the SVG stays identical. */
export function advanceCurationRevision(row: EntryRow, at: string): string {
  const previous = readGalleryCuration(row.curation_json);
  return JSON.stringify({
    attention: previous?.attention ?? null,
    assessedPreviewRevision: previous?.assessedPreviewRevision ?? "",
    updatedAt: previous?.updatedAt ?? at,
    updatedBy: previous?.updatedBy ?? "",
    source: previous?.source ?? "manual",
    revision: (previous?.revision ?? 0) + 1,
  });
}
