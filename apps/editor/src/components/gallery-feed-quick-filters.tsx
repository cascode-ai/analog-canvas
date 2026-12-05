/**
 * The sidebar's quick filters: Needs attention and its reason, how circuits
 * were made (AI, by hand, or from a dataset), with or without a netlist,
 * without a reference image, the Sim mark, and Liked.
 */
import { useId, useState, type ReactNode } from "react";
import type { GalleryFilterState } from "../gallery-filters";
import { galleryOriginTagMark } from "../gallery-origin-tags";
import {
  GALLERY_ISSUE_KINDS,
  galleryIssueKindLabel,
} from "../gallery-issue-kinds";
import { HeartIcon } from "./gallery-feed-tile";

/**
 * The "With netlist" filter's glyph: the SPICE deck a circuit extracts to.
 * A star said "rating" on a wall of circuits and sat beside the like heart,
 * where two accents competed for the same meaning. The cards spell the mark
 * out instead, as "Netlist": the glyph alone was easy to miss there.
 */
function NetlistIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="12"
      height="12"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="4.5" y="3" width="15" height="18" rx="2.5" />
      <path d="M8 8.5h8M8 12.5h8M8 16.5h5" />
    </svg>
  );
}

/** "Simulation passed": a waveform, the icon-sized stand-in for the tiles' Sim mark. */
function SimulationIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="12"
      height="12"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2 12c2.5-7 5.5-7 8 0s5.5 7 8 0c1-2.8 2.2-4.2 4-4.2" />
    </svg>
  );
}

/** A quick filter's row, highlighted while it narrows the wall. */
function quickMarkClass(selected: boolean): string {
  return selected
    ? "gallery-tag-option gallery-tag-mark gallery-tag-selected"
    : "gallery-tag-option gallery-tag-mark";
}

/** "Without netlist": the netlist glyph, struck through. */
function NoNetlistIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="12"
      height="12"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="4.5" y="3" width="15" height="18" rx="2.5" />
      <path d="M3 21 21 3" />
    </svg>
  );
}

/** "Without reference": a picture struck through (#2129). */
function NoReferenceIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="12"
      height="12"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <path d="m6 16 4-4 3 3 2-2 3 3" />
      <path d="M3 21 21 3" />
    </svg>
  );
}

/** "Datasets": a stack of records, circuits redrawn from a dataset. */
function DatasetIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="12"
      height="12"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <ellipse cx="12" cy="5.5" rx="7.5" ry="3" />
      <path d="M4.5 5.5v13c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-13" />
      <path d="M4.5 12c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3" />
    </svg>
  );
}

/** An origin ("From Virtuoso"): a drawing carried out of another tool. */
function ExportedIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="12"
      height="12"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M13 4H5.5A1.5 1.5 0 0 0 4 5.5v13A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V11" />
      <path d="M14 4h6v6M20 4l-9 9" />
    </svg>
  );
}

/** "Made by hand": a person, the other side of the AI mark. */
function PersonIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="12"
      height="12"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="8" r="4" />
      <path d="M4.5 21a7.5 7.5 0 0 1 15 0" />
    </svg>
  );
}

/** "Subcomponents": a child block nested inside a larger circuit (#2658). */
function SubcomponentIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="12"
      height="12"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3.5" y="3.5" width="17" height="17" rx="2.5" />
      <rect x="8.5" y="8.5" width="7" height="7" rx="1.2" />
    </svg>
  );
}

/** "Hide subcomponents": the subcomponent glyph, struck through (#2658). */
function HideSubcomponentsIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="12"
      height="12"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3.5" y="3.5" width="17" height="17" rx="2.5" />
      <path d="M3 21 21 3" />
    </svg>
  );
}

const filterLabels = {
  ai: "AI generated",
  human: "Human made",
  dataset: "Datasets",
  only: "Subcomponents",
  hide: "Hide subcomponents",
  netlistable: "With netlist",
  withoutNetlist: "Without netlist",
  withoutReference: "Without reference",
};

export function selectedMoreFilterLabels(
  filters: GalleryFilterState,
): string[] {
  return [
    ...(filters.ai ? [filterLabels[filters.ai]] : []),
    ...filters.tags.flatMap((tag) => {
      const mark = galleryOriginTagMark(tag);
      return mark ? [`From ${mark}`] : [];
    }),
    ...(filters.subcomponents ? [filterLabels[filters.subcomponents]] : []),
    ...(filters.netlistable ? [filterLabels.netlistable] : []),
    ...(filters.withoutNetlist ? [filterLabels.withoutNetlist] : []),
    ...(filters.withoutReference ? [filterLabels.withoutReference] : []),
  ];
}

function MoreFilters({
  selected,
  onClear,
  children,
}: {
  selected: string[];
  onClear: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const controls = useId();
  return (
    <section aria-label="More filters" className="gallery-more-filters">
      <div className="gallery-more-heading">
        <button
          type="button"
          className="gallery-tag-group-select"
          aria-expanded={open}
          aria-controls={controls}
          onClick={() => setOpen(!open)}
        >
          <span aria-hidden="true">{open ? "▾" : "▸"}</span>
          More filters{selected.length > 0 ? ` · ${selected.length}` : ""}
        </button>
        {selected.length > 0 ? (
          <button
            type="button"
            className="gallery-sidebar-clear"
            aria-label="Clear more filters"
            onClick={onClear}
          >
            Clear
          </button>
        ) : null}
      </div>
      {!open && selected.length > 0 ? (
        <p className="gallery-more-names">{selected.join(" · ")}</p>
      ) : null}
      <div id={controls} hidden={!open}>
        {children}
      </div>
    </section>
  );
}

export function GalleryQuickFilters({
  filters,
  signedIn,
  isOwner,
  attentionKindCounts,
  showDatasets,
  showSubcomponents,
  showWithoutReference,
  showSim,
  origins,
  updateFilters,
  quickCount,
}: {
  filters: GalleryFilterState;
  signedIn: boolean;
  isOwner: boolean;
  attentionKindCounts: Record<string, number>;
  /** Whether the wall holds reference datasets' circuits (#1697). */
  showDatasets: boolean;
  /** Whether the wall holds subcomponent entries (#2658). */
  showSubcomponents: boolean;
  showWithoutReference: boolean;
  /** Whether the Worker lets this viewer narrow by the Sim mark. */
  showSim: boolean;
  /** Origin tags on the wall ("virtuoso-exported"), with their counts. */
  origins: readonly { tag: string; mark: string; count: ReactNode }[];
  updateFilters: (patch: Partial<GalleryFilterState>) => void;
  quickCount: (
    key:
      | "attention"
      | "netlistable"
      | "withoutNetlist"
      | "ai"
      | "human"
      | "datasets"
      | "subcomponents"
      | "topLevel"
      | "liked"
      | "withoutReference"
      | "sim",
  ) => ReactNode;
}) {
  const {
    ai: aiFilter,
    attention: attentionOnly,
    attentionKind,
    liked: likedOnly,
    netlistable: netlistableOnly,
    sim: simOnly,
    subcomponents: subcomponentsFilter,
    tags: selectedTags,
    withoutNetlist: withoutNetlistOnly,
    withoutReference: withoutReferenceOnly,
  } = filters;
  return (
    <>
      <MoreFilters
        selected={selectedMoreFilterLabels(filters)}
        onClear={() =>
          updateFilters({
            ai: null,
            subcomponents: null,
            netlistable: false,
            withoutNetlist: false,
            withoutReference: false,
            tags: selectedTags.filter((tag) => !galleryOriginTagMark(tag)),
          })
        }
      >
        <fieldset>
          <legend>Source</legend>
          <button
            type="button"
            className={quickMarkClass(aiFilter === "ai")}
            data-testid="gallery-filter-ai"
            aria-pressed={aiFilter === "ai"}
            title={
              aiFilter === "ai"
                ? "Show circuits however they were made"
                : "Show only AI-generated circuits"
            }
            onClick={() =>
              updateFilters({ ai: aiFilter === "ai" ? null : "ai" })
            }
          >
            <span className="gallery-tile-mark gallery-tile-ai">AI</span>{" "}
            <span>{filterLabels.ai}</span>
            {quickCount("ai")}
          </button>
          <button
            type="button"
            className={quickMarkClass(aiFilter === "human")}
            data-testid="gallery-filter-human"
            aria-pressed={aiFilter === "human"}
            title={
              aiFilter === "human"
                ? "Show circuits however they were made"
                : "Show only community circuits not marked AI-generated"
            }
            onClick={() =>
              updateFilters({
                ai: aiFilter === "human" ? null : "human",
              })
            }
          >
            <PersonIcon /> <span>{filterLabels.human}</span>
            {quickCount("human")}
          </button>
          {showDatasets ? (
            <button
              type="button"
              className={quickMarkClass(aiFilter === "dataset")}
              data-testid="gallery-filter-datasets"
              aria-pressed={aiFilter === "dataset"}
              title={
                aiFilter === "dataset"
                  ? "Show circuits however they were made"
                  : "Show only circuits redrawn from reference datasets"
              }
              onClick={() =>
                updateFilters({
                  ai: aiFilter === "dataset" ? null : "dataset",
                })
              }
            >
              <DatasetIcon /> <span>{filterLabels.dataset}</span>
              {quickCount("datasets")}
            </button>
          ) : null}
          {/* Where a circuit came from: an origin tag, filtered as one. */}
          {origins.map(({ tag, mark, count }) => {
            const chosen = selectedTags.includes(tag);
            return (
              <button
                key={tag}
                type="button"
                className={quickMarkClass(chosen)}
                data-testid={`gallery-filter-origin-${tag.replace(/\s/gu, "-")}`}
                aria-pressed={chosen}
                title={
                  chosen
                    ? "Show circuits wherever they came from"
                    : `Show only circuits exported from ${mark}`
                }
                onClick={() =>
                  updateFilters({
                    tags: chosen
                      ? selectedTags.filter((each) => each !== tag)
                      : [...selectedTags, tag],
                  })
                }
              >
                <ExportedIcon /> <span>From {mark}</span>
                <span className="gallery-sidebar-count">{count}</span>
              </button>
            );
          })}
        </fieldset>
        {showSubcomponents ? (
          <fieldset>
            <legend>Circuit hierarchy</legend>
            <button
              type="button"
              className={quickMarkClass(subcomponentsFilter === "only")}
              data-testid="gallery-filter-subcomponents"
              aria-pressed={subcomponentsFilter === "only"}
              title={
                subcomponentsFilter === "only"
                  ? "Show both top-level circuits and subcomponents"
                  : "Show only subcomponents extracted from drawn blocks"
              }
              onClick={() =>
                updateFilters({
                  subcomponents: subcomponentsFilter === "only" ? null : "only",
                })
              }
            >
              <SubcomponentIcon /> <span>{filterLabels.only}</span>
              {quickCount("subcomponents")}
            </button>
            <button
              type="button"
              className={quickMarkClass(subcomponentsFilter === "hide")}
              data-testid="gallery-filter-hide-subcomponents"
              aria-pressed={subcomponentsFilter === "hide"}
              title={
                subcomponentsFilter === "hide"
                  ? "Show both top-level circuits and subcomponents"
                  : "Hide subcomponents and show only top-level circuits"
              }
              onClick={() =>
                updateFilters({
                  subcomponents: subcomponentsFilter === "hide" ? null : "hide",
                })
              }
            >
              <HideSubcomponentsIcon /> <span>{filterLabels.hide}</span>
              {quickCount("topLevel")}
            </button>
          </fieldset>
        ) : null}
        <fieldset>
          <legend>Netlist and reference</legend>
          <button
            type="button"
            className={quickMarkClass(netlistableOnly)}
            data-testid="gallery-filter-netlistable"
            aria-pressed={netlistableOnly}
            title={
              netlistableOnly
                ? "Stop filtering by netlist"
                : "Show only circuits that extract to a netlist"
            }
            onClick={() =>
              updateFilters({
                netlistable: !netlistableOnly,
                withoutNetlist: false,
              })
            }
          >
            <NetlistIcon /> <span>{filterLabels.netlistable}</span>
            {quickCount("netlistable")}
          </button>
          <button
            type="button"
            className={quickMarkClass(withoutNetlistOnly)}
            data-testid="gallery-filter-without-netlist"
            aria-pressed={withoutNetlistOnly}
            title={
              withoutNetlistOnly
                ? "Stop filtering by netlist"
                : "Show only circuits that do not extract to a netlist"
            }
            onClick={() =>
              updateFilters({
                withoutNetlist: !withoutNetlistOnly,
                netlistable: false,
              })
            }
          >
            <NoNetlistIcon /> <span>{filterLabels.withoutNetlist}</span>
            {quickCount("withoutNetlist")}
          </button>
          {showWithoutReference ? (
            <button
              type="button"
              className={quickMarkClass(withoutReferenceOnly)}
              data-testid="gallery-filter-without-reference"
              aria-pressed={withoutReferenceOnly}
              title={
                withoutReferenceOnly
                  ? "Stop filtering by reference image"
                  : "Show only circuits whose author has not given a reference image"
              }
              onClick={() =>
                updateFilters({ withoutReference: !withoutReferenceOnly })
              }
            >
              <NoReferenceIcon /> <span>{filterLabels.withoutReference}</span>
              {quickCount("withoutReference")}
            </button>
          ) : null}
        </fieldset>
      </MoreFilters>
      {signedIn || attentionOnly ? (
        <button
          type="button"
          className="gallery-sidebar-option"
          aria-pressed={attentionOnly}
          onClick={() =>
            updateFilters({
              attention: !attentionOnly,
              attentionKind: null,
            })
          }
          data-testid="gallery-filter-attention"
        >
          <span>Needs attention{signedIn && !isOwner ? " · Mine" : ""}</span>
          {quickCount("attention")}
        </button>
      ) : null}
      {attentionOnly ? (
        <label className="gallery-attention-reason">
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
      {showSim ? (
        <button
          type="button"
          className={quickMarkClass(simOnly)}
          data-testid="gallery-filter-sim"
          aria-pressed={simOnly}
          title={
            simOnly
              ? "Stop filtering by the simulation check"
              : "Show only circuits whose testbench passes the simulation check"
          }
          onClick={() => updateFilters({ sim: !simOnly })}
        >
          <SimulationIcon /> <span>Simulation passed</span>
          {quickCount("sim")}
        </button>
      ) : null}
      {signedIn || likedOnly ? (
        <button
          type="button"
          className={quickMarkClass(likedOnly)}
          data-testid="gallery-filter-liked"
          aria-pressed={likedOnly}
          title={
            likedOnly
              ? "Stop filtering by your likes"
              : "Show only circuits you have liked"
          }
          onClick={() => updateFilters({ liked: !likedOnly })}
        >
          <HeartIcon filled={true} /> <span>Liked</span>
          {quickCount("liked")}
        </button>
      ) : null}
    </>
  );
}
