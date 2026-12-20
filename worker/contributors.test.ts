import { expect, it, vi } from "vitest";
import worker from "./index";
import {
  environment,
  ORIGIN,
  makerOf,
  submitOne,
  seatOf,
} from "./gallery.test-support";

function read(
  env: ReturnType<typeof environment>,
  path = "/contributors.svg",
  method = "GET",
) {
  return worker.fetch(new Request(ORIGIN + path, { method }), {
    ...env,
    ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
  } as unknown as Parameters<typeof worker.fetch>[1]);
}

it("opens the existing all-time directory without adding a history step", async () => {
  const response = await read(environment(), "/contributors");
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe(
    ORIGIN + "/?contributors=people",
  );
});

it("credits only visible humans and rechecks visibility even in the same week", async () => {
  const env = environment();
  const cookie = await makerOf(env);
  await submitOne(env, "Circuit", { cookie });
  await submitOne(env, "AI work", { cookie: await seatOf(env) });
  env.authSql.exec(
    "UPDATE users SET display_name=? WHERE email='maker@example.com'",
    "李雷 & <draw>",
  );
  const response = await read(env);
  expect(response.headers.get("content-type")).toContain("image/svg+xml");
  expect(response.headers.get("cache-control")).toContain("no-store");
  const svg = await response.text();
  expect(svg).toContain("李雷 &amp; &lt;draw&gt;");
  expect(svg.match(/<circle\b/gu)).toHaveLength(1);
  env.authSql.exec(
    "UPDATE portfolios SET visible=0 WHERE actor IN (SELECT id FROM users WHERE email='maker@example.com')",
  );
  expect(await (await read(env)).text()).not.toContain("李雷");
  env.authSql.exec("UPDATE portfolios SET visible=1");
  expect(await (await read(env)).text()).toContain("李雷");
  env.authSql.exec(
    "INSERT INTO account_deletions(user_id,receipt_hash) SELECT id,'receipt' FROM users WHERE email='maker@example.com'",
  );
  expect(await (await read(env)).text()).toContain("View Gallery contributors");
});

it("starts each weekly batch in the Gallery's ranked contributor order", async () => {
  const env = environment();
  const id = await submitOne(env, "First", { cookie: await makerOf(env) });
  const second = "second-contributor";
  env.authSql.exec(
    "INSERT INTO users(id,provider,provider_id,display_name,created_at) VALUES(?,'github',?,'Second',datetime())",
    second,
    second,
  );
  env.gallerySql.exec(
    "INSERT INTO entry_reviews(id,entry_id,preview_revision,reviewer_id,reviewer_name,verdict,created_at,visibility) VALUES('review-1',?,'v1',?,'Second','issue',datetime(),'public'),('review-2',?,'v1',?,'Second','issue',datetime(),'public')",
    id,
    second,
    id,
    second,
  );
  env.authSql.exec(
    "UPDATE users SET display_name='First' WHERE email='maker@example.com'",
  );
  const svg = await (await read(env)).text();
  const labels = [...svg.matchAll(/<title>([^<]+)<\/title>/gu)].map(
    (m) => m[1]!,
  );
  expect(labels.slice(0, 2)).toEqual(["First", "Second"]);
});

it("does not reuse names when the directory is unavailable", async () => {
  const env = environment();
  await submitOne(env, "Public", { cookie: await makerOf(env) });
  expect(await (await read(env)).text()).toContain("<circle");
  const unavailable = {
    ...env,
    AUTH: {
      getByName: () => {
        throw Error("unavailable");
      },
    },
  };
  const fallback = await read(unavailable);
  expect(fallback.headers.get("cache-control")).toContain("no-store");
  expect(await fallback.text()).toContain("Directory unavailable");
});

it.each([
  [30, 0],
  [119, 0],
  [119, 120],
] as const)(
  "rotates through %i people despite a seat and %i consecutive missing accounts",
  async (count, missing) => {
    const env = environment();
    const id = await submitOne(env, "Circuit", { cookie: await makerOf(env) });
    await submitOne(env, "Seat", { cookie: await seatOf(env) });
    for (let i = 1; i < count + missing; i++) {
      const key = i < count ? "Reader" + i : "Absent" + i;
      if (i < count)
        env.authSql.exec(
          "INSERT INTO users(id,provider,provider_id,display_name,created_at) VALUES(?,'github',?,?,datetime())",
          key,
          key,
          key,
        );
      env.gallerySql.exec(
        "INSERT INTO entry_reviews(id,entry_id,preview_revision,reviewer_id,reviewer_name,verdict,created_at,visibility) VALUES(?,?,'v1',?,?,'issue',datetime(),'public')",
        key,
        id,
        key,
        key,
      );
    }
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const monday = Date.parse("2026-12-14T00:00:00Z");
      const week = 7 * 86400000;
      const image = async (at: number) => {
        vi.setSystemTime(at);
        return (await read(env)).text();
      };
      expect(await image(monday)).toBe(await image(monday + week - 1));
      const turns = new Map<string, number>();
      for (let i = 0; i < (missing ? 10 : 5); i++) {
        const svg = await image(monday + i * week);
        const labels = [...svg.matchAll(/<title>([^<]+)<\/title>/gu)].map(
          (m) => m[1]!,
        );
        expect(labels).toHaveLength(24);
        expect(new Set(labels).size).toBe(24);
        for (const name of labels) turns.set(name, (turns.get(name) ?? 0) + 1);
      }
      expect(turns.size).toBe(count);
      if (missing) return;
      // 120 places: four turns each, or one each plus one reserve.
      expect(new Set(turns.values())).toEqual(
        new Set(count === 30 ? [4] : [1, 2]),
      );
    } finally {
      vi.useRealTimers();
    }
  },
);

it("keeps a readable initial and short label for hostile or long public names", async () => {
  const env = environment();
  await submitOne(env, "Circuit", { cookie: await makerOf(env) });
  env.authSql.exec(
    "UPDATE users SET display_name=? WHERE email='maker@example.com'",
    "A</text><script>\u202E\u0001" + "W".repeat(90),
  );
  const svg = await (await read(env)).text();
  expect(svg).toContain(">A</text>");
  expect(svg).toContain("…</text>");
  expect(svg).not.toContain("<script>");
  expect(svg).not.toContain("\u202E");
  expect(svg).not.toContain("\u0001");
  expect(await (await read(env, "/contributors.svg", "HEAD")).text()).toBe("");
});
