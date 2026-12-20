/**
 * The Gallery sidebar's filters (#2758): every filter in one block of chip
 * rows above the tags, and the one place that says what is chosen, under the
 * search, each choice removable on its own.
 */
import { useId, type ReactNode } from "react";
import {
  createDefaultGalleryFilters,
  type GalleryFilterState,
} from "../gallery-filters";
import { GALLERY_COMPONENT_RANGES } from "../gallery-component-ranges";
import { galleryOriginTagMark } from "../gallery-origin-tags";
import { galleryTagLabel } from "../gallery-tag-label";
import {
  GALLERY_ISSUE_KINDS,
  galleryIssueKindLabel,
} from "../gallery-issue-kinds";
import { toggleGalleryFunction } from "../gallery-concept-selection";
import type { GalleryConceptTree } from "../gallery-concept-tree";
import { useGalleryConceptTree } from "./gallery-concept-tree";

type UpdateFilters = (patch: Partial<GalleryFilterState>) => void;

const SOURCE_LABELS = { ai: "AI", human: "Human", dataset: "Datasets" };

/** A chosen filter: its chip's words, and the patch that removes it. */
export interface ChosenGalleryFilter {
  key: string;
  label: string;
  remove: Partial<GalleryFilterState>;
}

/** Every chosen filter, in the order the sidebar offers them. */
export function chosenGalleryFilters(
  filters: GalleryFilterState,
  tree: GalleryConceptTree | null = null,
): ChosenGalleryFilter[] {
  const { ai, subcomponents, parts, tags, attentionKind } = filters;
  const without = <T,>(list: readonly T[], item: T) =>
    list.filter((each) => each !== item);
  // A concept by its label once the tree has loaded (#2751).
  const conceptLabel = (id: string) =>
    tree?.conceptOf(id)?.label ?? galleryTagLabel(id.replace(/-/gu, " "));
  const conceptChips = (
    kind: "functions" | "implementations" | "attributes",
  ): ChosenGalleryFilter[] =>
    filters[kind].map((id) => ({
      key: `${kind}-${id}`,
      label: conceptLabel(id),
      remove:
        kind === "functions"
          ? toggleGalleryFunction(filters, id, tree)
          : { [kind]: without(filters[kind], id) },
    }));
  const tagChip = (tag: string): ChosenGalleryFilter => ({
    key: `tag-${tag}`,
    label: galleryTagLabel(tag),
    remove: { tags: without(tags, tag) },
  });
  const chosen: (ChosenGalleryFilter | false)[] = [
    !!ai && { key: "ai", label: SOURCE_LABELS[ai], remove: { ai: null } },
    ...tags.filter((tag) => galleryOriginTagMark(tag)).map(tagChip),
    !!subcomponents && {
      key: "subcomponents",
      label: subcomponents === "hide" ? "Top level" : "Subcomponents",
      remove: { subcomponents: null },
    },
    ...parts.map((part) => ({
      key: `parts-${part}`,
      label: `${GALLERY_COMPONENT_RANGES.find((range) => range.key === part)?.label ?? part} components`,
      remove: { parts: without(parts, part) },
    })),
    filters.netlistable && {
      key: "netlist",
      label: "With netlist",
      remove: { netlistable: false },
    },
    filters.sim && {
      key: "sim",
      label: "Simulation passed",
      remove: { sim: false },
    },
    filters.withoutNetlist && {
      key: "netlist",
      label: "Without netlist",
      remove: { withoutNetlist: false },
    },
    filters.withoutReference && {
      key: "without-reference",
      label: "Without reference",
      remove: { withoutReference: false },
    },
    filters.liked && { key: "liked", label: "Liked", remove: { liked: false } },
    filters.attention && {
      key: "attention",
      label: "Needs attention",
      remove: { attention: false, attentionKind: null },
    },
    filters.attention &&
      !!attentionKind && {
        key: "reason",
        label: `Reason: ${galleryIssueKindLabel(attentionKind)}`,
        remove: { attentionKind: null },
      },
    ...conceptChips("functions"),
    ...conceptChips("implementations"),
    ...conceptChips("attributes"),
    ...tags.filter((tag) => !galleryOriginTagMark(tag)).map(tagChip),
  ];
  return chosen.filter((chip): chip is ChosenGalleryFilter => chip !== false);
}

/** Clear all: every filter back to its default; the search, the author and the wall stay. */
function clearedFilters(): Partial<GalleryFilterState> {
  const {
    view: _view,
    search: _search,
    author: _author,
    ownerUserId: _ownerUserId,
    source: _source,
    hideDatasets: _hideDatasets,
    ...filters
  } = createDefaultGalleryFilters();
  return filters;
}

/** What is chosen, under the search: one chip each, then Clear all. */
export function GalleryChosenFilters(props: {
  filters: GalleryFilterState;
  updateFilters: UpdateFilters;
}) {
  return <GalleryChosenFilterChips {...props} tree={useGalleryConceptTree()} />;
}

/** The chosen filters' chips, concepts named by the tree once it loads. */
export function GalleryChosenFilterChips({
  filters,
  updateFilters,
  tree,
}: {
  filters: GalleryFilterState;
  updateFilters: UpdateFilters;
  tree: GalleryConceptTree | null;
}) {
  const chosen = chosenGalleryFilters(filters, tree);
  if (chosen.length === 0) return null;
  return (
    <div
      className="gallery-chosen-filters"
      role="group"
      aria-label="Chosen filters"
      data-testid="gallery-chosen-filters"
    >
      {chosen.map(({ key, label, remove }) => (
        <button
          key={key}
          type="button"
          className="gallery-chip"
          aria-label={`Remove ${label}`}
          data-testid={`gallery-chosen-${key.replace(/\s/gu, "-")}`}
          onClick={() => updateFilters(remove)}
        >
          <span className="gallery-chip-label">{label}</span>
          <span className="gallery-chip-remove" aria-hidden="true">
            ×
          </span>
        </button>
      ))}
      <button
        type="button"
        className="gallery-clear-all"
        data-testid="gallery-filters-clear"
        onClick={() => updateFilters(clearedFilters())}
      >
        Clear all
      </button>
    </div>
  );
}

/** One dimension: its name, then its chips. */
function FilterRow({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div className="gallery-filter-row" role="group" aria-labelledby={id}>
      <span id={id}>{label}</span>
      <div>{children}</div>
    </div>
  );
}

/** A chip that narrows the wall while it is pressed. */
function FilterChip({
  on,
  testId,
  title,
  onPress,
  children,
}: {
  on: boolean;
  testId: string;
  title?: string;
  onPress: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="gallery-chip"
      aria-pressed={on}
      data-testid={testId}
      title={title}
      onClick={onPress}
    >
      <span className="gallery-chip-label">{children}</span>
    </button>
  );
}

/**
 * Every filter, a row of chips each, above the tags: Source, Level and Size;
 * With and Without, the marks a card shows or lacks; You, what an account
 * offers; and the reason, while Needs attention is on.
 */
export function GalleryFilterRows({
  filters,
  showDatasets,
  showSubcomponents,
  origins,
  showSim,
  showWithoutReference,
  signedIn,
  attentionKindCounts,
  updateFilters,
}: {
  filters: GalleryFilterState;
  /** Whether the wall holds reference datasets' circuits (#1697). */
  showDatasets: boolean;
  /** Whether the wall holds subcomponent entries (#2658). */
  showSubcomponents: boolean;
  /** Origin tags on the wall ("virtuoso-exported") and their marks. */
  origins: readonly { tag: string; mark: string }[];
  /** Whether the Worker lets this viewer narrow by the Sim mark. */
  showSim: boolean;
  showWithoutReference: boolean;
  signedIn: boolean;
  attentionKindCounts: Record<string, number>;
  updateFilters: UpdateFilters;
}) {
  const {
    ai,
    subcomponents,
    netlistable,
    withoutNetlist,
    sim,
    withoutReference,
    liked,
    attention,
    attentionKind,
    parts,
    tags,
  } = filters;
  // Signed out, a link's Liked or Needs attention still shows, to be undone.
  const showLiked = signedIn || liked;
  const showAttention = signedIn || attention;
  return (
    <>
      <FilterRow label="Source">
        {(["ai", "human", "dataset"] as const)
          .filter((side) => side !== "dataset" || showDatasets)
          .map((side) => (
            <FilterChip
              key={side}
              on={ai === side}
              testId={`gallery-filter-${side === "dataset" ? "datasets" : side}`}
              {...(side === "human"
                ? { title: "Community circuits not marked AI-generated" }
                : side === "dataset"
                  ? { title: "Circuits redrawn from reference datasets" }
                  : {})}
              onPress={() => updateFilters({ ai: ai === side ? null : side })}
            >
              {SOURCE_LABELS[side]}
            </FilterChip>
          ))}
        {/* Where a circuit came from: an origin tag, chosen as one. */}
        {origins.map(({ tag, mark }) => (
          <FilterChip
            key={tag}
            on={tags.includes(tag)}
            testId={`gallery-filter-origin-${tag.replace(/\s/gu, "-")}`}
            title={`Exported from ${mark}`}
            onPress={() =>
              updateFilters({
                tags: tags.includes(tag)
                  ? tags.filter((each) => each !== tag)
                  : [...tags, tag],
              })
            }
          >
            {mark}
          </FilterChip>
        ))}
      </FilterRow>
      {showSubcomponents ? (
        <FilterRow label="Level">
          <FilterChip
            on={subcomponents === "hide"}
            testId="gallery-filter-hide-subcomponents"
            title="Leave out subcomponents extracted from drawn blocks"
            onPress={() =>
              updateFilters({
                subcomponents: subcomponents === "hide" ? null : "hide",
              })
            }
          >
            Top level
          </FilterChip>
          <FilterChip
            on={subcomponents === "only"}
            testId="gallery-filter-subcomponents"
            title="Only subcomponents extracted from drawn blocks"
            onPress={() =>
              updateFilters({
                subcomponents: subcomponents === "only" ? null : "only",
              })
            }
          >
            Subcomponents
          </FilterChip>
        </FilterRow>
      ) : null}
      <FilterRow label="Size">
        {GALLERY_COMPONENT_RANGES.map((range) => {
          const chosen = parts.includes(range.key);
          const span =
            range.max === null
              ? `${range.min} or more`
              : range.min === 0
                ? `at most ${range.max}`
                : `${range.min} to ${range.max}`;
          return (
            <FilterChip
              key={range.key}
              on={chosen}
              testId={`gallery-filter-parts-${range.key}`}
              title={`Circuits with ${span} components (Ports and supply markers are not counted)`}
              onPress={() =>
                updateFilters({
                  parts: GALLERY_COMPONENT_RANGES.map(
                    (each) => each.key,
                  ).filter((key) =>
                    key === range.key ? !chosen : parts.includes(key),
                  ),
                })
              }
            >
              {range.label}
            </FilterChip>
          );
        })}
      </FilterRow>
      {/* A mark and its absence: one netlist chip on each row, never both. */}
      <FilterRow label="With">
        <FilterChip
          on={netlistable}
          testId="gallery-filter-netlistable"
          title="Extracts to a SPICE netlist"
          onPress={() =>
            updateFilters({
              netlistable: !netlistable,
              withoutNetlist: false,
              ...(!netlistable && filters.tier !== "auto"
                ? { tier: "all" }
                : {}),
            })
          }
        >
          Netlist
        </FilterChip>
        {showSim ? (
          <FilterChip
            on={sim}
            testId="gallery-filter-sim"
            title="Circuits whose testbench passes the simulation check"
            onPress={() => updateFilters({ sim: !sim })}
          >
            Sim
          </FilterChip>
        ) : null}
      </FilterRow>
      <FilterRow label="Without">
        <FilterChip
          on={withoutNetlist}
          testId="gallery-filter-without-netlist"
          title="Does not extract to a SPICE netlist"
          onPress={() =>
            updateFilters({
              withoutNetlist: !withoutNetlist,
              netlistable: false,
              ...(!withoutNetlist && filters.tier !== "auto"
                ? { tier: "all" }
                : {}),
            })
          }
        >
          Netlist
        </FilterChip>
        {showWithoutReference ? (
          <FilterChip
            on={withoutReference}
            testId="gallery-filter-without-reference"
            title="Circuits whose author has not given a reference image"
            onPress={() =>
              updateFilters({ withoutReference: !withoutReference })
            }
          >
            Reference
          </FilterChip>
        ) : null}
      </FilterRow>
      {/* Yours to like, and yours to fix: the Owner's covers every circuit. */}
      {showLiked || showAttention ? (
        <FilterRow label="You">
          {showLiked ? (
            <FilterChip
              on={liked}
              testId="gallery-filter-liked"
              onPress={() => updateFilters({ liked: !liked })}
            >
              Liked
            </FilterChip>
          ) : null}
          {showAttention ? (
            <FilterChip
              on={attention}
              testId="gallery-filter-attention"
              onPress={() =>
                updateFilters({ attention: !attention, attentionKind: null })
              }
            >
              Needs attention
            </FilterChip>
          ) : null}
        </FilterRow>
      ) : null}
      {attention ? (
        <label className="gallery-filter-row">
          <span>Reason</span>
          <select
            value={attentionKind ?? ""}
            onChange={(event) =>
              updateFilters({
                attentionKind: event.currentTarget.value || null,
              })
            }
            data-testid="gallery-filter-attention-reason"
          >
            <option value="">Every reason</option>
            {GALLERY_ISSUE_KINDS.filter(
              (kind) =>
                kind === attentionKind || (attentionKindCounts[kind] ?? 0) > 0,
            ).map((kind) => (
              <option key={kind} value={kind}>
                {galleryIssueKindLabel(kind)} (
                {(attentionKindCounts[kind] ?? 0).toLocaleString()})
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </>
  );
}
