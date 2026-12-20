// The Gallery's first-paint families, read off the generated view so the full
// vocabulary stays out of the first chunk. The view carries no aliases: /tags
// and list rows carry the server's `tagGroups` for alias spellings, and a
// surface that groups raw tags itself (Review) passes the generated alias
// chunk. Classification and query expansion live in gallery-concepts.ts; the
// taxonomy data check keeps both grouping alike.
import taxonomy from "./gallery-taxonomy-view.json";

export const galleryTagGroups = Object.entries(taxonomy.tagsByGroup);

/** gallery-concepts.ts's match key: NFKC, lowercase, no spaces, `-` or `_`. */
const keyOf = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s_-]+/gu, "");

const GROUP_OF_KEY = new Map(
  galleryTagGroups.flatMap(([group, tags]) =>
    tags.map((tag) => [keyOf(tag), group] as const),
  ),
);

/**
 * A tag's family: canonical names from the view, other spellings through
 * `aliases` (gallery-taxonomy-aliases.json) when the caller has loaded it.
 */
export function galleryTagGroup(
  tag: string,
  aliases: Readonly<Record<string, string>> = {},
): string {
  const key = keyOf(tag);
  return (
    GROUP_OF_KEY.get(key) ??
    GROUP_OF_KEY.get(keyOf(aliases[key] ?? "")) ??
    "Custom & legacy"
  );
}
