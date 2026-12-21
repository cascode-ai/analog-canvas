// How a Gallery search matches and ranks one circuit (#2751, #2756): the
// query is read into the concepts its words name, through every alias, and
// the words left over. A concept matches an entry's classification (tier 0),
// a mention of any of its names in the title (tier 1), or one in an original
// tag, the description or the byline (tier 2). Equivalent queries read as
// the same concepts, so they match and rank alike. A query naming no concept
// keeps the plain text rule of gallery-search.ts.

import {
  GALLERY_CONCEPTS,
  galleryNameIsWholeOnly,
  galleryQueryTerms,
  type GalleryClassification,
  type GalleryQueryTerm,
} from "../apps/editor/src/gallery-concepts";
import {
  galleryEntryMatchesQuery,
  normalizeGallerySearchText,
  type GallerySearchableEntry,
} from "../apps/editor/src/gallery-search";

/** 0: its function or implementation; 1: its title; 2: anything else. */
export type GallerySearchTier = 0 | 1 | 2;

/** Why a tier-2 circuit answers: the field that holds the words. */
export type GalleryMatchReason =
  | { field: "tag"; tag: string }
  | { field: "description" | "author" | "details" };

export interface GallerySearchPlan {
  /** The terms to match; empty for a query that keeps the plain text rule. */
  terms: GalleryQueryTerm[];
  /** One key per meaning: equivalent queries share it, and their answer. */
  key: string;
}

export function gallerySearchPlan(
  search: string,
  fields?: readonly string[],
): GallerySearchPlan {
  // A search restricted to named fields asks for exactly those words.
  const terms = fields ? [] : galleryQueryTerms(search);
  const concepts = terms.some((term) => "concept" in term);
  return concepts
    ? {
        terms,
        key: JSON.stringify(
          terms.map((term) =>
            "concept" in term
              ? term
              : { word: normalizeGallerySearchText(term.word) },
          ),
        ),
      }
    : {
        terms: [],
        key: JSON.stringify([
          search.split(/\s+/u).map(normalizeGallerySearchText),
          fields ?? null,
        ]),
      };
}

/** A concept's names as a text spells them: normalized, spaces removed. */
const NAMES = new Map(
  GALLERY_CONCEPTS.map((concept) => [
    concept.id,
    [
      ...new Map(
        [concept.tag, concept.label, ...(concept.aliases ?? [])].flatMap(
          (name) => {
            const key = normalizeGallerySearchText(name).replace(/ /gu, "");
            return key
              ? [
                  [
                    key,
                    {
                      key,
                      // Han and other unspaced scripts have no word edges.
                      unspaced: /[^\p{Script=Latin}\p{N}]/u.test(key),
                      whole: galleryNameIsWholeOnly(name),
                    },
                  ] as const,
                ]
              : [];
          },
        ),
      ).values(),
    ],
  ]),
);

/**
 * Whether a text mentions one of a concept's names as whole words, in any
 * spacing or hyphenation (`op-amp`, `op amp`, `opamp`), a plural `s`
 * allowed; an ordinary-word name only as the whole text.
 */
function mentions(text: string | null | undefined, concept: string): boolean {
  if (!text) return false;
  const tokens = normalizeGallerySearchText(text).split(" ").filter(Boolean);
  if (tokens.length === 0) return false;
  const squashed = tokens.join("");
  const edges = new Set<number>([0]);
  let at = 0;
  for (const token of tokens) edges.add((at += token.length));
  for (const name of NAMES.get(concept) ?? []) {
    if (name.whole) {
      if (squashed === name.key && tokens.length === 1) return true;
      continue;
    }
    if (name.unspaced) {
      if (squashed.includes(name.key)) return true;
      continue;
    }
    for (
      let index = squashed.indexOf(name.key);
      index !== -1;
      index = squashed.indexOf(name.key, index + 1)
    ) {
      const end = index + name.key.length;
      if (
        edges.has(index) &&
        (edges.has(end) ||
          (name.key.length > 2 && squashed[end] === "s" && edges.has(end + 1)))
      )
        return true;
    }
  }
  return false;
}

export interface RankedEntry extends GallerySearchableEntry {
  classification: Pick<GalleryClassification, "function" | "implementations">;
}

type Ranked = { tier: GallerySearchTier; reason?: GalleryMatchReason };

/** Where a tier-2 match sits, in the order a reader can see them. */
function reasonOf(
  entry: RankedEntry,
  matches: (field: Partial<GallerySearchableEntry>) => boolean,
): GalleryMatchReason {
  const tag = (entry.tags ?? []).find((each) => matches({ tags: [each] }));
  if (tag) return { field: "tag", tag };
  if (matches({ description: entry.description ?? "" }))
    return { field: "description" };
  if (matches({ author: entry.author })) return { field: "author" };
  return { field: "details" };
}

/** A word that names no concept, by the plain text rule. */
function rankWord(entry: RankedEntry, word: string): Ranked | null {
  const blank = { name: "", author: "" };
  if (galleryEntryMatchesQuery({ ...blank, name: entry.name }, word))
    return { tier: 1 };
  if (!galleryEntryMatchesQuery({ ...entry, name: "" }, word)) return null;
  return {
    tier: 2,
    reason: reasonOf(entry, (field) =>
      galleryEntryMatchesQuery({ ...blank, ...field }, word),
    ),
  };
}

function rankConcept(entry: RankedEntry, concept: string): Ranked | null {
  const { classification } = entry;
  if (
    classification.function === concept ||
    classification.implementations.includes(concept)
  )
    return { tier: 0 };
  if (mentions(entry.name, concept)) return { tier: 1 };
  const reason = reasonOf(entry, (field) =>
    [...(field.tags ?? []), field.description, field.author].some((text) =>
      mentions(text, concept),
    ),
  );
  return reason.field === "details" ? null : { tier: 2, reason };
}

/**
 * Whether an entry answers the search, and its tier: the worst of its
 * terms', every term matching. A tier-2 answer says where it matched.
 */
export function rankGalleryEntry(
  entry: RankedEntry,
  search: string,
  plan: GallerySearchPlan,
  fields?: string[],
): Ranked | null {
  if (plan.terms.length === 0) {
    if (!galleryEntryMatchesQuery(entry, search, fields)) return null;
    if (
      (!fields || fields.includes("name")) &&
      galleryEntryMatchesQuery(entry, search, ["name"])
    )
      return { tier: 1 };
    return {
      tier: 2,
      reason: reasonOf(entry, (field) =>
        galleryEntryMatchesQuery(
          { name: "", author: "", ...field },
          search,
          fields,
        ),
      ),
    };
  }
  let worst: Ranked = { tier: 0 };
  for (const term of plan.terms) {
    const ranked =
      "concept" in term
        ? rankConcept(entry, term.concept)
        : rankWord(entry, term.word);
    if (!ranked) return null;
    if (ranked.tier > worst.tier) worst = ranked;
  }
  return worst;
}
