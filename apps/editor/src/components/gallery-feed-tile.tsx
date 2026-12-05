/**
 * One tile on the wall: a published circuit with its marks, byline, like,
 * tags and owner controls, or a bundled example standing in for one.
 */
import { lazy, Suspense, useLayoutEffect, useRef } from "react";
import { TilePreview } from "./tile-preview";
import { galleryPreviewUrl, type GalleryFeedEntry } from "../gallery-client";
import type { BundledGalleryTile } from "./gallery-bundled-fallback";
import type { GalleryPresentationChange } from "../../../../worker/gallery-presentation";
import { galleryTagGroup } from "../gallery-taxonomy";
import { galleryTagLabel } from "../gallery-tag-label";
import { galleryDateLabel } from "../gallery-date";
import { galleryOriginTagMark } from "../gallery-origin-tags";
import { gallerySourceOfEntryId, type GallerySource } from "../gallery-sources";

const GalleryTileMenu = lazy(() =>
  import("./gallery-owner-controls").then((module) => ({
    default: module.GalleryTileMenu,
  })),
);
const GalleryOwnerRejectButton = lazy(() =>
  import("./gallery-owner-controls").then((module) => ({
    default: module.GalleryOwnerRejectButton,
  })),
);

/** Keep whole chips in publication order as the masonry column or font changes. */
function fitTileTags(row: HTMLSpanElement) {
  const chips = Array.from(row.children);
  const fit = () => {
    let remaining = row.getBoundingClientRect().width;
    const gap = parseFloat(getComputedStyle(row).columnGap);
    const visible = new Set<Element>();
    for (const chip of chips) {
      const width = chip.getBoundingClientRect().width;
      if (width > remaining) continue;
      visible.add(chip);
      if (visible.size === 2) break;
      remaining -= width + gap;
    }
    for (const chip of chips)
      chip.toggleAttribute("data-fits", visible.has(chip));
  };
  fit();
  const observer = new ResizeObserver(fit);
  observer.observe(row);
  for (const chip of chips) observer.observe(chip);
  return () => observer.disconnect();
}

/**
 * The like mark, drawn rather than typed.
 *
 * An emoji is a different picture on every platform and carries its own
 * colour, which on a wall of circuit drawings reads as a sticker. This is one
 * path that inherits the button's colour: outlined until the circuit is
 * liked, filled once it is, so the state is legible without reading a count.
 */
export function HeartIcon({ filled }: { filled: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      aria-hidden="true"
      focusable="false"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={filled ? 0 : 2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 20.5 4.2 13a4.8 4.8 0 0 1 6.8-6.8l1 1 1-1A4.8 4.8 0 0 1 19.8 13Z" />
    </svg>
  );
}

/** Prefer the published function and one implementation. The full tag set stays searchable. */
function cardTags(name: string, tags: string[]): string[] {
  const title = name.toLowerCase().replace(/[_-]/gu, " ");
  const topology =
    /compensation|architecture|topology|cascode|feedback|feedforward|fully differential|pseudo differential|single ended|two.stage|current steering|switched capacitor|charge redistribution|^(?:sar|pipeline|flash|sigma delta|class [a-z]+|bootstrapped|chopper|auto zero)$/iu;
  const implementations = tags.filter((tag) => topology.test(tag));
  const families = tags.filter((tag) => {
    const group = galleryTagGroup(tag);
    return (
      tag === "op amp" ||
      (group !== "Custom & legacy" &&
        group !== "Design Attributes" &&
        !topology.test(tag))
    );
  });
  const specific = families.filter(
    (tag) => tag !== "amplifier" && tag !== "logic",
  );
  const named = specific
    .filter((tag) => title.includes(tag.replace(/-/gu, " ")))
    .sort((a, b) => b.length - a.length);
  const family = named[0] ?? specific[0] ?? families[0];
  const namedImplementation =
    implementations.find(
      (tag) =>
        tag.endsWith(" compensation") && title.includes(tag.split(" ")[0]!),
    ) ??
    implementations.find((tag) => title.includes(tag.replace(/-/gu, " "))) ??
    implementations.find((tag) => title.includes(tag.split(/[ -]/u)[0]!));
  const ordered = [
    ...new Set(
      [namedImplementation, ...implementations].filter(
        (tag): tag is string => !!tag,
      ),
    ),
  ];
  return family ? [family, ...ordered] : ordered.slice(0, 1);
}

const sourceLabels = {
  target: ["Design target", "设计目标"],
  measured: ["Simulated", "仿真测得"],
  author: ["Author-reported", "作者给出"],
} as const;

export function GalleryWallTile({
  entry,
  linkedId,
  duplicates,
  datasetWall,
  isOwner,
  viewerId,
  ownerBusy,
  selectedTags,
  selectAuthor,
  toggleLike,
  toggleTag,
  setRejecting,
  setReviewing,
  withdrawEntry,
  setPresentation,
  ownerHearts = false,
}: {
  entry: GalleryFeedEntry;
  linkedId: string | null;
  duplicates: ReadonlyMap<
    string,
    { group: number; count: number; revision: string | undefined }
  >;
  datasetWall: GallerySource | null;
  isOwner: boolean;
  viewerId: string | null;
  ownerBusy: string | null;
  selectedTags: readonly string[];
  selectAuthor: (
    nextAuthor: string | null,
    nextOwnerUserId?: string | null,
  ) => void;
  toggleLike: (entryId: string, take?: boolean) => Promise<void>;
  toggleTag: (tag: string) => void;
  setRejecting: (entry: GalleryFeedEntry) => void;
  setReviewing: (entry: GalleryFeedEntry) => void;
  withdrawEntry: (entry: GalleryFeedEntry) => Promise<void>;
  setPresentation: (
    entry: GalleryFeedEntry,
    change: GalleryPresentationChange,
  ) => Promise<void>;
  /** One of the Owner's accounts: each press adds a heart, ⌥ takes one back. */
  ownerHearts?: boolean;
}) {
  // A reference dataset's circuit is read-only, on its own wall or the
  // community's (#1697): no likes, no owner tools.
  const dataset = datasetWall ?? gallerySourceOfEntryId(entry.id);
  // Where a circuit came from is a mark beside the others; only what it is
  // stays among its tags.
  const tags = entry.tags ?? [];
  const circuitTags = cardTags(
    entry.name,
    tags.filter((tag) => !galleryOriginTagMark(tag)),
  );
  const tagRow = useRef<HTMLSpanElement>(null);
  const titleRow = useRef<HTMLSpanElement>(null);
  const [headline = entry.name, continuation] =
    (entry.highlighted
      ? /^(.+?) (with .+)$/iu.exec(entry.name)?.slice(1)
      : null) ?? [];
  // Use the demo's two-line treatment only when both lines fit in the title's
  // ordinary footprint. Recheck after a column resize or a change of marks.
  useLayoutEffect(() => {
    const row = titleRow.current;
    if (!row || !continuation) return;
    const fit = () => {
      row.removeAttribute("data-split");
      row.style.minHeight = "";
      const height = row.getBoundingClientRect().height;
      row.setAttribute("data-split", "");
      if (row.getBoundingClientRect().height > height)
        row.removeAttribute("data-split");
      row.style.minHeight = `${height}px`;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(row);
    return () => {
      observer.disconnect();
      row.removeAttribute("data-split");
      row.style.minHeight = "";
    };
  }, [continuation, entry, duplicates]);
  useLayoutEffect(() => {
    if (tagRow.current) return fitTileTags(tagRow.current);
  }, [entry.tags, entry.name]);
  const origins = [
    ...new Set(tags.map(galleryOriginTagMark).filter((mark) => mark !== null)),
  ];
  return (
    <div
      className={
        entry.id === linkedId
          ? "gallery-tile-wrap is-linked"
          : "gallery-tile-wrap"
      }
    >
      <a
        className="gallery-tile"
        data-pinned={entry.pinned || undefined}
        data-highlighted={entry.highlighted || undefined}
        aria-description={entry.highlighted ? "Highlighted circuit" : undefined}
        href={`/g/${entry.id}`}
        data-testid={`gallery-tile-${entry.id}`}
      >
        {entry.pinned ? <span className="gallery-tile-pin">Pinned</span> : null}
        <TilePreview
          key={`${entry.id}-${entry.previewRevision}`}
          src={galleryPreviewUrl(entry.id, entry.previewRevision)}
          alt={`Preview of ${entry.name}`}
          {...(entry.previewWidth !== undefined &&
          entry.previewHeight !== undefined
            ? {
                width: entry.previewWidth,
                height: entry.previewHeight,
              }
            : {})}
        />
        <span className="gallery-tile-copy">
          <span className="gallery-tile-name" ref={titleRow}>
            {headline}
            {continuation && (
              <span className="gallery-title-inline"> {continuation}</span>
            )}
            {duplicates.has(entry.id) &&
            duplicates.get(entry.id)!.revision === entry.previewRevision ? (
              <span
                className="gallery-duplicate-badge"
                title={`Same netlist as ${duplicates.get(entry.id)!.count - 1} other circuits. See duplicate group ${duplicates.get(entry.id)!.group}.`}
              >
                Duplicate · group {duplicates.get(entry.id)!.group}
              </span>
            ) : null}
            {entry.netlistable ? (
              <span
                className="gallery-tile-mark gallery-tile-netlist"
                data-testid={`gallery-netlist-${entry.id}`}
                title="Extracts to a SPICE netlist"
              >
                Netlist
              </span>
            ) : null}
            {entry.hasReference ? (
              <span
                className="gallery-tile-mark gallery-tile-reference"
                data-testid={`gallery-has-reference-${entry.id}`}
                title="Its author gave a reference image, the figure it was drawn from"
              >
                Reference
              </span>
            ) : null}
            {entry.aiGenerated ? (
              <span
                className="gallery-tile-mark gallery-tile-ai"
                data-testid={`gallery-ai-${entry.id}`}
                title="AI-generated, as its publisher says"
              >
                AI
              </span>
            ) : null}
            {entry.simVerified ? (
              <span
                className="gallery-tile-mark gallery-tile-sim"
                data-testid={`gallery-sim-${entry.id}`}
                title="The saved run completed and passed the checks declared by this version of the testbench"
              >
                Sim
              </span>
            ) : null}
            {origins.map((origin) => (
              <span
                key={origin}
                className="gallery-tile-mark gallery-tile-origin"
                data-testid={`gallery-origin-${entry.id}`}
                title={`Exported from ${origin}`}
              >
                {origin}
              </span>
            ))}
            {entry.parentEntryId ? (
              <span
                className="gallery-tile-mark gallery-tile-subcomponent"
                data-testid={`gallery-subcomponent-${entry.id}`}
                title={
                  entry.parentEntry
                    ? `Subcomponent of ${entry.parentEntry.name}`
                    : "Subcomponent of a drawn block"
                }
              >
                Subcomponent
              </span>
            ) : null}
            {continuation && (
              <span className="gallery-title-continuation">{continuation}</span>
            )}
          </span>
          <span className="gallery-tile-meta">
            {entry.author ? (
              <>
                <button
                  type="button"
                  className="gallery-tile-author"
                  data-testid={`gallery-author-${entry.id}`}
                  title={`Show circuits by ${entry.author}`}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    selectAuthor(entry.author, entry.ownerUserId ?? null);
                  }}
                >
                  {entry.author}
                </button>
                {entry.fixedBy?.length ? (
                  <span
                    className="gallery-tile-fixer"
                    data-testid={`gallery-fixer-${entry.id}`}
                    title={`Fixed by ${entry.fixedBy.join(", ")}`}
                  >
                    {" · fixed by "}
                    {entry.fixedBy[0]}
                    {entry.fixedBy.length > 1
                      ? ` +${entry.fixedBy.length - 1}`
                      : ""}
                  </span>
                ) : null}
                {" · "}
              </>
            ) : null}
            {galleryDateLabel(entry.createdAt)}
            {" · "}
            <button
              type="button"
              className="gallery-tile-like"
              data-testid={`gallery-like-${entry.id}`}
              aria-pressed={entry.likedByViewer === true}
              title={
                ownerHearts
                  ? "Add a heart (⌥-click takes one back)"
                  : entry.likedByViewer
                    ? "Remove your like"
                    : "Like this circuit"
              }
              aria-label={
                ownerHearts
                  ? `Add a heart to ${entry.name}`
                  : entry.likedByViewer
                    ? `Remove your like from ${entry.name}`
                    : `Like ${entry.name}`
              }
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                void toggleLike(entry.id, ownerHearts && event.altKey);
              }}
            >
              <HeartIcon filled={entry.likedByViewer === true} />
              {entry.likes ?? 0}
            </button>
            {entry.parentEntry ? (
              <>
                {" · from "}
                <button
                  type="button"
                  className="gallery-tile-parent"
                  data-testid={`gallery-parent-${entry.id}`}
                  title={`Open parent circuit ${entry.parentEntry.name}`}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    window.location.assign(
                      `/g/${encodeURIComponent(entry.parentEntry!.id)}`,
                    );
                  }}
                >
                  {entry.parentEntry.name}
                </button>
              </>
            ) : null}
            {entry.subcomponents?.length ? (
              <>
                {" · "}
                <span
                  className="gallery-tile-subcomponents-count"
                  data-testid={`gallery-subcomponents-count-${entry.id}`}
                >
                  {entry.subcomponents.length === 1
                    ? "subcomponent: "
                    : "subcomponents: "}
                  {entry.subcomponents.slice(0, 3).map((sub, index) => {
                    const prefix = `${entry.name} · `;
                    const shortName = sub.name.startsWith(prefix)
                      ? sub.name.slice(prefix.length)
                      : sub.name;
                    return (
                      <span key={sub.id}>
                        {index > 0 ? ", " : ""}
                        <button
                          type="button"
                          className="gallery-tile-parent"
                          data-testid={`gallery-subcomponent-link-${sub.id}`}
                          title={`Open subcomponent ${sub.name}`}
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            window.location.assign(
                              `/g/${encodeURIComponent(sub.id)}`,
                            );
                          }}
                        >
                          {shortName}
                        </button>
                      </span>
                    );
                  })}
                  {entry.subcomponents.length > 3
                    ? ` +${entry.subcomponents.length - 3}`
                    : ""}
                </span>
              </>
            ) : entry.subcomponentCount && entry.subcomponentCount > 0 ? (
              <>
                {" · "}
                <span
                  className="gallery-tile-subcomponents-count"
                  data-testid={`gallery-subcomponents-count-${entry.id}`}
                >
                  {entry.subcomponentCount}{" "}
                  {entry.subcomponentCount === 1
                    ? "subcomponent"
                    : "subcomponents"}
                </span>
              </>
            ) : null}
          </span>
          {entry.card && (
            <span className="gallery-tile-facts">
              {entry.card.metrics.length > 0 && (
                <span className="gallery-tile-metrics">
                  {entry.card.metrics.map((metric, index) => (
                    <span key={index}>{metric}</span>
                  ))}
                  <small className="gallery-tile-source">
                    {
                      sourceLabels[entry.card.source][
                        globalThis.navigator?.language?.startsWith("zh") ? 1 : 0
                      ]
                    }
                  </small>
                </span>
              )}
              {entry.card.conditions.length > 0 && (
                <span>{entry.card.conditions.join(" · ")}</span>
              )}
              {entry.card.feature && <span>{entry.card.feature}</span>}
            </span>
          )}
          {circuitTags.length > 0 ? (
            <span className="gallery-tile-tags" ref={tagRow}>
              {circuitTags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className="gallery-tile-tag"
                  data-testid={`gallery-tile-tag-${entry.id}-${tag.replace(/\s/gu, "-")}`}
                  title={`Filter by ${galleryTagLabel(tag)}`}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!selectedTags.includes(tag)) toggleTag(tag);
                  }}
                >
                  {galleryTagLabel(tag)}
                </button>
              ))}
            </span>
          ) : null}
        </span>
      </a>
      {/* Every signed-in reader's menu opens with Copy address; the author
          and the Owner also manage the circuit there (a dataset's: never). */}
      {viewerId || isOwner ? (
        <Suspense fallback={null}>
          {isOwner && !dataset ? (
            <GalleryOwnerRejectButton
              entry={entry}
              busy={ownerBusy === entry.id}
              onReject={() => setRejecting(entry)}
            />
          ) : null}
          <GalleryTileMenu
            entry={entry}
            busy={ownerBusy === entry.id}
            administrator={isOwner && !dataset}
            onPresentation={
              isOwner
                ? (change) => void setPresentation(entry, change)
                : undefined
            }
            manage={
              !dataset &&
              (isOwner || (!!viewerId && viewerId === entry.ownerUserId))
            }
            own={!!viewerId && viewerId === entry.ownerUserId}
            onReview={() => setReviewing(entry)}
            onWithdraw={() => void withdrawEntry(entry)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

export function GalleryBundledTile({ tile }: { tile: BundledGalleryTile }) {
  return (
    <a
      className="gallery-tile gallery-tile-bundled"
      href={`/editor?example=${tile.id}`}
      data-testid={`gallery-bundled-${tile.id}`}
    >
      <span
        className="gallery-tile-preview"
        // Server-free preview: our own renderer's escaped SVG output.
        dangerouslySetInnerHTML={{ __html: tile.svg }}
      />
      <span className="gallery-tile-copy">
        <span className="gallery-tile-kicker">Built-in example</span>
        <span className="gallery-tile-name">{tile.name}</span>
        <span className="gallery-tile-description" title={tile.description}>
          {tile.description}
        </span>
      </span>
    </a>
  );
}
