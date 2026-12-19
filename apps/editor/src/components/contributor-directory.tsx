import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  creditLabel,
  creditLabels,
  creditMetrics,
  contributorsPerPage,
  directoryGroups,
  type CreditMetric,
} from "../gallery-contributors";
import type { GallerySource } from "../gallery-sources";
import type { DirectoryFilter } from "./gallery-directory";
import "./contributor-directory.css";

type Person = { rank: number; username: string; displayName: string } & Record<
  CreditMetric,
  number
>;
type Dataset = GallerySource & { rank: number; circuits: number };
type Group = (typeof directoryGroups)[number];
export type DirectoryPage = {
  rows: (Person | Dataset)[];
  total: number;
  /** The credits anyone in the group has; the others are not columns. */
  metrics?: CreditMetric[];
  /** The groups with anyone in them. */
  groups?: Group[];
};
const groupNames = { people: "People", ai: "AI", datasets: "Datasets" };
function remember(state?: DirectoryFilter, focus?: string) {
  const url = new URL(location.href);
  const p = url.searchParams;
  for (const k of [
    "contributors",
    "credit",
    "ascending",
    "find",
    "start",
    "record",
  ])
    p.delete(k);
  if (state) {
    p.set("contributors", state.group);
    if (state.sort !== "circuits") p.set("credit", state.sort);
    if (state.ascending) p.set("ascending", "1");
    if (state.q) p.set("find", state.q);
    if (state.offset) p.set("start", String(state.offset));
    if (focus) p.set("record", focus);
  }
  history.replaceState(history.state, "", url);
}

export default function ContributorDirectory({
  dismiss,
  filter,
  setFilter,
  page,
  pending,
  epoch,
}: {
  dismiss: () => void;
  filter: DirectoryFilter;
  setFilter: (filter: DirectoryFilter) => void;
  page: DirectoryPage | null | undefined;
  /** A new sort, search or page is loading over the one shown. */
  pending: boolean;
  epoch: number;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const restore = useRef<string | null>(null);
  const { group, sort, ascending, q, offset } = filter;
  const datasets = group === "datasets";
  useEffect(() => {
    const dialog = modal.current;
    if (!dialog) return;
    // The page can already be ready when this dialog (re)opens.
    restore.current = new URLSearchParams(location.search).get("record");
    dialog.showModal();
    search.current?.focus();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    const active = body.current?.querySelector<HTMLAnchorElement>("a:focus");
    restore.current ??= active?.dataset.record ?? null;
    remember(filter, restore.current ?? undefined);
  }, [filter, epoch]);
  useEffect(() => {
    if (!page || !body.current) return;
    const target = restore.current;
    restore.current = null;
    const link =
      target &&
      Array.from(body.current.querySelectorAll("a")).find(
        (candidate) => candidate.dataset.record === target,
      );
    // The kept row may already have focus, which focus() would not scroll to.
    if (link) {
      link.focus();
      link.scrollIntoView({ block: "nearest" });
    } else {
      body.current.scrollTop = 0;
      if (target) search.current?.focus();
    }
  }, [page]);
  function close() {
    remember();
    modal.current?.close();
    dismiss();
  }
  // What the group showed last, so a refresh keeps its columns and tabs.
  const known = useRef<{
    metrics: Partial<Record<Group, CreditMetric[]>>;
    groups?: Group[];
  }>({ metrics: {} });
  if (page?.metrics) known.current.metrics[group] = page.metrics;
  if (page?.groups) known.current.groups = page.groups;
  // Before the group's first answer there are no columns to show yet; an
  // answer that names none shows them all.
  const metrics: readonly CreditMetric[] | undefined = datasets
    ? ["circuits"]
    : (known.current.metrics[group] ?? (page ? creditMetrics : undefined));
  const groups = directoryGroups.filter(
    (key) =>
      key === group || (known.current.groups ?? directoryGroups).includes(key),
  );
  return createPortal(
    <dialog
      ref={modal}
      className="credit-directory"
      aria-labelledby="directory-title"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <header>
        <h2 id="directory-title">Contributors</h2>
        <button type="button" aria-label="Close contributors" onClick={close}>
          ×
        </button>
      </header>
      <div className="directory-tools">
        <div role="group" aria-label="Contributor type">
          {groups.map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={group === key}
              onClick={() =>
                setFilter({
                  group: key,
                  q: "",
                  offset: 0,
                  sort: "circuits",
                  ascending: false,
                })
              }
            >
              {groupNames[key]}
            </button>
          ))}
        </div>
        <input
          ref={search}
          type="search"
          aria-label="Search contributors"
          maxLength={80}
          placeholder={datasets ? "Search datasets" : "Search name or @handle"}
          value={q}
          onChange={(e) =>
            setFilter({ ...filter, q: e.currentTarget.value, offset: 0 })
          }
        />
      </div>
      <div ref={body} className="directory-table" aria-busy={pending}>
        {metrics && (
          <table>
            <thead>
              <tr>
                <th scope="col" aria-label="Rank">
                  #
                </th>
                <th scope="col">{datasets ? "Dataset" : "Name"}</th>
                {metrics.map((key) => (
                  <th
                    scope="col"
                    key={key}
                    aria-sort={
                      sort === key
                        ? ascending
                          ? "ascending"
                          : "descending"
                        : "none"
                    }
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setFilter({
                          ...filter,
                          sort: key,
                          ascending: sort === key && !ascending,
                          offset: 0,
                        })
                      }
                    >
                      {creditLabels[key][1]}
                      {sort === key ? (
                        <span aria-hidden="true">{ascending ? "↑" : "↓"}</span>
                      ) : null}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {page?.rows.map((row) => {
                function backTo(key: string) {
                  const record = [
                    group,
                    "key" in row ? row.key : row.username,
                    key,
                  ].join(":");
                  return {
                    "data-record": record,
                    onClick: () => {
                      restore.current = record;
                      remember(filter, record);
                    },
                  };
                }
                if ("key" in row) {
                  const link = "/?source=" + row.key + "&tier=all";
                  return (
                    <tr key={row.key}>
                      <td>{row.rank}</td>
                      <th scope="row">
                        <a href={link} {...backTo("name")}>
                          {row.name}
                        </a>
                        <small>
                          <a
                            href={row.homepage}
                            rel="noreferrer"
                            {...backTo("terms")}
                          >
                            {row.license} ↗
                          </a>
                          {row.paper && (
                            <>
                              {" "}
                              ·{" "}
                              <a
                                href={row.paper}
                                rel="noreferrer"
                                {...backTo("paper")}
                              >
                                Paper ↗
                              </a>
                            </>
                          )}
                        </small>
                      </th>
                      <td>
                        <a href={link} {...backTo("circuits")}>
                          {row.circuits.toLocaleString()}
                        </a>
                      </td>
                    </tr>
                  );
                }
                const url = "/@" + row.username;
                return (
                  <tr key={row.username}>
                    <td>{row.rank}</td>
                    <th scope="row">
                      <a href={url} {...backTo("name")}>
                        {row.displayName}
                        <small>@{row.username}</small>
                      </a>
                    </th>
                    {metrics.map((key) => (
                      <td key={key}>
                        {row[key] ? (
                          <a
                            href={url + "#" + key}
                            {...backTo(key)}
                            aria-label={
                              row[key] +
                              " " +
                              creditLabel(key, row[key]).toLowerCase() +
                              " by " +
                              row.displayName
                            }
                          >
                            {row[key].toLocaleString()}
                          </a>
                        ) : null}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {!page?.rows.length && (
          <p role="status">
            {page === undefined
              ? "Loading contributors…"
              : page === null
                ? "Contributors unavailable."
                : "No matches"}
          </p>
        )}
      </div>
      <footer>
        <span>
          {page
            ? page.rows.length > 0
              ? offset +
                1 +
                "–" +
                (offset + page.rows.length) +
                " of " +
                page.total
              : "0 results"
            : ""}
          {!datasets && " · All-time public credit"}
        </span>
        {(offset > 0 || (!!page && page.total > contributorsPerPage)) && (
          <div>
            <button
              type="button"
              disabled={offset === 0}
              onClick={() =>
                setFilter({
                  ...filter,
                  offset: Math.max(0, offset - contributorsPerPage),
                })
              }
            >
              Previous
            </button>
            <button
              type="button"
              disabled={!page || offset + contributorsPerPage >= page.total}
              onClick={() =>
                setFilter({ ...filter, offset: offset + contributorsPerPage })
              }
            >
              Next
            </button>
          </div>
        )}
      </footer>
    </dialog>,
    document.body,
  );
}
