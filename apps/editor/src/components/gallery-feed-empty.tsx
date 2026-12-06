import { Fragment, useEffect, useState } from "react";
import {
  galleryFeedQueryKey,
  loadGalleryFeed,
  type GalleryFeedEntry,
  type GalleryFeedQuery,
  type GalleryFeedState,
} from "../gallery-client";
import type { GalleryFilterState } from "../gallery-filters";
import { isRequestFailure } from "../request-failure";
import {
  chosenGalleryFilters,
  type ChosenGalleryFilter,
} from "./gallery-sidebar-filters";

/** A chosen filter whose removal brings circuits back, and how many. */
export interface GalleryWayOut extends ChosenGalleryFilter {
  count: number;
}

/**
 * What a reader may remove to widen the wall: each chosen filter, except
 * that several tags or several sizes go as one, since a circuit with any of
 * them matches and dropping one alone only narrows.
 */
function wayOutChoices(filters: GalleryFilterState): ChosenGalleryFilter[] {
  const { tags, parts } = filters;
  const grouped = (remove: ChosenGalleryFilter["remove"]) =>
    (tags.length > 1 && "tags" in remove) ||
    (parts.length > 1 && "parts" in remove);
  return [
    ...chosenGalleryFilters(filters).filter(({ remove }) => !grouped(remove)),
    ...(tags.length > 1
      ? [
          {
            key: "tags",
            label: `the ${tags.length} tags`,
            remove: { tags: [] },
          },
        ]
      : []),
    ...(parts.length > 1
      ? [
          {
            key: "parts",
            label: `the ${parts.length} sizes`,
            remove: { parts: [] },
          },
        ]
      : []),
  ];
}

/**
 * What removing each choice brings back to a wall the filters emptied: one
 * total-only read per choice, most circuits first, those that bring none or
 * could not be read left out (#2758).
 */
export async function galleryWayOut(
  filters: GalleryFilterState,
  query: GalleryFeedQuery,
  fetchLike: typeof fetch = fetch,
): Promise<GalleryWayOut[]> {
  const counted = await Promise.all(
    wayOutChoices(filters).map(async (choice) => {
      const page = await loadGalleryFeed(fetchLike, {
        ...query,
        ...choice.remove,
        limit: 1,
      });
      return {
        ...choice,
        count: isRequestFailure(page) ? 0 : (page.total ?? 0),
      };
    }),
  );
  return counted
    .filter(({ count }) => count > 0)
    .sort((left, right) => right.count - left.count);
}

/** While the filters leave the wall empty, its way out; none otherwise. */
export function useGalleryWayOut(
  empty: boolean,
  filters: GalleryFilterState,
  query: GalleryFeedQuery,
): readonly GalleryWayOut[] {
  const key = galleryFeedQueryKey(query);
  const [found, setFound] = useState<{
    key: string;
    wayOut: GalleryWayOut[];
  } | null>(null);
  useEffect(() => {
    if (!empty) return;
    let current = true;
    void galleryWayOut(filters, query).then((wayOut) => {
      if (current) setFound({ key, wayOut });
    });
    return () => {
      current = false;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the key names the query, and so every chosen filter
  }, [empty, key]);
  return empty && found?.key === key ? found.wayOut : [];
}

/** "Remove Liked for 12 circuits or 31+ components for 4." */
function GalleryWayOutLine({
  wayOut,
  updateFilters,
}: {
  wayOut: readonly GalleryWayOut[];
  updateFilters: (patch: Partial<GalleryFilterState>) => void;
}) {
  const shown = wayOut.slice(0, 3);
  if (shown.length === 0) return null;
  return (
    <p className="gallery-status gallery-way-out" data-testid="gallery-way-out">
      Remove{" "}
      {shown.map(({ key, label, remove, count }, index) => (
        <Fragment key={key}>
          {index === 0
            ? null
            : index < shown.length - 1
              ? ", "
              : shown.length > 2
                ? ", or "
                : " or "}
          <button
            type="button"
            data-testid={`gallery-way-out-${key.replace(/\s/gu, "-")}`}
            onClick={() => updateFilters(remove)}
          >
            {label}
          </button>{" "}
          for{" "}
          {index > 0
            ? count
            : `${count} ${count === 1 ? "circuit" : "circuits"}`}
        </Fragment>
      ))}
      .
    </p>
  );
}

/**
 * What an empty wall says. A wall that could not load says why, whatever
 * filters (restored on every visit) narrow it: a filter's "nothing matches"
 * would be untrue then (2026-10-23). Otherwise one sentence says what came
 * back empty, and under it a wall the filters emptied names the ones whose
 * removal brings circuits back.
 */
export function GalleryWallEmpty({
  state,
  filters,
  narrowedName,
  signedIn,
  datasetName,
  wayOut,
  updateFilters,
  search,
}: {
  state: Pick<GalleryFeedState, "status" | "failure"> & {
    entries: readonly GalleryFeedEntry[];
  };
  filters: GalleryFilterState;
  narrowedName: string | null;
  signedIn: boolean;
  datasetName: string | null;
  wayOut: readonly GalleryWayOut[];
  updateFilters: (patch: Partial<GalleryFilterState>) => void;
  /** The words the server searched for, once it has answered them. */
  search: string | null;
}) {
  if (state.status === "unavailable")
    return (
      <p className="gallery-status" data-testid="gallery-unavailable">
        {state.failure ?? "Gallery is unavailable. Try again later."}
      </p>
    );
  if (state.entries.length > 0) return null;
  const { testId, text } = galleryEmptySentence(filters, {
    narrowedName,
    signedIn,
    datasetName,
    search,
  });
  return (
    <>
      <p className="gallery-status" data-testid={testId}>
        {text}
      </p>
      <GalleryWayOutLine wayOut={wayOut} updateFilters={updateFilters} />
    </>
  );
}

/**
 * The one sentence an empty wall says. A choice that empties the wall alone
 * says what is missing; a search, or several choices together, say that
 * nothing matches them. Signing in comes first for a signed-out Liked.
 */
export function galleryEmptySentence(
  filters: GalleryFilterState,
  {
    narrowedName,
    signedIn,
    datasetName,
    search,
  }: {
    narrowedName: string | null;
    signedIn: boolean;
    datasetName: string | null;
    search: string | null;
  },
): { testId: string; text: string } {
  const by =
    filters.author !== null || filters.ownerUserId !== null
      ? narrowedName
      : null;
  if (filters.liked && !signedIn)
    return {
      testId: "gallery-mark-empty",
      text: "Sign in to collect the circuits you like.",
    };
  const mark = (text: string) => ({ testId: "gallery-mark-empty", text });
  // Each choice besides the author, as it reads when it empties the wall.
  const chosen = [
    filters.tags.length > 0 && {
      testId: "gallery-tags-empty",
      text: "No circuits match the selected tags.",
    },
    filters.parts.length > 0 && {
      testId: "gallery-parts-empty",
      text: "No circuits of the chosen sizes.",
    },
    filters.netlistable && mark("No circuits here extract to a netlist yet."),
    filters.withoutNetlist && mark("Every circuit here extracts to a netlist."),
    filters.sim && mark("No circuits here pass the simulation check yet."),
    filters.subcomponents === "only" && mark("No subcomponents here yet."),
    filters.subcomponents === "hide" && mark("No top-level circuits here yet."),
    filters.ai === "ai" && mark("No AI-generated circuits here yet."),
    filters.ai === "human" && mark("No circuits made by hand here yet."),
    filters.ai === "dataset" && mark("No dataset circuits here yet."),
    filters.liked && mark("You have not liked any circuits yet."),
    filters.attention && {
      testId: "gallery-attention-empty",
      text: "No circuits here need attention.",
    },
    // Without reference over an author's circuits is how an author finds
    // those still to give a figure (#2129): none left is good news.
    filters.withoutReference && {
      testId: "gallery-without-reference-empty",
      text: by
        ? `Every public circuit by ${by} has a reference image.`
        : "Every circuit here has a reference image.",
    },
  ].filter((choice) => choice !== false);
  const circuits = by ? `circuits by ${by}` : "circuits";
  if (search)
    return {
      testId: "gallery-search-empty",
      text: `No ${circuits} match “${search}”${chosen.length > 0 ? " with these filters" : ""}.`,
    };
  if (chosen.length === 0)
    return by
      ? { testId: "gallery-filter-empty", text: `No public ${circuits} yet.` }
      : {
          testId: "gallery-empty",
          text: datasetName
            ? `No ${datasetName} circuits imported yet.`
            : "No published circuits yet.",
        };
  const [only, ...more] = chosen;
  if (only && more.length === 0 && (!by || filters.withoutReference))
    return only;
  return {
    testId: "gallery-filters-empty",
    text: `No ${circuits} match these filters.`,
  };
}
