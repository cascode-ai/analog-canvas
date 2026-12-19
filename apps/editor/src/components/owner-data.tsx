import { Fragment, useEffect, useRef, useState } from "react";
import { dateLabel } from "../date-label";
import { VIEWS_SINCE, viewsExplanation } from "../gallery-views";
import {
  AuthorStatsView,
  type AuthorStatsPayload,
  type GalleryStatsSummary,
  readGalleryStats,
} from "./gallery-stats";

/** One author's public circuits, counted (`GET /api/gallery/owner-data`). */
export interface OwnerDataAuthor {
  author: string;
  /** The account ID, or `legacy:` and the byline of an account-less entry. */
  key: string;
  circuits: number;
  /** The parts of its circuits in all, null while none is counted. */
  components: number | null;
  /** Its circuits' transistors counted so far, and how many are still to count. */
  transistors: number;
  transistorsPending: number;
  ai: number;
  withNetlist: number;
  likes: number;
  /** How often others opened its circuits, in all. */
  opens: number;
  latest: string;
}

/** One of an author's public circuits. */
export interface OwnerDataCircuit {
  id: string;
  name: string;
  createdAt: string;
  parts: number | null;
  transistors: number | null;
  netlistable: boolean;
  /** It carries a testbench: the Sim badge. */
  simulatable: boolean;
  aiGenerated: boolean;
  likes: number;
  opens: number;
  /** Opens in the last seven days, today included. */
  opensLastWeek: number;
}

/** A circuit among the most opened, the reference datasets' too. */
export interface OwnerDataOpened {
  id: string;
  name: string;
  author: string;
  opens: number;
  opensLastWeek: number;
}

interface OwnerData {
  authors: OwnerDataAuthor[];
  mostOpened?: OwnerDataOpened[];
}

async function readOwnerData<T>(query = ""): Promise<T | null> {
  try {
    const response = await fetch(`/api/gallery/owner-data${query}`, {
      credentials: "same-origin",
    });
    return response.ok ? ((await response.json()) as T) : null;
  } catch {
    return null;
  }
}

/** An author's circuits as the circuit table counts them: parts as components. */
const withComponents = (
  read: AuthorStatsPayload<OwnerDataCircuit>,
): OwnerAuthorStats => ({
  ...read,
  circuits: read.circuits.map((circuit) => ({
    ...circuit,
    components: circuit.parts,
  })),
});

/** One author's circuits, with the circuit table's own field names. */
type OwnerAuthorStats = AuthorStatsPayload<
  OwnerDataCircuit & { components: number | null }
>;

const readAuthor = (key: string) =>
  readOwnerData<AuthorStatsPayload<OwnerDataCircuit>>(
    `?author=${encodeURIComponent(key)}`,
  );

/** The Recount: every public circuit's transistors counted again, in batches. */
type Recount =
  | { status: "idle" }
  | { status: "running"; counted: number; total: number | null }
  | { status: "done"; counted: number }
  | { status: "failed" };

/** One Recount batch, the community's then each dataset's; null `next` ends it. */
interface RecountBatch {
  counted: number;
  remaining: number;
  store: string | null;
  next: string | null;
}

async function recountBatch(
  store: string,
  after: string,
): Promise<RecountBatch | null> {
  try {
    const response = await fetch("/api/gallery/owner-data/recount", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ store, after }),
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

interface CreatorCreditRow {
  id: string;
  revision: number;
  evidence: string;
}

interface CreatorCreditPage {
  rows: CreatorCreditRow[];
  next: string | null;
}

type AiCreditState =
  | { status: "idle" }
  | {
      status: "running";
      phase: "scanning" | "applying";
      scanned: number;
      total: number;
      processed: number;
    }
  | { status: "done"; applied: number; conflicts: number; failed: number }
  | { status: "failed" };

interface NetlistBadgesBatch {
  scanned: number;
  changed: number;
  unreadable: number;
  remaining: number;
}

type NetlistBadgesState =
  | { status: "idle" }
  | { status: "running"; scanned: number; changed: number; remaining: number }
  | { status: "done"; scanned: number; changed: number; unreadable: number }
  | { status: "failed" };

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

async function readCreatorCreditPage(
  after: string,
): Promise<CreatorCreditPage | null> {
  try {
    const query = after ? `?after=${encodeURIComponent(after)}` : "";
    const response = await fetch(
      `/api/gallery/maintenance/creator-credit${query}`,
      { credentials: "same-origin" },
    );
    if (!response.ok) return null;
    const raw = (await response.json()) as Record<string, unknown> | null;
    if (!raw || !Array.isArray(raw.rows)) return null;
    const next = raw.next;
    if (next !== null && (typeof next !== "string" || next.length === 0))
      return null;
    const rows: CreatorCreditRow[] = [];
    for (const item of raw.rows) {
      if (
        !item ||
        typeof item !== "object" ||
        typeof (item as Record<string, unknown>).id !== "string" ||
        !isNonNegativeInt((item as Record<string, unknown>).revision) ||
        typeof (item as Record<string, unknown>).evidence !== "string"
      ) {
        return null;
      }
      rows.push(item as CreatorCreditRow);
    }
    return { rows, next };
  } catch {
    return null;
  }
}

async function applyCreatorCreditRow(
  row: Pick<CreatorCreditRow, "id" | "revision">,
): Promise<"ok" | "conflict" | "error"> {
  try {
    const response = await fetch("/api/gallery/maintenance/creator-credit", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: row.id,
        revision: row.revision,
        action: "apply",
      }),
    });
    if (response.ok) return "ok";
    if (response.status === 409) return "conflict";
    return "error";
  } catch {
    return "error";
  }
}

async function refreshNetlistBadgesBatch(): Promise<NetlistBadgesBatch | null> {
  try {
    const response = await fetch("/api/gallery/maintenance/netlist-badges", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: 200 }),
    });
    if (!response.ok) return null;
    const raw = (await response.json()) as Record<string, unknown> | null;
    if (
      !raw ||
      !isNonNegativeInt(raw.scanned) ||
      !isNonNegativeInt(raw.changed) ||
      !isNonNegativeInt(raw.unreadable) ||
      !isNonNegativeInt(raw.remaining)
    ) {
      return null;
    }
    return {
      scanned: raw.scanned,
      changed: raw.changed,
      unreadable: raw.unreadable,
      remaining: raw.remaining,
    };
  } catch {
    return null;
  }
}

const plural = (count: number, singular: string, pluralWord = `${singular}s`) =>
  `${count.toLocaleString("en-US")} ${count === 1 ? singular : pluralWord}`;

/**
 * The Owner's own look at the Gallery (#1446): every author's public
 * circuits counted, and on a click the panel the author sees on their own
 * Statistics tab, with likes and opens beside. Public facts only, and only
 * the Owner's own accounts can read them.
 */
export function OwnerDataContent({
  isAdmin = false,
}: {
  isAdmin?: boolean;
} = {}) {
  const [data, setData] = useState<OwnerData | null | "failed">(null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [circuits, setCircuits] = useState<
    Record<string, OwnerAuthorStats | "failed">
  >({});
  // The whole Gallery's statistics, which each author's sit beside.
  const [library, setLibrary] = useState<GalleryStatsSummary>();
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const [recount, setRecount] = useState<Recount>({ status: "idle" });
  const [aiCredit, setAiCredit] = useState<AiCreditState>({ status: "idle" });
  const [netlistBadges, setNetlistBadges] = useState<NetlistBadgesState>({
    status: "idle",
  });
  const mountedRef = useRef(true);
  const maintenanceBusyRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    let cancelled = false;
    void readOwnerData<OwnerData>().then((read) => {
      if (!cancelled) setData(read ?? "failed");
    });
    void readGalleryStats("community").then((read) => {
      if (!cancelled && read) setLibrary(read.summary);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  // The open author's circuits, read once until a Recount clears them.
  const openCircuits = open === null ? null : circuits[open];
  useEffect(() => {
    if (open === null || openCircuits !== undefined) return;
    let cancelled = false;
    void readAuthor(open).then((read) => {
      if (!cancelled)
        setCircuits((known) => ({
          ...known,
          [open]: read ? withComponents(read) : "failed",
        }));
    });
    return () => {
      cancelled = true;
    };
  }, [open, openCircuits]);
  if (data === null)
    return <p className="gallery-status">Loading the Gallery's numbers…</p>;
  if (data === "failed")
    return (
      <p className="gallery-status" data-testid="owner-data-failed">
        Could not load the numbers — try again later.
      </p>
    );
  const toggle = (key: string) => {
    setOpen((current) => (current === key ? null : key));
    // A failed read is tried again on the next click.
    if (circuits[key] === "failed")
      setCircuits((known) => {
        const kept = { ...known };
        delete kept[key];
        return kept;
      });
  };
  const refreshAuthor = (key: string) => {
    setRefreshing(key);
    void readAuthor(key).then((read) => {
      setRefreshing(null);
      // A failed refresh keeps the numbers already shown.
      if (read)
        setCircuits((known) => ({ ...known, [key]: withComponents(read) }));
    });
  };
  const runRecount = async () => {
    setRecount({ status: "running", counted: 0, total: null });
    let store = "community";
    let after = "";
    let counted = 0;
    for (;;) {
      const batch = await recountBatch(store, after);
      if (!batch) {
        setRecount({ status: "failed" });
        return;
      }
      counted += batch.counted;
      setRecount({
        status: "running",
        counted,
        total: counted + batch.remaining,
      });
      if (batch.next === null || batch.store === null) break;
      store = batch.store;
      after = batch.next;
    }
    // The authors and the Gallery again, and each author's circuits read
    // afresh when opened.
    const [read, gallery] = await Promise.all([
      readOwnerData<OwnerData>(),
      readGalleryStats("community"),
    ]);
    if (read) setData(read);
    if (gallery) setLibrary(gallery.summary);
    setCircuits({});
    setRecount({ status: "done", counted });
  };
  const runAiSeatCredit = async () => {
    if (maintenanceBusyRef.current) return;
    maintenanceBusyRef.current = true;
    try {
      setAiCredit({
        status: "running",
        phase: "scanning",
        scanned: 0,
        total: 0,
        processed: 0,
      });
      const seats: CreatorCreditRow[] = [];
      const seenCursors = new Set<string>();
      let after = "";
      let scanned = 0;
      for (;;) {
        const page = await readCreatorCreditPage(after);
        if (!mountedRef.current) return;
        if (!page) {
          setAiCredit({ status: "failed" });
          return;
        }
        scanned += page.rows.length;
        for (const row of page.rows) {
          if (row.evidence === "seat") seats.push(row);
        }
        setAiCredit({
          status: "running",
          phase: "scanning",
          scanned,
          total: seats.length,
          processed: 0,
        });
        if (page.next === null) break;
        if (seenCursors.has(page.next)) {
          setAiCredit({ status: "failed" });
          return;
        }
        seenCursors.add(page.next);
        after = page.next;
      }
      let applied = 0;
      let conflicts = 0;
      let failed = 0;
      if (seats.length > 0) {
        setAiCredit({
          status: "running",
          phase: "applying",
          scanned,
          total: seats.length,
          processed: 0,
        });
      }
      const concurrency = 4;
      let cursor = 0;
      const worker = async () => {
        while (cursor < seats.length && mountedRef.current) {
          const row = seats[cursor]!;
          cursor += 1;
          const outcome = await applyCreatorCreditRow(row);
          if (!mountedRef.current) return;
          if (outcome === "ok") applied += 1;
          else if (outcome === "conflict") conflicts += 1;
          else failed += 1;
          setAiCredit({
            status: "running",
            phase: "applying",
            scanned,
            total: seats.length,
            processed: applied + conflicts + failed,
          });
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(concurrency, seats.length) }, () =>
          worker(),
        ),
      );
      if (!mountedRef.current) return;
      const read = await readOwnerData<OwnerData>();
      if (!mountedRef.current) return;
      if (read) setData(read);
      setAiCredit({ status: "done", applied, conflicts, failed });
    } finally {
      maintenanceBusyRef.current = false;
    }
  };
  const runNetlistBadges = async () => {
    if (maintenanceBusyRef.current) return;
    maintenanceBusyRef.current = true;
    try {
      setNetlistBadges({
        status: "running",
        scanned: 0,
        changed: 0,
        remaining: 0,
      });
      let scanned = 0;
      let changed = 0;
      let unreadable = 0;
      const maxBatches = 200;
      for (let step = 0; step < maxBatches; step += 1) {
        const batch = await refreshNetlistBadgesBatch();
        if (!mountedRef.current) return;
        if (!batch) {
          setNetlistBadges({ status: "failed" });
          return;
        }
        scanned += batch.scanned;
        changed += batch.changed;
        unreadable += batch.unreadable;
        setNetlistBadges({
          status: "running",
          scanned,
          changed,
          remaining: batch.remaining,
        });
        if (batch.scanned <= 0 || batch.remaining <= 0) break;
      }
      const [read, gallery] = await Promise.all([
        readOwnerData<OwnerData>(),
        readGalleryStats("community"),
      ]);
      if (!mountedRef.current) return;
      if (read) setData(read);
      if (gallery) setLibrary(gallery.summary);
      setCircuits({});
      setNetlistBadges({ status: "done", scanned, changed, unreadable });
    } finally {
      maintenanceBusyRef.current = false;
    }
  };
  const total = data.authors.reduce(
    (sum, row) => ({
      circuits: sum.circuits + row.circuits,
      components: sum.components + (row.components ?? 0),
      transistors: sum.transistors + row.transistors,
      ai: sum.ai + row.ai,
      withNetlist: sum.withNetlist + row.withNetlist,
    }),
    { circuits: 0, components: 0, transistors: 0, ai: 0, withNetlist: 0 },
  );
  const needle = query.trim().toLowerCase();
  const authors = needle
    ? data.authors.filter((row) => row.author.toLowerCase().includes(needle))
    : data.authors;
  const mostOpened = data.mostOpened ?? [];
  return (
    <div className="owner-data" data-testid="owner-data">
      <section className="account-page-section" aria-labelledby="owner-opened">
        <h3 id="owner-opened">Most viewed</h3>
        <p className="account-page-note">
          From {VIEWS_SINCE}: {viewsExplanation} Before then every full read
          counted, scans and Agent reads included, so older totals run high.
        </p>
        {mostOpened.length === 0 ? (
          <p className="account-page-note" data-testid="owner-data-opened-none">
            No views counted yet.
          </p>
        ) : (
          <div className="owner-data-scroll">
            <table className="owner-data-table" data-testid="owner-data-opened">
              <thead>
                <tr>
                  <th className="owner-data-number">#</th>
                  <th>Circuit</th>
                  <th>Author</th>
                  <th className="owner-data-number">Views</th>
                  <th className="owner-data-number">Last 7 days</th>
                </tr>
              </thead>
              <tbody>
                {mostOpened.map((circuit, index) => (
                  <tr key={circuit.id}>
                    <td className="owner-data-number">{index + 1}</td>
                    <td>
                      <a href={`/g/${circuit.id}`}>{circuit.name}</a>
                    </td>
                    <td>{circuit.author}</td>
                    <td className="owner-data-number">{circuit.opens}</td>
                    <td className="owner-data-number">
                      {circuit.opensLastWeek}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="account-page-section" aria-labelledby="owner-authors">
        <h3 id="owner-authors">Authors</h3>
        <p className="account-page-note" data-testid="owner-data-totals">
          {total.circuits} circuits by {data.authors.length} authors ·{" "}
          {total.components.toLocaleString("en-US")} components ·{" "}
          {total.transistors.toLocaleString("en-US")} transistors · {total.ai}{" "}
          AI generated · {total.circuits - total.ai} human made ·{" "}
          {total.withNetlist} with netlist
        </p>
        <div className="owner-data-tools">
          <input
            className="owner-data-search"
            type="search"
            aria-label="Search authors"
            placeholder="Search authors…"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          <button
            type="button"
            className="owner-data-recount"
            data-testid="owner-data-recount"
            disabled={recount.status === "running"}
            onClick={() => void runRecount()}
            title="Count every public circuit's devices again, the datasets' too"
          >
            {recount.status === "running" ? "Recounting…" : "Recount"}
          </button>
          <button
            type="button"
            className="owner-data-recount"
            data-testid="owner-data-ai-credit"
            disabled={
              aiCredit.status === "running" ||
              netlistBadges.status === "running"
            }
            onClick={() => void runAiSeatCredit()}
            title="Apply reviewed AI-seat creator credit proposals for this origin"
          >
            {aiCredit.status === "running"
              ? "Applying AI credit…"
              : "Apply AI-seat credit"}
          </button>
          {isAdmin && (
            <button
              type="button"
              className="owner-data-recount"
              data-testid="owner-data-netlist-badges"
              disabled={
                aiCredit.status === "running" ||
                netlistBadges.status === "running"
              }
              onClick={() => void runNetlistBadges()}
              title="Refresh stale netlistable badges and component counts for this origin"
            >
              {netlistBadges.status === "running"
                ? "Refreshing netlist…"
                : "Refresh netlist badges"}
            </button>
          )}
          <span
            className="owner-data-recount-status"
            role="status"
            data-testid="owner-data-recount-status"
          >
            {recount.status === "running"
              ? recount.total === null
                ? "Starting…"
                : `${recount.counted.toLocaleString("en-US")} of ${recount.total.toLocaleString("en-US")} circuits`
              : recount.status === "done"
                ? `${recount.counted.toLocaleString("en-US")} circuits recounted`
                : recount.status === "failed"
                  ? "Recount stopped — try again"
                  : null}
          </span>
          <span
            className="owner-data-recount-status"
            role="status"
            data-testid="owner-data-ai-credit-status"
          >
            {aiCredit.status === "running"
              ? aiCredit.phase === "scanning"
                ? `Scanning credit (${aiCredit.scanned.toLocaleString("en-US")} checked · ${aiCredit.total.toLocaleString("en-US")} AI-seat)…`
                : `Applying AI-seat credit (${aiCredit.processed.toLocaleString("en-US")} of ${aiCredit.total.toLocaleString("en-US")})…`
              : aiCredit.status === "done"
                ? `${plural(aiCredit.applied, "AI-seat credit")} applied${aiCredit.conflicts ? ` · ${plural(aiCredit.conflicts, "conflict")}` : ""}${aiCredit.failed ? ` · ${aiCredit.failed.toLocaleString("en-US")} failed` : ""}`
                : aiCredit.status === "failed"
                  ? "AI-seat credit stopped — try again"
                  : null}
          </span>
          {isAdmin && (
            <span
              className="owner-data-recount-status"
              role="status"
              data-testid="owner-data-netlist-badges-status"
            >
              {netlistBadges.status === "running"
                ? `Refreshing netlist badges (${netlistBadges.scanned.toLocaleString("en-US")} checked · ${netlistBadges.changed.toLocaleString("en-US")} updated · ${netlistBadges.remaining.toLocaleString("en-US")} remaining)…`
                : netlistBadges.status === "done"
                  ? `${plural(netlistBadges.scanned, "netlist badge")} checked · ${netlistBadges.changed.toLocaleString("en-US")} updated${netlistBadges.unreadable ? ` · ${netlistBadges.unreadable.toLocaleString("en-US")} unreadable` : ""}`
                  : netlistBadges.status === "failed"
                    ? "Netlist badge refresh stopped — try again"
                    : null}
            </span>
          )}
        </div>
        <div className="owner-data-scroll">
          <table className="owner-data-table">
            <thead>
              <tr>
                <th>Author</th>
                <th className="owner-data-number">Circuits</th>
                <th className="owner-data-number">Components</th>
                <th className="owner-data-number">Transistors</th>
                <th className="owner-data-number">AI</th>
                <th className="owner-data-number">Human</th>
                <th className="owner-data-number">Netlist</th>
                <th className="owner-data-number">Likes</th>
                <th className="owner-data-number">Opens</th>
                <th>Latest</th>
              </tr>
            </thead>
            <tbody>
              {authors.map((row) => {
                const listed = circuits[row.key];
                return (
                  <Fragment key={row.key}>
                    <tr data-testid="owner-data-author">
                      <td>
                        <button
                          type="button"
                          className="owner-data-author"
                          aria-expanded={open === row.key}
                          onClick={() => toggle(row.key)}
                        >
                          {row.author}
                        </button>
                      </td>
                      <td className="owner-data-number">{row.circuits}</td>
                      <td className="owner-data-number">
                        {row.components?.toLocaleString("en-US") ?? "—"}
                      </td>
                      <td
                        className="owner-data-number"
                        title={
                          row.transistorsPending
                            ? `${row.transistorsPending} circuits not counted yet`
                            : undefined
                        }
                      >
                        {row.transistors.toLocaleString("en-US")}
                        {row.transistorsPending ? (
                          <span className="owner-data-pending">
                            {" "}
                            +{row.transistorsPending} pending
                          </span>
                        ) : null}
                      </td>
                      <td className="owner-data-number">{row.ai}</td>
                      <td className="owner-data-number">
                        {row.circuits - row.ai}
                      </td>
                      <td className="owner-data-number">{row.withNetlist}</td>
                      <td className="owner-data-number">{row.likes}</td>
                      <td className="owner-data-number">{row.opens}</td>
                      <td className="owner-data-date">
                        {dateLabel(row.latest)}
                      </td>
                    </tr>
                    {open === row.key ? (
                      <tr className="owner-data-detail">
                        <td colSpan={10}>
                          {listed === undefined ? (
                            <p className="account-page-note">Loading…</p>
                          ) : listed === "failed" ? (
                            <p className="account-page-note">
                              Could not load these circuits.
                            </p>
                          ) : (
                            <div data-testid="owner-data-circuits">
                              <AuthorStatsView
                                stats={listed}
                                library={library}
                                who={row.author}
                                refreshing={refreshing === row.key}
                                onRefresh={() => refreshAuthor(row.key)}
                                columns={[
                                  {
                                    key: "likes",
                                    label: "Likes",
                                    value: (circuit) => circuit.likes,
                                  },
                                  {
                                    key: "opens",
                                    label: "Opens",
                                    value: (circuit) => circuit.opens,
                                  },
                                  {
                                    key: "week",
                                    label: "Last 7 days",
                                    value: (circuit) => circuit.opensLastWeek,
                                  },
                                ]}
                              />
                            </div>
                          )}
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
