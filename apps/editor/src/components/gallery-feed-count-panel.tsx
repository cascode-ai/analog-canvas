/**
 * The wall's size: the count panel with its contributor leaderboard, and how
 * far a search has read through the wall.
 */
import { lazyChunk } from "./chunk-load-fallback";
import { useProfileEpoch, creditBatches } from "./portfolio-visibility";
import { Suspense, useEffect, useRef, useState } from "react";

import { useDismissDetails } from "./dismiss-details";

import { galleryCountLabel, type GalleryAuthorOption } from "../gallery-client";
import {
  compareContributorNames,
  CONTRIBUTOR_ORDER_KEY,
  orderContributors,
  type ContributorOrder,
} from "../gallery-contributor-order";

const ContributorDirectory = lazyChunk(
  "dialog",
  () => import("./contributor-directory"),
);

/** A reference dataset as the contributor list names it (#1574). */
export interface GalleryDatasetRow {
  key: string;
  name: string;
  count: number;
}

type BoardRow =
  | { kind: "author"; option: GalleryAuthorOption }
  | { kind: "dataset"; dataset: GalleryDatasetRow };

const rowCount = (row: BoardRow) =>
  row.kind === "author" ? row.option.count : row.dataset.count;
const rowName = (row: BoardRow) =>
  row.kind === "author" ? row.option.author : row.dataset.name;

/**
 * The list's rows: the wall's authors and the reference datasets, in one
 * order. By circuits, a stable sort keeps the server's order among authors.
 */
export function contributorBoardRows(
  authors: readonly GalleryAuthorOption[],
  datasets: readonly GalleryDatasetRow[],
  order: ContributorOrder,
): BoardRow[] {
  const rows: BoardRow[] = [
    ...orderContributors(authors, order).map((option): BoardRow => ({
      kind: "author",
      option,
    })),
    ...datasets.map((dataset): BoardRow => ({ kind: "dataset", dataset })),
  ];
  if (datasets.length === 0) return rows;
  return order === "name"
    ? rows.sort(
        (left, right) =>
          compareContributorNames(rowName(left), rowName(right)) ||
          rowCount(right) - rowCount(left),
      )
    : rows.sort((left, right) => rowCount(right) - rowCount(left));
}

function plural(count: number, one: string, many: string): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

/**
 * One search string against one circuit. The query arrives normalized
 * (trimmed, lowercased); fields answer case-insensitively. A tag counts as
 * content, so a query matching a tag matches the circuits that carry it.
 */
/**
 * The wall's size, said only when the server has said it: a pre-totals API
 * or a still-loading feed renders nothing rather than a guess. "Filtered"
 * names the server-side narrowing; "match" belongs to the text query, whose
 * clause counts VISIBLE tiles (true at every instant by construction) and
 * says "so far" until the feed is exhausted.
 */
function contributionLabel(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "circuit" : "circuits"}`;
}

function GalleryContributorRow({
  option,
  username,
  rank,
  partial,
  onSelectAuthor,
}: {
  option: GalleryAuthorOption;
  username: string | undefined;
  rank: number;
  partial: boolean;
  onSelectAuthor: (option: GalleryAuthorOption) => void;
}) {
  return (
    <li
      className="gallery-contributor-row"
      data-testid={`gallery-contributor-row-${rank}`}
    >
      <span className="gallery-contributor-rank">{rank}</span>
      <button
        type="button"
        className="gallery-contributor-author"
        data-testid={`gallery-contributor-author-${rank}`}
        aria-label={`View ${option.author}'s gallery`}
        title={option.author}
        onClick={() => onSelectAuthor(option)}
      >
        <span className="gallery-contributor-name">{option.author}</span>
      </button>
      {username && (
        <a
          className="contributor-profile"
          href={"/@" + username}
          aria-label={"Profile of " + option.author}
        >
          Profile
        </a>
      )}
      <span className="gallery-contributor-count">
        {contributionLabel(option.count)}
        {partial ? " so far" : ""}
      </span>
    </li>
  );
}

/**
 * A reference dataset among the contributors (#1574): ranked like any
 * author, with a mark saying what it is. It opens the dataset's own wall.
 */
function GalleryDatasetContributorRow({
  dataset,
  rank,
  current,
  onSelect,
}: {
  dataset: GalleryDatasetRow;
  rank: number;
  current: boolean;
  onSelect: (key: string) => void;
}) {
  return (
    <li
      className="gallery-contributor-row"
      data-testid={`gallery-contributor-dataset-${dataset.key}`}
      aria-current={current ? "true" : undefined}
    >
      <span className="gallery-contributor-rank">{rank}</span>
      <button
        type="button"
        className="gallery-contributor-author"
        aria-label={`View the ${dataset.name} dataset`}
        title={dataset.name}
        onClick={() => onSelect(dataset.key)}
      >
        {/* A long name gives way; the mark stays whole (#2198). */}
        <span className="gallery-contributor-name">{dataset.name}</span>
        <span className="gallery-contributor-tag">Dataset</span>
      </button>
      <span className="gallery-contributor-count">
        {contributionLabel(dataset.count)}
      </span>
    </li>
  );
}

/**
 * A search reads the wall page by page in this browser; this says how far it
 * has read, so a short list is never mistaken for the answer.
 */
export function GallerySearchProgress({
  checked,
  total,
  matches,
  settled,
}: {
  checked: number;
  total: number | null;
  matches: number;
  settled: boolean;
}) {
  const of = total ?? checked;
  const found = `${matches.toLocaleString()} ${matches === 1 ? "match" : "matches"}`;
  return (
    <div
      className="gallery-search-progress"
      role="status"
      data-testid="gallery-search-progress"
      data-settled={settled}
    >
      <span>
        {settled
          ? `Searched all ${of.toLocaleString()} circuits · ${found}`
          : `Searching… ${checked.toLocaleString()} / ${of.toLocaleString()} circuits checked · ${found} so far`}
      </span>
      {settled ? null : (
        <progress value={checked} max={Math.max(of, checked, 1)} />
      )}
    </div>
  );
}

export function GalleryCountPanel({
  total,
  busy = false,
  filtered = false,
  searched = false,
  search = null,
  authors = [],
  partial = false,
  author = null,
  onSelectAuthor = () => undefined,
  onShowAllAuthors = () => undefined,
  datasets = [],
  datasetShare = null,
  currentDataset = null,
  onSelectDataset = () => undefined,
  hideDatasets = false,
  onToggleDatasets = () => undefined,
}: {
  total: number | null;
  /** The last wall's count, held while the new one loads (#2160). */
  busy?: boolean;
  filtered?: boolean;
  searched?: boolean;
  search?: { visible: number; settled: boolean } | null;
  authors?: GalleryAuthorOption[];
  partial?: boolean;
  /** The byline the wall is narrowed to, if any. */
  author?: string | null;
  onSelectAuthor?: (option: GalleryAuthorOption) => void;
  onShowAllAuthors?: () => void;
  /** Reference datasets, listed among the contributors (#1574). */
  datasets?: readonly GalleryDatasetRow[];
  /** How many of the total come from the reference datasets (#1697). */
  datasetShare?: number | null;
  /** The dataset whose wall is open, if any. */
  currentDataset?: string | null;
  onSelectDataset?: (key: string) => void;
  /** The wall and this list leave the reference datasets out. */
  hideDatasets?: boolean;
  onToggleDatasets?: () => void;
}) {
  // The community wall holds the reference datasets' circuits too (#1697);
  // its total says how many of them came from the datasets.
  const label = galleryCountLabel(total, { filtered, search, searched });
  const breakdown =
    total !== null && datasetShare
      ? `${(total - datasetShare).toLocaleString()} community · ${datasetShare.toLocaleString()} from datasets`
      : undefined;
  const rootRef = useRef<HTMLDetailsElement | null>(null);
  useDismissDetails(rootRef);
  // By circuits or by name (#1502), remembered in this browser.
  const [order, setOrder] = useState<ContributorOrder>(() => {
    try {
      return localStorage.getItem(CONTRIBUTOR_ORDER_KEY) === "name"
        ? "name"
        : "count";
    } catch {
      return "count";
    }
  });
  const chooseOrder = (next: ContributorOrder) => {
    setOrder(next);
    try {
      localStorage.setItem(CONTRIBUTOR_ORDER_KEY, next);
    } catch {
      // The list still sorts; only the memory of it is lost.
    }
  };
  const epoch = useProfileEpoch();
  const [opened, toggle] = useState(false);
  const [directory, showDirectory] = useState(
    () =>
      typeof window !== "undefined" &&
      new URLSearchParams(location.search).has("contributors"),
  );
  const [names, link] = useState<Map<string, string>>(new Map());
  const accounts = opened
    ? authors.flatMap((a) => (a.ownerUserId ? [a.ownerUserId] : [])).join(",")
    : "";
  useEffect(() => {
    link(new Map());
    if (!accounts) return;
    const controller = new AbortController();
    const ids = accounts.split(",");
    async function resolve() {
      for (const batch of creditBatches(ids)) {
        const response = await fetch(
          "/api/gallery/contributor-profiles?ids=" + batch,
          { signal: controller.signal, cache: "no-store" },
        );
        if (!response.ok) continue;
        const { names } = (await response.json()) as {
          names?: Record<string, string>;
        };
        if (!controller.signal.aborted && names)
          link((previous) => new Map([...previous, ...Object.entries(names)]));
      }
    }
    void resolve().catch(() => {
      /* Author filters work independently. */
    });
    return () => controller.abort();
  }, [accounts, epoch]);
  if (label === null) return null;
  const listed = hideDatasets ? [] : datasets;
  const rows = contributorBoardRows(authors, listed, order);
  const heading = [
    ...(authors.length > 0 || listed.length === 0
      ? [
          plural(authors.length, "author", "authors") +
            (partial ? " so far" : ""),
        ]
      : []),
    ...(listed.length > 0
      ? [plural(listed.length, "dataset", "datasets")]
      : []),
  ].join(" · ");
  return (
    <details
      ref={rootRef}
      onToggle={(event) => toggle(event.currentTarget.open)}
      className="gallery-contributor-menu"
      data-testid="gallery-contributor-menu"
    >
      <summary
        className="gallery-count-panel"
        data-testid="gallery-count-panel"
        aria-label={`${label}. Show contributor leaderboard`}
        aria-busy={busy}
        title={breakdown}
      >
        {/* A phone shows this in place of the count (#2189). */}
        <svg
          className="gallery-count-icon"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          strokeLinecap="round"
          aria-hidden
        >
          <circle cx="6" cy="5.5" r="2.25" />
          <path d="M1.75 13.5c.5-2.4 2.2-3.75 4.25-3.75s3.75 1.35 4.25 3.75" />
          <path d="M10.5 3.5a2.1 2.1 0 0 1 0 4.1M12 9.9c1.2.5 2 1.7 2.25 3.6" />
        </svg>
        <span className="gallery-count-label">{label}</span>
      </summary>
      <div
        className="gallery-contributor-popover"
        data-testid="gallery-contributor-popover"
      >
        <div className="gallery-contributor-heading">
          <strong>Contributors</strong>
          <span>{heading}</span>
        </div>
        <div className="gallery-contributor-order">
          <span
            className="gallery-contributor-sort"
            role="group"
            aria-label="Sort contributors"
          >
            {(
              [
                ["count", "Circuits"],
                ["name", "A to Z"],
              ] as const
            ).map(([value, text]) => (
              <button
                key={value}
                type="button"
                data-testid={`gallery-contributor-order-${value}`}
                aria-pressed={order === value}
                onClick={() => chooseOrder(value)}
              >
                {text}
              </button>
            ))}
          </span>
          {datasets.length > 0 ? (
            // An on/off choice, not a third sort: a checkbox says so. It
            // takes the datasets' circuits off the wall as well as the list.
            <label
              className="gallery-contributor-datasets"
              data-testid="gallery-contributor-datasets"
              title={
                hideDatasets
                  ? "Show the reference datasets' circuits again"
                  : "Show only the community's circuits, without the reference datasets'"
              }
            >
              <input
                type="checkbox"
                checked={!hideDatasets}
                onChange={onToggleDatasets}
              />
              Datasets
            </label>
          ) : null}
        </div>
        {author ? (
          // Narrowed to one byline, the board lists only that author; the
          // way back to everyone sits where readers look for the others.
          <div className="gallery-contributor-status">
            <p>Circuits by {author}</p>
            <button
              type="button"
              data-testid="gallery-contributor-all"
              onClick={() => {
                rootRef.current?.removeAttribute("open");
                onShowAllAuthors();
              }}
            >
              All authors
            </button>
          </div>
        ) : null}
        {rows.length === 0 ? (
          <p className="gallery-contributor-status">
            {partial
              ? "No matching contributors in circuits loaded so far."
              : "No contributors match the current filters."}
          </p>
        ) : (
          <ol className="gallery-contributor-list">
            {rows.map((row, index) =>
              row.kind === "dataset" ? (
                <GalleryDatasetContributorRow
                  key={`dataset:${row.dataset.key}`}
                  dataset={row.dataset}
                  rank={index + 1}
                  current={row.dataset.key === currentDataset}
                  onSelect={(key) => {
                    rootRef.current?.removeAttribute("open");
                    onSelectDataset(key);
                  }}
                />
              ) : (
                <GalleryContributorRow
                  key={`${row.option.ownerUserId ?? "legacy"}:${row.option.author}`}
                  option={row.option}
                  username={names.get(row.option.ownerUserId ?? "")}
                  rank={index + 1}
                  partial={partial}
                  onSelectAuthor={(option) => {
                    rootRef.current?.removeAttribute("open");
                    onSelectAuthor(option);
                  }}
                />
              ),
            )}
          </ol>
        )}
        <button
          type="button"
          className="directory-open"
          onClick={() => {
            rootRef.current?.removeAttribute("open");
            showDirectory(true);
          }}
        >
          View all contributors
        </button>
        {directory && (
          <Suspense fallback={null}>
            <ContributorDirectory
              dismiss={() => {
                showDirectory(false);
                rootRef.current?.querySelector("summary")?.focus();
              }}
            />
          </Suspense>
        )}
      </div>
    </details>
  );
}
