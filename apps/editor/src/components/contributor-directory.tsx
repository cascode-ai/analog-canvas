import { useEffect, useRef, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import {
  creditLabel,
  creditLabels,
  creditMetrics,
  directoryGroups,
  directoryRowsShown,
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
// A handle the site allocated, not one its owner chose.
const PLACEHOLDER_HANDLE = /^maker-[0-9a-f]{8}$/;
// A row's other credits, beneath its name: "59 circuits · 15 fixes".
function otherCredits(
  row: Person,
  metrics: readonly CreditMetric[],
  sort: CreditMetric,
) {
  return metrics
    .filter((key) => key !== sort && row[key] > 0)
    .map(
      (key) =>
        row[key].toLocaleString() +
        " " +
        creditLabel(key, row[key]).toLowerCase(),
    );
}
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
  const { group, sort, q, offset } = filter;
  const datasets = group === "datasets";
  useEffect(() => {
    const dialog = modal.current;
    if (!dialog) return;
    // The page can already be ready when this dialog (re)opens.
    restore.current = new URLSearchParams(location.search).get("record");
    dialog.showModal();
    // A touch screen would raise its keyboard over the list.
    if (matchMedia("(hover: hover) and (pointer: fine)").matches)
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
  // The rows a group's first page held set the list's height for that group,
  // so a sort, search or page never resizes the dialog.
  const heights = useRef<Partial<Record<Group, number>>>({});
  if (page && heights.current[group] === undefined)
    heights.current[group] = q
      ? directoryRowsShown
      : Math.max(1, Math.min(directoryRowsShown, page.total));
  const height = heights.current[group] ?? directoryRowsShown;
  return createPortal(
    <dialog
      ref={modal}
      className="credit-directory"
      aria-labelledby="directory-title"
      style={{ "--directory-rows": height } as CSSProperties}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <header>
        <div>
          <h2 id="directory-title">All contributors</h2>
          <p>Whole Gallery, all time</p>
        </div>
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
      {/* Held open while a group's credits are unknown, so they arrive
          without moving the list. */}
      {!metrics && !datasets && <div className="directory-sort" />}
      {metrics && metrics.length > 1 && (
        <div className="directory-sort" role="group" aria-label="Rank by">
          {metrics.map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={sort === key}
              onClick={() =>
                setFilter({ ...filter, sort: key, ascending: false, offset: 0 })
              }
            >
              {creditLabels[key][1]}
            </button>
          ))}
        </div>
      )}
      <div ref={body} className="directory-table" aria-busy={pending}>
        <table aria-label={datasets ? "Datasets" : "Contributors"}>
          <tbody>
            {page === undefined
              ? Array.from({ length: height }, (_, i) => (
                  <tr key={i} className="directory-skeleton" aria-hidden="true">
                    <td />
                    <th>
                      <i />
                      <i />
                    </th>
                    <td>
                      <i />
                    </td>
                  </tr>
                ))
              : page?.rows.map((row) => {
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
                          <a
                            href={link}
                            {...backTo("circuits")}
                            aria-label={
                              row.circuits.toLocaleString() +
                              " " +
                              creditLabel(
                                "circuits",
                                row.circuits,
                              ).toLowerCase() +
                              " from " +
                              row.name
                            }
                          >
                            {row.circuits.toLocaleString()}
                          </a>
                        </td>
                      </tr>
                    );
                  }
                  const url = "/@" + row.username;
                  const value = row[sort];
                  const detail = [
                    ...(PLACEHOLDER_HANDLE.test(row.username)
                      ? []
                      : ["@" + row.username]),
                    ...otherCredits(row, metrics ?? creditMetrics, sort),
                  ];
                  return (
                    <tr key={row.username}>
                      <td>{row.rank}</td>
                      <th scope="row">
                        <a href={url} {...backTo("name")}>
                          {row.displayName}
                        </a>
                        {detail.length > 0 && (
                          <small>{detail.join(" · ")}</small>
                        )}
                      </th>
                      <td>
                        {value ? (
                          <a
                            href={url + "#" + sort}
                            {...backTo(sort)}
                            aria-label={
                              value.toLocaleString() +
                              " " +
                              creditLabel(sort, value).toLowerCase() +
                              " by " +
                              row.displayName
                            }
                          >
                            {value.toLocaleString()}
                          </a>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
          </tbody>
        </table>
        {page !== undefined && !page?.rows.length && (
          <p role="status">
            {page === null ? "Contributors unavailable." : "No matches"}
          </p>
        )}
      </div>
      <footer>
        {page && (
          <>
            <span>
              {page.rows.length > 0
                ? offset +
                  1 +
                  "–" +
                  (offset + page.rows.length) +
                  " of " +
                  page.total.toLocaleString()
                : ""}
            </span>
            {(offset > 0 || page.total > directoryRowsShown) && (
              <div>
                <button
                  type="button"
                  disabled={offset === 0}
                  onClick={() =>
                    setFilter({
                      ...filter,
                      offset: Math.max(0, offset - directoryRowsShown),
                    })
                  }
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={offset + directoryRowsShown >= page.total}
                  onClick={() =>
                    setFilter({
                      ...filter,
                      offset: offset + directoryRowsShown,
                    })
                  }
                >
                  Next
                </button>
              </div>
            )}
          </>
        )}
      </footer>
    </dialog>,
    document.body,
  );
}
