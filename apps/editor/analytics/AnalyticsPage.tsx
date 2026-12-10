import "./analytics.css";
import {
  lazy,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { loadAnalyticsSummary } from "./summary-request";
import { BugReportLink } from "../src/components/bug-report-link";
import { SITE_PRIVACY_PATH } from "../src/components/site-resource-links";
import { isEditorPath } from "../src/page-routes";

type DayRow = { date: string; pv: number; uv: number };
type BreakdownRow = { pv?: number; uv?: number; count?: number };
type BreakdownTotal = { pv: number; uv: number };
export type Summary = {
  generatedAt: string;
  totals: { pv: number; uv: number };
  today: DayRow;
  days: DayRow[];
  countries: ({ code: string } & BreakdownRow)[];
  points: { lat: number; lng: number; count: number }[];
  paths: ({ path: string } & BreakdownRow)[];
  sources: ({ source: string } & BreakdownRow)[];
  breakdownStartedAt: string;
  breakdownTotals: {
    countries: BreakdownTotal;
    sources: BreakdownTotal;
    pages: BreakdownTotal;
  };
  /** Absent from a Worker older than the page-load table (#1581). */
  loadTimes?: {
    days: number;
    all: LoadTimeRow | null;
    countries: LoadTimeRow[];
  };
  /** Present once Agent edits are collected (#2749). */
  agent?: AgentSummary;
};
type AgentFigures = { projects: number; edits: number; sessions: number };
type AgentSummary = {
  since: string;
  from: string;
  to: string;
  all: AgentFigures;
  external: AgentFigures;
  days: AgentDay[];
  /** Present once Agent traffic is collected (#2794). */
  traffic?: { all: AgentTraffic; external: AgentTraffic };
};
type AgentDay = {
  date: string;
  all: number;
  external: number;
  projects: number;
  sessions: number;
  traffic?: AgentTraffic;
};
type AgentTraffic = {
  requests: number;
  requestBytes: number;
  responseBytes: number;
  toolCalls: number;
  toolCallRequests: number;
  toolTextInputTokens: number;
  toolTextOutputTokens: number;
  mcpRequests: number;
  legacyMcpRequests: number;
};
type LoadTimeRow = {
  code: string;
  n: number;
  ttfbP50: number;
  ttfbP75: number;
  shownP50: number;
  shownP75: number;
};

const DEFAULT_RANGE_DAYS = 90;
const DEFAULT_BREAKDOWN_ROWS = 10;
const WorldHeatmap = lazy(() => import("./WorldHeatmap"));
const fmt = new Intl.NumberFormat("en");

const SOURCE_LABELS: Record<string, string> = {
  "direct-or-unknown": "Direct / unknown",
  "search:google": "Google Search",
  "search:bing": "Bing Search",
  "search:baidu": "Baidu Search",
  "search:duckduckgo": "DuckDuckGo Search",
  "search:yahoo": "Yahoo Search",
  "search:yandex": "Yandex Search",
  "search:ecosia": "Ecosia Search",
  "search:naver": "Naver Search",
  "search:sogou": "Sogou Search",
  "search:360": "360 Search",
  "social:wechat": "WeChat",
  "social:linkedin": "LinkedIn",
  "social:x": "X / Twitter",
  "social:facebook": "Facebook",
  "social:instagram": "Instagram",
  "social:reddit": "Reddit",
  "social:github": "GitHub",
  "social:zhihu": "Zhihu",
  "social:bilibili": "Bilibili",
  "social:xiaohongshu": "Xiaohongshu",
  "campaign:email": "Email / newsletter",
  "campaign:qr": "QR code",
  "campaign:rss": "RSS",
  "campaign:other": "Other campaign",
  "ref:other": "Other website",
  __other__: "Other sources",
};

function shiftUtcDay(iso: string, delta: number): string {
  const date = new Date(`${iso}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

function dayCount(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
  return Math.round((end - start) / 86_400_000) + 1;
}

function rowMetrics(row: BreakdownRow): BreakdownTotal {
  return { pv: row.pv ?? row.count ?? 0, uv: row.uv ?? 0 };
}

/**
 * Where "Back" goes (#2188): the editor page the reader came from, else the
 * Gallery, each named for what it opens.
 */
export function analyticsBackLink(referrer: string, origin: string) {
  try {
    const from = new URL(referrer);
    if (from.origin === origin && from.pathname === "/")
      return { href: `/${from.search}`, label: "Back to the Gallery" };
    if (from.origin === origin && isEditorPath(from.pathname))
      return {
        href: `${from.pathname}${from.search}`,
        label: "Back to editor",
      };
  } catch {
    // No referrer, or not a URL: the Gallery.
  }
  return { href: "/", label: "Back to the Gallery" };
}

export function AnalyticsPage({
  initialSummary,
}: { initialSummary?: Promise<Summary> | undefined } = {}) {
  const [attempt, setAttempt] = useState(0);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [registeredAccounts, setRegisteredAccounts] = useState<number | null>(
    null,
  );
  const [error, setError] = useState(false);
  const [back] = useState(() =>
    analyticsBackLink(document.referrer, window.location.origin),
  );
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [theme, setTheme] = useState<"dark" | "light">(() =>
    document.documentElement.classList.contains("light") ? "light" : "dark",
  );

  useEffect(() => {
    const previousTitle = document.title;
    document.title = "Analytics — Analog Canvas";
    document.body.classList.add("analytics-body");
    let robots = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
    const previousRobots = robots?.content;
    if (!robots) {
      robots = document.createElement("meta");
      robots.name = "robots";
      document.head.append(robots);
    }
    robots.content = "noindex, follow";
    return () => {
      document.title = previousTitle;
      document.body.classList.remove("analytics-body");
      if (previousRobots == null) robots?.remove();
      else if (robots) robots.content = previousRobots;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const read = (path: string) =>
      fetch(path, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      }).then((response) => (response.ok ? response.json() : null));
    // Only an administrator is answered; others are not asked, so their
    // console shows no refusal.
    void read("/api/auth/me")
      .then((me: { user?: { isAdmin?: boolean } | null } | null) =>
        me?.user?.isAdmin
          ? (read("/api/auth/admin/stats") as Promise<{
              registeredAccounts?: unknown;
            } | null>)
          : null,
      )
      .then((data) => {
        if (
          typeof data?.registeredAccounts === "number" &&
          Number.isSafeInteger(data.registeredAccounts) &&
          data.registeredAccounts >= 0
        ) {
          setRegisteredAccounts(data.registeredAccounts);
        }
      })
      .catch(() => {
        // The admin-only count is optional for other Analytics viewers.
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setError(false);
    const request =
      (attempt === 0 && initialSummary) ||
      loadAnalyticsSummary(controller.signal);
    void request
      .then((data) => {
        if (!active) return;
        setSummary(data);
        if (data.days.length) {
          const end = data.days[data.days.length - 1]!.date;
          const earliest = data.days[0]!.date;
          const start = shiftUtcDay(end, -(DEFAULT_RANGE_DAYS - 1));
          setFrom(start < earliest ? earliest : start);
          setTo(end);
        }
      })
      .catch((reason: unknown) => {
        if (
          active &&
          !(reason instanceof DOMException && reason.name === "AbortError")
        )
          setError(true);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [initialSummary, attempt]);

  const visibleDays = useMemo(() => {
    if (!summary || !from || !to) return [];
    const start = from < to ? from : to;
    const end = from < to ? to : from;
    return summary.days.filter((day) => day.date >= start && day.date <= end);
  }, [from, summary, to]);

  const rangeDays =
    from && to ? dayCount(from < to ? from : to, from < to ? to : from) : 90;
  const minDate = summary?.days[0]?.date;
  const maxDate = summary?.days[summary.days.length - 1]?.date;

  function resetRange() {
    if (!summary?.days.length) return;
    const end = summary.days[summary.days.length - 1]!.date;
    const earliest = summary.days[0]!.date;
    const start = shiftUtcDay(end, -(DEFAULT_RANGE_DAYS - 1));
    setFrom(start < earliest ? earliest : start);
    setTo(end);
  }

  function toggleTheme() {
    const next = theme === "dark" ? "light" : "dark";
    document.documentElement.classList.toggle("light", next === "light");
    localStorage.setItem("theme", next);
    setTheme(next);
  }

  const generated = summary
    ? new Date(summary.generatedAt).toLocaleString("en", {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "—";

  return (
    <div className="analytics-shell">
      <header className="analytics-top-bar" aria-label="Page controls">
        <div className="analytics-top-bar-left">
          <button
            type="button"
            className="analytics-theme-switch"
            onClick={toggleTheme}
            aria-label={
              theme === "dark"
                ? "Switch to light theme"
                : "Switch to dark theme"
            }
            title={
              theme === "dark"
                ? "Switch to light theme"
                : "Switch to dark theme"
            }
          >
            {theme === "dark" ? <SunIcon /> : <MoonIcon />}
          </button>
        </div>
        <div className="analytics-top-bar-right">
          <a
            className="analytics-bug-report"
            href={SITE_PRIVACY_PATH}
            data-testid="analytics-privacy-link"
          >
            Privacy
          </a>
          <BugReportLink
            className="analytics-bug-report"
            testId="analytics-report-bug"
          />
          <a className="analytics-home" href={back.href}>
            ← {back.label}
          </a>
        </div>
      </header>

      <main className="analytics-page" id="content">
        <div className="analytics-container">
          <header className="analytics-head">
            <h1>Analytics</h1>
            <p className="analytics-sub">
              First-party counts · UTC days · updated{" "}
              <time dateTime={summary?.generatedAt}>{generated}</time>
            </p>
          </header>

          {error && (
            <p className="analytics-error">
              Could not load analytics. If a dashboard key is set, append{" "}
              <code>?key=…</code> to the URL.{" "}
              <button
                type="button"
                onClick={() => setAttempt((value) => value + 1)}
              >
                Retry
              </button>
            </p>
          )}

          <dl className="analytics-metrics" aria-label="Totals">
            <Metric label="Unique visitors" value={summary?.totals.uv} />
            <Metric label="Page views" value={summary?.totals.pv} />
            <Metric label="Visitors today" value={summary?.today.uv} />
            <Metric label="Views today" value={summary?.today.pv} />
            {registeredAccounts !== null && (
              <Metric label="Registered accounts" value={registeredAccounts} />
            )}
          </dl>

          <section
            className="analytics-section"
            aria-labelledby="analytics-map-h"
          >
            <SectionHead
              title="Origins"
              id="analytics-map-h"
              aside="Map"
              meta={<p className="analytics-note">≈1° request buckets</p>}
            />
            <div style={{ aspectRatio: "360 / 142" }}>
              {summary && (
                <Suspense fallback={null}>
                  <WorldHeatmap points={summary.points} />
                </Suspense>
              )}
            </div>
          </section>

          <section
            className="analytics-section"
            aria-labelledby="analytics-chart-h"
          >
            <SectionHead
              title="Daily traffic"
              id="analytics-chart-h"
              meta={
                <>
                  <ul className="analytics-legend" aria-hidden="true">
                    <li>
                      <span className="analytics-swatch analytics-swatch--pv" />
                      Views
                    </li>
                    <li>
                      <span className="analytics-swatch analytics-swatch--uv" />
                      Visitors
                    </li>
                  </ul>
                  <span className="analytics-aside" aria-hidden="true">
                    {rangeDays === 1 ? "1 day" : `${rangeDays} days`}
                  </span>
                </>
              }
            />
            <form
              className="analytics-range"
              onSubmit={(event) => event.preventDefault()}
            >
              <label className="analytics-range-field">
                <span>From</span>
                <input
                  className="analytics-range-input"
                  type="date"
                  name="from"
                  value={from}
                  min={minDate}
                  max={maxDate}
                  onChange={(event) => setFrom(event.target.value)}
                  required
                />
              </label>
              <label className="analytics-range-field">
                <span>To</span>
                <input
                  className="analytics-range-input"
                  type="date"
                  name="to"
                  value={to}
                  min={minDate}
                  max={maxDate}
                  onChange={(event) => setTo(event.target.value)}
                  required
                />
              </label>
              <button
                type="button"
                className="analytics-range-reset"
                onClick={resetRange}
              >
                Last 90 days
              </button>
              <span className="analytics-range-hint">UTC</span>
            </form>
            <DailyChart days={visibleDays} />
          </section>

          <div className="analytics-cols">
            <section
              className="analytics-section"
              aria-labelledby="analytics-countries-h"
            >
              <SectionHead
                title="ISO 3166 Code"
                id="analytics-countries-h"
                aside="Top"
              />
              <BreakdownTable
                heading="Region"
                rows={summary?.countries ?? []}
                total={summary?.breakdownTotals.countries ?? { pv: 0, uv: 0 }}
                label={(row) =>
                  countryName((row as Summary["countries"][number]).code)
                }
                loading={!summary && !error}
                unavailable={error}
              />
              <p className="analytics-note">
                Hangzhou country lookups use GeoLite data from{" "}
                <a href="https://www.maxmind.com/">MaxMind</a> when available.
              </p>
            </section>
            <section
              className="analytics-section"
              aria-labelledby="analytics-sources-h"
            >
              <SectionHead
                title="Sources"
                id="analytics-sources-h"
                aside="Top"
              />
              <BreakdownTable
                heading="Source"
                rows={summary?.sources ?? []}
                total={summary?.breakdownTotals.sources ?? { pv: 0, uv: 0 }}
                label={(row) =>
                  sourceName((row as Summary["sources"][number]).source)
                }
                loading={!summary && !error}
                unavailable={error}
              />
            </section>
            <section
              className="analytics-section analytics-section--wide"
              aria-labelledby="analytics-pages-h"
            >
              <SectionHead title="Pages" id="analytics-pages-h" aside="Top" />
              <BreakdownTable
                heading="Path"
                rows={summary?.paths ?? []}
                total={summary?.breakdownTotals.pages ?? { pv: 0, uv: 0 }}
                label={(row) => {
                  const path = (row as Summary["paths"][number]).path;
                  return path === "__other__" ? "Other pages" : path;
                }}
                mono
                loading={!summary && !error}
                unavailable={error}
              />
            </section>
            <section
              className="analytics-section analytics-section--wide"
              aria-labelledby="analytics-load-h"
            >
              <SectionHead
                title="Page load"
                id="analytics-load-h"
                aside={`Last ${summary?.loadTimes?.days ?? 30} days`}
              />
              <LoadTimeTable
                loadTimes={summary?.loadTimes}
                loading={!summary && !error}
                unavailable={error}
              />
            </section>
            {summary?.agent && <AgentEdits agent={summary.agent} />}
          </div>
        </div>
      </main>
    </div>
  );
}

/** The tokenizer the MCP adapter estimates tool text with (#2795). */
const TOKENIZER = "o200k_base";
/** The first MCP release that names its tool calls (#2795). */
const TOOL_CALLS_SINCE_MCP = "0.17.138";
const percent = new Intl.NumberFormat("en", {
  style: "percent",
  maximumFractionDigits: 0,
});

/** A token count as read at a glance: "42,310", then "0.4 M", "11.8 M". */
function formatTokens(tokens: number): string {
  return tokens < 100_000
    ? fmt.format(tokens)
    : `${(tokens / 1_000_000).toFixed(1)} M`;
}

const BYTE_UNITS = ["B", "kB", "MB", "GB", "TB"] as const;
const bytesFmt = new Intl.NumberFormat("en", { maximumSignificantDigits: 3 });

/** A byte count in decimal units, to three figures: "41.2 MB". */
function formatBytes(bytes: number): string {
  let unit = 0;
  let value = bytes;
  while (value >= 1000 && unit < BYTE_UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${bytesFmt.format(value)} ${BYTE_UNITS[unit]}`;
}

/** A histogram bound in ms, as a reader takes it in: "≤ 0.3 s". */
function formatLoadTime(ms: number): string {
  if (ms <= 0) return "—";
  const seconds = ms / 1000;
  return `≤ ${seconds.toLocaleString("en-US", { maximumFractionDigits: 2 })} s`;
}

/**
 * How long counted page loads took, by region (#1581): the document's first
 * byte, and when the page was shown, as median and 75th percentile.
 */
function LoadTimeTable({
  loadTimes,
  loading,
  unavailable,
}: {
  loadTimes: Summary["loadTimes"];
  loading: boolean;
  unavailable: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const rows = loadTimes?.countries ?? [];
  const visibleRows = expanded ? rows : rows.slice(0, DEFAULT_BREAKDOWN_ROWS);
  const cells = (row: LoadTimeRow, label: string, strong = false) => (
    <tr key={label} className={strong ? "analytics-load-all" : undefined}>
      <td>{label}</td>
      <td className="num">{fmt.format(row.n)}</td>
      <td className="num">
        {formatLoadTime(row.ttfbP50)} · {formatLoadTime(row.ttfbP75)}
      </td>
      <td className="num">
        {formatLoadTime(row.shownP50)} · {formatLoadTime(row.shownP75)}
      </td>
    </tr>
  );
  return (
    <div className="analytics-breakdown">
      <div className="analytics-table-scroll">
        <table className="analytics-table" data-testid="analytics-load-table">
          <thead>
            <tr>
              <th scope="col">Region</th>
              <th scope="col" className="num">
                Page loads
              </th>
              <th scope="col" className="num">
                First byte (median · 75%)
              </th>
              <th scope="col" className="num">
                Page shown (median · 75%)
              </th>
            </tr>
          </thead>
          <tbody>
            {loading || unavailable || !loadTimes?.all ? (
              <tr>
                <td colSpan={4} className="analytics-empty">
                  {loading
                    ? "Loading…"
                    : unavailable
                      ? "Unavailable."
                      : "No data yet."}
                </td>
              </tr>
            ) : (
              <>
                {cells(loadTimes.all, "All regions", true)}
                {visibleRows.map((row) => cells(row, countryName(row.code)))}
              </>
            )}
          </tbody>
        </table>
      </div>
      {rows.length > DEFAULT_BREAKDOWN_ROWS ? (
        <button
          type="button"
          className="analytics-table-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <span>
            {expanded
              ? `Show top ${DEFAULT_BREAKDOWN_ROWS}`
              : `Show all ${rows.length}`}
          </span>
          <ChevronIcon expanded={expanded} />
        </button>
      ) : null}
    </div>
  );
}

function Metric({
  label,
  value,
}: {
  label: string;
  value: number | undefined;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value == null ? "—" : fmt.format(value)}</dd>
    </div>
  );
}

/** One figure of the Agent strip, with its value on each day. */
type AgentStripCell = {
  label: string;
  total: number;
  days: number[];
  note: string;
  format?: (value: number) => string;
};

/**
 * What agents did through the site (#2749): each figure over the window
 * above its days. Pointing at a day reads that day across the strip.
 */
function AgentEdits({ agent }: { agent: AgentSummary }) {
  const windowDays = dayCount(agent.from, agent.to);
  const span = windowDays === 1 ? "1 day" : `${windowDays} days`;
  const section = useRef<HTMLElement>(null);
  const [day, setDay] = useState<number | null>(null);
  // The section arrives with the figures, possibly after the browser looked
  // for /analytics#agent-edits; not every browser looks again.
  useEffect(() => {
    if (window.location.hash === "#agent-edits")
      section.current?.scrollIntoView();
  }, []);
  const traffic = agent.traffic?.all;
  const daily = (pick: (day: AgentDay) => number) => agent.days.map(pick);
  const cells: AgentStripCell[] = [
    {
      label: "Edits",
      total: agent.all.edits,
      days: daily((entry) => entry.all),
      note: "agent requests that changed a drawing",
    },
    {
      label: "Projects",
      total: agent.all.projects,
      days: daily((entry) => entry.projects),
      note: "drawings edited, one per owner",
    },
    {
      label: "Sessions",
      total: agent.all.sessions,
      days: daily((entry) => entry.sessions),
      note: "agent sessions that edited",
    },
  ];
  if (traffic)
    cells.push({
      label: "API requests",
      total: traffic.requests,
      days: daily((entry) => entry.traffic?.requests ?? 0),
      note: `${formatBytes(traffic.requestBytes)} in · ${formatBytes(traffic.responseBytes)} out`,
    });
  // Tool calls and their text come only from an MCP adapter that names them.
  if (traffic && traffic.toolCalls > 0)
    cells.push(
      {
        label: "MCP tool calls",
        total: traffic.toolCalls,
        days: daily((entry) => entry.traffic?.toolCalls ?? 0),
        note: `from MCP ${TOOL_CALLS_SINCE_MCP} on`,
      },
      {
        label: "Tool-text tokens (est.)",
        total: traffic.toolTextInputTokens + traffic.toolTextOutputTokens,
        days: daily(
          (entry) =>
            (entry.traffic?.toolTextInputTokens ?? 0) +
            (entry.traffic?.toolTextOutputTokens ?? 0),
        ),
        note: `${formatTokens(traffic.toolTextInputTokens)} in · ${formatTokens(traffic.toolTextOutputTokens)} out · ${TOKENIZER}`,
        format: formatTokens,
      },
    );
  const date = day === null ? undefined : agent.days[day]?.date;
  return (
    <section
      ref={section}
      className="analytics-section analytics-section--wide"
      id="agent-edits"
      aria-labelledby="analytics-agent-h"
    >
      <SectionHead
        title="Agents"
        id="analytics-agent-h"
        aside={`Last ${span}`}
      />
      <dl
        className="analytics-agent-strip"
        data-testid="analytics-agent-strip"
        data-day={date}
        onPointerLeave={() => setDay(null)}
      >
        {cells.map((cell) => {
          const format = cell.format ?? ((value: number) => fmt.format(value));
          return (
            <div className="analytics-agent-cell" key={cell.label}>
              <dt>
                {cell.label}
                {date && (
                  <span className="analytics-agent-day">
                    {date.slice(5)}
                    {date === agent.to ? " so far" : ""}
                  </span>
                )}
              </dt>
              <dd className="analytics-agent-figure">
                {format(day === null ? cell.total : (cell.days[day] ?? 0))}
              </dd>
              <dd>
                <AgentSpark
                  label={`${cell.label} per day`}
                  days={cell.days}
                  dates={agent.days.map((entry) => entry.date)}
                  format={format}
                  active={day}
                  onDay={setDay}
                />
              </dd>
              <dd className="analytics-agent-note">{cell.note}</dd>
            </div>
          );
        })}
      </dl>
      {traffic && <AgentClients agent={agent} />}
      <p className="analytics-note analytics-agent-foot">
        {agent.from} – {agent.to} UTC · every agent session, except browsers
        that opt out · local-folder agents never reach the site
      </p>
    </section>
  );
}

const SPARK_WIDTH = 240;
const SPARK_HEIGHT = 36;
/** The widest a day's bar grows, in spark units, however few days there are. */
const SPARK_BAR = 12;

/** A figure's days as bars; today's, still counting, is drawn faint. */
function AgentSpark({
  label,
  days,
  dates,
  format,
  active,
  onDay,
}: {
  label: string;
  days: number[];
  dates: string[];
  format: (value: number) => string;
  active: number | null;
  onDay: (day: number) => void;
}) {
  const max = Math.max(1, ...days);
  const slot = SPARK_WIDTH / Math.max(1, days.length);
  const bar = Math.min(slot - 3, SPARK_BAR);
  return (
    <svg
      className="analytics-agent-spark"
      viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`${label}: ${days.map((value, index) => `${dates[index]} ${format(value)}`).join(", ")}`}
    >
      {days.map((value, index) => {
        const height =
          value > 0 ? Math.max(2, (value / max) * (SPARK_HEIGHT - 2)) : 0;
        return (
          <g key={dates[index]} onPointerEnter={() => onDay(index)}>
            {height > 0 && (
              <rect
                className={[
                  "analytics-agent-bar",
                  index === days.length - 1 ? "is-today" : "",
                  index === active ? "is-active" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                x={index * slot + (slot - bar) / 2}
                y={SPARK_HEIGHT - height}
                width={bar}
                height={height}
                rx={1.5}
              />
            )}
            <rect
              className="analytics-agent-hit"
              x={index * slot}
              y={0}
              width={slot}
              height={SPARK_HEIGHT}
            />
          </g>
        );
      })}
      <line
        className="analytics-agent-base"
        x1={0}
        x2={SPARK_WIDTH}
        y1={SPARK_HEIGHT - 0.5}
        y2={SPARK_HEIGHT - 0.5}
      />
    </svg>
  );
}

/**
 * Which clients the requests came from, over the days since the relay first
 * told them apart; absent until it has.
 */
function AgentClients({ agent }: { agent: AgentSummary }) {
  const first = agent.days.findIndex(
    (entry) => (entry.traffic?.mcpRequests ?? 0) > 0,
  );
  if (first < 0) return null;
  const sum = { requests: 0, mcp: 0, legacy: 0 };
  for (const entry of agent.days.slice(first)) {
    sum.requests += entry.traffic?.requests ?? 0;
    sum.mcp += entry.traffic?.mcpRequests ?? 0;
    sum.legacy += entry.traffic?.legacyMcpRequests ?? 0;
  }
  const clients = [
    {
      key: "current",
      label: `MCP ${TOOL_CALLS_SINCE_MCP}+`,
      requests: sum.mcp - sum.legacy,
    },
    { key: "legacy", label: "Older MCP", requests: sum.legacy },
    { key: "http", label: "Direct HTTP", requests: sum.requests - sum.mcp },
  ];
  const since = agent.days[first]!.date;
  return (
    <div className="analytics-agent-clients">
      <span>
        Requests by client
        {since !== agent.from && ` since ${since}`}
      </span>
      <div className="analytics-agent-mix" aria-hidden="true">
        {clients.map(
          (client) =>
            client.requests > 0 && (
              <span
                key={client.key}
                className={`is-${client.key}`}
                style={{ flexGrow: client.requests }}
              />
            ),
        )}
      </div>
      <ul className="analytics-agent-keys">
        {clients.map((client) => (
          <li key={client.key} className={`is-${client.key}`}>
            {client.label}{" "}
            <b>{percent.format(client.requests / Math.max(1, sum.requests))}</b>
          </li>
        ))}
      </ul>
    </div>
  );
}

function SectionHead({
  title,
  id,
  aside,
  meta,
}: {
  title: string;
  id: string;
  aside?: string;
  meta?: ReactNode;
}) {
  return (
    <div className="analytics-section-head">
      <h2 id={id}>{title}</h2>
      <div className="analytics-section-head-meta">
        {meta}
        {aside && (
          <span className="analytics-aside" aria-hidden="true">
            {aside}
          </span>
        )}
      </div>
    </div>
  );
}

function DailyChart({ days }: { days: DayRow[] }) {
  return (
    <BarChart
      label="Daily page views and unique visitors"
      bars={days.map((day) => ({
        date: day.date,
        wide: day.pv,
        narrow: day.uv,
        title: `${day.date}: ${fmt.format(day.pv)} views, ${fmt.format(day.uv)} visitors`,
      }))}
    />
  );
}

/**
 * The page's daily bars: a wide translucent bar and, inside it, a narrow
 * solid one for its part; a bar without a part is drawn solid. With `slots`,
 * the bars end a frame of that many days, so a few days stay slim instead of
 * filling the width.
 */
function BarChart({
  bars,
  label,
  width = 900,
  height = 220,
  slots = 0,
}: {
  bars: { date: string; wide: number; narrow?: number; title: string }[];
  label: string;
  /** About the drawn size, so the dates keep the page's type size. */
  width?: number;
  height?: number;
  slots?: number;
}) {
  const padTop = 16;
  const padBottom = 22;
  const padX = 2;
  const plotHeight = height - padTop - padBottom;

  if (!bars.length) {
    return (
      <svg
        className="analytics-chart"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={label}
      >
        <text
          className="analytics-chart-tick"
          x={width / 2}
          y={height / 2}
          textAnchor="middle"
        >
          No days in this range
        </text>
      </svg>
    );
  }

  const max = Math.max(1, ...bars.map((bar) => bar.wide));
  const offset = Math.max(0, slots - bars.length);
  const slot = (width - padX * 2) / (offset + bars.length);
  const center = (index: number) => padX + (offset + index + 0.5) * slot;
  // In a frame the dates sit under their bars; the first is left out where
  // it would run into the last.
  const framedTicks = [
    ...(bars.length > 1 && center(0) < width - 90
      ? [{ index: 0, x: center(0), anchor: "middle" as const }]
      : []),
    { index: bars.length - 1, x: width, anchor: "end" as const },
  ];
  const ticks = offset
    ? framedTicks
    : bars.length === 1
      ? [{ index: 0, x: width / 2, anchor: "middle" as const }]
      : bars.length === 2
        ? [
            { index: 0, x: 0, anchor: "start" as const },
            { index: 1, x: width, anchor: "end" as const },
          ]
        : [
            { index: 0, x: 0, anchor: "start" as const },
            {
              index: Math.floor(bars.length / 2),
              x: width / 2,
              anchor: "middle" as const,
            },
            { index: bars.length - 1, x: width, anchor: "end" as const },
          ];

  return (
    <svg
      className="analytics-chart"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={label}
    >
      {bars.map((bar, index) => {
        const wideHeight = (bar.wide / max) * plotHeight;
        const part = bar.narrow ?? 0;
        const narrowHeight = (part / max) * plotHeight;
        const x = padX + (offset + index) * slot;
        return (
          <g key={bar.date}>
            <rect
              className={
                bar.narrow === undefined
                  ? "analytics-chart-bar-uv"
                  : "analytics-chart-bar-pv"
              }
              x={x + slot * 0.18}
              y={height - padBottom - wideHeight}
              width={slot * 0.64}
              height={Math.max(wideHeight, bar.wide > 0 ? 1.25 : 0)}
            >
              <title>{bar.title}</title>
            </rect>
            {part > 0 && (
              <rect
                className="analytics-chart-bar-uv"
                x={x + slot * 0.34}
                y={height - padBottom - narrowHeight}
                width={slot * 0.32}
                height={Math.max(narrowHeight, 1.25)}
              >
                <title>{bar.title}</title>
              </rect>
            )}
          </g>
        );
      })}
      <line
        className="analytics-chart-axis"
        x1="0"
        x2={width}
        y1={height - padBottom}
        y2={height - padBottom}
      />
      <text className="analytics-chart-tick" x="0" y={padTop - 2}>
        {fmt.format(max)}
      </text>
      {ticks.map((tick) => (
        <text
          key={`${tick.index}-${tick.anchor}`}
          className="analytics-chart-tick"
          x={tick.x}
          y={height - 4}
          textAnchor={tick.anchor}
        >
          {bars[tick.index]!.date.slice(5)}
        </text>
      ))}
    </svg>
  );
}

function BreakdownTable<T extends BreakdownRow>({
  heading,
  rows,
  total,
  label,
  mono = false,
  loading,
  unavailable,
}: {
  heading: string;
  rows: T[];
  total: BreakdownTotal;
  label: (row: T) => string;
  mono?: boolean;
  loading: boolean;
  unavailable: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const tableId = useId();
  const canExpand = rows.length > DEFAULT_BREAKDOWN_ROWS;
  const visibleRows = expanded ? rows : rows.slice(0, DEFAULT_BREAKDOWN_ROWS);

  return (
    <div className="analytics-breakdown">
      <div className="analytics-table-scroll">
        <table className="analytics-table" id={tableId}>
          <thead>
            <tr>
              <th scope="col">{heading}</th>
              <th scope="col" className="num">
                Unique Visitors
              </th>
              <th scope="col" className="num">
                Page Views
              </th>
            </tr>
          </thead>
          <tbody>
            {loading || unavailable || rows.length === 0 ? (
              <tr>
                <td colSpan={3} className="analytics-empty">
                  {loading
                    ? "Loading…"
                    : unavailable
                      ? "Unavailable."
                      : "No data yet."}
                </td>
              </tr>
            ) : (
              visibleRows.map((row, index) => {
                const metric = rowMetrics(row);
                return (
                  <tr key={`${label(row)}-${index}`}>
                    <td className={mono ? "mono" : undefined}>{label(row)}</td>
                    <MetricCell value={metric.uv} total={total.uv} />
                    <MetricCell value={metric.pv} total={total.pv} />
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      {canExpand && (
        <button
          type="button"
          className="analytics-table-toggle"
          aria-controls={tableId}
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <span>
            {expanded
              ? `Show top ${DEFAULT_BREAKDOWN_ROWS}`
              : `Show all ${rows.length}`}
          </span>
          <ChevronIcon expanded={expanded} />
        </button>
      )}
    </div>
  );
}

function MetricCell({ value, total }: { value: number; total: number }) {
  const percentage = total > 0 ? (value / total) * 100 : 0;
  return (
    <td className="num analytics-metric">
      <span>{fmt.format(value)}</span>
      <span className="analytics-metric-distribution">
        {percentage.toFixed(1)}%
      </span>
    </td>
  );
}

function countryName(code: string): string {
  if (code === "__other__") return "Other regions";
  if (code === "T1") return "Tor network";
  if (code === "XX") return "Unknown";
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}

function ChevronIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={expanded ? "is-expanded" : undefined}
    >
      <path d="m7 10 5 5 5-5" />
    </svg>
  );
}

function sourceName(source: string): string {
  return (
    SOURCE_LABELS[source] ??
    (source.startsWith("ref:") ? source.slice(4) : source)
  );
}

function MoonIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 14.3A8.5 8.5 0 0 1 9.7 3a7 7 0 1 0 11.3 11.3Z" />
    </svg>
  );
}

function SunIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
    </svg>
  );
}
