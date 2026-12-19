import { useState, useEffect, useRef } from "react";
import "./gallery-credit.css";
import { PublicAuthor } from "./public-author";
import { useProfileEpoch, creditBatches } from "./portfolio-visibility";

type Author = { author: string; username?: string };
type Credit = Author & { id: string; fixers: Author[]; opens?: number | null };

export const opensExplanation =
  "Project reads include repeats and some automated traffic. Owner reads, bulk downloads and card impressions are excluded.";

export function Opens({ count }: { count: number | null | undefined }) {
  const note = useRef<HTMLSpanElement>(null);
  if (count === undefined) return null;
  const label =
    (count === null
      ? "No recorded Project opens"
      : count.toLocaleString() + " Project opens") + " · Last 30 days (UTC)";
  return (
    <>
      <button
        type="button"
        className="credit-reuse credit-opens"
        aria-label={label + ". " + opensExplanation}
        title={label + ". " + opensExplanation}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          note.current?.togglePopover();
        }}
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 16 16"
          stroke="currentColor"
          strokeWidth="1.4"
          fill="none"
          aria-hidden="true"
        >
          <path d="M1 8Q8-2 15 8Q8 18 1 8Z" />
          <circle cx="8" cy="8" r="2.3" />
        </svg>
        {count?.toLocaleString() ?? "—"}
      </button>
      <span
        ref={note}
        className="opens-note"
        popover="auto"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <strong>{label}</strong>
        {opensExplanation}
      </span>
    </>
  );
}
const pending = new Map<string, Set<(credit: Credit) => void>>();
async function flush() {
  const batch = new Map(pending);
  pending.clear();
  const ids = [...batch.keys()];
  for (const batchIds of creditBatches(ids)) {
    try {
      const response = await fetch("/api/gallery/bylines?ids=" + batchIds);
      if (!response.ok) continue;
      const { cards } = (await response.json()) as { cards: Credit[] };
      for (const card of cards)
        batch.get(card.id)?.forEach((receive) => receive(card));
    } catch {
      // The plain byline remains available during an identity outage.
    }
  }
}

// Batch tiles mounted together, without delaying the first wall paint.
export function useByline(id: string) {
  const epoch = useProfileEpoch();
  const [credit, set] = useState<Credit>();
  useEffect(() => {
    set(undefined);
    if (!pending.size) queueMicrotask(() => void flush());
    const listeners = pending.get(id) ?? new Set();
    pending.set(id, listeners);
    const receive = (next: Credit) => set(next);
    listeners.add(receive);
    return () => {
      listeners.delete(receive);
    };
  }, [id, epoch]);
  return credit?.id === id ? credit : undefined;
}

export function AuthorLink({
  person,
  compact = false,
}: {
  person: Author;
  compact?: boolean;
}) {
  const { author, username } = person;
  if (!username) return <>{author}</>;
  return <PublicAuthor author={author} username={username} compact={compact} />;
}
export function Fixers({
  people,
  compact = false,
}: {
  people: Author[];
  compact?: boolean;
}) {
  return (
    <>
      {(compact ? people.slice(0, 1) : people).map((person, index) => (
        <span key={index}>
          {index ? ", " : " · fixed by "}
          <AuthorLink person={person} compact={compact} />
        </span>
      ))}
      {compact && people.length > 1 ? " +" + (people.length - 1) : null}
    </>
  );
}

export function BranchIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      width="15"
      height="15"
      stroke="currentColor"
      strokeWidth="1.5"
      fill="none"
    >
      <circle cx="4" cy="3" r="2" />
      <circle cx="4" cy="13" r="2" />
      <circle cx="12" cy="4" r="2" />
      <path d="M4 5v6m0 0c0-4 8-1 8-5" />
    </svg>
  );
}

type Work = Author & {
  fixers?: Author[];
  id: string;
  name: string;
  revisionId?: string;
};
type Edge = Work & {
  kinds: string[];
  revisions: { id: string; kind: string; author: string }[];
};
type Tree = {
  current: Work;
  upstream: Edge[];
  downstream: Edge[];
  unavailable: boolean;
};
function Revision({
  id,
  entry,
  author,
}: {
  id: string;
  entry: string;
  author: string;
}) {
  return (
    <a
      className="tree-revision"
      href={"/g/" + entry + "/r/" + id}
      title={author + " · " + id}
    >
      rev {id.slice(0, 8)}
    </a>
  );
}
export function CircuitTree({
  id,
  follow,
  back,
  focus,
}: {
  id: string;
  follow?: ((id: string) => void) | undefined;
  back?: { name: string; go: () => void } | undefined;
  focus: boolean;
}) {
  const epoch = useProfileEpoch();
  const [tree, set] = useState<Tree | null>();
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    set(undefined);
    const controller = new AbortController();
    void fetch("/api/gallery/" + encodeURIComponent(id) + "/tree", {
      signal: controller.signal,
    })
      .then(async (response) => {
        const result = response.ok ? ((await response.json()) as Tree) : null;
        if (!controller.signal.aborted)
          set(result?.current?.id === id ? result : null);
      })
      .catch(() => {
        if (!controller.signal.aborted) set(null);
      });
    return () => controller.abort();
  }, [id, epoch]);
  useEffect(() => {
    if (!tree || !focus) return;
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView({ block: "nearest" });
  }, [focus, tree]);
  if (tree === null && (back || focus))
    return (
      <section className="circuit-tree" aria-label="Circuit tree">
        {back && (
          <button type="button" onClick={back.go}>
            Back to {back.name}
          </button>
        )}
        <p role="status">Circuit tree unavailable.</p>
      </section>
    );
  if (!tree || tree.current.id !== id) return null;
  const { current, upstream, downstream, unavailable } = tree;
  if (!upstream.length && !downstream.length && !unavailable && !back)
    return null;
  function group(name: string, items: Edge[], isDownstream = false) {
    if (!items.length) return null;
    return (
      <div className="tree-group">
        <h4>{name}</h4>
        {items.map((item) => (
          <div className="tree-row" key={item.id}>
            <a
              className="tree-next"
              href={"/g/" + item.id + "#tree"}
              onClick={(event) => {
                if (
                  follow &&
                  !event.ctrlKey &&
                  !event.metaKey &&
                  !event.shiftKey
                ) {
                  event.preventDefault();
                  follow(item.id);
                }
              }}
            >
              {item.name}
            </a>{" "}
            <AuthorLink person={item} />
            <Fixers people={item.fixers ?? []} />
            <div>
              {Array.from(
                new Map(item.revisions.map((r) => [r.id, r])).values(),
              ).map((r) => (
                <span key={r.id}>
                  {item.revisions
                    .filter((rev) => rev.id === r.id)
                    .map(({ kind }) => (
                      <span key={kind} className="tree-badge">
                        {kind === "branch" ? "Branch" : "Used as a Cell"}
                      </span>
                    ))}
                  <Revision
                    entry={isDownstream ? current.id : item.id}
                    id={r.id}
                    author={r.author}
                  />
                  {!isDownstream && item.author !== r.author
                    ? " · " + r.author
                    : null}
                </span>
              ))}
            </div>
          </div>
        ))}
      </div>
    );
  }
  return (
    <section
      className="circuit-tree"
      aria-label="Circuit tree"
      tabIndex={-1}
      ref={panel}
      id="tree"
    >
      <header>
        <BranchIcon />
        Circuit tree
        {back ? (
          <button type="button" onClick={back.go}>
            Back to {back.name}
          </button>
        ) : null}
      </header>
      {group("Sources", upstream)}
      {unavailable ? <p>Source unavailable</p> : null}
      <div className="tree-current">
        <strong>{current.name}</strong> <AuthorLink person={current} />
        <Fixers people={current.fixers ?? []} />{" "}
        {current.revisionId ? (
          <Revision
            id={current.revisionId}
            entry={current.id}
            author={current.author}
          />
        ) : null}
      </div>
      {group("Direct reuses", downstream, true)}
    </section>
  );
}
