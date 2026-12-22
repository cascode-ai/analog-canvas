/**
 * The one Gallery search rule, shared by the Gallery server, which answers a
 * search over every public circuit, and the browser, which narrows what has
 * already loaded while the answer is on its way. Search only public metadata.
 */

const descriptive = ["name", "author", "description", "tags"] as const;
const technical = ["process", "devices", "analyses", "measurements"] as const;
const fields = [...descriptive, ...technical];

export function validGalleryFields(input: unknown): input is string[] {
  return (
    Array.isArray(input) &&
    input.length > 0 &&
    input.length <= fields.length &&
    input.every((field) => fields.includes(field))
  );
}

/** What a search reads of one circuit. */
export type GalleryDiscovery = Record<(typeof technical)[number], string[]>;
export interface GallerySearchableEntry extends Partial<GalleryDiscovery> {
  name: string;
  author: string;
  description?: string | null;
  tags?: readonly string[] | null;
}

/** The words a search asks, or none: symbols alone ask nothing (#3176). */
export function gallerySearchQuery(input: string): string {
  const query = input.slice(0, 200).trim();
  return normalizeGallerySearchText(query) ? query : "";
}

export function normalizeGallerySearchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** One insertion, deletion, replacement, or adjacent transposition. */
function galleryTokensWithinOneEdit(left: string, right: string): boolean {
  const lengthDifference = left.length - right.length;
  if (Math.abs(lengthDifference) > 1) return false;
  if (left === right) return true;
  if (lengthDifference === 0) {
    const mismatches: number[] = [];
    for (let index = 0; index < left.length; index++) {
      if (left[index] === right[index]) continue;
      mismatches.push(index);
      if (mismatches.length > 2) return false;
    }
    if (mismatches.length === 1) return true;
    const [first, second] = mismatches;
    return (
      second === first! + 1 &&
      left[first!] === right[second!] &&
      left[second!] === right[first!]
    );
  }
  const shorter = lengthDifference < 0 ? left : right;
  const longer = lengthDifference < 0 ? right : left;
  let shorterIndex = 0;
  let longerIndex = 0;
  let skipped = false;
  while (shorterIndex < shorter.length && longerIndex < longer.length) {
    if (shorter[shorterIndex] === longer[longerIndex]) {
      shorterIndex++;
      longerIndex++;
      continue;
    }
    if (skipped) return false;
    skipped = true;
    longerIndex++;
  }
  return true;
}

function gallerySearchTokenMatches(query: string, candidate: string): boolean {
  if (candidate.includes(query)) return true;
  // Keep short circuit acronyms precise: fuzzy matching OTA against every
  // three-letter neighbour creates more noise than it removes.
  if (query.length < 4 || candidate.length < 4) return false;
  if (!/^[a-z0-9]+$/u.test(query) || !/^[a-z0-9]+$/u.test(candidate)) {
    return false;
  }
  return galleryTokensWithinOneEdit(query, candidate);
}

/**
 * Human text retains containment and typo tolerance. Technical terms
 * match only at identifier boundaries.
 */
export function galleryEntryMatchesQuery(
  entry: GallerySearchableEntry,
  query: string,
  selected?: readonly string[],
): boolean {
  const normalizedQuery = normalizeGallerySearchText(gallerySearchQuery(query));
  if (!normalizedQuery) return true;
  const text = descriptive
    .filter((key) => !selected || selected.includes(key))
    .flatMap((key) => entry[key] ?? [])
    .filter((field): field is string => Boolean(field))
    .map(normalizeGallerySearchText)
    .filter(Boolean);
  if (text.some((field) => field.includes(normalizedQuery))) return true;
  const candidates = text.flatMap((field) => field.split(" "));
  const identifiers = technical
    .filter((key) => !selected || selected.includes(key))
    .flatMap((key) => entry[key] ?? [])
    .map((value) => " " + normalizeGallerySearchText(value) + " ");
  // Keep a qualified identifier together. Its suffix must occur in one device.
  return gallerySearchQuery(query)
    .split(/\s+/u)
    .every((word) => {
      const term = normalizeGallerySearchText(word);
      return (
        !term ||
        identifiers.some((id) => id.includes(" " + term + " ")) ||
        term
          .split(" ")
          .every((token) =>
            candidates.some((candidate) =>
              gallerySearchTokenMatches(token, candidate),
            ),
          )
      );
    });
}
