import registry from "../../../config/gallery-sources.json";

/**
 * Reference datasets the Gallery opens beside the community wall (#1510),
 * one at a time: other datasets' circuits, redrawn as Analog Canvas
 * schematics, each in a read-only store of its own. An entry's id starts
 * with its dataset's prefix and a hyphen (`ag-308`).
 */
export interface GallerySource {
  key: string;
  prefix: string;
  name: string;
  byline: string;
  license: string;
  homepage: string;
  paper?: string;
  /** Whether its original figures may be shown beside our redraws. */
  comparisons?: boolean;
}

const GALLERY_SOURCES: readonly GallerySource[] = registry.sources;

export function gallerySourceByKey(
  key: string | null | undefined,
): GallerySource | null {
  return GALLERY_SOURCES.find((source) => source.key === key) ?? null;
}

/** The dataset an entry id belongs to, or null for a community entry. */
export function gallerySourceOfEntryId(id: string): GallerySource | null {
  const prefix = /^([a-z][a-z0-9]*)-/u.exec(id)?.[1];
  return GALLERY_SOURCES.find((source) => source.prefix === prefix) ?? null;
}

/**
 * A wall card's title and byline (#2758). A dataset's circuit is named after
 * its number there, `Image2Net #746 · Folded cascode`: its card shows the rest
 * as the title and the number in the byline, `Image2Net #746 (redrawn)`.
 */
export function galleryCardTitle(entry: {
  id: string;
  name: string;
  author?: string | undefined;
}): { title: string; byline: string | undefined } {
  const source = gallerySourceOfEntryId(entry.id);
  const prefix = `${source?.name} #`;
  const [, number, title] =
    (source &&
      entry.author === source.byline &&
      entry.name.startsWith(prefix) &&
      /^(\d+) · (.+)$/u.exec(entry.name.slice(prefix.length))) ||
    [];
  if (!source || !number || !title)
    return { title: entry.name, byline: entry.author };
  return {
    title,
    byline: source.byline.replace(source.name, `${source.name} #${number}`),
  };
}

/** The datasets whose original figures /datasets sets beside our redraws. */
export const COMPARISON_SOURCES: readonly GallerySource[] =
  GALLERY_SOURCES.filter((source) => source.comparisons);
