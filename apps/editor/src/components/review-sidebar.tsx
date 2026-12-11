import { type ReactNode, useState } from "react";

import type { GalleryTagOption } from "../gallery-client";
import { COMPARISON_SOURCES } from "../gallery-sources";
import { galleryTagLabel } from "../gallery-tag-label";
import { galleryTagGroup, galleryTagGroups } from "../gallery-taxonomy";
import { MINE_FILTERS, type MineFilter } from "../review-queue";
import { GalleryTagGroups } from "./gallery-tag-groups";
import {
  GallerySidebarScrollArea,
  SidebarFoldButton,
} from "./gallery-tag-sidebar";

const num = (value: number) => value.toLocaleString("en-US");
/** Authors the list shows before "+ N more". */
const FOLDED_AUTHORS = 12;
const MINE_CHIPS: Record<MineFilter, string> = {
  all: "All mine",
  flagged: "My current open issues",
  passed: "Mine, passed",
  "no-reference": "Mine, no reference",
};

/** The chosen tags as chips: a whole group by its name, else each tag. */
function tagChips(selected: readonly string[]) {
  const chips: { key: string; label: string; tags: string[] }[] = [];
  const left = new Set(selected);
  for (const [name, group] of galleryTagGroups) {
    if (!group.length || !group.every((tag) => left.has(tag))) continue;
    const tags = selected.filter((tag) => galleryTagGroup(tag) === name);
    chips.push({ key: `group:${name}`, label: name, tags });
    for (const tag of tags) left.delete(tag);
  }
  for (const tag of left)
    chips.push({ key: tag, label: galleryTagLabel(tag), tags: [tag] });
  return chips;
}

/**
 * The left column, in the Gallery sidebar's own markup and look, holding the
 * drawings to review. At the top a search over names, authors and ids (a
 * pasted link opens its drawing), then one line naming the list and how many
 * it shows, and the filters chosen, one chip each as the Gallery shows them.
 * Under them, the drawings (`children`). The line opens, in their place,
 * where the drawings come from (Random mixes them all; Random again shuffles
 * anew), only those with a reference figure, the Gallery's Tags (Amplifiers
 * › Differential pair, #2871), the reader's own drawings by what others'
 * reviews of them say (#2129), and one author's. Each row counts what it
 * would show; a list still on its way shows …, one that did not come shows !
 * and leaves the others be. It folds to a strip as the Gallery's does.
 */
export function ScopeSidebar({
  scope,
  listName,
  listCount,
  shown,
  choose,
  counts,
  stores,
  tags,
  tagGroupCounts,
  tagsLoading,
  selectedTags,
  onTags,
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
  /** The chosen list's name, and what it shows now ("180 drawings"). */
  listName: string;
  listCount: string;
  /** How many drawings the filters leave, once the list came. */
  shown: number | null;
  choose: (scope: string) => void;
  counts: Record<string, number>;
  /** Each list still loading or failed, by its key; absent once it came. */
  stores: Readonly<Record<string, "loading" | "failed">>;
  tags: GalleryTagOption[];
  tagGroupCounts: Readonly<Record<string, number>>;
  tagsLoading: boolean;
  selectedTags: string[];
  onTags: (tags: string[]) => void;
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
  // The lists and filters, shown in the drawings' place while chosen.
  const [picking, setPicking] = useState(false);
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
    <button
      key={key}
      type="button"
      className="gallery-sidebar-option"
      aria-pressed={scope === key}
      data-testid={`review-scope-${key}`}
      title={
        key === "random" && scope === "random" ? "Shuffle again" : undefined
      }
      onClick={() => {
        choose(key);
        setPicking(false);
      }}
    >
      <span>{label}</span>
      <span
        className="gallery-sidebar-count"
        title={
          stores[key] === "failed"
            ? "This list did not load; the others still work. Reload to try again."
            : undefined
        }
      >
        {stores[key] === "failed"
          ? "!"
          : stores[key] === "loading" && key !== "random"
            ? "…"
            : counts[key] === undefined
              ? ""
              : num(counts[key])}
      </span>
    </button>
  );
  // The chosen author stays listed when the folded list would hide them.
  const shownAuthors = allAuthors
    ? authors
    : authors.filter(
        (each, at) => at < FOLDED_AUTHORS || each.author === author,
      );
  const chosen = [
    ...(referencesOnly === referencesDefault
      ? []
      : [
          {
            key: "references",
            label: referencesOnly
              ? "With a reference figure"
              : "With or without a figure",
            remove: onReferencesOnly,
          },
        ]),
    ...(mine
      ? [{ key: "mine", label: MINE_CHIPS[mine], remove: () => onMine(null) }]
      : []),
    ...tagChips(selectedTags).map((chip) => ({
      key: `tag:${chip.key}`,
      label: chip.label,
      remove: () =>
        onTags(selectedTags.filter((tag) => !chip.tags.includes(tag))),
    })),
    ...(author
      ? [{ key: "author", label: author, remove: () => onAuthor(null) }]
      : []),
  ];
  const clearAll = () => {
    if (referencesOnly !== referencesDefault) onReferencesOnly();
    if (mine) onMine(null);
    if (selectedTags.length) onTags([]);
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
              setPicking(false);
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
        <button
          type="button"
          className="review-lists-toggle"
          aria-expanded={picking}
          data-testid="review-lists-toggle"
          onClick={() => setPicking((open) => !open)}
        >
          <span className="name">{listName}</span>
          <span className="count" data-testid="review-works-count">
            {listCount}
          </span>
          <span className="more">Filter</span>
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              d={
                picking ? "m4.5 10 3.5-3.5 3.5 3.5" : "m4.5 6.5 3.5 3.5 3.5-3.5"
              }
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        {chosen.length ? (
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
            {chosen.length > 1 ? (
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
        {!picking && hiddenCommunityWorks > 0 ? (
          <button
            type="button"
            className="review-reference-hint"
            onClick={onReferencesOnly}
          >
            Include {num(hiddenCommunityWorks)} community{" "}
            {hiddenCommunityWorks === 1 ? "drawing" : "drawings"} without a
            reference figure
          </button>
        ) : null}
      </div>
      {picking ? (
        <div
          className="review-lists"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.stopPropagation();
            setPicking(false);
          }}
        >
          <GallerySidebarScrollArea ariaLabel="Lists and filters">
            <div className="review-sidebar-list">
              {item("random", "Random")}
              {item("community", "Community")}
              {COMPARISON_SOURCES.map((source) =>
                item(source.key, source.name),
              )}
            </div>
            <div className="review-sidebar-list">
              <button
                type="button"
                className="gallery-sidebar-option"
                aria-pressed={referencesOnly}
                data-testid="review-references-only"
                title="Only drawings with an original figure or a reference image"
                onClick={onReferencesOnly}
              >
                <span>With a reference figure</span>
                <span className="gallery-sidebar-count">
                  {references === null ? "" : num(references)}
                </span>
              </button>
            </div>
            <div className="gallery-sidebar-heading">
              <h2>Tags</h2>
              {selectedTags.length ? (
                <button
                  type="button"
                  className="gallery-sidebar-clear"
                  data-testid="review-tags-clear"
                  onClick={() => onTags([])}
                >
                  Clear
                </button>
              ) : null}
            </div>
            <div className="review-sidebar-tags" data-testid="review-tags">
              <GalleryTagGroups
                tags={tags}
                groupCounts={tagGroupCounts}
                countsLoading={tagsLoading}
                selected={selectedTags}
                onChange={onTags}
              />
            </div>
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
                <div
                  className="review-sidebar-list"
                  data-testid="review-authors"
                >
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
                      <span className="gallery-sidebar-count">
                        {num(count)}
                      </span>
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
          </GallerySidebarScrollArea>
          <button
            type="button"
            className="review-lists-done"
            data-testid="review-lists-done"
            onClick={() => setPicking(false)}
          >
            {shown === null
              ? "Back to the drawings"
              : `Show ${num(shown)} drawing${shown === 1 ? "" : "s"}`}
          </button>
        </div>
      ) : (
        children
      )}
    </div>
  );
}
