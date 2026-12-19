import {
  AnalyticsReplication,
  ANALYTICS_SYNC_TABLES,
  ANALYTICS_SYNC_RETENTION_DAYS,
  AnalyticsSyncError,
} from "./replication";
import { seedLegacyAnalytics } from "./legacy-baseline";
import { analyticsBackupSchema, AnalyticsBackups } from "./backup";
import { FIXED_PAGE_PATHS } from "../src/page-routes";

/**
 * These values locate the already-deployed analytics namespace and identify
 * returning browsers. Changing one starts a separate data or visitor history.
 */
export const ANALYTICS_PERSISTENCE_IDENTITY = {
  binding: "ANALYTICS",
  durableObjectClass: "AnalyticsDO",
  objectName: "global",
  visitorCookie: "canvas_vid",
  routes: ["/api/track", "/api/stats", "/api/analytics"],
} as const;

/** Remembers that a browser asked not to be counted. */
export const ANALYTICS_OPT_OUT_COOKIE = "canvas_optout";

/**
 * The 30-minute source cookie the analytics once set. A visit's source now
 * stays with the day's visit on the server, and a request that still
 * carries the cookie gets it back expired.
 */
export const RETIRED_ANALYTICS_COOKIES = ["canvas_sid"] as const;

const VISITOR_COOKIE = ANALYTICS_PERSISTENCE_IDENTITY.visitorCookie;
/**
 * One year from the first visit and never renewed: within the 13 months
 * audience-measurement rules allow a counting cookie.
 */
export const VISITOR_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;
/** Thirteen months, the longest those rules allow. */
export const OPT_OUT_COOKIE_MAX_AGE = 60 * 60 * 24 * 396;
/**
 * Baseline expiry after the non-renewing cookie expires. The authority
 * adds its delivery allowance before retiring the hash; totals keep it.
 */
const VISITOR_ID_RETENTION_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETAINED_DAYS = 400;
const DURABLE_OBJECT_NAME = ANALYTICS_PERSISTENCE_IDENTITY.objectName;
const OTHER_KEY = "__other__";
const MAX_BREAKDOWN_ROWS = 256;
const MAX_POINT_ROWS = 2000;
/** A SHA-256 visitor hash, or an HMAC-SHA-256 Agent session or project. */
const HASH_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Upper bounds, in milliseconds, of the page-load histogram (#1581): fine
 * where pages usually load, coarse in the tail; the last bucket is open.
 * Only counts per day, country and bucket are kept, never a visitor.
 */
export const LOAD_TIME_BUCKETS_MS = [
  100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1250, 1500, 1750, 2000,
  2500, 3000, 3500, 4000, 5000, 6000, 8000, 10000, 15000, 20000, 30000, 60000,
] as const;
/** The window the page-load table summarizes. */
export const LOAD_TIME_DAYS = 30;
/** The longest time a page-load report may carry. */
export const MAX_LOAD_TIME_MS = 600_000;
/**
 * The window over which Agent projects and sessions are each counted once,
 * and within which a delivered tally's day must fall (#2749).
 */
export const AGENT_WINDOW_DAYS = 30;
/** The most UTC days, ending today, that Agent figures are listed for. */
export const AGENT_LISTED_DAYS = 98;
/**
 * Agent session and project hashes outlive the window by the regional
 * delivery allowance, then only per-day counts per cohort remain.
 */
export const AGENT_HASH_RETENTION_DAYS =
  AGENT_WINDOW_DAYS + ANALYTICS_SYNC_RETENTION_DAYS;
/** The most edits one session's tally for a day and project carries. */
export const MAX_AGENT_EDITS = 1_000_000;

const BREAKDOWN_TABLES = {
  countries: "analytics_countries",
  sources: "analytics_sources",
  pages: "analytics_pages",
} as const;

type SqlResult<T> = Iterable<T> & {
  one(): T;
  toArray(): T[];
};

export type SqlStorage = {
  exec<T>(query: string, ...bindings: unknown[]): SqlResult<T>;
};

export type DurableObjectStateLike = {
  storage: {
    sql: SqlStorage;
    transactionSync<T>(callback: () => T): T;
    setAlarm(time: number): Promise<void>;
  };
};

export type DurableObjectNamespaceLike = {
  getByName(name: string): {
    fetch(input: string, init?: RequestInit): Promise<Response>;
  };
};

export type VisitStats = { pv: number; uv: number };

export type PageViewEvent = {
  visitorHash: string;
  path: string;
  country: string;
  lat: number | null;
  lng: number | null;
  source: string;
};

/** One page load: when its first byte arrived, and when it was shown. */
export type PageLoadEvent = {
  country: string;
  /** Navigation start to the document's first byte, in ms. */
  ttfb: number;
  /** Navigation start to the largest paint (or the load event), in ms. */
  shown: number;
};

/** Medians and 75th percentiles, as histogram bucket upper bounds in ms. */
export type LoadTimeRow = {
  code: string;
  n: number;
  ttfbP50: number;
  ttfbP75: number;
  shownP50: number;
  shownP75: number;
};

/**
 * One session's absolute edit count for one UTC day and project copy
 * (#2749). Hashes are keyed HMACs; the cohort is all that is kept of who.
 */
/** Who a counted Agent session belongs to; only this is kept of who. */
export type AgentCohort = "team" | "external";

export type AgentTally = {
  day: string;
  session: string;
  project: string;
  cohort: AgentCohort;
  edits: number;
};

/**
 * One session's absolute Agent traffic for one UTC day (#2794): its requests,
 * their bytes, (from #2795) tool calls and tool-text token estimates, and
 * which of the requests came through an MCP adapter.
 */
export type AgentTrafficTotals = {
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

/** The client totals a relay older than them leaves out; they read as 0. */
const AGENT_CLIENT_FIELDS = [
  "mcpRequests",
  "legacyMcpRequests",
] as const satisfies (keyof AgentTrafficTotals)[];

/** The totals a relay sends for a session's day. */
export type AgentTrafficSent = Omit<
  AgentTrafficTotals,
  (typeof AGENT_CLIENT_FIELDS)[number]
> &
  Partial<Pick<AgentTrafficTotals, (typeof AGENT_CLIENT_FIELDS)[number]>>;

export type AgentTrafficTally = {
  day: string;
  session: string;
  cohort: AgentCohort;
} & AgentTrafficSent;

/** Each traffic total and the column that keeps it. */
const AGENT_TRAFFIC_COLUMNS = {
  requests: "requests",
  requestBytes: "request_bytes",
  responseBytes: "response_bytes",
  toolCalls: "tool_calls",
  toolCallRequests: "tool_call_requests",
  toolTextInputTokens: "tool_text_input_tokens",
  toolTextOutputTokens: "tool_text_output_tokens",
  mcpRequests: "mcp_requests",
  legacyMcpRequests: "legacy_mcp_requests",
} as const satisfies Record<keyof AgentTrafficTotals, string>;
const AGENT_TRAFFIC_FIELDS = Object.keys(
  AGENT_TRAFFIC_COLUMNS,
) as (keyof AgentTrafficTotals)[];
const AGENT_TRAFFIC_COLUMN_NAMES = AGENT_TRAFFIC_FIELDS.map(
  (field) => AGENT_TRAFFIC_COLUMNS[field],
);
const NO_AGENT_TRAFFIC = Object.fromEntries(
  AGENT_TRAFFIC_FIELDS.map((field) => [field, 0]),
) as AgentTrafficTotals;

export type AgentFigures = {
  projects: number;
  edits: number;
  sessions: number;
};

export type AgentSummary = {
  /** The first day collected. */
  since: string;
  /**
   * The first day listed: the list ends on `to` and holds at most
   * AGENT_LISTED_DAYS days, none before `since`.
   */
  from: string;
  to: string;
  /**
   * Both cohorts: edits on every day since `since`; projects and sessions
   * each counted once over the last AGENT_WINDOW_DAYS days.
   */
  all: AgentFigures;
  external: AgentFigures;
  /**
   * Each day from `from`: its edits per cohort, and its projects, sessions
   * and traffic; a day whose hashes are gone counts projects per cohort.
   */
  days: AgentDay[];
  /**
   * Present once Agent traffic has been collected (#2794): every day since,
   * `all` summing both cohorts.
   */
  traffic?: { all: AgentTrafficTotals; external: AgentTrafficTotals };
};

export type AgentDay = {
  date: string;
  all: number;
  external: number;
  projects: number;
  sessions: number;
  /** Both cohorts; present once Agent traffic has been collected. */
  traffic?: AgentTrafficTotals;
};

export type AnalyticsSummary = {
  generatedAt: string;
  totals: VisitStats;
  today: { date: string; pv: number; uv: number };
  days: { date: string; pv: number; uv: number }[];
  countries: { code: string; pv: number; uv: number }[];
  points: { lat: number; lng: number; count: number }[];
  paths: { path: string; pv: number; uv: number }[];
  sources: { source: string; pv: number; uv: number }[];
  breakdownStartedAt: string;
  breakdownTotals: {
    countries: VisitStats;
    sources: VisitStats;
    pages: VisitStats;
  };
  /** Page loads over the last LOAD_TIME_DAYS days (#1581). */
  loadTimes: {
    days: number;
    all: LoadTimeRow | null;
    countries: LoadTimeRow[];
  };
  /** Present once Agent edits have been collected (#2749). */
  agent?: AgentSummary;
};

type BreakdownRow = {
  dimension_key: string;
  pv: number;
  uv: number;
};

type DailyViewsRow = { day: number; views: number };
type DailyVisitorsRow = { day: number; visitors: number };
type PointRow = { lat: number; lng: number; count: number };

const META = {
  /** Every visitor ever counted; deleting a dead id leaves it unchanged. */
  visitorTotal: "visitor_total",
  /** The day finished days were last turned into counts. */
  rolledUpDay: "rolled_up_day",
  /** The first UTC day an Agent edit or Agent traffic was collected for. */
  agentSince: "agent_since_day",
  /** The first UTC day Agent traffic was collected for. */
  agentTrafficSince: "agent_traffic_since_day",
} as const;

export class AnalyticsDO {
  private readonly sql: SqlStorage;
  private readonly replication: AnalyticsReplication;
  private readonly backups: AnalyticsBackups;

  constructor(private readonly state: DurableObjectStateLike) {
    this.sql = state.storage.sql;
    this.initializeSchema();
    this.replication = new AnalyticsReplication(state, {
      snapshot: () => this.backupSnapshot(false),
      summary: () => this.readAnalyticsSummary(),
      apply: (event) => {
        if (event.kind === "hit" && isValidEvent(event.payload))
          this.recordHit(event.payload, event.collectedAt);
        else if (event.kind === "load" && isValidLoadEvent(event.payload))
          this.recordLoad(event.payload, event.collectedAt);
        else if (
          event.kind === "agent" &&
          isValidAgentTally(event.payload, event.collectedAt)
        )
          this.recordAgentTally(event.payload, event.collectedAt);
        else if (
          event.kind === "agent-traffic" &&
          isValidAgentTraffic(event.payload, event.collectedAt)
        )
          this.recordAgentTraffic(event.payload, event.collectedAt);
        else throw new AnalyticsSyncError("invalid-event", 400);
      },
      seed: (snapshot, minimumDay) =>
        seedLegacyAnalytics(
          this.sql,
          snapshot,
          LOAD_TIME_BUCKETS_MS.length,
          minimumDay,
        ),
    });
    this.backups = new AnalyticsBackups(state.storage, this.backupTables());
  }

  private initializeSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS visitors (
        visitor_hash TEXT PRIMARY KEY,
        last_seen_day INTEGER NOT NULL
      ) WITHOUT ROWID
    `);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_visitors_last_seen_day
      ON visitors(last_seen_day)
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS daily_views (
        day INTEGER PRIMARY KEY,
        views INTEGER NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS daily_visitors (
        day INTEGER NOT NULL,
        visitor_hash TEXT NOT NULL,
        PRIMARY KEY (day, visitor_hash)
      ) WITHOUT ROWID
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS analytics_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) WITHOUT ROWID
    `);
    for (const table of Object.values(BREAKDOWN_TABLES)) {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS ${table} (
          dimension_key TEXT PRIMARY KEY,
          pv INTEGER NOT NULL,
          uv INTEGER NOT NULL
        ) WITHOUT ROWID
      `);
    }
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS analytics_points (
        lat INTEGER NOT NULL,
        lng INTEGER NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (lat, lng)
      ) WITHOUT ROWID
    `);
    this.sql.exec(
      "INSERT OR IGNORE INTO analytics_meta(key, value) VALUES ('breakdown_started_at', ?)",
      new Date().toISOString(),
    );
    // Finished days keep only their visitor count; their hashes go.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS daily_visitor_counts (
        day INTEGER PRIMARY KEY,
        visitors INTEGER NOT NULL
      )
    `);
    try {
      // Additive: each visitor's first source of the day.
      this.sql.exec("ALTER TABLE daily_visitors ADD COLUMN source TEXT");
    } catch {
      // Column already present.
    }
    // Page-load histogram (#1581): counts per day, country, metric, bucket.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS load_times (
        day INTEGER NOT NULL,
        country TEXT NOT NULL,
        metric TEXT NOT NULL,
        bucket INTEGER NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (day, country, metric, bucket)
      ) WITHOUT ROWID
    `);
    // Agent edits (#2749): each session's absolute count per day and
    // project copy, the first cohort kept. Retired days keep only counts per
    // cohort, which the totals and the days listed read on.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS agent_tallies (
        day INTEGER NOT NULL,
        session_hash TEXT NOT NULL,
        project_hash TEXT NOT NULL,
        cohort TEXT NOT NULL,
        edits INTEGER NOT NULL,
        PRIMARY KEY (day, session_hash, project_hash)
      ) WITHOUT ROWID
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS agent_day_counts (
        day INTEGER NOT NULL,
        cohort TEXT NOT NULL,
        edits INTEGER NOT NULL,
        sessions INTEGER NOT NULL,
        projects INTEGER NOT NULL,
        PRIMARY KEY (day, cohort)
      ) WITHOUT ROWID
    `);
    // Agent traffic (#2794): each session's absolute totals per day, the
    // first cohort kept; retired days keep only per-cohort sums.
    const trafficColumns = AGENT_TRAFFIC_COLUMN_NAMES.map(
      (column) => `${column} INTEGER NOT NULL`,
    ).join(",\n        ");
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS agent_traffic (
        day INTEGER NOT NULL,
        session_hash TEXT NOT NULL,
        cohort TEXT NOT NULL,
        ${trafficColumns},
        PRIMARY KEY (day, session_hash)
      ) WITHOUT ROWID
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS agent_traffic_day_counts (
        day INTEGER NOT NULL,
        cohort TEXT NOT NULL,
        sessions INTEGER NOT NULL,
        ${trafficColumns},
        PRIMARY KEY (day, cohort)
      ) WITHOUT ROWID
    `);
    // Additive: the client totals, 0 for traffic counted before them.
    for (const table of ["agent_traffic", "agent_traffic_day_counts"])
      for (const field of AGENT_CLIENT_FIELDS) {
        try {
          this.sql.exec(
            `ALTER TABLE ${table} ADD COLUMN ${AGENT_TRAFFIC_COLUMNS[field]} INTEGER NOT NULL DEFAULT 0`,
          );
        } catch {
          // Column already present.
        }
      }
    // The total was the size of `visitors`. Dead ids are now deleted from
    // it, so the total becomes a counter, starting from that size once.
    this.sql.exec(
      `INSERT OR IGNORE INTO analytics_meta(key, value)
       SELECT ?, CAST(COUNT(*) AS TEXT) FROM visitors`,
      META.visitorTotal,
    );
  }

  /**
   * Once a day, on its first request: turn the finished days' hashes into
   * counts and delete the ids whose cookies have expired.
   */
  private rollUpFinishedDays(today: number): void {
    if (this.meta(META.rolledUpDay) === String(today)) return;
    const allowance =
      this.replication.mode() === "authority"
        ? ANALYTICS_SYNC_RETENTION_DAYS - 1
        : 0;
    const retireBefore = today - allowance;
    this.state.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO daily_visitor_counts(day, visitors)
         SELECT day, COUNT(*) FROM daily_visitors WHERE day < ? GROUP BY day
         ON CONFLICT(day) DO UPDATE SET visitors = visitors + excluded.visitors`,
        retireBefore,
      );
      this.sql.exec("DELETE FROM daily_visitors WHERE day < ?", retireBefore);
      this.sql.exec(
        "DELETE FROM visitors WHERE last_seen_day < ?",
        today - VISITOR_ID_RETENTION_DAYS - allowance,
      );
      this.sql.exec(
        "DELETE FROM load_times WHERE day < ?",
        today - RETAINED_DAYS,
      );
      const agentBefore = today - (AGENT_HASH_RETENTION_DAYS - 1);
      this.sql.exec(
        `INSERT INTO agent_day_counts(day, cohort, edits, sessions, projects)
         SELECT day, cohort, SUM(edits), COUNT(DISTINCT session_hash),
           COUNT(DISTINCT project_hash)
         FROM agent_tallies WHERE day < ? GROUP BY day, cohort
         ON CONFLICT(day, cohort) DO UPDATE SET
           edits = edits + excluded.edits,
           sessions = sessions + excluded.sessions,
           projects = projects + excluded.projects`,
        agentBefore,
      );
      this.sql.exec("DELETE FROM agent_tallies WHERE day < ?", agentBefore);
      const trafficColumns = AGENT_TRAFFIC_COLUMN_NAMES;
      this.sql.exec(
        `INSERT INTO agent_traffic_day_counts(day, cohort, sessions, ${trafficColumns.join(", ")})
         SELECT day, cohort, COUNT(*), ${trafficColumns.map((column) => `SUM(${column})`).join(", ")}
         FROM agent_traffic WHERE day < ? GROUP BY day, cohort
         ON CONFLICT(day, cohort) DO UPDATE SET sessions = sessions + excluded.sessions,
           ${trafficColumns.map((column) => `${column} = ${column} + excluded.${column}`).join(", ")}`,
        agentBefore,
      );
      this.sql.exec("DELETE FROM agent_traffic WHERE day < ?", agentBefore);
      this.setMeta(META.rolledUpDay, String(today));
    });
  }

  private meta(key: string): string | null {
    return (
      this.sql
        .exec<{
          value: string;
        }>("SELECT value FROM analytics_meta WHERE key = ?", key)
        .toArray()[0]?.value ?? null
    );
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec(
      `INSERT INTO analytics_meta(key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key,
      value,
    );
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // A backup must preserve even the identities due for daily retirement.
    if (request.method === "GET" && url.pathname === "/backup") {
      return this.backup();
    }
    if (url.pathname === "/backup/v2") return this.backups.fetch(request);
    // Background traffic alone must honor the authority retention policy.
    if (this.replication.mode() === "authority")
      this.rollUpFinishedDays(utcDay(Date.now()));
    const syncResponse = await this.replication.fetch(request);
    if (syncResponse) return syncResponse;
    // The day's first request, counted or not, retires the finished days.
    this.rollUpFinishedDays(utcDay(Date.now()));
    if (request.method === "POST" && url.pathname === "/hit") {
      const event = (await request
        .json()
        .catch(() => null)) as PageViewEvent | null;
      if (!isValidEvent(event)) {
        return Response.json(
          { error: "Invalid analytics event" },
          { status: 400 },
        );
      }
      this.recordHit(event, Date.now());
      return Response.json({
        ...(this.replication.summary()?.totals ?? this.readStats()),
        scope: "all",
      });
    }
    if (request.method === "POST" && url.pathname === "/load") {
      const event = (await request
        .json()
        .catch(() => null)) as PageLoadEvent | null;
      if (!isValidLoadEvent(event)) {
        return Response.json(
          { error: "Invalid page-load event" },
          { status: 400 },
        );
      }
      this.recordLoad(event, Date.now());
      return new Response(null, { status: 204 });
    }
    if (request.method === "POST" && url.pathname === "/agent") {
      const now = Date.now();
      const tally: unknown = await request.json().catch(() => null);
      if (!isValidAgentTally(tally, now)) {
        return Response.json({ error: "Invalid Agent tally" }, { status: 400 });
      }
      this.recordAgentTally(tally, now);
      return new Response(null, { status: 204 });
    }
    if (request.method === "POST" && url.pathname === "/agent-traffic") {
      const now = Date.now();
      const tally: unknown = await request.json().catch(() => null);
      if (!isValidAgentTraffic(tally, now)) {
        return Response.json(
          { error: "Invalid Agent traffic" },
          { status: 400 },
        );
      }
      this.recordAgentTraffic(tally, now);
      return new Response(null, { status: 204 });
    }
    if (request.method === "GET" && url.pathname === "/stats") {
      return Response.json({
        ...(this.replication.summary()?.totals ?? this.readStats()),
        scope: "all",
      });
    }
    if (request.method === "GET" && url.pathname === "/analytics") {
      return Response.json(
        this.replication.summary() ?? this.readAnalyticsSummary(),
      );
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  alarm(): Promise<void> {
    return this.backups.expire();
  }

  private backupTables(includeSync = true): string[] {
    return [
      "visitors",
      "daily_views",
      "daily_visitors",
      "analytics_meta",
      "analytics_countries",
      "analytics_sources",
      "analytics_pages",
      "analytics_points",
      "daily_visitor_counts",
      "load_times",
      "agent_tallies",
      "agent_day_counts",
      "agent_traffic",
      "agent_traffic_day_counts",
      ...(includeSync ? ANALYTICS_SYNC_TABLES : []),
    ];
  }

  private backupSnapshot(includeSync = true) {
    const tables = this.backupTables(includeSync);
    return this.state.storage.transactionSync(() => {
      // Bound native-query results before copying any table into JS memory.
      let rowCount = 0;
      let rowBytes = 0;
      for (const table of tables) {
        const columns = this.sql
          .exec<{ name: string }>(`PRAGMA table_info("${table}")`)
          .toArray();
        const fields = columns
          .map(
            ({ name }) =>
              `'${name.replaceAll("'", "''")}', "${name.replaceAll('"', '""')}"`,
          )
          .join(",");
        const size = this.sql
          .exec<{ rows: number; bytes: number }>(
            `SELECT COUNT(*) AS rows, COALESCE(SUM(length(CAST(json_object(${fields}) AS BLOB))), 0) AS bytes FROM "${table}"`,
          )
          .one();
        rowCount += Number(size.rows);
        rowBytes += Number(size.bytes);
        if (rowCount > 50_000 || rowBytes > 8 * 1024 * 1024) return null;
      }
      return {
        format: "canvas-analytics-backup-v1",
        capturedAt: new Date().toISOString(),
        schema: analyticsBackupSchema(this.sql, tables),
        tables: Object.fromEntries(
          tables.map((table) => [
            table,
            this.sql.exec(`SELECT * FROM "${table}"`).toArray(),
          ]),
        ),
      };
    });
  }

  private backup(): Response {
    const snapshot = this.backupSnapshot();
    if (!snapshot)
      return Response.json({ error: "backup-too-large" }, { status: 413 });
    const body = JSON.stringify(snapshot);
    if (new TextEncoder().encode(body).length > 8 * 1024 * 1024)
      return Response.json({ error: "backup-too-large" }, { status: 413 });
    return new Response(body, {
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    });
  }

  private recordHit(event: PageViewEvent, now: number): void {
    const today = utcDay(now);
    this.state.storage.transactionSync(() => {
      const knownVisitor = this.sql
        .exec<{ visitor_hash: string }>(
          "SELECT visitor_hash FROM visitors WHERE visitor_hash = ?",
          event.visitorHash,
        )
        .toArray()[0];
      const uvDelta = knownVisitor ? 0 : 1;
      const seenToday = this.sql
        .exec<{ source: string | null }>(
          "SELECT source FROM daily_visitors WHERE day = ? AND visitor_hash = ?",
          today,
          event.visitorHash,
        )
        .toArray()[0];
      // A visitor keeps the day's first source, as the retired session
      // cookie kept it for half an hour.
      const source = seenToday?.source ?? event.source;

      this.sql.exec(
        `INSERT INTO daily_views(day, views) VALUES (?, 1)
         ON CONFLICT(day) DO UPDATE SET views = views + 1`,
        today,
      );
      if (!seenToday)
        this.sql.exec(
          "INSERT INTO daily_visitors(day, visitor_hash, source) VALUES (?, ?, ?)",
          today,
          event.visitorHash,
          event.source,
        );
      this.sql.exec(
        `INSERT INTO visitors(visitor_hash, last_seen_day) VALUES (?, ?)
         ON CONFLICT(visitor_hash) DO UPDATE SET last_seen_day = excluded.last_seen_day
         WHERE visitors.last_seen_day < excluded.last_seen_day`,
        event.visitorHash,
        today,
      );
      if (!knownVisitor)
        this.sql.exec(
          `UPDATE analytics_meta SET value = CAST(value AS INTEGER) + 1
           WHERE key = ?`,
          META.visitorTotal,
        );

      this.upsertBreakdown(BREAKDOWN_TABLES.countries, event.country, uvDelta);
      this.upsertBreakdown(BREAKDOWN_TABLES.sources, source, uvDelta);
      this.upsertBreakdown(BREAKDOWN_TABLES.pages, event.path, uvDelta);

      if (event.lat != null && event.lng != null) {
        this.sql.exec(
          `INSERT INTO analytics_points(lat, lng, count) VALUES (?, ?, 1)
           ON CONFLICT(lat, lng) DO UPDATE SET count = count + 1`,
          Math.round(event.lat),
          Math.round(event.lng),
        );
        this.trimPoints();
      }
      this.replication.enqueue("hit", event, now);
    });
  }

  private upsertBreakdown(table: string, key: string, uvDelta: number): void {
    this.sql.exec(
      `INSERT INTO ${table}(dimension_key, pv, uv) VALUES (?, 1, ?)
       ON CONFLICT(dimension_key) DO UPDATE SET
         pv = pv + 1,
         uv = uv + excluded.uv`,
      key,
      uvDelta,
    );
    this.trimBreakdown(table);
  }

  private trimBreakdown(table: string): void {
    // The app's own pages keep their rows past the cap: Gallery entries
    // alone fill it, and would fold every named page into "__other__".
    const kept = table === BREAKDOWN_TABLES.pages ? FIXED_PAGE_PATHS : [];
    const capped = kept.length
      ? `dimension_key NOT IN (${kept.map(() => "?").join(", ")})`
      : "1";
    const count = Number(
      this.sql
        .exec<{ count: number }>(
          `SELECT COUNT(*) AS count FROM ${table} WHERE ${capped}`,
          ...kept,
        )
        .one().count,
    );
    const excess = count - MAX_BREAKDOWN_ROWS;
    if (excess <= 0) return;
    const rows = this.sql
      .exec<BreakdownRow>(
        `SELECT dimension_key, pv, uv FROM ${table}
         WHERE dimension_key != ? AND ${capped}
         ORDER BY pv ASC, uv ASC LIMIT ?`,
        OTHER_KEY,
        ...kept,
        excess,
      )
      .toArray();
    for (const row of rows) {
      this.sql.exec(
        `DELETE FROM ${table} WHERE dimension_key = ?`,
        row.dimension_key,
      );
      this.sql.exec(
        `INSERT INTO ${table}(dimension_key, pv, uv) VALUES (?, ?, ?)
         ON CONFLICT(dimension_key) DO UPDATE SET
           pv = pv + excluded.pv,
           uv = uv + excluded.uv`,
        OTHER_KEY,
        Number(row.pv),
        Number(row.uv),
      );
    }
  }

  private trimPoints(): void {
    const count = Number(
      this.sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM analytics_points",
        )
        .one().count,
    );
    const excess = count - MAX_POINT_ROWS;
    if (excess <= 0) return;
    const rows = this.sql
      .exec<PointRow>(
        "SELECT lat, lng, count FROM analytics_points ORDER BY count ASC LIMIT ?",
        excess,
      )
      .toArray();
    for (const row of rows) {
      this.sql.exec(
        "DELETE FROM analytics_points WHERE lat = ? AND lng = ?",
        row.lat,
        row.lng,
      );
    }
  }

  private recordLoad(event: PageLoadEvent, now: number): void {
    const day = utcDay(now);
    this.state.storage.transactionSync(() => {
      for (const [metric, ms] of [
        ["ttfb", event.ttfb],
        ["shown", event.shown],
      ] as const) {
        this.sql.exec(
          `INSERT INTO load_times(day, country, metric, bucket, count)
           VALUES (?, ?, ?, ?, 1)
           ON CONFLICT(day, country, metric, bucket)
           DO UPDATE SET count = count + 1`,
          day,
          event.country,
          metric,
          loadTimeBucket(ms),
        );
      }
      this.replication.enqueue("load", event, now);
    });
  }

  /**
   * Tallies are absolute, so the larger one wins: a retry, a reordering or
   * a replay never adds. A row keeps the cohort it was first seen with.
   */
  private recordAgentTally(tally: AgentTally, now: number): void {
    const day = isoDay(tally.day);
    this.state.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO agent_tallies(day, session_hash, project_hash, cohort, edits)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(day, session_hash, project_hash) DO UPDATE SET
           edits = MAX(edits, excluded.edits)`,
        day,
        tally.session,
        tally.project,
        tally.cohort,
        tally.edits,
      );
      this.noteAgentDay(META.agentSince, day);
      this.replication.enqueue("agent", tally, now);
    });
  }

  /** Traffic merges like tallies, each total by its own maximum. */
  private recordAgentTraffic(tally: AgentTrafficTally, now: number): void {
    const day = isoDay(tally.day);
    const columns = AGENT_TRAFFIC_COLUMN_NAMES;
    this.state.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO agent_traffic(day, session_hash, cohort, ${columns.join(", ")})
         VALUES (?, ?, ?, ${columns.map(() => "?").join(", ")})
         ON CONFLICT(day, session_hash) DO UPDATE SET
           ${columns.map((column) => `${column} = MAX(${column}, excluded.${column})`).join(", ")}`,
        day,
        tally.session,
        tally.cohort,
        ...AGENT_TRAFFIC_FIELDS.map((field) => tally[field] ?? 0),
      );
      this.noteAgentDay(META.agentSince, day);
      this.noteAgentDay(META.agentTrafficSince, day);
      this.replication.enqueue("agent-traffic", tally, now);
    });
  }

  /** Keep the earliest day collected under `key`. */
  private noteAgentDay(key: string, day: number): void {
    const since = this.meta(key);
    if (since === null || day < Number(since)) this.setMeta(key, String(day));
  }

  /**
   * Traffic on every day since it was first collected: the days whose
   * hashes are held, and the per-cohort sums of the days before them.
   */
  private readAgentTraffic(): AgentSummary["traffic"] {
    if (this.meta(META.agentTrafficSince) === null) return undefined;
    const columns = AGENT_TRAFFIC_COLUMN_NAMES.join(", ");
    const totals = (cohort: string | null): AgentTrafficTotals => {
      const row = this.sql
        .exec<Record<string, number>>(
          `SELECT ${AGENT_TRAFFIC_FIELDS.map((field) => `COALESCE(SUM(${AGENT_TRAFFIC_COLUMNS[field]}), 0) AS "${field}"`).join(", ")}
           FROM (SELECT cohort, ${columns} FROM agent_traffic
             UNION ALL SELECT cohort, ${columns} FROM agent_traffic_day_counts)
           WHERE ? IS NULL OR cohort = ?`,
          cohort,
          cohort,
        )
        .one();
      return Object.fromEntries(
        AGENT_TRAFFIC_FIELDS.map((field) => [field, Number(row[field])]),
      ) as AgentTrafficTotals;
    };
    return { all: totals(null), external: totals("external") };
  }

  private readAgentSummary(today: number): AgentSummary | undefined {
    const since = this.meta(META.agentSince);
    if (since === null) return undefined;
    const firstOf = (days: number) =>
      Math.min(today, Math.max(Number(since), today - (days - 1)));
    const from = firstOf(AGENT_LISTED_DAYS);
    const windowFrom = firstOf(AGENT_WINDOW_DAYS);
    const figures = (cohort: string | null): AgentFigures => {
      const distinct = this.sql
        .exec<{ projects: number; sessions: number }>(
          `SELECT COUNT(DISTINCT project_hash) AS projects,
             COUNT(DISTINCT session_hash) AS sessions
           FROM agent_tallies
           WHERE day BETWEEN ? AND ? AND (? IS NULL OR cohort = ?)`,
          windowFrom,
          today,
          cohort,
          cohort,
        )
        .one();
      // Edits add up across days, including those whose hashes are gone.
      const { edits } = this.sql
        .exec<{ edits: number }>(
          `SELECT COALESCE(SUM(edits), 0) AS edits
           FROM (SELECT cohort, edits FROM agent_tallies
             UNION ALL SELECT cohort, edits FROM agent_day_counts)
           WHERE ? IS NULL OR cohort = ?`,
          cohort,
          cohort,
        )
        .one();
      return {
        projects: Number(distinct.projects),
        edits: Number(edits),
        sessions: Number(distinct.sessions),
      };
    };
    const byDay = new Map(
      this.sql
        .exec<{
          day: number;
          all: number;
          external: number;
          projects: number;
          sessions: number;
        }>(
          `SELECT day, SUM("all") AS "all", SUM(external) AS external,
             SUM(projects) AS projects, SUM(sessions) AS sessions
           FROM (
             SELECT day, SUM(edits) AS "all",
               SUM(CASE WHEN cohort = 'external' THEN edits ELSE 0 END) AS external,
               COUNT(DISTINCT project_hash) AS projects,
               COUNT(DISTINCT session_hash) AS sessions
             FROM agent_tallies WHERE day BETWEEN ? AND ? GROUP BY day
             UNION ALL
             SELECT day, SUM(edits),
               SUM(CASE WHEN cohort = 'external' THEN edits ELSE 0 END),
               SUM(projects), SUM(sessions)
             FROM agent_day_counts WHERE day BETWEEN ? AND ? GROUP BY day)
           GROUP BY day`,
          from,
          today,
          from,
          today,
        )
        .toArray()
        .map((row) => [Number(row.day), row]),
    );
    const traffic = this.readAgentTraffic();
    const trafficByDay = traffic && this.readAgentTrafficDays(from, today);
    return {
      since: utcDate(Number(since)),
      from: utcDate(from),
      to: utcDate(today),
      all: figures(null),
      external: figures("external"),
      ...(traffic ? { traffic } : {}),
      days: Array.from({ length: today - from + 1 }, (_, index) => {
        const day = from + index;
        const row = byDay.get(day);
        return {
          date: utcDate(day),
          all: Number(row?.all ?? 0),
          external: Number(row?.external ?? 0),
          projects: Number(row?.projects ?? 0),
          sessions: Number(row?.sessions ?? 0),
          ...(trafficByDay
            ? { traffic: trafficByDay.get(day) ?? NO_AGENT_TRAFFIC }
            : {}),
        };
      }),
    };
  }

  /** Both cohorts' traffic totals for each listed day that has any. */
  private readAgentTrafficDays(
    from: number,
    today: number,
  ): Map<number, AgentTrafficTotals> {
    const columns = AGENT_TRAFFIC_COLUMN_NAMES.join(", ");
    return new Map(
      this.sql
        .exec<Record<string, number>>(
          `SELECT day, ${AGENT_TRAFFIC_FIELDS.map((field) => `SUM(${AGENT_TRAFFIC_COLUMNS[field]}) AS "${field}"`).join(", ")}
           FROM (SELECT day, ${columns} FROM agent_traffic
               WHERE day BETWEEN ? AND ?
             UNION ALL SELECT day, ${columns} FROM agent_traffic_day_counts
               WHERE day BETWEEN ? AND ?)
           GROUP BY day`,
          from,
          today,
          from,
          today,
        )
        .toArray()
        .map((row) => [
          Number(row.day),
          Object.fromEntries(
            AGENT_TRAFFIC_FIELDS.map((field) => [field, Number(row[field])]),
          ) as AgentTrafficTotals,
        ]),
    );
  }

  private readLoadTimes(today: number): AnalyticsSummary["loadTimes"] {
    const rows = this.sql
      .exec<{ country: string; metric: string; bucket: number; count: number }>(
        `SELECT country, metric, bucket, SUM(count) AS count FROM load_times
         WHERE day > ? GROUP BY country, metric, bucket`,
        today - LOAD_TIME_DAYS,
      )
      .toArray();
    const histograms = new Map<string, { ttfb: number[]; shown: number[] }>();
    const histogram = (code: string) => {
      let entry = histograms.get(code);
      if (!entry) {
        const empty = () => new Array(LOAD_TIME_BUCKETS_MS.length + 1).fill(0);
        entry = { ttfb: empty(), shown: empty() };
        histograms.set(code, entry);
      }
      return entry;
    };
    for (const row of rows) {
      if (row.metric !== "ttfb" && row.metric !== "shown") continue;
      const bucket = Number(row.bucket);
      if (!(bucket >= 0 && bucket <= LOAD_TIME_BUCKETS_MS.length)) continue;
      const count = Number(row.count);
      for (const code of [row.country, "ALL"]) {
        const counts = histogram(code)[row.metric];
        counts[bucket] = (counts[bucket] ?? 0) + count;
      }
    }
    const summarize = (code: string): LoadTimeRow => {
      const { ttfb, shown } = histogram(code);
      return {
        code,
        n: ttfb.reduce((sum, count) => sum + count, 0),
        ttfbP50: loadTimePercentile(ttfb, 0.5),
        ttfbP75: loadTimePercentile(ttfb, 0.75),
        shownP50: loadTimePercentile(shown, 0.5),
        shownP75: loadTimePercentile(shown, 0.75),
      };
    };
    const countries = [...histograms.keys()]
      .filter((code) => code !== "ALL")
      .map(summarize)
      .sort(
        (left, right) =>
          right.n - left.n || left.code.localeCompare(right.code),
      );
    return {
      days: LOAD_TIME_DAYS,
      all: histograms.has("ALL") ? summarize("ALL") : null,
      countries,
    };
  }

  private readStats(): VisitStats {
    const pv = this.sql
      .exec<{ pv: number }>(
        "SELECT COALESCE(SUM(views), 0) AS pv FROM daily_views",
      )
      .one();
    return { pv: Number(pv.pv), uv: Number(this.meta(META.visitorTotal)) };
  }

  private readAnalyticsSummary(): AnalyticsSummary {
    const today = utcDay(Date.now());
    const firstDay = today - (RETAINED_DAYS - 1);
    const views = this.sql
      .exec<DailyViewsRow>(
        "SELECT day, views FROM daily_views WHERE day >= ? ORDER BY day",
        firstDay,
      )
      .toArray();
    // Finished days are counts; today still has its hashes.
    const visitors = this.sql
      .exec<DailyVisitorsRow>(
        `SELECT day, SUM(visitors) AS visitors FROM (
           SELECT day, visitors FROM daily_visitor_counts WHERE day >= ?
           UNION ALL
           SELECT day, COUNT(*) AS visitors FROM daily_visitors
           WHERE day >= ? GROUP BY day
         ) GROUP BY day ORDER BY day`,
        firstDay,
        firstDay,
      )
      .toArray();
    const viewsByDay = new Map(
      views.map((row) => [Number(row.day), Number(row.views)]),
    );
    const visitorsByDay = new Map(
      visitors.map((row) => [Number(row.day), Number(row.visitors)]),
    );
    const days = Array.from({ length: RETAINED_DAYS }, (_, index) => {
      const day = firstDay + index;
      return {
        date: utcDate(day),
        pv: viewsByDay.get(day) ?? 0,
        uv: visitorsByDay.get(day) ?? 0,
      };
    });

    const countries = this.readBreakdown(BREAKDOWN_TABLES.countries).map(
      (row) => ({
        code: row.dimension_key,
        pv: Number(row.pv),
        uv: Number(row.uv),
      }),
    );
    const sources = this.readBreakdown(BREAKDOWN_TABLES.sources).map((row) => ({
      source: row.dimension_key,
      pv: Number(row.pv),
      uv: Number(row.uv),
    }));
    const paths = this.readBreakdown(BREAKDOWN_TABLES.pages).map((row) => ({
      path: row.dimension_key,
      pv: Number(row.pv),
      uv: Number(row.uv),
    }));
    const points = this.sql
      .exec<PointRow>(
        "SELECT lat, lng, count FROM analytics_points ORDER BY count DESC LIMIT ?",
        MAX_POINT_ROWS,
      )
      .toArray()
      .map((row) => ({
        lat: Number(row.lat),
        lng: Number(row.lng),
        count: Number(row.count),
      }));

    const agent = this.readAgentSummary(today);
    return {
      generatedAt: new Date().toISOString(),
      totals: this.readStats(),
      today: days.at(-1) ?? { date: utcDate(today), pv: 0, uv: 0 },
      days,
      countries,
      points,
      paths,
      sources,
      breakdownStartedAt: this.sql
        .exec<{ value: string }>(
          "SELECT value FROM analytics_meta WHERE key = 'breakdown_started_at'",
        )
        .one().value,
      breakdownTotals: {
        countries: this.breakdownTotal(BREAKDOWN_TABLES.countries),
        sources: this.breakdownTotal(BREAKDOWN_TABLES.sources),
        pages: this.breakdownTotal(BREAKDOWN_TABLES.pages),
      },
      loadTimes: this.readLoadTimes(today),
      ...(agent ? { agent } : {}),
    };
  }

  private readBreakdown(table: string): BreakdownRow[] {
    const rows = this.sql
      .exec<BreakdownRow>(
        `SELECT dimension_key, pv, uv FROM ${table} ORDER BY pv DESC, uv DESC`,
      )
      .toArray();
    const other = rows.find((row) => row.dimension_key === OTHER_KEY);
    const regular = rows.filter((row) => row.dimension_key !== OTHER_KEY);
    return other ? [...regular, other] : regular;
  }

  private breakdownTotal(table: string): VisitStats {
    const row = this.sql
      .exec<VisitStats>(
        `SELECT COALESCE(SUM(pv), 0) AS pv, COALESCE(SUM(uv), 0) AS uv FROM ${table}`,
      )
      .one();
    return { pv: Number(row.pv), uv: Number(row.uv) };
  }
}

/** The histogram bucket a time falls in; past the last bound, the open one. */
export function loadTimeBucket(ms: number): number {
  const index = LOAD_TIME_BUCKETS_MS.findIndex((bound) => ms <= bound);
  return index === -1 ? LOAD_TIME_BUCKETS_MS.length : index;
}

/**
 * A percentile of a histogram, as the upper bound of the bucket it falls in
 * (the open bucket answers its lower bound). 0 when there is nothing.
 */
export function loadTimePercentile(
  counts: readonly number[],
  quantile: number,
): number {
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (total === 0) return 0;
  const target = Math.ceil(total * quantile);
  let seen = 0;
  for (const [bucket, count] of counts.entries()) {
    seen += count;
    if (seen >= target)
      return LOAD_TIME_BUCKETS_MS[bucket] ?? LOAD_TIME_BUCKETS_MS.at(-1)!;
  }
  return LOAD_TIME_BUCKETS_MS.at(-1)!;
}

function isValidLoadTime(ms: unknown): ms is number {
  return (
    typeof ms === "number" &&
    Number.isInteger(ms) &&
    ms >= 0 &&
    ms <= MAX_LOAD_TIME_MS
  );
}

function isValidLoadEvent(value: unknown): value is PageLoadEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as Partial<PageLoadEvent>;
  return Boolean(
    event &&
    typeof event.country === "string" &&
    /^[A-Z0-9]{2}$/.test(event.country) &&
    isValidLoadTime(event.ttfb) &&
    isValidLoadTime(event.shown),
  );
}

/**
 * A day within the window of when it was collected, a session hash and a
 * cohort: delivered within the regional allowance, the session's hashes are
 * still held, so what it carries merges instead of adding.
 */
type AgentSessionDayFields = {
  day?: unknown;
  session?: unknown;
  cohort?: unknown;
};

function isAgentSessionDay(
  value: AgentSessionDayFields,
  collectedAt: number,
): boolean {
  const day = typeof value.day === "string" ? isoDay(value.day) : NaN;
  const collected = utcDay(collectedAt);
  return (
    day <= collected &&
    day > collected - AGENT_WINDOW_DAYS &&
    typeof value.session === "string" &&
    HASH_PATTERN.test(value.session) &&
    (value.cohort === "team" || value.cohort === "external")
  );
}

/** A tally carries nothing but its five fields. */
function isValidAgentTally(
  value: unknown,
  collectedAt: number,
): value is AgentTally {
  if (!value || typeof value !== "object") return false;
  const tally = value as Partial<AgentTally>;
  const fields = Object.keys(tally).sort().join();
  if (fields !== "cohort,day,edits,project,session") return false;
  return (
    isAgentSessionDay(tally, collectedAt) &&
    typeof tally.project === "string" &&
    HASH_PATTERN.test(tally.project) &&
    Number.isSafeInteger(tally.edits) &&
    tally.edits! >= 1 &&
    tally.edits! <= MAX_AGENT_EDITS
  );
}

/** The fields traffic carries, with and without the client totals. */
const AGENT_TRAFFIC_SHAPES = [
  AGENT_TRAFFIC_FIELDS,
  AGENT_TRAFFIC_FIELDS.filter(
    (field) => !(AGENT_CLIENT_FIELDS as readonly string[]).includes(field),
  ),
].map((fields) => ["cohort", "day", "session", ...fields].sort().join());

/**
 * Traffic carries its day, session, cohort and every total, each a whole
 * number, the client totals together or not at all; a counted session has
 * made at least one request that day, and its MCP requests are among them.
 */
function isValidAgentTraffic(
  value: unknown,
  collectedAt: number,
): value is AgentTrafficTally {
  if (!value || typeof value !== "object") return false;
  const tally = value as Partial<AgentTrafficTotals> & AgentSessionDayFields;
  if (!AGENT_TRAFFIC_SHAPES.includes(Object.keys(tally).sort().join()))
    return false;
  const mcp = tally.mcpRequests ?? 0;
  return (
    isAgentSessionDay(tally, collectedAt) &&
    AGENT_TRAFFIC_FIELDS.every(
      (field) =>
        tally[field] === undefined ||
        (Number.isSafeInteger(tally[field]) && tally[field]! >= 0),
    ) &&
    tally.requests! >= 1 &&
    mcp <= tally.requests! &&
    (tally.legacyMcpRequests ?? 0) <= mcp
  );
}

/** The UTC day number of a `YYYY-MM-DD` date, or NaN. */
function isoDay(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
  const timestamp = Date.parse(`${date}T00:00:00.000Z`);
  return Number.isFinite(timestamp) && utcDate(utcDay(timestamp)) === date
    ? utcDay(timestamp)
    : NaN;
}

function isValidEvent(value: unknown): value is PageViewEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as Partial<PageViewEvent>;
  return Boolean(
    event &&
    typeof event.visitorHash === "string" &&
    HASH_PATTERN.test(event.visitorHash) &&
    typeof event.path === "string" &&
    event.path.startsWith("/") &&
    event.path.length <= 120 &&
    typeof event.country === "string" &&
    /^[A-Z0-9]{2}$/.test(event.country) &&
    typeof event.source === "string" &&
    event.source.length > 0 &&
    event.source.length <= 120 &&
    (event.lat == null ||
      (Number.isFinite(event.lat) && event.lat >= -90 && event.lat <= 90)) &&
    (event.lng == null ||
      (Number.isFinite(event.lng) && event.lng >= -180 && event.lng <= 180)),
  );
}

export function readCookieValue(
  header: string | null,
  name: string,
): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [rawKey, ...rest] = part.trim().split("=");
    if (rawKey !== name) continue;
    const value = rest.join("=").trim();
    return /^[A-Za-z0-9._:-]{1,120}$/.test(value) ? value : null;
  }
  return null;
}

export function readVisitorId(header: string | null): string | null {
  const value = readCookieValue(header, VISITOR_COOKIE);
  return value && /^[0-9a-f-]{36}$/i.test(value) ? value : null;
}

export function hasOptedOut(header: string | null): boolean {
  return readCookieValue(header, ANALYTICS_OPT_OUT_COOKIE) === "1";
}

function cookie(
  name: string,
  value: string,
  maxAge: number,
  secure: boolean,
): string {
  const parts = [
    `${name}=${value}`,
    "Path=/",
    `Max-Age=${maxAge}`,
    "SameSite=Lax",
    "HttpOnly",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function visitorCookie(visitorId: string, secure: boolean): string {
  return cookie(VISITOR_COOKIE, visitorId, VISITOR_COOKIE_MAX_AGE, secure);
}

/** Remove the visitor id; the browser is no longer counted. */
export function visitorCookieExpiry(secure: boolean): string {
  return cookie(VISITOR_COOKIE, "", 0, secure);
}

/** Remember, or forget, that this browser asked not to be counted. */
export function optOutCookie(optedOut: boolean, secure: boolean): string {
  return optedOut
    ? cookie(ANALYTICS_OPT_OUT_COOKIE, "1", OPT_OUT_COOKIE_MAX_AGE, secure)
    : cookie(ANALYTICS_OPT_OUT_COOKIE, "", 0, secure);
}

/** Expire each retired analytics cookie the request still carries. */
export function retiredCookieExpiries(
  header: string | null,
  secure: boolean,
): string[] {
  const present = new Set(
    (header ?? "").split(";").map((part) => part.trim().split("=")[0]),
  );
  return RETIRED_ANALYTICS_COOKIES.filter((name) => present.has(name)).map(
    (name) => cookie(name, "", 0, secure),
  );
}

export async function recordPageView(
  namespace: DurableObjectNamespaceLike,
  visitorId: string,
  event: Omit<PageViewEvent, "visitorHash">,
): Promise<VisitStats & { scope: "all" }> {
  const visitorHash = await hashVisitorId(visitorId);
  const response = await namespace
    .getByName(DURABLE_OBJECT_NAME)
    .fetch("https://analytics.internal/hit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...event, visitorHash }),
    });
  if (!response.ok)
    throw new Error(`Visit tracking failed (${response.status})`);
  return response.json();
}

export async function recordPageLoad(
  namespace: DurableObjectNamespaceLike,
  event: PageLoadEvent,
): Promise<void> {
  const response = await namespace
    .getByName(DURABLE_OBJECT_NAME)
    .fetch("https://analytics.internal/load", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
  if (!response.ok)
    throw new Error(`Page-load tracking failed (${response.status})`);
}

/** Send one Agent session's absolute tally to its region's store (#2749). */
export async function recordAgentTally(
  namespace: DurableObjectNamespaceLike,
  tally: AgentTally,
): Promise<void> {
  const response = await namespace
    .getByName(DURABLE_OBJECT_NAME)
    .fetch("https://analytics.internal/agent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(tally),
    });
  if (!response.ok) throw new Error(`Agent tally failed (${response.status})`);
}

/** Send one Agent session's absolute day of traffic to its region's store. */
export async function recordAgentTraffic(
  namespace: DurableObjectNamespaceLike,
  tally: AgentTrafficTally,
): Promise<void> {
  const response = await namespace
    .getByName(DURABLE_OBJECT_NAME)
    .fetch("https://analytics.internal/agent-traffic", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(tally),
    });
  if (!response.ok)
    throw new Error(`Agent traffic tally failed (${response.status})`);
}

export async function queryVisitStats(
  namespace: DurableObjectNamespaceLike,
): Promise<VisitStats> {
  const response = await namespace
    .getByName(DURABLE_OBJECT_NAME)
    .fetch("https://analytics.internal/stats");
  if (!response.ok) throw new Error(`Visit stats failed (${response.status})`);
  return response.json();
}

export async function queryAnalyticsSummary(
  namespace: DurableObjectNamespaceLike,
): Promise<AnalyticsSummary> {
  const response = await namespace
    .getByName(DURABLE_OBJECT_NAME)
    .fetch("https://analytics.internal/analytics");
  if (!response.ok)
    throw new Error(`Analytics summary failed (${response.status})`);
  return response.json();
}

function utcDay(timestamp: number): number {
  return Math.floor(timestamp / DAY_MS);
}

function utcDate(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

async function hashVisitorId(visitorId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(visitorId),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
