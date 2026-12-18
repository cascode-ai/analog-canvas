import { useState, useEffect, useRef } from "react";
import "./gallery-credit.css";

type Author = { author: string; username?: string };
type Credit = Author & { id: string; fixers: Author[] };
const pending = new Map<string, Set<(credit: Credit) => void>>();
async function flush() {
  const batch = new Map(pending);
  pending.clear();
  const ids = [...batch.keys()];
  for (let index = 0; index < ids.length; index += 60) {
    try {
      const response = await fetch(
        "/api/gallery/bylines?ids=" +
          ids
            .slice(index, index + 60)
            .map(encodeURIComponent)
            .join(","),
      );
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
  const [credit, set] = useState<Credit>();
  useEffect(() => {
    if (!pending.size) queueMicrotask(() => void flush());
    const listeners = pending.get(id) ?? new Set();
    pending.set(id, listeners);
    listeners.add(set);
    return () => {
      listeners.delete(set);
    };
  }, [id]);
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
  const title = "@" + username;
  // A compact tile already is a link to the editor.
  return compact ? (
    <button
      type="button"
      role="link"
      className="credit-author"
      title={title}
      aria-label={author + " " + title}
      onClick={(event) => {
        event.stopPropagation();
        event.preventDefault();
        window.location.assign("/" + title);
      }}
    >
      {author}
    </button>
  ) : (
    <a
      className="credit-author"
      title={title}
      aria-label={author + " " + title}
      href={"/" + title}
    >
      {author}
    </a>
  );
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

type Work = Author & { id: string; name: string; revisionId?: string };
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
  const [tree, set] = useState<Tree | null>();
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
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
  }, [id]);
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
  function group(name: string, items: Edge[], kind?: string) {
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
            <div>
              {item.revisions
                .filter((r) => !kind || r.kind === kind)
                .map((r) => (
                  <span key={r.kind + r.id}>
                    {!kind
                      ? r.kind === "branch"
                        ? "Branch · "
                        : "Cell · "
                      : "From "}
                    <Revision
                      entry={kind ? current.id : item.id}
                      id={r.id}
                      author={r.author}
                    />
                    {!kind && item.author !== r.author
                      ? " · " + r.author
                      : null}{" "}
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
        <strong>{current.name}</strong> <AuthorLink person={current} />{" "}
        {current.revisionId ? (
          <Revision
            id={current.revisionId}
            entry={current.id}
            author={current.author}
          />
        ) : null}
      </div>
      {group(
        "Branches",
        downstream.filter((item) => item.kinds.includes("branch")),
        "branch",
      )}
      {group(
        "Used as a Cell",
        downstream.filter((item) => item.kinds.includes("cell")),
        "cell",
      )}
    </section>
  );
}
