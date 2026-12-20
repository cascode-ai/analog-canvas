import { type ReactNode, useState } from "react";

import { COMPARISON_SOURCES } from "../gallery-sources";
import { galleryTagLabel } from "../gallery-tag-label";
import {
  GALLERY_CONCEPT_FILTERS,
  toggleGalleryFunction,
  type GalleryConceptSelection,
} from "../gallery-concept-selection";
import {
  MINE_FILTERS,
  REVIEW_SORTS,
  type ReviewSort,
  type NetlistFilter,
  type MineFilter,
} from "../review-queue";
import {
  GalleryConceptTreeView,
  useGalleryConceptTree,
  type GalleryConceptCounts,
} from "./gallery-concept-tree";
import { SidebarFoldButton } from "./gallery-tag-sidebar";

const num = (value: number) => value.toLocaleString("en-US");
/** Authors the list shows before "+ N more". */
const FOLDED_AUTHORS = 12;
const MINE_CHIPS: Record<MineFilter, string> = {
  all: "All mine",
  flagged: "My current open issues",
  passed: "Mine, passed",
  "no-reference": "Mine, no reference",
};

const NOTHING_CHOSEN: GalleryConceptSelection = {
  functions: [],
  implementations: [],
  attributes: [],
  tags: [],
};

export function ScopeSidebar({
  scope,
  sort,
  onSort,
  onShuffle,
  netlist,
  onNetlist,
  listCount,

  choose,
  counts,
  stores,
  conceptCounts,
  tagsLoading,
  selection,
  onSelection,
  referencesOnly,
  hiddenCommunityWorks,
  referencesDefault,
  references,
  onReferencesOnly,
  search,
  onSearch,
  onSearchEnter,
  authors,
  author,
  onAuthor,
  mine,
  mineCounts,
  onMine,
  collapsed,
  onToggle,
  children,
}: {
  scope: string;
  sort: ReviewSort;
  onShuffle: () => void;
  onSort: (sort: ReviewSort) => void;
  netlist: NetlistFilter;
  onNetlist: (filter: NetlistFilter) => void;
  listCount: string;
  choose: (scope: string) => void;
  counts: Record<string, number>;
  /** Each list still loading or failed, by its key; absent once it came. */
  stores: Readonly<Record<string, "loading" | "failed">>;
  /** The Gallery's concept tree over this list (#2751). */
  conceptCounts: GalleryConceptCounts;
  tagsLoading: boolean;
  selection: GalleryConceptSelection;
  onSelection: (patch: Partial<GalleryConceptSelection>) => void;
  referencesOnly: boolean;
  hiddenCommunityWorks: number;
  /** The reference filter this list starts with, so only a change shows. */
  referencesDefault: boolean;
  references: number | null;
  onReferencesOnly: () => void;
  search: string;
  onSearch: (text: string) => void;
  /** Enter on a link or id opens the named drawing. */
  onSearchEnter: (text: string) => void;
  authors: readonly { author: string; count: number }[];
  author: string | null;
  onAuthor: (author: string | null) => void;
  mine: MineFilter | null;
  /** Each row's count; null when the list holds none of the reader's own. */
  mineCounts: Record<MineFilter, number> | null;
  onMine: (filter: MineFilter | null) => void;
  collapsed: boolean;
  onToggle: () => void;
  /** The drawings of the list as filtered. */
  children: ReactNode;
}) {
  const [allAuthors, setAllAuthors] = useState(false);
  const [tagsOpen, setTagsOpen] = useState(false);
  const tree = useGalleryConceptTree();
  const chosenAny =
    selection.tags.length > 0 ||
    GALLERY_CONCEPT_FILTERS.some((filter) => selection[filter].length > 0);
  const include =
    "Include " +
    num(hiddenCommunityWorks) +
    " community " +
    (hiddenCommunityWorks === 1 ? "drawing" : "drawings") +
    " without a reference figure";
  if (collapsed)
    return (
      <div className="gallery-sidebar-slot" data-collapsed="true">
        <SidebarFoldButton
          collapsed
          onToggle={onToggle}
          testId="review-sidebar-fold"
        />
      </div>
    );
  const item = (key: string, label: string) => (
    <option key={key} value={key} data-testid={`review-scope-${key}`}>
      {label}{" "}
      {stores[key] === "failed"
        ? "!"
        : stores[key] === "loading"
          ? "…"
          : counts[key] === undefined
            ? ""
            : num(counts[key])}
    </option>
  );
  // The chosen author stays listed when the folded list would hide them.
  const shownAuthors = allAuthors
    ? authors
    : authors.filter(
        (each, at) => at < FOLDED_AUTHORS || each.author === author,
      );
  const chosen = [
    ...(mine
      ? [{ key: "mine", label: MINE_CHIPS[mine], remove: () => onMine(null) }]
      : []),
    // Each concept by its label, in the tree's order, then each custom tag.
    ...GALLERY_CONCEPT_FILTERS.flatMap((filter) =>
      selection[filter].map((id) => ({
        key: `${filter}:${id}`,
        label:
          tree?.conceptOf(id)?.label ?? galleryTagLabel(id.replace(/-/gu, " ")),
        remove: () =>
          onSelection(
            filter === "functions"
              ? toggleGalleryFunction(selection, id, tree)
              : { [filter]: selection[filter].filter((each) => each !== id) },
          ),
      })),
    ),
    ...selection.tags.map((tag) => ({
      key: `tag:${tag}`,
      label: galleryTagLabel(tag),
      remove: () =>
        onSelection({ tags: selection.tags.filter((each) => each !== tag) }),
    })),
    ...(author
      ? [{ key: "author", label: author, remove: () => onAuthor(null) }]
      : []),
  ];
  const activeCount =
    chosen.length +
    Number(netlist !== "any") +
    Number(referencesOnly !== referencesDefault);
  const clearAll = () => {
    if (referencesOnly !== referencesDefault) onReferencesOnly();
    if (mine) onMine(null);
    onNetlist("any");
    if (chosenAny) onSelection(NOTHING_CHOSEN);
    if (author) onAuthor(null);
  };
  return (
    <div className="gallery-sidebar-slot">
      <div className="gallery-sidebar-search review-sidebar-top">
        <label className="gallery-search-field review-search">
          <svg
            className="gallery-search-icon"
            viewBox="0 0 16 16"
            aria-hidden="true"
          >
            <circle
              cx="6.75"
              cy="6.75"
              r="4.75"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
            />
            <path
              d="m10.3 10.3 3.7 3.7"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </svg>
          <input
            className="gallery-search-input"
            autoComplete="off"
            type="search"
            value={search}
            placeholder="Search drawings"
            aria-label="Search the drawings to review"
            title="Filters as you type; Enter on a link or id opens that drawing"
            data-testid="review-search"
            onChange={(event) => {
              onSearch(event.currentTarget.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                onSearchEnter(event.currentTarget.value);
              } else if (event.key === "Escape" && search) {
                event.preventDefault();
                onSearch("");
              }
            }}
          />
        </label>
        <SidebarFoldButton
          collapsed={false}
          onToggle={onToggle}
          testId="review-sidebar-fold"
        />

        <div className="review-browse-controls">
          <div className="review-filter-row">
            <span>Source</span>
            <select
              className="gallery-chip"
              aria-label="Source"
              value={scope}
              onChange={(event) => choose(event.target.value)}
            >
              {item("all", "All sources")}
              {item("community", "Community")}
              {COMPARISON_SOURCES.map((source) =>
                item(source.key, source.name),
              )}
            </select>
          </div>
          {(["with", "without"] as const).map((value) => {
            const label = value === "with" ? "With" : "Without";
            return (
              <div
                key={value}
                className="review-filter-row"
                role="group"
                aria-label={label}
              >
                <span>{label}</span>
                <button
                  className="gallery-chip"
                  type="button"
                  aria-label={label + " netlist"}
                  aria-pressed={netlist === value}
                  onClick={() => onNetlist(netlist === value ? "any" : value)}
                >
                  Netlist
                </button>
                {value === "with" ? (
                  <button
                    className="gallery-chip"
                    type="button"
                    aria-pressed={referencesOnly}
                    aria-label={
                      referencesOnly && !referencesDefault
                        ? "Remove With a reference figure"
                        : undefined
                    }
                    title="Only drawings with a reference figure"
                    onClick={onReferencesOnly}
                  >
                    Reference{references === null ? "" : " " + num(references)}
                  </button>
                ) : hiddenCommunityWorks > 0 ? (
                  <button
                    className="gallery-chip"
                    type="button"
                    aria-label={include}
                    title={include}
                    onClick={onReferencesOnly}
                  >
                    Reference +{num(hiddenCommunityWorks)}
                  </button>
                ) : null}
              </div>
            );
          })}
          <div className="review-filter-row">
            <span>More</span>
            <button
              className="gallery-chip"
              type="button"
              popoverTarget="review-filter-tags"
              aria-expanded={tagsOpen}
            >
              Tags
            </button>
            <button
              className="gallery-chip"
              type="button"
              popoverTarget="review-filter-authors"
              aria-label={mineCounts ? "My drawings & authors" : "Authors"}
            >
              {mineCounts ? "Mine & authors" : "Authors"}
            </button>
          </div>
        </div>
        <div className="review-list-summary">
          <span data-testid="review-works-count">{listCount}</span>
          {sort === "random" && (
            <button
              type="button"
              className="gallery-clear-all"
              onClick={onShuffle}
            >
              Shuffle
            </button>
          )}
          <select
            aria-label="Sort"
            title="Sort"
            value={sort}
            onChange={(event) => onSort(event.target.value as ReviewSort)}
          >
            {REVIEW_SORTS.map((label) => (
              <option key={label} value={label.toLowerCase()}>
                {label}
              </option>
            ))}
          </select>
        </div>
        {chosen.length || activeCount > 1 ? (
          <div
            className="gallery-chosen-filters"
            role="group"
            aria-label="Chosen filters"
            data-testid="review-chosen-filters"
          >
            {chosen.map(({ key, label, remove }) => (
              <button
                key={key}
                type="button"
                className="gallery-chip"
                aria-label={`Remove ${label}`}
                onClick={remove}
              >
                <span className="gallery-chip-label">{label}</span>
                <span className="gallery-chip-remove" aria-hidden="true">
                  ×
                </span>
              </button>
            ))}
            {activeCount > 1 ? (
              <button
                type="button"
                className="gallery-clear-all"
                data-testid="review-filters-clear"
                onClick={clearAll}
              >
                Clear all
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      <div
        className="review-filter-panel"
        popover="auto"
        id="review-filter-tags"
        onToggle={(event) =>
          setTagsOpen(event.currentTarget.matches(":popover-open"))
        }
      >
        {tagsOpen && (
          <>
            <div className="gallery-sidebar-heading">
              <h2>Tags</h2>
              {chosenAny ? (
                <button
                  type="button"
                  className="gallery-sidebar-clear"
                  data-testid="review-tags-clear"
                  onClick={() => onSelection(NOTHING_CHOSEN)}
                >
                  Clear
                </button>
              ) : null}
            </div>
            <div className="review-sidebar-tags" data-testid="review-tags">
              <GalleryConceptTreeView
                counts={conceptCounts}
                countsLoading={tagsLoading}
                selection={selection}
                onChange={onSelection}
              />
            </div>
          </>
        )}
      </div>
      <div
        className="review-filter-panel"
        popover="auto"
        id="review-filter-authors"
      >
        {mineCounts ? (
          <>
            <div className="gallery-sidebar-heading">
              <h2>My drawings</h2>
              {mine ? (
                <button
                  type="button"
                  className="gallery-sidebar-clear"
                  data-testid="review-mine-clear"
                  onClick={() => onMine(null)}
                >
                  Clear
                </button>
              ) : null}
            </div>
            <div className="review-sidebar-list" data-testid="review-mine">
              {MINE_FILTERS.map(({ key, label }) => (
                <button
                  key={key}
                  type="button"
                  className="gallery-sidebar-option"
                  aria-pressed={mine === key}
                  data-testid={`review-mine-${key}`}
                  onClick={() => onMine(mine === key ? null : key)}
                >
                  <span>{label}</span>
                  <span className="gallery-sidebar-count">
                    {num(mineCounts[key])}
                  </span>
                </button>
              ))}
            </div>
          </>
        ) : null}
        {authors.length ? (
          <>
            <div className="gallery-sidebar-heading">
              <h2>Authors</h2>
              {author ? (
                <button
                  type="button"
                  className="gallery-sidebar-clear"
                  data-testid="review-author-clear"
                  onClick={() => onAuthor(null)}
                >
                  Clear
                </button>
              ) : null}
            </div>
            <div className="review-sidebar-list" data-testid="review-authors">
              {shownAuthors.map(({ author: name, count }) => (
                <button
                  key={name}
                  type="button"
                  className="gallery-sidebar-option"
                  aria-pressed={author === name}
                  title={name}
                  onClick={() => onAuthor(author === name ? null : name)}
                >
                  <span>{name}</span>
                  <span className="gallery-sidebar-count">{num(count)}</span>
                </button>
              ))}
              {authors.length > FOLDED_AUTHORS ? (
                <button
                  type="button"
                  className="gallery-sidebar-option review-authors-more"
                  data-testid="review-authors-more"
                  onClick={() => setAllAuthors((open) => !open)}
                >
                  <span>
                    {allAuthors
                      ? "Fewer"
                      : `+ ${num(authors.length - FOLDED_AUTHORS)} more`}
                  </span>
                </button>
              ) : null}
            </div>
          </>
        ) : null}
      </div>
      {children}
    </div>
  );
}
