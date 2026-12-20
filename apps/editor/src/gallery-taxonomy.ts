// The Gallery's first-paint families, read off the generated view so the full
// vocabulary stays out of the first chunk. Classification and query expansion
// live in gallery-concepts.ts; the taxonomy data check keeps both grouping
// every name and spelling alike.
import taxonomy from "./gallery-taxonomy-view.json";

export const galleryTagGroups = Object.entries(taxonomy.tagsByGroup);
const aliases: Record<string, string> = taxonomy.aliases;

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

export function galleryTagGroup(tag: string): string {
  const key = keyOf(tag);
  return (
    GROUP_OF_KEY.get(key) ??
    GROUP_OF_KEY.get(keyOf(aliases[key] ?? "")) ??
    "Custom & legacy"
  );
}
