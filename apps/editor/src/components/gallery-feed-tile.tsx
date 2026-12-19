/**
 * One tile on the wall: a published circuit with its marks, byline, like,
 * tags and owner controls, or a bundled example standing in for one.
 */
import {
  AuthorLink,
  Fixers,
  BranchIcon,
  Opens,
  useByline,
  CircuitTree,
} from "./gallery-credit";
import { loadGalleryEntry } from "../gallery-client";
import { CiteLink } from "./cite-link";
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
  type MouseEvent,
} from "react";
import { flushSync } from "react-dom";
import {
  GalleryMeasurement,
  useOpenedMeasurement,
} from "./gallery-measurement";
import { TilePreview } from "./tile-preview";
import { GalleryDownload } from "./gallery-download";
import { GalleryVerifiedBadge } from "./gallery-verified-badge";
import { pushReadingEntry, type CloseReading } from "./gallery-reading-entry";
import type { GalleryReadingCard as ReadingCard } from "./gallery-reading-card";
import { PHONE_QUERY } from "../phone-viewing";
import { galleryPreviewUrl, type GalleryFeedEntry } from "../gallery-client";
import type { BundledGalleryTile } from "./gallery-bundled-fallback";
import type { GalleryPresentationChange } from "../../../../worker/gallery-presentation";
import type { PendingGalleryFlags } from "./use-gallery-presentation-flags";
import { galleryTagGroup } from "../gallery-taxonomy";
import { galleryTagLabel } from "../gallery-tag-label";
import { dateLabel } from "../date-label";
import { galleryCardReadingValue } from "../gallery-card-reading";
import { galleryOriginTagMark } from "../gallery-origin-tags";
import { AddFeedback, TalkIcon } from "./gallery-feedback-button";
import { useFeedbackCounts } from "./gallery-card-feedback-counts";

import { requestSignIn } from "./sign-in-request";
import {
  galleryCardTitle,
  gallerySourceOfEntryId,
  type GallerySource,
} from "../gallery-sources";

const loadOwnerControls = () => import("./gallery-owner-controls");
const GalleryTileMenu = lazy(() =>
  loadOwnerControls().then((module) => ({
    default: module.GalleryTileMenu,
  })),
);
const GalleryOwnerRejectButton = lazy(() =>
  loadOwnerControls().then((module) => ({
    default: module.GalleryOwnerRejectButton,
  })),
);

// A circuit's feedback loads with its opened card, never with the wall.
const GalleryCardFeedback = lazy(() => import("./gallery-card-feedback"));

// The opened card stays out of the wall's first paint: it loads when the
// pointer or the keyboard reaches a card, ahead of the click (#2758).
let readingCard: Promise<typeof import("./gallery-reading-card")> | undefined;
const loadReadingCard = () =>
  (readingCard ??= import("./gallery-reading-card").catch((error: unknown) => {
    readingCard = undefined;
    throw error;
  }));

/** A tab older than the last deploy finds the card gone: its page opens. */
function OpenCircuitPage({ entryId }: ComponentProps<typeof ReadingCard>) {
  useEffect(
    () => window.location.replace(`/g/${encodeURIComponent(entryId)}`),
    [entryId],
  );
  return null;
}

const GalleryReadingCard = lazy<
  ComponentType<ComponentProps<typeof ReadingCard>>
>(() =>
  loadReadingCard().then(
    (module) => ({ default: module.GalleryReadingCard }),
    () => ({ default: OpenCircuitPage }),
  ),
);
// A preload that fails is tried again by the click.
const preloadReadingCard = () => void loadReadingCard().catch(() => {});

/**
 * Keep up to two whole chips in publication order as the masonry column or
 * font changes. A first chip wider than the whole row shows alone, cut short
 * (#2758).
 */
function fitTileTags(row: HTMLSpanElement) {
  const chips = Array.from(row.children);
  const fit = () => {
    // Measure every chip at its natural width, a cut-short one included.
    for (const chip of chips) chip.removeAttribute("data-fits");
    let remaining = row.getBoundingClientRect().width;
    const gap = parseFloat(getComputedStyle(row).columnGap);
    const visible = new Set<Element>();
    if (chips[0] && chips[0].getBoundingClientRect().width > remaining)
      visible.add(chips[0]);
    else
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
  target: "Design target",
  measured: "Simulated",
  author: "From description",
} as const;

interface GalleryWallTileProps {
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
  pendingPresentation?: PendingGalleryFlags | undefined;
  selectedTags: readonly string[];
  selectAuthor: (
    nextAuthor: string | null,
    nextOwnerUserId?: string | null,
  ) => void;
  toggleLike: (entryId: string, take?: boolean) => Promise<void>;
  toggleTag: (tag: string) => void;
  setRejecting?: (entry: GalleryFeedEntry) => void;
  setReviewing?: (entry: GalleryFeedEntry) => void;
  withdrawEntry?: (entry: GalleryFeedEntry) => Promise<void>;
  setPresentation?: (
    entry: GalleryFeedEntry,
    change: GalleryPresentationChange,
  ) => Promise<void>;
  /** One of the Owner's accounts: each press adds a heart, ⌥ takes one back. */
  ownerHearts?: boolean;
  /** Set on the card opened over the wall: how it closes (#2758). */
  closeReading?: CloseReading;
  /** The opened card came from its feedback bubble. */
  feedbackAtOpen?: boolean;
  treeAtOpen?: boolean;
  follow?: (id: string) => void;
  back?: { name: string; go: () => void } | undefined;
}

/** A click that opens in this tab, not a new one. */
function plainClick(event: MouseEvent): boolean {
  return (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

/**
 * A click opens the card into itself over the wall; the card is still the
 * circuit's link, so a new tab opens the editor, and a phone's tap the
 * circuit's own page. Opened, the same card shows its drawing large, its
 * text in full, its description and every tag, and Open in editor; its
 * Reference mark turns the drawing to the figure it was drawn from.
 */
export function GalleryWallTile(props: GalleryWallTileProps) {
  const {
    entry,
    linkedId,
    duplicates,
    datasetWall,
    isOwner,
    viewerId,
    ownerBusy,
    pendingPresentation,
    selectedTags,
    selectAuthor,
    toggleLike,
    toggleTag,
    setRejecting,
    setReviewing,
    withdrawEntry,
    setPresentation,
    ownerHearts = false,
    closeReading,
  } = props;
  // This is the card opened over the wall, not the wall's own.
  const enlarged = closeReading !== undefined;
  const openedMeasurement = useOpenedMeasurement(enlarged ? entry : undefined);
  const pinned = pendingPresentation?.pinned ?? !!entry.pinnedAt;
  const highlighted = pendingPresentation?.highlighted ?? !!entry.highlighted;
  const verified = pendingPresentation?.verified ?? !!entry.verified;
  const [open, setOpen] = useState<false | "card" | "feedback" | "tree">(false);
  const credit = useByline(entry.id);
  const [trail, setTrail] = useState<GalleryFeedEntry[]>([]);
  const [failed, setFailed] = useState(false);
  const selected = trail.at(-1) ?? entry;
  const previous = trail.at(-2);
  const navigation = useRef(0);
  async function travel(id: string, back = false) {
    const step = ++navigation.current;
    const target = await loadGalleryEntry(fetch, id);
    if (step !== navigation.current) return;
    if (!("id" in target)) {
      setFailed(true);
      return;
    }
    setFailed(false);
    setTrail((items) =>
      back
        ? [...items.slice(0, -2), target]
        : [...(items.length ? items : [entry]), target],
    );
  }
  const feedback = useFeedbackCounts(entry);
  const said = feedback.issues + feedback.comments;
  const [feedbackShown, setFeedbackShown] = useState(
    enlarged && (!!props.feedbackAtOpen || said > 0),
  );
  const own = !!viewerId && viewerId === entry.ownerUserId;
  const [referenceShown, setReferenceShown] = useState(false);
  const card = useRef<HTMLAnchorElement>(null);
  // What changes or leaves the wall, or opens over it, waits for an opened
  // card to close.
  const afterClosing = (action: () => void) =>
    closeReading ? closeReading(action) : action();
  // A reference dataset's circuit is read-only, on its own wall or the
  // community's (#1697): no likes, no owner tools.
  const dataset = datasetWall ?? gallerySourceOfEntryId(entry.id);
  // Where a circuit came from is a mark beside the others; only what it is
  // stays among its tags, every one of them on the opened card.
  const tags = entry.tags ?? [];
  const circuitTags = enlarged
    ? tags.filter((tag) => !galleryOriginTagMark(tag))
    : cardTags(
        entry.name,
        tags.filter((tag) => !galleryOriginTagMark(tag)),
      );
  const tagRow = useRef<HTMLSpanElement>(null);
  const { title, byline } = galleryCardTitle(entry);
  const separateCredit =
    credit && (credit.username || credit.author !== entry.author);
  // The wall filters current ownership. Credit links follow the original author.
  const filterName = entry.author;
  useLayoutEffect(() => {
    if (tagRow.current) return fitTileTags(tagRow.current);
  }, [entry.tags, entry.name]);
  const origins = [
    ...new Set(tags.map(galleryOriginTagMark).filter((mark) => mark !== null)),
  ];
  function openReading(event: MouseEvent<HTMLAnchorElement>) {
    if (
      event.defaultPrevented ||
      !plainClick(event) ||
      window.matchMedia(PHONE_QUERY).matches
    )
      return;
    event.preventDefault();
    pushReadingEntry(entry.id);
    setOpen("card");
  }
  function openFeedback(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (enlarged) {
      setFeedbackShown((shown) => !shown);
      return;
    }
    if (window.matchMedia(PHONE_QUERY).matches) {
      window.location.assign(`/g/${encodeURIComponent(entry.id)}#feedback`);
      return;
    }
    pushReadingEntry(entry.id);
    setOpen("feedback");
  }
  function openTree(event: MouseEvent) {
    event.stopPropagation();
    event.preventDefault();
    if (enlarged) {
      const panel = event.currentTarget
        .closest(".gallery-tile-wrap")
        ?.querySelector<HTMLElement>(".circuit-tree");
      panel?.focus();
      panel?.scrollIntoView({ block: "nearest" });
    } else if (window.matchMedia(PHONE_QUERY).matches)
      window.location.assign("/g/" + entry.id + "#tree");
    else {
      pushReadingEntry(entry.id);
      setOpen("tree");
    }
  }
  const [popping, setPopping] = useState(false);
  const like = (
    <button
      type="button"
      className="gallery-tile-like"
      data-has-likes={entry.likes ? true : undefined}
      data-pop={popping || undefined}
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
        const take = ownerHearts && event.altKey;
        // Signed out, it asks for the sign-in choices in the page's
        // header, which an opened card would cover; nothing is liked yet.
        if (!viewerId) {
          afterClosing(() => void toggleLike(entry.id, take));
          return;
        }
        if (!entry.likedByViewer && !take) {
          setPopping(true);
          window.setTimeout(() => setPopping(false), 520);
        }
        void toggleLike(entry.id, take);
      }}
    >
      <HeartIcon filled={entry.likedByViewer === true} />
      {entry.likes ? entry.likes : null}
    </button>
  );
  const talk = (
    <button
      type="button"
      className="gallery-tile-talk"
      data-testid={`gallery-talk-${entry.id}`}
      data-issue={feedback.issues > 0 || undefined}
      data-empty={!said || undefined}
      aria-pressed={enlarged ? feedbackShown : undefined}
      title={
        said
          ? [
              feedback.issues
                ? `${feedback.issues} open issue${feedback.issues === 1 ? "" : "s"}`
                : "",
              feedback.comments
                ? `${feedback.comments} comment${feedback.comments === 1 ? "" : "s"}`
                : "",
            ]
              .filter(Boolean)
              .join(" · ")
          : "Feedback"
      }
      aria-label={`Feedback on ${entry.name}`}
      onClick={openFeedback}
    >
      <TalkIcon />
      {said ? said : null}
    </button>
  );
  // On the wall, what was said is a pin on the drawing; an opened card
  // keeps it in the byline, beside the like.
  const pin = !enlarged ? (
    <span className="gallery-tile-talk-pin">{talk}</span>
  ) : null;
  const body = (
    <>
      {verified ? <GalleryVerifiedBadge /> : null}
      {pinned ? (
        <span
          className="gallery-tile-pin"
          role="img"
          aria-label="Pinned"
          title="Pinned"
        />
      ) : null}
      {referenceShown ? (
        <span className="gallery-tile-preview">
          <img
            src={`/api/gallery/${encodeURIComponent(entry.id)}/reference`}
            alt={`The figure ${entry.name} was drawn from`}
            data-testid={`gallery-reading-reference-${entry.id}`}
          />
        </span>
      ) : (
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
        >
          {pin}
        </TilePreview>
      )}
      <span className="gallery-tile-copy">
        <span className="gallery-tile-name">
          {title}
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
          {entry.hasReference && enlarged ? (
            <button
              type="button"
              className="gallery-tile-mark gallery-tile-reference"
              data-testid={`gallery-has-reference-${entry.id}`}
              aria-pressed={referenceShown}
              title={
                referenceShown
                  ? "Show the drawing again"
                  : "Show the figure it was drawn from"
              }
              onClick={() => setReferenceShown((shown) => !shown)}
            >
              Reference
            </button>
          ) : entry.hasReference ? (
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
          {(enlarged ? openedMeasurement?.simVerified : entry.simVerified) ? (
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
        </span>
        <span className="gallery-tile-meta">
          {entry.author ? (
            <>
              {separateCredit ? (
                <AuthorLink person={credit} compact={!enlarged} />
              ) : null}
              <button
                type="button"
                aria-label={
                  separateCredit ? "Show circuits by " + filterName : undefined
                }
                className={
                  separateCredit ? "credit-filter" : "gallery-tile-author"
                }
                data-testid={`gallery-author-${entry.id}`}
                title={`Show circuits by ${filterName}`}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  afterClosing(() =>
                    selectAuthor(filterName, entry.ownerUserId ?? null),
                  );
                }}
              >
                {separateCredit ? (
                  <svg
                    width="11"
                    height="11"
                    viewBox="0 0 12 12"
                    fill="none"
                    stroke="currentColor"
                    aria-hidden="true"
                  >
                    <path d="M1 2h10L7 6v4L5 11V6Z" />
                  </svg>
                ) : (
                  byline
                )}
              </button>
              {entry.fixedBy?.length ? (
                <span
                  className="gallery-tile-fixer"
                  data-testid={`gallery-fixer-${entry.id}`}
                  title={`Fixed by ${entry.fixedBy.join(", ")}`}
                >
                  <Fixers
                    compact={!enlarged}
                    people={
                      credit?.fixers ??
                      entry.fixedBy.map((author) => ({ author }))
                    }
                  />
                </span>
              ) : null}
              {" · "}
            </>
          ) : null}
          {dateLabel(entry.createdAt)}
          {" · "}
          {like}
          {entry.reuseCount ? (
            <button
              className="credit-reuse"
              type="button"
              aria-label={
                entry.reuseCount +
                " public reuse" +
                (entry.reuseCount === 1 ? "" : "s") +
                " of " +
                entry.name
              }
              onClick={openTree}
            >
              <BranchIcon />
              {entry.reuseCount}
            </button>
          ) : null}
          <Opens count={credit?.opens} />
          {enlarged ? talk : null}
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
                  const parent = `/g/${encodeURIComponent(entry.parentEntry!.id)}`;
                  afterClosing(() => window.location.assign(parent));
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
                          const child = `/g/${encodeURIComponent(sub.id)}`;
                          afterClosing(() => window.location.assign(child));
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
        {openedMeasurement ? (
          <GalleryMeasurement data={openedMeasurement} />
        ) : null}
        {enlarged && entry.card?.feature && (
          <span className="gallery-tile-facts">{entry.card.feature}</span>
        )}
        {!enlarged && entry.card && (
          <span className="gallery-tile-facts">
            {entry.card.metrics.length > 0 && (
              <span className="gallery-tile-metrics">
                {entry.card.metrics.map((metric, index) => {
                  const reading = entry.cardReadings?.[index];
                  return (
                    <span
                      key={index}
                      className="gallery-tile-metric"
                      title={[metric, ...(reading?.conditions ?? [])].join(
                        " · ",
                      )}
                    >
                      <span className="gallery-tile-metric-label">
                        {reading?.label ?? metric}
                      </span>
                      {reading && (
                        <>
                          {" "}
                          <span className="gallery-tile-metric-value">
                            {/* A design target reads as its author set it. */}
                            {entry.card?.source === "measured"
                              ? galleryCardReadingValue(reading.value)
                              : reading.value}
                          </span>
                        </>
                      )}
                    </span>
                  );
                })}
                <small className="gallery-tile-source">
                  {sourceLabels[entry.card.source]}
                </small>
              </span>
            )}
            {entry.card.conditions.length > 0 &&
              (entry.card.source === "author" || entry.cardReadings) && (
                <span>{entry.card.conditions.join(" · ")}</span>
              )}
            {entry.cardReadings?.map((reading, index) =>
              reading.conditions?.length ? (
                <span key={index}>
                  {reading.label} ({reading.conditions.join(" · ")})
                </span>
              ) : null,
            )}
            {entry.card.feature && <span>{entry.card.feature}</span>}
          </span>
        )}
        {enlarged && entry.description ? (
          <span className="gallery-reading-description">
            {entry.description}
          </span>
        ) : null}
        {circuitTags.length > 0 ? (
          <span
            className={enlarged ? "gallery-reading-tags" : "gallery-tile-tags"}
            ref={enlarged ? undefined : tagRow}
          >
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
                  afterClosing(() => {
                    if (!selectedTags.includes(tag)) toggleTag(tag);
                  });
                }}
              >
                {galleryTagLabel(tag)}
              </button>
            ))}
          </span>
        ) : null}
        {enlarged ? (
          <span className="gallery-reading-actions">
            {!feedbackShown && !said ? (
              <AddFeedback onClick={() => setFeedbackShown(true)} />
            ) : null}
            <CiteLink entry={entry} />
            <GalleryDownload entry={entry} />
            <a
              className="gallery-reading-open"
              href={`/g/${entry.id}`}
              data-testid={`gallery-reading-open-${entry.id}`}
              onClick={(event) => {
                if (!plainClick(event)) return;
                // Its history entry goes first, so Back from the editor
                // returns to the wall.
                event.preventDefault();
                const editor = event.currentTarget.href;
                afterClosing(() => window.location.assign(editor));
              }}
            >
              Open in editor
            </a>
            <a
              className="gallery-reading-open gallery-reading-branch"
              href={"/editor?branchTests=" + encodeURIComponent(entry.id)}
              title="Open an independent copy. Sign in before branching for confirmed source credit."
            >
              {entry.publicSimulation
                ? "Branch with Testbenches"
                : "Branch a copy"}
            </a>
          </span>
        ) : null}
      </span>
    </>
  );
  return (
    <div
      className={
        entry.id === linkedId && !enlarged
          ? "gallery-tile-wrap is-linked"
          : enlarged && feedbackShown
            ? "gallery-tile-wrap has-feedback"
            : "gallery-tile-wrap"
      }
      onClick={
        enlarged
          ? (event) => {
              if (
                !plainClick(event) ||
                event.defaultPrevented ||
                !(event.target instanceof Element)
              )
                return;
              const link = event.target.closest<HTMLAnchorElement>(
                "a.credit-author, a.tree-revision",
              );
              if (!link) return;
              event.preventDefault();
              afterClosing(() => window.location.assign(link.href));
            }
          : undefined
      }
      data-reading={open ? true : undefined}
      aria-busy={!!pendingPresentation || undefined}
    >
      {enlarged ? (
        <article
          className="gallery-tile is-reading"
          data-highlighted={highlighted || undefined}
        >
          {body}
          {!dataset && (
            <CircuitTree
              id={entry.id}
              follow={props.follow}
              back={props.back}
              focus={!!props.treeAtOpen}
            />
          )}
        </article>
      ) : (
        <a
          ref={card}
          className="gallery-tile"
          data-highlighted={highlighted || undefined}
          aria-description={highlighted ? "Highlighted circuit" : undefined}
          href={`/g/${entry.id}`}
          data-testid={`gallery-tile-${entry.id}`}
          onClick={openReading}
          onPointerEnter={(event) => {
            // A phone's tap opens the circuit's page instead.
            if (event.pointerType !== "touch") preloadReadingCard();
          }}
          onFocus={preloadReadingCard}
        >
          {body}
        </a>
      )}
      {enlarged && feedbackShown ? (
        <Suspense fallback={<aside className="gallery-card-feedback" />}>
          <GalleryCardFeedback
            entry={entry}
            viewerId={viewerId}
            own={own}
            startWriting={!!props.feedbackAtOpen}
            onSignIn={() => afterClosing(requestSignIn)}
          />
        </Suspense>
      ) : null}
      {/* Every signed-in reader's menu opens with Copy address; the author
          and the Owner also manage the circuit there (a dataset's: never). */}
      {(viewerId || isOwner) &&
      setRejecting &&
      setReviewing &&
      setPresentation &&
      withdrawEntry ? (
        <Suspense fallback={null}>
          {isOwner && !dataset ? (
            <GalleryOwnerRejectButton
              entry={entry}
              busy={ownerBusy === entry.id}
              onReject={() => afterClosing(() => setRejecting(entry))}
            />
          ) : null}
          <GalleryTileMenu
            entry={entry}
            busy={ownerBusy === entry.id}
            presentation={{ pinned, highlighted, verified }}
            administrator={isOwner && !dataset}
            onPresentation={
              isOwner ? (change) => setPresentation(entry, change) : undefined
            }
            manage={
              !dataset &&
              (isOwner || (!!viewerId && viewerId === entry.ownerUserId))
            }
            onReview={() => afterClosing(() => setReviewing(entry))}
            onWithdraw={() => afterClosing(() => void withdrawEntry(entry))}
          />
        </Suspense>
      ) : null}
      {open ? (
        <Suspense fallback={null}>
          <GalleryReadingCard
            entryId={entry.id}
            name={selected.name}
            from={card}
            onClosed={() => {
              // Shown again at once, the wall card takes the focus back.
              navigation.current++;
              flushSync(() => {
                setOpen(false);
                setTrail([]);
                setFailed(false);
              });
              card.current?.focus({ preventScroll: true });
            }}
          >
            {(close) => (
              <>
                {failed ? (
                  <p role="alert">This circuit is unavailable.</p>
                ) : null}
                <GalleryWallTile
                  key={selected.id}
                  {...props}
                  entry={selected}
                  treeAtOpen={open === "tree" || trail.length > 0}
                  follow={(id) => void travel(id)}
                  back={
                    previous
                      ? {
                          name: previous.name,
                          go: () => void travel(previous.id, true),
                        }
                      : undefined
                  }
                  closeReading={close}
                  feedbackAtOpen={open === "feedback" && !trail.length}
                />
              </>
            )}
          </GalleryReadingCard>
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
