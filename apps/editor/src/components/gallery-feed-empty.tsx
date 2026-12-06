import { Fragment, useEffect, useState } from "react";
import {
  galleryFeedQueryKey,
  loadGalleryFeed,
  type GalleryFeedEntry,
  type GalleryFeedQuery,
  type GalleryFeedState,
} from "../gallery-client";
import {
  galleryFiltersNarrowQuery,
  type GalleryFilterState,
} from "../gallery-filters";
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
 * would be untrue then (2026-10-23). Under it, a wall the filters emptied
 * names the ones whose removal brings circuits back.
 */
export function GalleryWallEmpty({
  state,
  filters,
  narrowedName,
  signedIn,
  datasetName,
  wayOut,
  updateFilters,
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
}) {
  if (state.status === "unavailable")
    return (
      <p className="gallery-status" data-testid="gallery-unavailable">
        {state.failure ?? "Gallery is unavailable. Try again later."}
      </p>
    );
  if (state.entries.length > 0) return null;
  return (
    <>
      <GalleryEmptyMessage
        filters={filters}
        narrowedName={narrowedName}
        signedIn={signedIn}
        datasetName={datasetName}
      />
      <GalleryWayOutLine wayOut={wayOut} updateFilters={updateFilters} />
    </>
  );
}

function GalleryEmptyMessage({
  filters,
  narrowedName,
  signedIn,
  datasetName,
}: {
  filters: GalleryFilterState;
  narrowedName: string | null;
  signedIn: boolean;
  datasetName: string | null;
}) {
  const {
    author,
    ownerUserId,
    tags: selectedTags,
    netlistable: netlistableOnly,
    withoutNetlist: withoutNetlistOnly,
    withoutReference: withoutReferenceOnly,
    sim: simOnly,
    ai: aiFilter,
    subcomponents: subcomponentsFilter,
    liked: likedOnly,
    parts: selectedParts,
  } = filters;
  const narrowedToAuthor = author !== null || ownerUserId !== null;
  // Without reference over an author's circuits is how an author finds those
  // still to give a figure (#2129): none left is good news, not a failure.
  if (withoutReferenceOnly)
    return (
      <p
        className="gallery-status"
        data-testid="gallery-without-reference-empty"
      >
        {selectedTags.length > 0 ||
        selectedParts.length > 0 ||
        netlistableOnly ||
        withoutNetlistOnly ||
        simOnly ||
        aiFilter !== null ||
        subcomponentsFilter !== null ||
        likedOnly
          ? "No circuits match these filters."
          : narrowedToAuthor
            ? `Every public circuit by ${narrowedName} has a reference image.`
            : "Every circuit here has a reference image."}
      </p>
    );
  return (
    <>
      {selectedTags.length > 0 && !narrowedToAuthor ? (
        <p className="gallery-status" data-testid="gallery-tags-empty">
          No circuits match the selected tags.
        </p>
      ) : null}
      {narrowedToAuthor ? (
        <p className="gallery-status" data-testid="gallery-filter-empty">
          No public circuits by {narrowedName} yet.
        </p>
      ) : null}
      {!narrowedToAuthor &&
      selectedTags.length === 0 &&
      !netlistableOnly &&
      !withoutNetlistOnly &&
      !simOnly &&
      aiFilter === null &&
      subcomponentsFilter === null &&
      !likedOnly &&
      selectedParts.length > 0 ? (
        <p className="gallery-status" data-testid="gallery-parts-empty">
          No circuits of the chosen sizes.
        </p>
      ) : null}
      {!narrowedToAuthor &&
      (netlistableOnly ||
        withoutNetlistOnly ||
        simOnly ||
        aiFilter !== null ||
        subcomponentsFilter !== null ||
        likedOnly) ? (
        <p className="gallery-status" data-testid="gallery-mark-empty">
          {likedOnly && !signedIn
            ? "Sign in to collect the circuits you like."
            : likedOnly &&
                netlistableOnly &&
                subcomponentsFilter === null &&
                !simOnly &&
                aiFilter === null
              ? "None of the circuits you liked extracts to a netlist yet."
              : likedOnly &&
                  !netlistableOnly &&
                  !withoutNetlistOnly &&
                  !simOnly &&
                  aiFilter === null &&
                  subcomponentsFilter === null
                ? "You have not liked any circuits yet."
                : likedOnly ||
                    [
                      netlistableOnly,
                      withoutNetlistOnly,
                      simOnly,
                      aiFilter !== null,
                      subcomponentsFilter !== null,
                    ].filter(Boolean).length > 1
                  ? "No circuits match these filters."
                  : netlistableOnly
                    ? "No circuits here extract to a netlist yet."
                    : withoutNetlistOnly
                      ? "Every circuit here extracts to a netlist."
                      : simOnly
                        ? "No circuits here pass the simulation check yet."
                        : subcomponentsFilter === "only"
                          ? "No subcomponents here yet."
                          : subcomponentsFilter === "hide"
                            ? "No top-level circuits here yet."
                            : aiFilter === "ai"
                              ? "No AI-generated circuits here yet."
                              : aiFilter === "dataset"
                                ? "No dataset circuits here yet."
                                : "No circuits made by hand here yet."}
        </p>
      ) : null}
      {!galleryFiltersNarrowQuery(filters) ? (
        <p className="gallery-status" data-testid="gallery-empty">
          {datasetName
            ? `No ${datasetName} circuits imported yet.`
            : "No published circuits yet."}
        </p>
      ) : null}
    </>
  );
}
