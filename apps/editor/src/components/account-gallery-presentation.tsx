import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type {
  GalleryPresentationChange,
  GalleryPresentationEntry,
  GalleryPresentationList,
} from "../../../../worker/gallery-presentation";
import {
  galleryPreviewUrl,
  loadGalleryFeed,
  subscribeGalleryRefresh,
  type GalleryChange,
} from "../gallery-client";
import {
  comparePresentationOrder,
  GALLERY_PINNED_LIMIT,
} from "../gallery-presentation-order";
import {
  loadGalleryPresentation,
  updateGalleryPresentation,
} from "../gallery-presentation-request";
import { gallerySearchQuery } from "../gallery-search";
import { isRequestFailure, type RequestFailure } from "../request-failure";
import { TilePreview } from "./tile-preview";
import {
  useGalleryPresentationFlags,
  type PendingGalleryFlags,
} from "./use-gallery-presentation-flags";
import "./account-gallery-presentation.css";

function PresentationRow({
  entry,
  homePosition,
  presentation,
  pending,
  disabled,
  savingReadings,
  onChange,
}: {
  entry: GalleryPresentationEntry;
  homePosition: number;
  presentation:
    | Pick<
        GalleryPresentationEntry,
        "pinnedAt" | "highlighted" | "verified" | "hiddenReadings"
      >
    | undefined;
  pending?: PendingGalleryFlags | undefined;
  disabled: boolean;
  savingReadings: boolean;
  onChange: (change: GalleryPresentationChange) => void;
}) {
  const fields = [
    ["pinned", "Pin", pending?.pinned ?? !!presentation?.pinnedAt],
    [
      "highlighted",
      "Highlight",
      pending?.highlighted ?? !!presentation?.highlighted,
    ],
    ["verified", "Verify", pending?.verified ?? !!presentation?.verified],
  ] as const;
  const hidden = presentation?.hiddenReadings;
  return (
    <li className="account-page-row account-gallery-row">
      <span className="account-gallery-thumbnail">
        <TilePreview
          key={entry.previewRevision}
          src={galleryPreviewUrl(entry.id, entry.previewRevision)}
          alt={`Preview of ${entry.name}`}
        />
      </span>
      <div className="account-gallery-entry">
        <span className="account-page-value" title={entry.name}>
          {entry.name}
        </span>
        <span className="account-page-label">{entry.author}</span>
        {homePosition > 0 ? (
          <span className="account-gallery-home">Homepage #{homePosition}</span>
        ) : null}
        {hidden ? (
          <span className="account-gallery-hidden">
            {hidden === "all"
              ? "Every reading hidden"
              : `Hidden: ${hidden.join(", ")}`}{" "}
            <button
              type="button"
              disabled={disabled || savingReadings}
              aria-label={`Show the readings of ${entry.name}`}
              onClick={() =>
                onChange({ field: "hiddenReadings", readings: [] })
              }
            >
              Show
            </button>
          </span>
        ) : null}
      </div>
      <div className="account-gallery-switches">
        {fields.map(([field, label, enabled]) => (
          <button
            key={field}
            type="button"
            className="account-gallery-switch"
            role="switch"
            aria-label={`${label} ${entry.name}`}
            aria-checked={enabled}
            disabled={disabled}
            onClick={() => onChange({ field, enabled: !enabled })}
          >
            <span className="account-gallery-switch-track" aria-hidden="true" />
            {label}
          </button>
        ))}
      </div>
    </li>
  );
}

interface PresentationSearch {
  request: { query: string; cursor: string | null };
  entries: GalleryPresentationEntry[];
  nextCursor: string | null;
  loading: boolean;
  error: string | null;
}

/** Search the same public circuits and pages that the wall can read. */
function usePresentationSearch(refreshPresentation: () => void) {
  const [search, setSearch] = useState<PresentationSearch | null>(null);
  const request = search?.request;
  useEffect(() => {
    if (!request) return;
    const { query, cursor } = request;
    const read = new AbortController();
    void loadGalleryFeed(
      (input, init) => fetch(input, { ...init, signal: read.signal }),
      { q: query, cursor, limit: 30 },
    ).then((result) => {
      if (read.signal.aborted) return;
      // The administrator may have searched after another site changed a flag.
      if (!isRequestFailure(result)) refreshPresentation();
      setSearch((current) => {
        if (current?.request !== request) return current;
        if (isRequestFailure(result))
          return { ...current, loading: false, error: result.message };
        const entries = new Map(
          (cursor ? current.entries : []).map((entry) => [entry.id, entry]),
        );
        for (const entry of result.entries) entries.set(entry.id, entry);
        return {
          ...current,
          entries: [...entries.values()],
          nextCursor: result.nextCursor,
          loading: false,
        };
      });
    });
    return () => read.abort();
  }, [request, refreshPresentation]);

  function start(text: string) {
    const query = gallerySearchQuery(text);
    setSearch(
      query
        ? {
            request: { query, cursor: null },
            entries: [],
            nextCursor: null,
            loading: true,
            error: null,
          }
        : null,
    );
  }

  function next() {
    if (!search) return;
    setSearch({
      ...search,
      request: {
        query: search.request.query,
        cursor: search.error ? search.request.cursor : search.nextCursor,
      },
      loading: true,
      error: null,
    });
  }

  const reloadSearch = useCallback(() => {
    setSearch(
      (current) =>
        current && {
          ...current,
          request: { query: current.request.query, cursor: null },
          nextCursor: null,
          loading: true,
          error: null,
        },
    );
  }, []);

  return { search, start, next, reloadSearch };
}

function withConfirmedFlag(
  list: GalleryPresentationList,
  entry: GalleryPresentationEntry,
  change: GalleryChange,
): GalleryPresentationList {
  const current = list.entries.find(({ id }) => id === entry.id);
  const { id, name, author, previewRevision } = entry;
  const next: GalleryPresentationEntry = {
    id,
    name,
    author,
    ...(previewRevision ? { previewRevision } : {}),
    ...current,
  };
  if (change.pinnedAt) next.pinnedAt = change.pinnedAt;
  if (change.pinnedAt === null) delete next.pinnedAt;
  if (change.highlighted === true) next.highlighted = true;
  if (change.highlighted === false) delete next.highlighted;
  if (change.verified === true) next.verified = true;
  if (change.verified === false) delete next.verified;
  const entries = list.entries.filter((entry) => entry.id !== id);
  if (next.pinnedAt || next.highlighted || next.verified || next.hiddenReadings)
    entries.push(next);
  entries.sort(comparePresentationOrder);
  return {
    entries,
    homePinnedIds: entries
      .filter(({ pinnedAt }) => pinnedAt)
      .slice(0, GALLERY_PINNED_LIMIT)
      .map(({ id }) => id),
  };
}

export function AccountGalleryPresentation() {
  const [text, setText] = useState("");
  const [revision, requestRead] = useReducer((value: number) => value + 1, 0);
  const pendingRead = useRef<AbortController | null>(null);
  const refresh = useCallback(() => {
    pendingRead.current?.abort();
    requestRead();
  }, []);
  const { search, start, next, reloadSearch } = usePresentationSearch(refresh);
  const [snapshot, setSnapshot] = useState<{
    revision: number;
    result: GalleryPresentationList | RequestFailure;
  } | null>(null);
  const [savingReadings, setSavingReadings] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  useEffect(() => {
    const read = new AbortController();
    pendingRead.current = read;
    void loadGalleryPresentation(read.signal).then((result) => {
      if (read.signal.aborted) return;
      pendingRead.current = null;
      setSnapshot({ revision, result });
    });
    return () => read.abort();
  }, [revision]);
  useEffect(
    () =>
      subscribeGalleryRefresh((change) => {
        refresh();
        if (
          change?.pinned === undefined &&
          change?.pinnedAt === undefined &&
          change?.highlighted === undefined &&
          change?.verified === undefined &&
          !change?.rereadPresentation &&
          change?.readings === undefined
        )
          reloadSearch();
      }),
    [refresh, reloadSearch],
  );

  const list = snapshot?.result;
  const loadError = isRequestFailure(list) ? list.message : null;
  const managed = list && !isRequestFailure(list) ? list : null;
  const states = new Map(managed?.entries.map((entry) => [entry.id, entry]));
  const reading = snapshot?.revision !== revision;
  const [saveStatus, setSaveStatus] = useState<string | null>(null);
  const { pending, setFlag } = useGalleryPresentationFlags({
    progress: setSaveStatus,
    confirm(entry, result) {
      if (result.rereadPresentation || result.pinned !== undefined) {
        refresh();
        return;
      }
      if (pendingRead.current) refresh();
      setSnapshot((current) =>
        current && !isRequestFailure(current.result)
          ? {
              ...current,
              result: withConfirmedFlag(current.result, entry, result),
            }
          : current,
      );
    },
    fail(result) {
      setSaveError(result.message);
      setSaveStatus(null);
      if (result.recheck) refresh();
    },
  });
  const entries = search?.entries ?? [
    ...(managed?.entries ?? []),
    ...[...pending.values()]
      .map(({ entry }) => entry)
      .filter(({ id }) => !states.has(id)),
  ];

  async function change(
    entry: GalleryPresentationEntry,
    input: GalleryPresentationChange,
  ) {
    setSaveError(null);
    setSaveStatus(null);
    if (input.field !== "hiddenReadings") return setFlag(entry, input);
    setSavingReadings(true);
    const result = await updateGalleryPresentation(entry, input, undefined, {
      report: setSaveStatus,
    });
    if (isRequestFailure(result)) {
      setSaveStatus(null);
      setSaveError(result.message);
      if (result.recheck) refresh();
    } else if (!result.propagationPending) refresh();
    setSavingReadings(false);
  }

  return (
    <section
      className="account-page-section"
      aria-labelledby="account-gallery-presentation"
    >
      <h3 id="account-gallery-presentation">Gallery presentation</h3>
      <form
        className="account-gallery-search"
        onSubmit={(event) => {
          event.preventDefault();
          start(text);
        }}
      >
        <input
          type="search"
          aria-label="Search public circuits"
          placeholder="Search public circuits"
          value={text}
          maxLength={200}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setText(value);
            if (!value) start("");
          }}
        />
        <button type="submit">Search</button>
        {search ? (
          <button
            type="button"
            onClick={() => {
              setText("");
              start("");
            }}
          >
            Clear search
          </button>
        ) : null}
      </form>
      {saveError ? (
        <p className="account-page-note account-gallery-error" role="alert">
          {saveError}
        </p>
      ) : null}
      {pending.size || savingReadings || saveStatus ? (
        <p className="account-page-note" role="status">
          {saveStatus ?? "Saving…"}
        </p>
      ) : null}
      {reading && !managed ? (
        <p className="account-page-note" role="status">
          Loading Gallery presentation…
        </p>
      ) : loadError ? (
        <div className="account-page-row">
          <p className="account-page-note account-gallery-error" role="alert">
            {loadError}
          </p>
          <button type="button" onClick={refresh}>
            Retry
          </button>
        </div>
      ) : null}
      {entries.length ? (
        <ul
          className="account-gallery-list"
          aria-label={search ? "Search results" : "Managed circuits"}
        >
          {entries.map((entry) => {
            const current = states.get(entry.id);
            const displayEntry = current ?? entry;
            const homePosition = managed
              ? managed.homePinnedIds.indexOf(entry.id) + 1
              : 0;
            return (
              <PresentationRow
                key={entry.id}
                entry={displayEntry}
                homePosition={homePosition}
                presentation={managed ? current : entry}
                pending={pending.get(entry.id)?.flags}
                disabled={
                  (reading && !pending.has(entry.id)) ||
                  !!search?.loading ||
                  !managed
                }
                savingReadings={savingReadings}
                onChange={(input) => void change(displayEntry, input)}
              />
            );
          })}
        </ul>
      ) : search?.loading ? (
        <p className="account-page-note" role="status">
          Searching public circuits…
        </p>
      ) : search && !search.error ? (
        <p className="account-page-note" role="status">
          No public circuits match this search.
        </p>
      ) : !search && managed ? (
        <p className="account-page-note">
          No pinned or highlighted circuits, and no hidden readings.
        </p>
      ) : null}
      {search?.error ? (
        <div className="account-page-row">
          <p className="account-page-note account-gallery-error" role="alert">
            {search.error}
          </p>
          <button type="button" onClick={next}>
            Retry search
          </button>
        </div>
      ) : search?.nextCursor ? (
        <button
          className="account-gallery-more"
          type="button"
          disabled={search.loading}
          onClick={next}
        >
          {search.loading ? "Loading more…" : "Load more results"}
        </button>
      ) : null}
    </section>
  );
}
