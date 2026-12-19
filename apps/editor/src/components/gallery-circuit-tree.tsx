import { useEffect, useRef } from "react";
import { AuthorLink, BranchIcon, Fixers } from "./gallery-credit";
import { useCircuitTree, type Tree } from "./use-circuit-tree";

export function PhoneCircuitTree({
  id,
  focus,
}: {
  id: string;
  focus: boolean;
}) {
  return <CircuitTree id={id} data={useCircuitTree(id)} focus={focus} />;
}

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
export interface TreeNavigation {
  id: string;
  follow?: ((id: string) => void) | undefined;
  back?: { name: string; go: () => void } | undefined;
  focus: boolean;
}

export function CircuitTree({
  data: tree,
  id,
  follow,
  back,
  focus,
}: TreeNavigation & { data: Tree | null | undefined }) {
  const panel = useRef<HTMLElement>(null);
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
  function group(name: string, items: Tree["upstream"], isDownstream = false) {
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
