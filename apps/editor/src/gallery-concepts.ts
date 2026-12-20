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

/** The most tags an entry keeps. */
export const GALLERY_MAX_TAGS = 12;
/** The longest tag, in code points. */
const GALLERY_MAX_TAG_LENGTH = 32;

/**
 * One tag's stored text: compatibility-normalized, lowercased, inner
 * whitespace collapsed, letters, marks and digits of any script plus space,
 * `+`, `/` and `-`, capped in length. Empty when nothing is left.
 */
export function normalizeGalleryTag(raw: string): string {
  const text = raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[^\p{L}\p{M}\p{N} +/-]/gu, "");
  return Array.from(text).slice(0, GALLERY_MAX_TAG_LENGTH).join("").trim();
}

/** What one written tag is stored as: its concept's canonical tag, else its own text. Empty when nothing is left. */
export function canonicalGalleryTag(raw: string): string {
  const tag = normalizeGalleryTag(raw);
  return tag && (resolveGalleryTag(tag)?.tag ?? tag);
}

/** What became of one tag a write sent. */
export type GalleryTagResolution =
  | { input: string; tag: string; resolution: "canonicalized" | "custom" }
  | {
      input: string;
      resolution: "dropped";
      reason: "empty" | "duplicate" | "limit";
    };

/**
 * The tags every write stores (#2756): each canonicalized through its
 * concept, or kept as typed when it names none; empty ones, repeats and any
 * past the limit dropped. `resolutions` says which, input by input; nothing
 * is refused.
 */
export function canonicalGalleryTags(value: unknown): {
  tags: string[];
  resolutions: GalleryTagResolution[];
} {
  const tags: string[] = [];
  const resolutions: GalleryTagResolution[] = [];
  for (const input of Array.isArray(value) ? value : []) {
    if (typeof input !== "string") continue;
    const tag = canonicalGalleryTag(input);
    const dropped = !tag
      ? "empty"
      : tags.includes(tag)
        ? "duplicate"
        : tags.length === GALLERY_MAX_TAGS
          ? "limit"
          : null;
    if (dropped) {
      resolutions.push({ input, resolution: "dropped", reason: dropped });
      continue;
    }
    tags.push(tag);
    resolutions.push({
      input,
      tag,
      resolution: resolveGalleryTag(tag) ? "canonicalized" : "custom",
    });
  }
  return { tags, resolutions };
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
  /**
   * Who wrote it, public: `agent:<model>@<prompt version>`, or the role
   * `curator`. Never a person; which curator stays in the private curation
   * record and the receipt.
   */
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
 * The public `by` a source may write: `curator`, or an Agent's model and a
 * numeric prompt version (`3`, `v2.1`, `2026-12-20`), so no address fits.
 */
const PUBLIC_AUTHOR = {
  curator: /^curator$/u,
  agent: /^agent:[a-z0-9][a-z0-9._-]{0,79}@v?\d{1,10}(?:[.-]\d{1,10}){0,3}$/u,
} as const;

/**
 * A platform classification a curation may write: well formed, naming a
 * function and implementations of the current taxonomy, made under it or an
 * earlier version, by a public author. Null otherwise.
 */
export function writableGalleryPlatformClassification(
  value: unknown,
): GalleryPlatformClassification | null {
  const record = readGalleryPlatformClassification(value);
  return record &&
    PUBLIC_AUTHOR[record.source].test(record.by) &&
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

/** A name that is also an ordinary word: a concept only when it is all of a text. */
export function galleryNameIsWholeOnly(name: string): boolean {
  return WHOLE_QUERY_ONLY.has(galleryTagKey(name));
}

/** One part of a search query: a concept it names, or a word that names none. */
export type GalleryQueryTerm = { concept: string } | { word: string };

/**
 * A search query in the order it was written: every run of its words that
 * is a concept's tag, label or alias, longest first, so `运放`, `op-amp`,
 * `OPA` and `Operational Amplifier` read alike, and each other word as it is.
 */
export function galleryQueryTerms(query: string): GalleryQueryTerm[] {
  const words = query.normalize("NFKC").trim().split(/\s+/u).filter(Boolean);
  const terms: GalleryQueryTerm[] = [];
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
      if (
        !terms.some((term) => "concept" in term && term.concept === concept.id)
      )
        terms.push({ concept: concept.id });
      start = end;
      advanced = true;
      break;
    }
    if (!advanced) terms.push({ word: words[start++]! });
  }
  return terms;
}

/**
 * The concepts a search query names, in the order it names them: every run
 * of its words that is a concept's tag, label or alias, longest first, so
 * `运放`, `op-amp`, `OPA` and `Operational Amplifier` expand alike.
 * @internal The Gallery search ranking reads galleryQueryTerms, which keeps
 * the leftover words too; this test pins the Spec's "equivalent queries"
 * contract.
 */
export function expandGalleryQuery(query: string): string[] {
  return galleryQueryTerms(query).flatMap((term) =>
    "concept" in term ? [term.concept] : [],
  );
}

/** Keys in a script written without spaces, found inside running text. */
const UNSPACED_KEYS = [...BY_KEY].filter(([key]) => /[^\p{ASCII}]/u.test(key));

/** The concepts a circuit's name and description name, in order. */
function namedInText(text: string): GalleryConcept[] {
  const words = text.normalize("NFKC").replace(/[^\p{L}\p{M}\p{N}+]+/gu, " ");
  const compact = galleryTagKey(words);
  return [
    ...expandGalleryQuery(words).flatMap((id) => BY_ID.get(id) ?? []),
    ...UNSPACED_KEYS.filter(([key]) => compact.includes(key)).map(
      ([, concept]) => concept,
    ),
  ];
}

/**
 * The publish dialog's tag suggestions (#2756): canonical tags the entry
 * does not name yet. While typing, the concepts one of whose names contains
 * the draft, those starting with it first; otherwise the concepts its name
 * and description name, then the rest of the taxonomy. Either way the
 * implementations of the entry's function come first.
 */
export function suggestGalleryTags(entry: {
  text: string;
  tags: readonly string[];
  draft: string;
}): string[] {
  const named = new Set(
    entry.tags.flatMap((tag) => resolveGalleryTag(tag)?.id ?? []),
  );
  const chosen = classifyGalleryEntry(entry.tags).function;
  const draft = galleryTagKey(entry.draft);
  const candidates = draft
    ? [
        ...GALLERY_CONCEPTS.filter((concept) =>
          galleryConceptKeys(concept).some((key) => key.startsWith(draft)),
        ),
        ...GALLERY_CONCEPTS.filter((concept) =>
          galleryConceptKeys(concept).some((key) => key.includes(draft)),
        ),
      ]
    : [...namedInText(entry.text), ...GALLERY_CONCEPTS];
  const serves = (concept: GalleryConcept) =>
    chosen !== null &&
    concept.kind === "implementation" &&
    concept.appliesTo?.includes(chosen) === true;
  const ordered = [...new Set(candidates)].filter(
    (concept) => !named.has(concept.id),
  );
  return [...ordered.filter(serves), ...ordered.filter((c) => !serves(c))].map(
    (concept) => concept.tag,
  );
}
