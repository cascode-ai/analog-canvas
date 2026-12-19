import type { GalleryAuthorOption, GalleryFeedEntry } from "./gallery-client";

/**
 * How the Gallery's contributor list is ordered (#1502): by circuits, the
 * server's order, or by name, letter by letter, ignoring case, with numbers
 * in their natural order.
 */
export type ContributorOrder = "count" | "name";

export const CONTRIBUTOR_ORDER_KEY = "icm.gallery.contributorOrder";

const byName = new Intl.Collator(undefined, {
  sensitivity: "base",
  numeric: true,
});

/** Two contributor names in the list's A to Z order. */
export function compareContributorNames(left: string, right: string): number {
  return byName.compare(left.trim(), right.trim());
}

export function orderContributors(
  authors: readonly GalleryAuthorOption[],
  order: ContributorOrder,
): readonly GalleryAuthorOption[] {
  return order === "name"
    ? [...authors].sort(
        (left, right) =>
          compareContributorNames(left.author, right.author) ||
          right.count - left.count,
      )
    : authors;
}

function contributorKey(
  entry: Pick<GalleryAuthorOption, "author" | "ownerUserId">,
): string {
  return entry.ownerUserId
    ? `owner:${entry.ownerUserId}`
    : `legacy:${entry.author}`;
}

function rankContributors(
  authors: GalleryAuthorOption[],
): GalleryAuthorOption[] {
  return authors.sort(
    (a, b) => b.count - a.count || a.author.localeCompare(b.author),
  );
}

/** Search uses the same matching entries as the cards, including on older APIs. */
export function galleryAuthorsOf(
  entries: readonly GalleryFeedEntry[],
): GalleryAuthorOption[] {
  const authors = new Map<string, GalleryAuthorOption>();
  for (const entry of entries) {
    if (!entry.author.trim()) continue;
    const key = contributorKey(entry);
    const previous = authors.get(key);
    authors.set(key, {
      author:
        previous && previous.author > entry.author
          ? previous.author
          : entry.author,
      ownerUserId: entry.ownerUserId ?? null,
      count: (previous?.count ?? 0) + 1,
    });
  }
  return rankContributors([...authors.values()]);
}

/**
 * The name a wall narrowed to one contributor shows: the account's current
 * byline once the contributors answer for it, since a remembered filter or an
 * older link keeps the name the account had then; otherwise the filter's.
 */
export function galleryNarrowedByline(
  filter: { author: string | null; ownerUserId: string | null },
  authors: readonly GalleryAuthorOption[],
): string | null {
  const current = filter.ownerUserId
    ? authors.find((option) => option.ownerUserId === filter.ownerUserId)
    : undefined;
  return current?.author ?? filter.author;
}

/** Keep full-page aggregates current while a local removal awaits a refresh. */
export function removeGalleryAuthorEntry(
  authors: readonly GalleryAuthorOption[],
  entry: GalleryFeedEntry,
): GalleryAuthorOption[] {
  return rankContributors(
    authors
      .map((author) =>
        entry.author.trim() && contributorKey(author) === contributorKey(entry)
          ? { ...author, count: author.count - 1 }
          : author,
      )
      .filter((author) => author.count > 0),
  );
}
