import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { routeAnalyticsRequest } from "./routes";
import {
  AnalyticsDO,
  type AgentTrafficTotals as TrafficTotals,
  type AnalyticsSummary,
} from "./worker";

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_ONE = Date.UTC(2026, 9, 1, 12);
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function sqliteState(db = new DatabaseSync(":memory:")) {
  let transaction = 0;
  return {
    storage: {
      sql: {
        exec<T>(query: string, ...values: unknown[]) {
          const statement = db.prepare(query);
          // Durable Object SQL binds an ArrayBuffer as a BLOB; node:sqlite
          // from Node 25 binds only typed arrays.
          const bindings = values.map((value) =>
            value instanceof ArrayBuffer ? new Uint8Array(value) : value,
          );
          if (/^\s*(select|with|pragma)/iu.test(query)) {
            const rows = statement.all(
              ...(bindings as (string | number | null)[]),
            ) as T[];
            return {
              [Symbol.iterator]: () => rows[Symbol.iterator](),
              toArray: () => rows,
              one: () => {
                if (rows.length !== 1) throw new Error("expected one row");
                return rows[0]!;
              },
            };
          }
          statement.run(...(bindings as (string | number | null)[]));
          return {
            [Symbol.iterator]: () => ([] as T[])[Symbol.iterator](),
            toArray: () => [] as T[],
            one: () => {
              throw new Error("no rows");
            },
          };
        },
      },
      async setAlarm(_time: number) {},
      transactionSync<T>(callback: () => T): T {
        const name = `analytics_test_${++transaction}`;
        db.exec(`SAVEPOINT ${name}`);
        try {
          const result = callback();
          db.exec(`RELEASE ${name}`);
          return result;
        } catch (error) {
          db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
          throw error;
        }
      },
    },
  };
}

async function hit(
  analytics: AnalyticsDO,
  visitorHash: string,
  extra: { path?: string; source?: string } = {},
) {
  const response = await analytics.fetch(
    new Request("https://analytics.internal/hit", {
      method: "POST",
      body: JSON.stringify({
        visitorHash,
        path: extra.path ?? "/",
        country: "CH",
        lat: 47.4,
        lng: 8.5,
        source: extra.source ?? "direct-or-unknown",
      }),
    }),
  );
  return (await response.json()) as { pv: number; uv: number };
}

async function summary(analytics: AnalyticsDO): Promise<AnalyticsSummary> {
  return (await analytics
    .fetch(new Request("https://analytics.internal/analytics"))
    .then((response) => response.json())) as AnalyticsSummary;
}

function rows(db: DatabaseSync, query: string) {
  return db.prepare(query).all();
}

afterEach(() => {
  vi.useRealTimers();
});

async function sync(analytics: AnalyticsDO, operation: string, body?: unknown) {
  return analytics.fetch(
    new Request(`https://analytics.internal/sync/${operation}`, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

function backups(analytics: AnalyticsDO) {
  return (method: string, query = "", token = "backup-peer") =>
    routeAnalyticsRequest(
      new Request(
        `https://canvas.example/api/analytics-sync/backup/v2${query}`,
        {
          method,
          headers: { authorization: `Bearer ${token}` },
        },
      ),
      {
        ANALYTICS: {
          getByName: () => ({
            fetch: (input, init) => analytics.fetch(new Request(input, init)),
          }),
        },
        ANALYTICS_KEY: undefined,
        PROJECT_SYNC_TOKEN: "backup-peer",
      },
    );
}

describe("regional analytics", () => {
  it("deduplicates a still-valid cookie collected before expiry but delivered after ordinary hash retirement", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const source = new AnalyticsDO(sqliteState()),
      collector = new AnalyticsDO(sqliteState());
    await sync(source, "prepare", {});
    await hit(source, HASH_A);
    await sync(collector, "activate", { summary: await summary(source) });
    await sync(
      source,
      "seed",
      await (await sync(collector, "baseline")).json(),
    );
    vi.setSystemTime(DAY_ONE + 364 * DAY_MS);
    await hit(collector, HASH_A);
    const batch = await (await sync(collector, "batch")).json();
    vi.setSystemTime(DAY_ONE + 370 * DAY_MS);
    const receipt = await (await sync(source, "receive", batch)).json();
    expect(receipt.summary.totals).toEqual({ pv: 2, uv: 1 });
  });

  it("retires identities on authority sync traffic while preserving historic counts", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const source = new AnalyticsDO(sqliteState());
    await sync(source, "prepare", {});
    await hit(source, HASH_A);
    vi.setSystemTime(DAY_ONE + 7 * DAY_MS);
    expect((await (await sync(source, "summary")).json()).totals).toEqual({
      pv: 1,
      uv: 1,
    });
    const snapshot = await (
      await source.fetch(new Request("https://analytics.internal/backup"))
    ).json();
    expect(snapshot.tables.daily_visitors).toEqual([]);
    expect(snapshot.tables.daily_visitor_counts).toEqual([
      { day: Math.floor(DAY_ONE / DAY_MS), visitors: 1 },
    ]);
    vi.setSystemTime(DAY_ONE + 374 * DAY_MS);
    expect((await (await sync(source, "summary")).json()).totals).toEqual({
      pv: 1,
      uv: 1,
    });
    const retired = await (
      await source.fetch(new Request("https://analytics.internal/backup"))
    ).json();
    expect(retired.tables.visitors).toEqual([]);
  });

  it("retains an over-age batch for reconciliation instead of inventing historical visitor counts", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const source = new AnalyticsDO(sqliteState()),
      collector = new AnalyticsDO(sqliteState());
    await sync(source, "prepare", {});
    await sync(collector, "activate", { summary: await summary(source) });
    await sync(
      source,
      "seed",
      await (await sync(collector, "baseline")).json(),
    );
    await hit(collector, HASH_A);
    const batch = await (await sync(collector, "batch")).json();
    vi.setSystemTime(DAY_ONE + 8 * DAY_MS);
    expect((await sync(source, "receive", batch)).status).toBe(409);
    expect((await summary(source)).totals).toEqual({ pv: 0, uv: 0 });
    expect(await (await sync(collector, "status")).json()).toMatchObject({
      pending: 1,
      acknowledged: 0,
    });
  });

  it("deduplicates a legacy visitor already present overseas and refuses a baseline from before the shared daily window", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const source = new AnalyticsDO(sqliteState()),
      collector = new AnalyticsDO(sqliteState());
    await hit(source, HASH_A, { source: "social:github" });
    await hit(collector, HASH_A, { source: "direct-or-unknown" });
    await sync(source, "prepare", {});
    await sync(collector, "activate", { summary: await summary(source) });
    const baseline = await (await sync(collector, "baseline")).json();
    const old = structuredClone(baseline);
    old.snapshot.tables.daily_views[0].day -= 1;
    old.snapshot.tables.daily_visitors[0].day -= 1;
    old.snapshot.tables.visitors[0].last_seen_day -= 1;
    expect((await sync(source, "seed", old)).status).toBe(409);
    expect((await summary(source)).totals).toEqual({ pv: 1, uv: 1 });
    expect((await sync(source, "seed", baseline)).status).toBe(200);
    const report = await summary(source);
    expect(report.totals).toEqual({ pv: 2, uv: 1 });
    expect(report.today).toMatchObject({ pv: 2, uv: 1 });
    expect(report.sources).toEqual([{ source: "social:github", pv: 2, uv: 1 }]);
  });

  it("adds the frozen China baseline once without replacing overseas history", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const overseas = new AnalyticsDO(sqliteState());
    await hit(overseas, HASH_A);
    await sync(overseas, "prepare", {});
    const china = new AnalyticsDO(sqliteState());
    await hit(china, HASH_B);
    await hit(china, HASH_B, { path: "/editor" });
    await hit(china, HASH_B, { path: "/editor" });
    await sync(china, "activate", { summary: await summary(overseas) });
    const baseline = await (await sync(china, "baseline")).json();
    expect((await sync(overseas, "seed", baseline)).status).toBe(200);
    expect((await sync(overseas, "seed", baseline)).status).toBe(200);
    const result = await summary(overseas);
    expect(result.totals).toEqual({ pv: 4, uv: 2 });
    expect(result.today).toMatchObject({ pv: 4, uv: 2 });
    expect(result.paths).toContainEqual({ path: "/editor", pv: 2, uv: 0 });
  });

  it("counts a batch once after a lost acknowledgement and deduplicates returning browsers across regions", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const overseas = new AnalyticsDO(sqliteState());
    await hit(overseas, HASH_A);
    expect((await sync(overseas, "prepare", {})).status).toBe(200);
    const china = new AnalyticsDO(sqliteState());
    await sync(china, "activate", { summary: await summary(overseas) });
    const baseline = await (await sync(china, "baseline")).json();
    expect((await sync(overseas, "seed", baseline)).status).toBe(200);
    await hit(china, HASH_A);
    await hit(china, HASH_B);
    const batch = await (await sync(china, "batch")).json();
    const delivered = await sync(overseas, "receive", batch);
    expect(delivered.status).toBe(200);
    const receipt = await delivered.json();
    expect(receipt.summary.totals).toEqual({ pv: 3, uv: 2 });
    const repeated = await sync(overseas, "receive", batch);
    expect(repeated.status).toBe(200);
    expect((await repeated.json()).summary.totals).toEqual({ pv: 3, uv: 2 });
    expect(
      (
        await Promise.all([
          sync(china, "ack", receipt),
          sync(china, "ack", receipt),
        ])
      ).map((response) => response.status),
    ).toEqual([200, 200]);
    expect((await sync(china, "ack", receipt)).status).toBe(200);
    expect((await summary(china)).totals).toEqual({ pv: 3, uv: 2 });
    expect(await (await sync(china, "status")).json()).toMatchObject({
      pending: 0,
      acknowledged: 2,
    });
    batch.events[0].payload.path = "/changed";
    expect((await sync(overseas, "receive", batch)).status).toBe(409);
    expect((await summary(overseas)).totals).toEqual({ pv: 3, uv: 2 });
  });

  it("keeps the collection date across a delayed delivery and rolls back an invalid batch in full", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const overseas = new AnalyticsDO(sqliteState());
    await hit(overseas, HASH_A);
    await sync(overseas, "prepare", {});
    const china = new AnalyticsDO(sqliteState());
    await sync(china, "activate", { summary: await summary(overseas) });
    await sync(overseas, "seed", await (await sync(china, "baseline")).json());
    await hit(china, HASH_A);
    await hit(china, HASH_B);
    const batch = await (await sync(china, "batch")).json();
    vi.setSystemTime(DAY_ONE + 2 * DAY_MS);
    await hit(overseas, HASH_A);
    const invalid = structuredClone(batch);
    invalid.events[1].payload.path = 42;
    expect((await sync(overseas, "receive", invalid)).status).toBe(400);
    expect((await summary(overseas)).totals).toEqual({ pv: 2, uv: 1 });
    expect((await sync(overseas, "receive", batch)).status).toBe(200);
    const report = await summary(overseas);
    expect(report.days.at(-3)).toMatchObject({ pv: 3, uv: 2 });
    expect(report.today).toMatchObject({ pv: 1, uv: 1 });
  });

  it("keeps collection durable and retries the same batch while serving the last global summary", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const overseas = new AnalyticsDO(sqliteState());
    await hit(overseas, HASH_A);
    const global = await summary(overseas);
    const state = sqliteState();
    const china = new AnalyticsDO(state);
    expect((await sync(china, "activate", { summary: global })).status).toBe(
      200,
    );
    await hit(china, HASH_A);
    const first = await (await sync(china, "batch")).json();
    expect(first.after).toBe(0);
    expect(first.events).toHaveLength(1);
    await hit(china, HASH_B);
    const restarted = new AnalyticsDO(state);
    expect(await (await sync(restarted, "batch")).json()).toEqual(first);
    expect((await summary(restarted)).totals).toEqual({ pv: 1, uv: 1 });
    expect(await (await sync(restarted, "status")).json()).toMatchObject({
      mode: "collector",
      pending: 2,
      acknowledged: 0,
    });
  });
});

type Tally = {
  day: string;
  session: string;
  project: string;
  cohort: string;
  edits: number;
};

const SESSION_1 = "1".repeat(64);
const SESSION_2 = "2".repeat(64);
const SESSION_3 = "3".repeat(64);
const PROJECT_1 = "c".repeat(64);
const PROJECT_2 = "d".repeat(64);

function utcDate(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

/** A session's absolute tally for one day and project, as a relay sends it. */
async function agentTally(
  analytics: AnalyticsDO,
  tally: Omit<Tally, "day"> & { day?: string },
) {
  return analytics.fetch(
    new Request("https://analytics.internal/agent", {
      method: "POST",
      body: JSON.stringify({ day: utcDate(Date.now()), ...tally }),
    }),
  );
}

describe("Agent edits (#2792)", () => {
  it("merges each session's absolute tallies by maximum and deduplicates all across cohorts", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const analytics = new AnalyticsDO(sqliteState());
    expect((await summary(analytics)).agent).toBeUndefined();

    const external = { cohort: "external", project: PROJECT_1 };
    for (const edits of [1, 3, 2])
      expect(
        (
          await agentTally(analytics, {
            ...external,
            session: SESSION_1,
            edits,
          })
        ).status,
      ).toBe(204);
    await agentTally(analytics, { ...external, session: SESSION_2, edits: 1 });
    // A team session edits the same copy and another one.
    for (const project of [PROJECT_1, PROJECT_2])
      await agentTally(analytics, {
        cohort: "team",
        session: SESSION_3,
        project,
        edits: 5,
      });

    const today = utcDate(DAY_ONE);
    expect((await summary(analytics)).agent).toEqual({
      since: today,
      from: today,
      to: today,
      all: { projects: 2, edits: 14, sessions: 3 },
      external: { projects: 1, edits: 4, sessions: 2 },
      days: [{ date: today, all: 14, external: 4, projects: 2, sessions: 3 }],
    });

    vi.setSystemTime(DAY_ONE + DAY_MS);
    // A late, smaller copy of yesterday's tally changes nothing.
    await agentTally(analytics, {
      ...external,
      day: today,
      session: SESSION_1,
      edits: 1,
    });
    await agentTally(analytics, { ...external, session: SESSION_1, edits: 2 });
    const second = (await summary(analytics)).agent!;
    expect(second).toMatchObject({
      since: today,
      from: today,
      to: utcDate(DAY_ONE + DAY_MS),
      all: { projects: 2, edits: 16, sessions: 3 },
      external: { projects: 1, edits: 6, sessions: 2 },
    });
    expect(second.days).toEqual([
      { date: today, all: 14, external: 4, projects: 2, sessions: 3 },
      {
        date: utcDate(DAY_ONE + DAY_MS),
        all: 2,
        external: 2,
        projects: 1,
        sessions: 1,
      },
    ]);

    // Edits add up from day one; projects and sessions are counted over the
    // last 30 UTC days, which no longer reach it.
    vi.setSystemTime(DAY_ONE + 30 * DAY_MS);
    const later = (await summary(analytics)).agent!;
    expect(later).toMatchObject({
      since: today,
      from: today,
      to: utcDate(DAY_ONE + 30 * DAY_MS),
      all: { projects: 1, edits: 16, sessions: 1 },
      external: { projects: 1, edits: 6, sessions: 1 },
    });
    expect(later.days).toHaveLength(31);
  });

  it("adds up edits from the first day and lists the last 98 days, those without hashes included", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const analytics = new AnalyticsDO(sqliteState());
    await agentTally(analytics, {
      session: SESSION_1,
      project: PROJECT_1,
      cohort: "external",
      edits: 3,
    });
    // A team session edits the same copy: once per cohort after retirement.
    await agentTally(analytics, {
      session: SESSION_3,
      project: PROJECT_1,
      cohort: "team",
      edits: 2,
    });
    vi.setSystemTime(DAY_ONE + 60 * DAY_MS);
    await agentTally(analytics, {
      session: SESSION_2,
      project: PROJECT_2,
      cohort: "external",
      edits: 4,
    });

    const first = (await summary(analytics)).agent!;
    expect(first).toMatchObject({
      since: utcDate(DAY_ONE),
      from: utcDate(DAY_ONE),
      to: utcDate(DAY_ONE + 60 * DAY_MS),
      all: { projects: 1, edits: 9, sessions: 1 },
      external: { projects: 1, edits: 7, sessions: 1 },
    });
    expect(first.days).toHaveLength(61);
    expect(first.days[0]).toEqual({
      date: utcDate(DAY_ONE),
      all: 5,
      external: 3,
      projects: 2,
      sessions: 2,
    });
    expect(first.days.at(-1)).toEqual({
      date: utcDate(DAY_ONE + 60 * DAY_MS),
      all: 4,
      external: 4,
      projects: 1,
      sessions: 1,
    });

    // 98 days ending today: day one leaves the list, never the totals.
    vi.setSystemTime(DAY_ONE + 98 * DAY_MS);
    const later = (await summary(analytics)).agent!;
    expect(later).toMatchObject({
      since: utcDate(DAY_ONE),
      from: utcDate(DAY_ONE + DAY_MS),
      to: utcDate(DAY_ONE + 98 * DAY_MS),
      all: { projects: 0, edits: 9, sessions: 0 },
      external: { projects: 0, edits: 7, sessions: 0 },
    });
    expect(later.days).toHaveLength(98);
    expect(later.days.find((day) => day.all > 0)).toEqual({
      date: utcDate(DAY_ONE + 60 * DAY_MS),
      all: 4,
      external: 4,
      projects: 1,
      sessions: 1,
    });
  });

  it("refuses a tally it cannot attribute to a day of the window", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const analytics = new AnalyticsDO(sqliteState());
    const valid = {
      session: SESSION_1,
      project: PROJECT_1,
      cohort: "external",
      edits: 1,
    };
    for (const invalid of [
      { ...valid, session: "S1" },
      { ...valid, project: HASH_A.toUpperCase() },
      { ...valid, cohort: "bots" },
      { ...valid, edits: 0 },
      { ...valid, edits: 1.5 },
      { ...valid, day: utcDate(DAY_ONE + DAY_MS) },
      { ...valid, day: utcDate(DAY_ONE - 30 * DAY_MS) },
      { ...valid, account: "admin-1" },
    ])
      expect((await agentTally(analytics, invalid)).status).toBe(400);
    expect((await summary(analytics)).agent).toBeUndefined();
    expect(
      (
        await agentTally(analytics, {
          ...valid,
          day: utcDate(DAY_ONE - 29 * DAY_MS),
        })
      ).status,
    ).toBe(204);
    expect((await summary(analytics)).agent).toMatchObject({
      since: utcDate(DAY_ONE - 29 * DAY_MS),
      external: { edits: 1 },
    });
  });

  it("keeps hashes 37 UTC days, then only per-day counts per cohort, and restores from the backup", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const analytics = new AnalyticsDO(sqliteState());
    await agentTally(analytics, {
      session: SESSION_1,
      project: PROJECT_1,
      cohort: "external",
      edits: 3,
    });
    await agentTally(analytics, {
      session: SESSION_3,
      project: PROJECT_1,
      cohort: "team",
      edits: 2,
    });
    const backup = async () =>
      (await analytics.fetch(new Request("https://analytics.internal/backup")))
        .text()
        .then((text) => JSON.parse(text) as Record<string, unknown>);

    // Restore from the parts of a v2 snapshot, each checked against its digest.
    const parts = backups(analytics);
    const manifest = await (await parts("POST"))!.json();
    expect(manifest.tables).toMatchObject({
      agent_tallies: 2,
      agent_day_counts: 0,
    });
    const restored = new DatabaseSync(":memory:");
    for (const definition of manifest.schema) restored.exec(definition.sql);
    for (const part of manifest.parts) {
      const body = await (await parts(
        "GET",
        `?snapshot=${manifest.snapshot}&part=${part.index}`,
      ))!.text();
      expect(createHash("sha256").update(body).digest("hex")).toBe(part.sha256);
      for (const row of JSON.parse(body) as Record<
        string,
        string | number | null
      >[]) {
        const keys = Object.keys(row);
        restored
          .prepare(
            `INSERT INTO "${part.table}" (${keys.map((key) => `"${key}"`).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
          )
          .run(...Object.values(row));
      }
    }
    await parts("DELETE", `?snapshot=${manifest.snapshot}`);
    const recovered = new AnalyticsDO(sqliteState(restored));
    expect((await summary(recovered)).agent).toEqual(
      (await summary(analytics)).agent,
    );
    // A restored store still merges by maximum.
    await agentTally(recovered, {
      session: SESSION_1,
      project: PROJECT_1,
      cohort: "external",
      edits: 3,
    });
    expect((await summary(recovered)).agent).toMatchObject({
      all: { projects: 1, edits: 5, sessions: 2 },
    });

    // The day's first request retires what has aged out; a backup does not.
    vi.setSystemTime(DAY_ONE + 36 * DAY_MS);
    await summary(analytics);
    expect(JSON.stringify(await backup())).toContain(SESSION_1);
    vi.setSystemTime(DAY_ONE + 37 * DAY_MS);
    await summary(analytics);
    const retired = await backup();
    for (const hash of [SESSION_1, SESSION_3, PROJECT_1])
      expect(JSON.stringify(retired)).not.toContain(hash);
    expect(
      (retired.tables as Record<string, unknown>).agent_day_counts,
    ).toEqual([
      {
        day: Math.floor(DAY_ONE / DAY_MS),
        cohort: "external",
        edits: 3,
        sessions: 1,
        projects: 1,
      },
      {
        day: Math.floor(DAY_ONE / DAY_MS),
        cohort: "team",
        edits: 2,
        sessions: 1,
        projects: 1,
      },
    ]);
    // The figures read on from those counts.
    const agent = (await summary(analytics)).agent!;
    expect(agent).toMatchObject({
      since: utcDate(DAY_ONE),
      all: { projects: 0, edits: 5, sessions: 0 },
      external: { projects: 0, edits: 3, sessions: 0 },
    });
    expect(agent.days[0]).toEqual({
      date: utcDate(DAY_ONE),
      all: 5,
      external: 3,
      projects: 2,
      sessions: 2,
    });
  });

  it("carries China tallies into the global result once, however often they arrive", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const overseas = new AnalyticsDO(sqliteState());
    await sync(overseas, "prepare", {});
    const china = new AnalyticsDO(sqliteState());
    await sync(china, "activate", { summary: await summary(overseas) });
    await sync(overseas, "seed", await (await sync(china, "baseline")).json());

    // One owner's copy, edited through a session in each region.
    await agentTally(overseas, {
      session: SESSION_1,
      project: PROJECT_1,
      cohort: "external",
      edits: 1,
    });
    const chinaTally = {
      session: SESSION_2,
      project: PROJECT_1,
      cohort: "external",
      edits: 2,
    };
    expect((await agentTally(china, chinaTally)).status).toBe(204);
    await hit(china, HASH_A);
    const batch = await (await sync(china, "batch")).json();
    expect(batch.events.map((event: { kind: string }) => event.kind)).toEqual([
      "agent",
      "hit",
    ]);

    // An unknown kind still refuses the whole batch, visitors included.
    const unknown = structuredClone(batch);
    unknown.events[0].kind = "agent-tool";
    expect((await sync(overseas, "receive", unknown)).status).toBe(400);
    const invalid = structuredClone(batch);
    invalid.events[0].payload.edits = -1;
    expect((await sync(overseas, "receive", invalid)).status).toBe(400);
    expect((await summary(overseas)).totals).toEqual({ pv: 0, uv: 0 });
    expect((await summary(overseas)).agent?.all.edits).toBe(1);

    const receipt = await (await sync(overseas, "receive", batch)).json();
    const global = {
      projects: 1,
      edits: 3,
      sessions: 2,
    };
    expect(receipt.summary.agent).toMatchObject({
      all: global,
      external: global,
    });
    // A replayed batch and a resent absolute tally add nothing.
    expect(
      (await (await sync(overseas, "receive", batch)).json()).summary.agent,
    ).toMatchObject({ all: global });
    expect((await sync(china, "ack", receipt)).status).toBe(200);
    await agentTally(china, chinaTally);
    const resent = await (await sync(china, "batch")).json();
    const second = await (await sync(overseas, "receive", resent)).json();
    expect(second.summary.agent).toMatchObject({ all: global });
    expect((await sync(china, "ack", second)).status).toBe(200);
    // China serves the global figures.
    expect((await summary(china)).agent).toMatchObject({ all: global });
  });
});

/** Every `agent-traffic` total, zero unless given. */
function trafficTotals(totals: Partial<TrafficTotals> = {}): TrafficTotals {
  return {
    requests: 0,
    requestBytes: 0,
    responseBytes: 0,
    toolCalls: 0,
    toolCallRequests: 0,
    toolTextInputTokens: 0,
    toolTextOutputTokens: 0,
    mcpRequests: 0,
    legacyMcpRequests: 0,
    ...totals,
  };
}

/**
 * A session's absolute traffic for one day, as a relay sends it: the client
 * totals only when given, as a relay older than them leaves them out.
 */
async function agentTraffic(
  analytics: AnalyticsDO,
  tally: {
    day?: string;
    session: string;
    cohort: string;
  } & Partial<TrafficTotals> &
    Record<string, unknown>,
) {
  const { day, session, cohort, ...totals } = tally;
  const { mcpRequests, legacyMcpRequests, ...sent } = trafficTotals(totals);
  return analytics.fetch(
    new Request("https://analytics.internal/agent-traffic", {
      method: "POST",
      body: JSON.stringify({
        day: day ?? utcDate(Date.now()),
        session,
        cohort,
        ...sent,
        ...("mcpRequests" in totals || "legacyMcpRequests" in totals
          ? { mcpRequests, legacyMcpRequests }
          : {}),
      }),
    }),
  );
}

describe("Agent traffic (#2794)", () => {
  it("merges each session's absolute totals field by field and sums the cohorts into all", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const analytics = new AnalyticsDO(sqliteState());
    await agentTally(analytics, {
      session: SESSION_1,
      project: PROJECT_1,
      cohort: "external",
      edits: 1,
    });
    // Edits alone carry no traffic.
    expect((await summary(analytics)).agent).not.toHaveProperty("traffic");

    const external = { session: SESSION_1, cohort: "external" };
    expect(
      (
        await agentTraffic(analytics, {
          ...external,
          requests: 4,
          requestBytes: 1_000,
          responseBytes: 9_000,
        })
      ).status,
    ).toBe(204);
    // Resent, reordered and partly older: each total keeps its largest.
    await agentTraffic(analytics, {
      ...external,
      requests: 3,
      requestBytes: 1_200,
      responseBytes: 8_000,
      toolCalls: 2,
      toolCallRequests: 3,
      toolTextInputTokens: 50,
      toolTextOutputTokens: 700,
    });
    await agentTraffic(analytics, {
      session: SESSION_3,
      cohort: "team",
      requests: 10,
      requestBytes: 5_000,
      responseBytes: 40_000,
    });

    expect((await summary(analytics)).agent?.traffic).toEqual({
      all: trafficTotals({
        requests: 14,
        requestBytes: 6_200,
        responseBytes: 49_000,
        toolCalls: 2,
        toolCallRequests: 3,
        toolTextInputTokens: 50,
        toolTextOutputTokens: 700,
      }),
      external: trafficTotals({
        requests: 4,
        requestBytes: 1_200,
        responseBytes: 9_000,
        toolCalls: 2,
        toolCallRequests: 3,
        toolTextInputTokens: 50,
        toolTextOutputTokens: 700,
      }),
    });

    // A new day adds to the totals, and day one stays in them.
    vi.setSystemTime(DAY_ONE + DAY_MS);
    await agentTraffic(analytics, { ...external, requests: 1 });
    expect((await summary(analytics)).agent?.traffic?.external.requests).toBe(
      5,
    );
    vi.setSystemTime(DAY_ONE + 30 * DAY_MS);
    expect((await summary(analytics)).agent?.traffic).toMatchObject({
      all: { requests: 15 },
      external: { requests: 5 },
    });
  });

  it("lists each day's traffic and reads the client totals of an older relay as 0", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const analytics = new AnalyticsDO(sqliteState());
    // A relay older than the client totals.
    await agentTraffic(analytics, {
      session: SESSION_1,
      cohort: "external",
      requests: 4,
      toolCalls: 1,
    });
    vi.setSystemTime(DAY_ONE + 2 * DAY_MS);
    await agentTally(analytics, {
      session: SESSION_2,
      project: PROJECT_1,
      cohort: "external",
      edits: 3,
    });
    for (const [session, cohort, requests, mcp, legacy] of [
      [SESSION_2, "external", 5, 3, 1],
      [SESSION_2, "external", 4, 4, 0],
      [SESSION_3, "team", 2, 0, 0],
    ] as const)
      expect(
        (
          await agentTraffic(analytics, {
            session,
            cohort,
            requests,
            mcpRequests: mcp,
            legacyMcpRequests: legacy,
          })
        ).status,
      ).toBe(204);

    const agent = (await summary(analytics)).agent!;
    expect(agent.traffic?.all).toEqual(
      trafficTotals({
        requests: 11,
        toolCalls: 1,
        mcpRequests: 4,
        legacyMcpRequests: 1,
      }),
    );
    expect(agent.days).toEqual([
      {
        date: utcDate(DAY_ONE),
        all: 0,
        external: 0,
        projects: 0,
        sessions: 0,
        traffic: trafficTotals({ requests: 4, toolCalls: 1 }),
      },
      {
        date: utcDate(DAY_ONE + DAY_MS),
        all: 0,
        external: 0,
        projects: 0,
        sessions: 0,
        traffic: trafficTotals(),
      },
      {
        date: utcDate(DAY_ONE + 2 * DAY_MS),
        all: 3,
        external: 3,
        projects: 1,
        sessions: 1,
        traffic: trafficTotals({
          requests: 7,
          mcpRequests: 4,
          legacyMcpRequests: 1,
        }),
      },
    ]);
  });

  it("adds the client totals to traffic stored before them, as 0", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const db = new DatabaseSync(":memory:");
    const columns = `requests INTEGER NOT NULL, request_bytes INTEGER NOT NULL,
      response_bytes INTEGER NOT NULL, tool_calls INTEGER NOT NULL,
      tool_call_requests INTEGER NOT NULL,
      tool_text_input_tokens INTEGER NOT NULL,
      tool_text_output_tokens INTEGER NOT NULL`;
    db.exec(`
      CREATE TABLE agent_traffic (day INTEGER NOT NULL,
        session_hash TEXT NOT NULL, cohort TEXT NOT NULL, ${columns},
        PRIMARY KEY (day, session_hash)) WITHOUT ROWID;
      CREATE TABLE agent_traffic_day_counts (day INTEGER NOT NULL,
        cohort TEXT NOT NULL, sessions INTEGER NOT NULL, ${columns},
        PRIMARY KEY (day, cohort)) WITHOUT ROWID;
      INSERT INTO agent_traffic VALUES
        (${Math.floor(DAY_ONE / DAY_MS)}, '${SESSION_1}', 'external', 6, 0, 0, 0, 0, 0, 0);
    `);
    const analytics = new AnalyticsDO(sqliteState(db));
    await agentTraffic(analytics, {
      session: SESSION_2,
      cohort: "external",
      requests: 1,
      mcpRequests: 1,
      legacyMcpRequests: 0,
    });
    expect((await summary(analytics)).agent?.traffic?.all).toEqual(
      trafficTotals({ requests: 7, mcpRequests: 1 }),
    );
  });

  it("refuses traffic it cannot attribute to a counted session's day in the window", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const analytics = new AnalyticsDO(sqliteState());
    const valid = { session: SESSION_1, cohort: "external", requests: 1 };
    for (const invalid of [
      { ...valid, session: "S1" },
      { ...valid, cohort: "bots" },
      { ...valid, requests: 0 },
      { ...valid, requestBytes: -1 },
      { ...valid, toolCalls: 1.5 },
      { ...valid, responseBytes: Number.MAX_SAFE_INTEGER + 1 },
      { ...valid, project: PROJECT_1 },
      // The client totals come together and within the requests.
      { ...valid, mcpRequests: 2, legacyMcpRequests: 0 },
      { ...valid, mcpRequests: 1, legacyMcpRequests: 2 },
      { ...valid, day: utcDate(DAY_ONE + DAY_MS) },
      { ...valid, day: utcDate(DAY_ONE - 30 * DAY_MS) },
    ])
      expect((await agentTraffic(analytics, invalid)).status).toBe(400);
    const missing = await analytics.fetch(
      new Request("https://analytics.internal/agent-traffic", {
        method: "POST",
        body: JSON.stringify({
          day: utcDate(DAY_ONE),
          session: SESSION_1,
          cohort: "external",
          requests: 1,
        }),
      }),
    );
    expect(missing.status).toBe(400);
    // One client total without the other.
    const halfClients = await analytics.fetch(
      new Request("https://analytics.internal/agent-traffic", {
        method: "POST",
        body: JSON.stringify({
          day: utcDate(DAY_ONE),
          session: SESSION_1,
          cohort: "external",
          ...trafficTotals({ requests: 1, mcpRequests: 1 }),
          legacyMcpRequests: undefined,
        }),
      }),
    );
    expect(halfClients.status).toBe(400);
    expect((await summary(analytics)).agent).toBeUndefined();
    expect(
      (
        await agentTraffic(analytics, {
          ...valid,
          day: utcDate(DAY_ONE - 29 * DAY_MS),
        })
      ).status,
    ).toBe(204);
    expect((await summary(analytics)).agent).toMatchObject({
      since: utcDate(DAY_ONE - 29 * DAY_MS),
      traffic: { external: { requests: 1 } },
    });
  });

  it("keeps session hashes 37 UTC days, then only per-day totals per cohort, and restores from the backup", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const analytics = new AnalyticsDO(sqliteState());
    await agentTraffic(analytics, {
      session: SESSION_1,
      cohort: "external",
      requests: 3,
      responseBytes: 300,
    });
    await agentTraffic(analytics, {
      session: SESSION_3,
      cohort: "team",
      requests: 2,
      responseBytes: 200,
    });

    const parts = backups(analytics);
    const manifest = await (await parts("POST"))!.json();
    expect(manifest.tables).toMatchObject({
      agent_traffic: 2,
      agent_traffic_day_counts: 0,
    });
    const restored = new DatabaseSync(":memory:");
    for (const definition of manifest.schema) restored.exec(definition.sql);
    for (const part of manifest.parts) {
      const body = await (await parts(
        "GET",
        `?snapshot=${manifest.snapshot}&part=${part.index}`,
      ))!.text();
      for (const row of JSON.parse(body) as Record<
        string,
        string | number | null
      >[]) {
        const keys = Object.keys(row);
        restored
          .prepare(
            `INSERT INTO "${part.table}" (${keys.map((key) => `"${key}"`).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
          )
          .run(...Object.values(row));
      }
    }
    await parts("DELETE", `?snapshot=${manifest.snapshot}`);
    const recovered = new AnalyticsDO(sqliteState(restored));
    expect((await summary(recovered)).agent).toEqual(
      (await summary(analytics)).agent,
    );

    const backup = async () =>
      (await analytics.fetch(new Request("https://analytics.internal/backup")))
        .text()
        .then((text) => JSON.parse(text) as Record<string, unknown>);
    vi.setSystemTime(DAY_ONE + 36 * DAY_MS);
    await summary(analytics);
    expect(JSON.stringify(await backup())).toContain(SESSION_1);
    vi.setSystemTime(DAY_ONE + 37 * DAY_MS);
    await summary(analytics);
    const retired = await backup();
    for (const hash of [SESSION_1, SESSION_3])
      expect(JSON.stringify(retired)).not.toContain(hash);
    expect(
      (retired.tables as Record<string, unknown>).agent_traffic_day_counts,
    ).toEqual(
      [
        { cohort: "external", requests: 3, responseBytes: 300 },
        { cohort: "team", requests: 2, responseBytes: 200 },
      ].map(({ cohort, requests, responseBytes }) => ({
        day: Math.floor(DAY_ONE / DAY_MS),
        cohort,
        sessions: 1,
        requests,
        request_bytes: 0,
        response_bytes: responseBytes,
        tool_calls: 0,
        tool_call_requests: 0,
        tool_text_input_tokens: 0,
        tool_text_output_tokens: 0,
        mcp_requests: 0,
        legacy_mcp_requests: 0,
      })),
    );
    // The totals and the days listed read on from those sums.
    const agent = (await summary(analytics)).agent!;
    expect(agent.traffic).toEqual({
      all: trafficTotals({ requests: 5, responseBytes: 500 }),
      external: trafficTotals({ requests: 3, responseBytes: 300 }),
    });
    expect(agent.days[0]?.traffic).toEqual(
      trafficTotals({ requests: 5, responseBytes: 500 }),
    );
  });

  it("carries China traffic into the global result once, however often it arrives", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const overseas = new AnalyticsDO(sqliteState());
    await sync(overseas, "prepare", {});
    const china = new AnalyticsDO(sqliteState());
    await sync(china, "activate", { summary: await summary(overseas) });
    await sync(overseas, "seed", await (await sync(china, "baseline")).json());

    await agentTraffic(overseas, {
      session: SESSION_1,
      cohort: "external",
      requests: 2,
    });
    const chinaTraffic = {
      session: SESSION_2,
      cohort: "external",
      requests: 5,
      toolCalls: 1,
      toolCallRequests: 2,
      toolTextInputTokens: 30,
      toolTextOutputTokens: 400,
    };
    expect((await agentTraffic(china, chinaTraffic)).status).toBe(204);
    const batch = await (await sync(china, "batch")).json();
    expect(batch.events.map((event: { kind: string }) => event.kind)).toEqual([
      "agent-traffic",
    ]);
    const invalid = structuredClone(batch);
    invalid.events[0].payload.requests = -1;
    expect((await sync(overseas, "receive", invalid)).status).toBe(400);

    const global = trafficTotals({
      requests: 7,
      toolCalls: 1,
      toolCallRequests: 2,
      toolTextInputTokens: 30,
      toolTextOutputTokens: 400,
    });
    const receipt = await (await sync(overseas, "receive", batch)).json();
    expect(receipt.summary.agent.traffic).toEqual({
      all: global,
      external: global,
    });
    // A replayed batch and a resent absolute total add nothing.
    expect(
      (await (await sync(overseas, "receive", batch)).json()).summary.agent
        .traffic.all,
    ).toEqual(global);
    expect((await sync(china, "ack", receipt)).status).toBe(200);
    await agentTraffic(china, chinaTraffic);
    const resent = await (await sync(china, "batch")).json();
    const second = await (await sync(overseas, "receive", resent)).json();
    expect(second.summary.agent.traffic.all).toEqual(global);
    expect((await sync(china, "ack", second)).status).toBe(200);
    expect((await summary(china)).agent?.traffic?.all).toEqual(global);
  });
});

describe("visitor counting", () => {
  it("exports a resumable, restorable backup of more than 50,000 rows", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE visitors(visitor_hash TEXT PRIMARY KEY, last_seen_day INTEGER NOT NULL) WITHOUT ROWID;
      WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<69150)
      INSERT INTO visitors SELECT printf('%064x',x), ${Math.floor(DAY_ONE / DAY_MS)} FROM n;
    `);
    const analytics = new AnalyticsDO(sqliteState(db));
    await sync(analytics, "prepare", {});
    await hit(analytics, HASH_A);
    const collector = new AnalyticsDO(sqliteState());
    await sync(collector, "activate", { summary: await summary(analytics) });
    await sync(
      analytics,
      "seed",
      await (await sync(collector, "baseline")).json(),
    );
    await hit(collector, HASH_A);
    const batch = await (await sync(collector, "batch")).json();
    expect((await sync(analytics, "receive", batch)).status).toBe(200);
    await analytics.fetch(
      new Request("https://analytics.internal/load", {
        method: "POST",
        body: JSON.stringify({ country: "CH", ttfb: 450, shown: 1200 }),
      }),
    );
    const backup = backups(analytics);
    expect((await backup("POST", "", "other"))?.status).toBe(401);
    const response = await backup("POST");
    expect(response?.status).toBe(201);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    const manifest = await response!.json();
    expect(manifest.format).toBe("canvas-analytics-backup-v2");
    expect(manifest.tables.visitors).toBe(69_151);
    expect(
      manifest.parts.filter(
        ({ table }: { table: string }) => table === "visitors",
      ).length,
    ).toBeGreaterThan(1);

    await hit(analytics, HASH_B);
    expect(await (await backup("POST"))?.json()).toEqual(manifest);
    const restored = new DatabaseSync(":memory:");
    for (const definition of manifest.schema) restored.exec(definition.sql);
    restored.exec("BEGIN");
    for (const part of manifest.parts) {
      const query = `?snapshot=${manifest.snapshot}&part=${part.index}`;
      const exported = await backup("GET", query);
      expect(exported?.status).toBe(200);
      const body = await exported!.text();
      expect(Buffer.byteLength(body)).toBe(part.bytes);
      expect(createHash("sha256").update(body).digest("hex")).toBe(part.sha256);
      const page = JSON.parse(body) as Record<string, string | number | null>[];
      expect(page).toHaveLength(part.rows);
      const columns = Object.keys(page[0]!);
      const insert = restored.prepare(
        `INSERT INTO "${part.table}" (${columns.map((key) => `"${key}"`).join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
      );
      for (const row of page) insert.run(...Object.values(row));
    }
    restored.exec("COMMIT");
    const recovered = new AnalyticsDO(sqliteState(restored));
    expect((await sync(recovered, "receive", batch)).status).toBe(200);
    const report = await summary(recovered);
    expect(report.totals).toEqual({ pv: 2, uv: 69_151 });
    expect(report.loadTimes.all).toMatchObject({
      n: 1,
      ttfbP50: 500,
      shownP50: 1250,
    });
    expect(await hit(recovered, HASH_A)).toMatchObject({ pv: 3, uv: 69_151 });
    expect(await hit(recovered, HASH_B)).toMatchObject({ pv: 4, uv: 69_152 });
  });

  it("retires only the requested snapshot and stops serving expired parts", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const db = new DatabaseSync(":memory:");
    const analytics = new AnalyticsDO(sqliteState(db));
    await hit(analytics, HASH_A);
    const backup = backups(analytics);
    const first = await (await backup("POST"))!.json();
    const oldPart = `?snapshot=${first.snapshot}&part=0`;
    expect((await backup("GET", oldPart, "other"))?.status).toBe(401);
    expect(
      (await backup("DELETE", `?snapshot=${first.snapshot}`))?.status,
    ).toBe(204);
    const second = await (await backup("POST"))!.json();
    expect(second.snapshot).not.toBe(first.snapshot);
    expect(
      (await backup("DELETE", `?snapshot=${first.snapshot}`))?.status,
    ).toBe(404);
    expect((await backup("GET", oldPart))?.status).toBe(404);
    const currentPart = `?snapshot=${second.snapshot}&part=0`;
    expect((await backup("GET", currentPart))?.status).toBe(200);
    vi.setSystemTime(second.expiresAt);
    await analytics.alarm();
    expect((await backup("GET", currentPart))?.status).toBe(404);
    expect(
      rows(db, "SELECT COUNT(*) AS copies FROM analytics_backup_blocks"),
    ).toEqual([{ copies: 0 }]);
    expect((await summary(analytics)).totals).toEqual({ pv: 1, uv: 1 });
  });

  it("refuses an oversized export before materializing rows and keeps counting available", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE visitors(visitor_hash TEXT PRIMARY KEY, last_seen_day INTEGER NOT NULL);
      WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<50001)
      INSERT INTO visitors SELECT printf('%064x',x), 1 FROM n;`);
    const analytics = new AnalyticsDO(sqliteState(db));
    const response = await analytics.fetch(
      new Request("https://analytics.internal/backup"),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "backup-too-large" });
    expect((await summary(analytics)).totals.uv).toBe(50001);
  });

  it("restores retired history and page-load buckets as well as current identities", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const original = new AnalyticsDO(sqliteState());
    await hit(original, HASH_A);
    vi.setSystemTime(DAY_ONE + 368 * DAY_MS);
    await hit(original, HASH_B);
    await original.fetch(
      new Request("https://analytics.internal/load", {
        method: "POST",
        body: JSON.stringify({ country: "CH", ttfb: 450, shown: 1200 }),
      }),
    );
    const backup = await (
      await original.fetch(new Request("https://analytics.internal/backup"))
    ).json();
    const db = new DatabaseSync(":memory:");
    for (const definition of backup.schema) db.exec(definition.sql);
    for (const [table, rows] of Object.entries(backup.tables)) {
      for (const row of rows as Record<string, string | number | null>[]) {
        const keys = Object.keys(row);
        db.prepare(
          `INSERT INTO "${table}" (${keys.map((key) => `"${key}"`).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
        ).run(...Object.values(row));
      }
    }
    const recovered = new AnalyticsDO(sqliteState(db));
    const report = await summary(recovered);
    expect(report.totals).toEqual({ pv: 2, uv: 2 });
    expect(report.days.at(-369)).toMatchObject({ pv: 1, uv: 1 });
    expect(report.loadTimes.all).toMatchObject({
      n: 1,
      ttfbP50: 500,
      shownP50: 1250,
    });
  });

  it("exports a complete restorable snapshot without retiring yesterday's identities", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const analytics = new AnalyticsDO(sqliteState());
    await hit(analytics, HASH_A);
    await hit(analytics, HASH_A, { path: "/editor" });
    vi.setSystemTime(DAY_ONE + DAY_MS);
    const response = await analytics.fetch(
      new Request("https://analytics.internal/backup"),
    );
    expect(response.status).toBe(200);
    const backup = await response.json();
    expect(backup.format).toBe("canvas-analytics-backup-v1");
    expect(backup.tables.daily_visitors).toEqual([
      {
        day: Math.floor(DAY_ONE / DAY_MS),
        visitor_hash: HASH_A,
        source: "direct-or-unknown",
      },
    ]);
    const restored = new DatabaseSync(":memory:");
    for (const definition of backup.schema) restored.exec(definition.sql);
    for (const [table, rows] of Object.entries(backup.tables)) {
      for (const row of rows as Record<string, string | number | null>[]) {
        const keys = Object.keys(row);
        restored
          .prepare(
            `INSERT INTO "${table}" (${keys.map((key) => `"${key}"`).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
          )
          .run(...Object.values(row));
      }
    }
    const recovered = new AnalyticsDO(sqliteState(restored));
    expect((await summary(recovered)).totals).toEqual({ pv: 2, uv: 1 });
    expect(await hit(recovered, HASH_A)).toMatchObject({ pv: 3, uv: 1 });
    expect((await summary(recovered)).paths).toContainEqual({
      path: "/editor",
      pv: 1,
      uv: 0,
    });
  });

  it("counts a returning visitor once, whatever the day", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const analytics = new AnalyticsDO(sqliteState());
    await hit(analytics, HASH_A, { source: "social:github" });
    await hit(analytics, HASH_A, { path: "/editor" });
    vi.setSystemTime(DAY_ONE + 3 * DAY_MS);
    expect(await hit(analytics, HASH_A)).toEqual({
      pv: 3,
      uv: 1,
      scope: "all",
    });
    expect(await hit(analytics, HASH_B)).toMatchObject({ pv: 4, uv: 2 });
    const report = await summary(analytics);
    // Each day still counts who came that day.
    expect(report.days.at(-4)).toMatchObject({ pv: 2, uv: 1 });
    expect(report.days.at(-1)).toMatchObject({ pv: 2, uv: 2 });
    // The second view had no source of its own; it keeps GitHub's.
    expect(report.sources).toContainEqual({
      source: "social:github",
      pv: 2,
      uv: 1,
    });
  });

  it("keeps only today's hashes per day, and drops ids whose cookie expired", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const db = new DatabaseSync(":memory:");
    const analytics = new AnalyticsDO(sqliteState(db));
    await hit(analytics, HASH_A);
    vi.setSystemTime(DAY_ONE + DAY_MS);
    await hit(analytics, HASH_B);
    const day = Math.floor(DAY_ONE / DAY_MS);
    expect(rows(db, "SELECT day, visitors FROM daily_visitor_counts")).toEqual([
      { day, visitors: 1 },
    ]);
    expect(rows(db, "SELECT day FROM daily_visitors")).toEqual([
      { day: day + 1 },
    ]);

    // A year and a day later both cookies have expired: the ids go, and
    // the total keeps counting them.
    vi.setSystemTime(DAY_ONE + 368 * DAY_MS);
    const stats = await analytics
      .fetch(new Request("https://analytics.internal/stats"))
      .then((response) => response.json());
    expect(stats).toMatchObject({ uv: 2 });
    expect(rows(db, "SELECT visitor_hash FROM visitors")).toEqual([]);
  });

  it("starts the total from the visitors already counted, once", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const today = Math.floor(DAY_ONE / DAY_MS);
    const db = new DatabaseSync(":memory:");
    // A deployment from before the total became a counter.
    db.exec(`
      CREATE TABLE visitors (
        visitor_hash TEXT PRIMARY KEY,
        last_seen_day INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE daily_views (day INTEGER PRIMARY KEY, views INTEGER NOT NULL);
      CREATE TABLE daily_visitors (
        day INTEGER NOT NULL,
        visitor_hash TEXT NOT NULL,
        PRIMARY KEY (day, visitor_hash)
      ) WITHOUT ROWID;
      INSERT INTO visitors VALUES ('${HASH_A}', ${today - 1}), ('x', ${today - 1}), ('y', ${today});
      INSERT INTO daily_views VALUES (${today - 1}, 5), (${today}, 2);
      INSERT INTO daily_visitors VALUES
        (${today - 1}, '${HASH_A}'), (${today - 1}, 'x'), (${today}, 'y');
    `);
    const analytics = new AnalyticsDO(sqliteState(db));
    const stats = await analytics
      .fetch(new Request("https://analytics.internal/stats"))
      .then((response) => response.json());
    expect(stats).toEqual({ pv: 7, uv: 3, scope: "all" });
    const days = (await summary(analytics)).days.slice(-2);
    expect(days.map((entry) => [entry.pv, entry.uv])).toEqual([
      [5, 2],
      [2, 1],
    ]);

    // A known visitor adds a view, not a visitor; a later start leaves the
    // total alone.
    const again = new AnalyticsDO(sqliteState(db));
    expect(await hit(again, HASH_A)).toMatchObject({ pv: 8, uv: 3 });
    expect(await hit(again, HASH_B)).toMatchObject({ pv: 9, uv: 4 });
  });

  it("keeps each of the app's own pages in a row once Gallery entries fill the cap", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const analytics = new AnalyticsDO(sqliteState());
    const entries = Array.from({ length: 255 }, (_, index) => `/g/e${index}`);
    for (const path of [...entries, ...entries])
      await hit(analytics, HASH_A, { path });
    // Seen once, the named pages are the least viewed paths.
    for (const path of ["/changelog", "/plugins/", "/g/e255", "/g/e255"])
      await hit(analytics, HASH_A, { path });
    // A path per person, like one per entry, shares the cap.
    await hit(analytics, HASH_A, { path: "/@reader" });
    const { paths } = await summary(analytics);
    expect(paths).toContainEqual({ path: "/changelog", pv: 1, uv: 0 });
    expect(paths).toContainEqual({ path: "/plugins/", pv: 1, uv: 0 });
    const kept = paths.map(({ path }) => path);
    expect(kept).toContain("__other__");
    expect(kept).not.toContain("/@reader");
  });
});

describe("page-load times (#1581)", () => {
  async function load(
    analytics: AnalyticsDO,
    country: string,
    ttfb: number,
    shown: number,
  ) {
    return analytics.fetch(
      new Request("https://analytics.internal/load", {
        method: "POST",
        body: JSON.stringify({ country, ttfb, shown }),
      }),
    );
  }

  it("keeps counts per country and summarizes medians and 75th percentiles", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const db = new DatabaseSync(":memory:");
    const analytics = new AnalyticsDO(sqliteState(db));
    for (const [ttfb, shown] of [
      [150, 1100],
      [180, 1200],
      [420, 2600],
    ])
      expect((await load(analytics, "CH", ttfb!, shown!)).status).toBe(204);
    await load(analytics, "CN", 900, 4200);
    // Nothing a visitor could be told apart by is accepted or kept.
    expect((await load(analytics, "cn", 900, 4200)).status).toBe(400);
    expect((await load(analytics, "CN", -1, 4200)).status).toBe(400);
    expect((await load(analytics, "CN", 900, 1.5)).status).toBe(400);
    expect(
      Object.keys(
        rows(db, "SELECT * FROM load_times LIMIT 1")[0] as object,
      ).sort(),
    ).toEqual(["bucket", "count", "country", "day", "metric"]);

    const { loadTimes } = await summary(analytics);
    expect(loadTimes.days).toBe(30);
    expect(loadTimes.all).toMatchObject({ code: "ALL", n: 4 });
    expect(loadTimes.countries).toEqual([
      {
        code: "CH",
        n: 3,
        ttfbP50: 200,
        ttfbP75: 500,
        shownP50: 1250,
        shownP75: 3000,
      },
      {
        code: "CN",
        n: 1,
        ttfbP50: 900,
        ttfbP75: 900,
        shownP50: 5000,
        shownP75: 5000,
      },
    ]);
  });

  it("summarizes only the last 30 days, and drops days past retention", async () => {
    vi.useFakeTimers({ now: DAY_ONE });
    const db = new DatabaseSync(":memory:");
    const analytics = new AnalyticsDO(sqliteState(db));
    await load(analytics, "CH", 150, 1100);
    vi.setSystemTime(DAY_ONE + 30 * DAY_MS);
    expect((await summary(analytics)).loadTimes).toEqual({
      days: 30,
      all: null,
      countries: [],
    });
    vi.setSystemTime(DAY_ONE + 401 * DAY_MS);
    await summary(analytics);
    expect(rows(db, "SELECT day FROM load_times")).toEqual([]);
  });
});
