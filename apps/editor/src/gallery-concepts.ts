// The Gallery's one taxonomy rule for the editor, the Worker and scripts
// (#2756): resolve a tag to its concept, classify an entry, expand a query.
// The full vocabulary stays off the Gallery's first paint; that reads
// gallery-taxonomy-view.json, generated from the same file.
import taxonomy from "../../../config/gallery-taxonomy.json" with { type: "json" };

export type GalleryConceptKind = "function" | "implementation" | "attribute";

export interface GalleryConcept {
  /** Stable id: list filters, classifications and links use it. */
  id: string;
  kind: GalleryConceptKind;
  group: string;
  /** The canonical tag: what a matching author tag is stored as. */
  tag: string;
  label: string;
  /** Implementations: the functions they serve. Orders suggestions only. */
  appliesTo?: readonly string[];
  /** Implementations: the one function (of `appliesTo`) an entry whose tags name none has. */
  implies?: string;
  aliases?: readonly string[];
}

export const GALLERY_TAXONOMY_VERSION: number = taxonomy.version;
export const GALLERY_GROUPS: readonly string[] = taxonomy.groups;
export const GALLERY_CONCEPTS = taxonomy.concepts as readonly GalleryConcept[];

/**
 * What a tag, label or alias matches by: compatibility-normalized, lowercase,
 * ignoring spaces, hyphens and underscores, so `op amp`, `op-amp` and
 * `OPAMP` are one key.
 */
function galleryTagKey(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s_-]+/gu, "");
}

/** Every concept's names by key; the taxonomy data check keeps them unique. */
export function galleryConceptKeys(concept: GalleryConcept): readonly string[] {
  return [
    ...new Set(
      [concept.id, concept.tag, concept.label, ...(concept.aliases ?? [])].map(
        galleryTagKey,
      ),
    ),
  ];
}

const BY_ID = new Map(GALLERY_CONCEPTS.map((concept) => [concept.id, concept]));
const BY_KEY = new Map<string, GalleryConcept>();
for (const concept of GALLERY_CONCEPTS)
  for (const key of galleryConceptKeys(concept))
    if (!BY_KEY.has(key)) BY_KEY.set(key, concept);

/** The concept a tag names, through its canonical tag, label or an alias. */
export function resolveGalleryTag(tag: string): GalleryConcept | null {
  const key = galleryTagKey(tag);
  return key ? (BY_KEY.get(key) ?? null) : null;
}

/** The most concept ids of one kind a request keeps. */
const REQUESTED_CONCEPTS = 64;

/**
 * Concept ids of one kind that a request names, deduplicated, at most
 * `REQUESTED_CONCEPTS`. An id the taxonomy does not have (yet, or any more)
 * is kept, so it narrows to nothing, as an absent tag does.
 */
export function requestedGalleryConcepts(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [];
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const id = item.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(id) || ids.includes(id)) continue;
    ids.push(id);
    if (ids.length === REQUESTED_CONCEPTS) break;
  }
  return ids;
}

/** A classification the platform recorded on an entry, written at its owning region. */
export interface GalleryPlatformClassification {
  function: string;
  implementations: string[];
  source: "agent" | "curator";
  reviewed: boolean;
  /** Who wrote it, such as `agent:<model>@<prompt version>` or a curator. */
  by: string;
  at: string;
  taxonomyVersion: number;
  /** The receipt that applied it. */
  receipt: string;
}

/**
 * A stored or requested platform classification, or null when it is absent
 * or malformed. Concept ids are checked against the taxonomy by
 * `classifyGalleryEntry`, so a later taxonomy can still read an older one.
 */
export function readGalleryPlatformClassification(
  value: unknown,
): GalleryPlatformClassification | null {
  let record = value;
  if (typeof value === "string") {
    try {
      record = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (typeof record !== "object" || record === null || Array.isArray(record))
    return null;
  const item = record as Record<string, unknown>;
  const text = (field: unknown, max: number) =>
    typeof field === "string" && field.length > 0 && field.length <= max;
  if (
    !text(item.function, 64) ||
    !Array.isArray(item.implementations) ||
    item.implementations.length > 12 ||
    !item.implementations.every((id) => text(id, 64)) ||
    (item.source !== "agent" && item.source !== "curator") ||
    typeof item.reviewed !== "boolean" ||
    !text(item.by, 200) ||
    !text(item.at, 40) ||
    !Number.isSafeInteger(item.taxonomyVersion) ||
    !text(item.receipt, 200)
  )
    return null;
  return {
    function: item.function as string,
    implementations: [...new Set(item.implementations as string[])],
    source: item.source,
    reviewed: item.reviewed,
    by: item.by as string,
    at: item.at as string,
    taxonomyVersion: item.taxonomyVersion as number,
    receipt: item.receipt as string,
  };
}

export type GalleryClassificationProvenance =
  "tags" | "platform" | "platform-reviewed";

/** An entry's effective classification: concept ids, and where its function came from. */
export interface GalleryClassification {
  group: string | null;
  function: string | null;
  implementations: string[];
  attributes: string[];
  provenance: GalleryClassificationProvenance;
}

const ofKind = (id: string, kind: GalleryConceptKind) =>
  BY_ID.get(id)?.kind === kind;

/**
 * A platform classification a curation may write: well formed, naming a
 * function and implementations of the current taxonomy, made under it or an
 * earlier version. Null otherwise.
 */
export function writableGalleryPlatformClassification(
  value: unknown,
): GalleryPlatformClassification | null {
  const record = readGalleryPlatformClassification(value);
  return record &&
    ofKind(record.function, "function") &&
    record.implementations.every((id) => ofKind(id, "implementation")) &&
    record.taxonomyVersion >= 1 &&
    record.taxonomyVersion <= GALLERY_TAXONOMY_VERSION &&
    !Number.isNaN(Date.parse(record.at))
    ? record
    : null;
}

/**
 * Classify an entry from its author tags and its platform classification:
 * a reviewed platform classification first (a reviewer found the tags
 * wrong), then the first function its tags name, else the function the
 * first implying implementation tag implies, then an unreviewed platform
 * classification, which only fills the gap. Implementations the tags name
 * are kept either way; attributes come only from tags.
 */
export function classifyGalleryEntry(
  tags: readonly string[],
  platform: GalleryPlatformClassification | null = null,
): GalleryClassification {
  const resolved = tags.flatMap((tag) => resolveGalleryTag(tag) ?? []);
  const unique = (kind: GalleryConceptKind) => [
    ...new Set(
      resolved.filter((each) => each.kind === kind).map((each) => each.id),
    ),
  ];
  const tagged = unique("implementation");
  const attributes = unique("attribute");
  const authored =
    resolved.find((each) => each.kind === "function")?.id ??
    resolved.find((each) => each.implies)?.implies;
  const recorded =
    platform && ofKind(platform.function, "function") ? platform : null;
  const platformImplementations = recorded
    ? recorded.implementations.filter((id) => ofKind(id, "implementation"))
    : [];
  const [fn, implementations, provenance]: [
    string | null,
    string[],
    GalleryClassificationProvenance,
  ] = recorded?.reviewed
    ? [recorded.function, platformImplementations, "platform-reviewed"]
    : authored
      ? [authored, tagged, "tags"]
      : recorded
        ? [
            recorded.function,
            [...new Set([...tagged, ...platformImplementations])],
            "platform",
          ]
        : [null, tagged, "tags"];
  return {
    group: (fn && BY_ID.get(fn)?.group) ?? null,
    function: fn,
    implementations,
    attributes,
    provenance,
  };
}

/**
 * What the Gallery's first paint reads (gallery-taxonomy-view.json): each
 * group's canonical tags, the attention reasons and the sizes. No aliases
 * (galleryTaxonomyAliases), ids (the kebab-case of the tag), labels or
 * relations. `node scripts/gallery-taxonomy-view.mjs` writes it.
 */
export function galleryTaxonomyView() {
  return {
    version: GALLERY_TAXONOMY_VERSION,
    tagsByGroup: Object.fromEntries(
      GALLERY_GROUPS.map((group) => [
        group,
        GALLERY_CONCEPTS.filter((concept) => concept.group === group).map(
          (concept) => concept.tag,
        ),
      ]),
    ),
    issueKinds: taxonomy.issueKinds,
    issueKindLabels: taxonomy.issueKindLabels,
    componentRanges: taxonomy.componentRanges,
  };
}

/**
 * Every other name's key with the canonical tag it stands for
 * (gallery-taxonomy-aliases.json): a chunk only the surfaces that resolve
 * raw author tags in the browser load.
 */
export function galleryTaxonomyAliases(): Record<string, string> {
  return Object.fromEntries(
    GALLERY_CONCEPTS.flatMap((concept) =>
      galleryConceptKeys(concept)
        .filter((key) => key !== galleryTagKey(concept.tag))
        .map((key) => [key, concept.tag]),
    ),
  );
}

/**
 * The group of each tag that names a concept by another name than its
 * canonical tag: what the first paint cannot group without the alias chunk.
 * Undefined when there is none.
 */
export function galleryAliasTagGroups(
  tags: readonly string[],
): Record<string, string> | undefined {
  const groups = tags.flatMap((tag) => {
    const concept = resolveGalleryTag(tag);
    return concept && galleryTagKey(tag) !== galleryTagKey(concept.tag)
      ? [[tag, concept.group] as const]
      : [];
  });
  return groups.length ? Object.fromEntries(groups) : undefined;
}

/** A tag's concept group, through every name and alias; Custom & legacy when it names none. */
export function galleryTagGroupOf(tag: string): string {
  return resolveGalleryTag(tag)?.group ?? "Custom & legacy";
}

/** The longest run of words a concept name spans in a query. */
const QUERY_SPAN = 6;
/** Names that are also ordinary words (`dc op point`): a concept only as the whole query. */
const WHOLE_QUERY_ONLY = new Set(["and", "or", "nor", "not", "op"]);

/**
 * The concepts a search query names, in the order it names them: every run
 * of its words that is a concept's tag, label or alias, longest first, so
 * `运放`, `op-amp`, `OPA` and `Operational Amplifier` expand alike.
 * @internal The Gallery search ranking (#2756, the finding line) consumes it;
 * its test pins the Spec's "equivalent queries" contract until then.
 */
export function expandGalleryQuery(query: string): string[] {
  const words = query.normalize("NFKC").trim().split(/\s+/u).filter(Boolean);
  const found: string[] = [];
  for (let start = 0; start < words.length;) {
    let advanced = false;
    for (
      let end = Math.min(words.length, start + QUERY_SPAN);
      end > start;
      end--
    ) {
      const key = galleryTagKey(words.slice(start, end).join(""));
      if (end - start === 1 && words.length > 1 && WHOLE_QUERY_ONLY.has(key))
        continue;
      const concept = BY_KEY.get(key);
      if (!concept) continue;
      if (!found.includes(concept.id)) found.push(concept.id);
      start = end;
      advanced = true;
      break;
    }
    if (!advanced) start++;
  }
  return found;
}
