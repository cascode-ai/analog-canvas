import { afterEach, expect, it, vi } from "vitest";
import { sqliteState } from "./gallery.test-support";
import { RegionalProjectDO } from "./regional-projects";
import { watchProjectJournal, watchRegionalPulls } from "./regional-watchdog";

afterEach(() => vi.useRealTimers());
const MINUTE = 60_000;

it("alerts the Owner from the source when the private region stops pulling, then reports recovery", async () => {
  vi.useFakeTimers();
  const t0 = Date.UTC(2026, 10, 7, 12);
  vi.setSystemTime(t0);
  const source = new RegionalProjectDO(sqliteState(), {
    PROJECT_REGION: "overseas",
  });
  const region = new RegionalProjectDO(sqliteState(), { PROJECT_REGION: "cn" });
  const pull = async () =>
    source.handle("sync-pull", {
      status: await (await region.handle("sync-status", {})).json(),
    });
  const mails: { subject: string; to: string }[] = [];
  let mailUp = true;
  const resend = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (!mailUp) return new Response("down", { status: 503 });
    mails.push(JSON.parse(String(init?.body)));
    return Response.json({ id: "sent" });
  }) as unknown as typeof fetch;
  const env = {
    PROJECT_REGION: "overseas",
    PROJECT_SYNC_TOKEN: "peer",
    RESEND_API_KEY: "key",
    AUTH_EMAIL_FROM: "alerts@example.test",
    ADMIN_EMAILS: "owner@example.test, second@example.test",
    GALLERY: {
      getByName: () => ({
        fetch: (url: string, init?: RequestInit) =>
          source.fetch(new Request(url, init)),
      }),
    },
  };
  const tick = (at: number) => watchRegionalPulls(env, at, resend);

  // A region that never pulled is not monitored.
  expect(await tick(t0 + 30 * MINUTE)).toBeNull();
  expect((await pull()).status).toBe(200);
  expect(await tick(t0 + 5 * MINUTE)).toBeNull();
  mailUp = false;
  expect(await tick(t0 + 11 * MINUTE)).toBeNull();
  mailUp = true;
  // The unsent alert is retried on the next tick, then repeats only hourly.
  expect(await tick(t0 + 16 * MINUTE)).toBe("alert");
  expect(await tick(t0 + 40 * MINUTE)).toBeNull();
  expect(await tick(t0 + 77 * MINUTE)).toBe("alert");
  vi.setSystemTime(t0 + 78 * MINUTE);
  expect((await pull()).status).toBe(200);
  mailUp = false;
  expect(await tick(t0 + 79 * MINUTE)).toBeNull();
  mailUp = true;
  expect(await tick(t0 + 80 * MINUTE)).toBe("recover");
  expect(await tick(t0 + 84 * MINUTE)).toBeNull();
  expect(mails.map((m) => m.subject)).toEqual([
    "Analog Canvas China region silent for 16 min",
    "Analog Canvas China region silent for 77 min",
    "Analog Canvas China region pulling again",
  ]);
  expect(new Set(mails.map((m) => m.to))).toEqual(
    new Set(["owner@example.test"]),
  );
});

it("watches nothing in the private region or without mail configuration", async () => {
  const resend = vi.fn() as unknown as typeof fetch;
  expect(
    await watchRegionalPulls(
      { PROJECT_REGION: "cn", PROJECT_SYNC_TOKEN: "x" },
      0,
      resend,
    ),
  ).toBeNull();
  expect(
    await watchRegionalPulls(
      { PROJECT_REGION: "overseas", PROJECT_SYNC_TOKEN: "x" },
      0,
      resend,
    ),
  ).toBeNull();
  expect(resend).not.toHaveBeenCalled();
});

it("mails the Owner daily while the Project journal is nearly full, and again once it refills", async () => {
  const sqlite = sqliteState();
  const source = new RegionalProjectDO(sqlite, {
    PROJECT_REGION: "overseas",
    PROJECT_SYNC_MAX_BYTES: 1000,
  });
  const fill = (bytes: number) => {
    sqlite.storage.sql.exec("DELETE FROM project_sync_payloads");
    sqlite.storage.sql.exec(
      "INSERT INTO project_sync_payloads VALUES ('head',0,?)",
      "x".repeat(bytes),
    );
  };
  const subjects: string[] = [];
  let mailUp = true;
  const resend = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (!mailUp) return new Response("down", { status: 503 });
    subjects.push(JSON.parse(String(init?.body)).subject);
    return Response.json({ id: "sent" });
  }) as unknown as typeof fetch;
  const env = {
    PROJECT_REGION: "overseas",
    PROJECT_SYNC_TOKEN: "peer",
    RESEND_API_KEY: "key",
    AUTH_EMAIL_FROM: "alerts@example.test",
    ADMIN_EMAILS: "owner@example.test",
    PROJECTS: {
      getByName: () => ({
        fetch: (url: string, init?: RequestInit) =>
          source.fetch(new Request(url, init)),
      }),
    },
  };
  // Right after a deploy the store can still run the release before.
  const older = {
    getByName: () => ({
      fetch: async () => Response.json({ error: "not-found" }, { status: 404 }),
    }),
  };
  expect(
    await watchProjectJournal({ ...env, PROJECTS: older }, 0, resend),
  ).toBe(false);
  expect(resend).not.toHaveBeenCalled();
  const tick = (hours: number) =>
    watchProjectJournal(env, hours * 60 * MINUTE, resend);
  fill(799);
  expect(await tick(0)).toBe(false);
  fill(850);
  mailUp = false;
  expect(await tick(1)).toBe(false);
  mailUp = true;
  expect(await tick(2)).toBe(true);
  expect(await tick(25)).toBe(false);
  expect(await tick(26)).toBe(true);
  fill(10);
  expect(await tick(27)).toBe(false);
  fill(990);
  expect(await tick(28)).toBe(true);
  expect(subjects).toEqual([
    "Analog Canvas Project journal 85% full",
    "Analog Canvas Project journal 85% full",
    "Analog Canvas Project journal 99% full",
  ]);
});
