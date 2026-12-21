import { gunzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import distribution from "../config/agent-mcp-distribution.json" with { type: "json" };
import canvas from "./index";
import * as regionalModule from "./regional-entry";
import entry from "./regional-entry";
import {
  REGIONAL_SCHEDULED_PATH,
  regionalRateLimiters,
} from "./regional-runtime";
import { regionalRuntimeBindings } from "./regional-entry.test-support";
import { environment, ORIGIN } from "./gallery.test-support";

afterEach(() => vi.restoreAllMocks());
const origin = "http://localhost:18082";
function target(extra: Record<string, unknown> = {}) {
  const source = environment();
  return {
    ...source,
    AUTH: source.AUTH!,
    ...regionalRuntimeBindings(),
    AUTH_REGIONAL_CLIENT: JSON.stringify({
      origin: ORIGIN,
      clientOrigin: origin,
      secret: "regional-runtime-client-secret-0123456789",
    }),
    PROJECT_SYNC_ADMIN_TOKEN: "regional-admin-token",
    ...extra,
  };
}

function analyticsReport(
  path: string,
  body: object,
  headers: Record<string, string>,
): Request {
  return new Request(origin + path, {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      "user-agent": "Mozilla/5.0 Firefox/150.0",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

it("advertises the verified release archive from the regional editor origin", async () => {
  const response = await entry.fetch(
    new Request(`${origin}/api/agent/mcp-manifest.json`),
    target(),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const manifest = await response.json();
  const downloadUrl = `${origin}/downloads/mcp/${distribution.release.asset}`;
  expect(manifest).toMatchObject({
    version: distribution.version,
    distribution: { downloadUrl, sha256: distribution.release.sha256 },
    launch: { command: "npx", env: { ANALOG_CANVAS_API_URL: origin } },
  });
  expect(manifest.launch.args.join(" ")).toContain("https://github.com/");
  expect(manifest.installation.command).toMatch(/^node /u);
  expect(manifest.installation.command).toContain(downloadUrl);
  expect(manifest.installation.command).toContain(distribution.release.sha256);
  const codexCommand = manifest.hosts.codex.command;
  expect(codexCommand).toMatch(/^node /u);
  expect(codexCommand).toContain(downloadUrl);
  expect(codexCommand).toContain(distribution.release.sha256);
  expect(codexCommand).toContain(
    `--install --origin ${JSON.stringify(origin)} --host codex`,
  );
  expect(manifest.hosts.codex.reviewCommand).toBe(
    `${codexCommand} --skill canvas-review`,
  );
});

it("exports only entrypoints workerd accepts: the handler and classes", () => {
  for (const [name, value] of Object.entries(regionalModule)) {
    if (name === "default") continue;
    expect(
      typeof value === "function" &&
        /^class\b/u.test(Function.prototype.toString.call(value)),
      `${name} must be a Durable Object or entrypoint class`,
    ).toBe(true);
  }
});

it("keeps Production's simple limit per client address in one window", async () => {
  let now = 0;
  const { API: limiter } = regionalRateLimiters(
    JSON.stringify({ API: { limit: 2, period: 60 } }),
    () => now,
  );
  const results = [];
  for (let i = 0; i < 3; i++)
    results.push((await limiter!.limit({ key: "203.0.113.9" })).success);
  expect(results).toEqual([true, true, false]);
  expect((await limiter!.limit({ key: "203.0.113.10" })).success).toBe(true);
  now = 60_000;
  expect((await limiter!.limit({ key: "203.0.113.9" })).success).toBe(true);
});

it("remembers at most 10,000 addresses, dropping the oldest window first", async () => {
  let now = 0;
  const { BOUNDED: limiter } = regionalRateLimiters(
    JSON.stringify({ BOUNDED: { limit: 1, period: 60 } }),
    () => now,
  );
  const ask = async (key: string) => (await limiter!.limit({ key })).success;
  expect(await ask("first")).toBe(true);
  for (let n = 1; n < 10_000; n++) await ask(`client-${n}`);
  // Full, not over: every address is still held to its window.
  expect(await ask("first")).toBe(false);
  expect(await ask("one more")).toBe(true);
  expect(await ask("client-9999")).toBe(false);
  expect(await ask("first")).toBe(true);
  // A renewed window is a new one, not the oldest.
  now = 60_000;
  expect(await ask("client-9999")).toBe(true);
  for (let n = 1; n < 10_000; n++) await ask(`later-${n}`);
  expect(await ask("client-9999")).toBe(false);
});

it("limits API floods by the proxy's address and ignores a client's own header", async () => {
  const env = target({
    REGIONAL_RATE_LIMITS: JSON.stringify({
      API_RATE_LIMITER: { limit: 1, period: 60 },
    }),
  });
  const ask = (headers: Record<string, string>) =>
    entry.fetch(
      new Request(`${origin}/api/agent/mcp-manifest.json`, { headers }),
      env,
    );
  // A client-chosen address never selects a fresh allowance.
  expect((await ask({ "x-real-ip": "198.51.100.7" })).status).toBe(200);
  expect(
    (
      await ask({
        "x-real-ip": "198.51.100.7",
        "cf-connecting-ip": "192.0.2.1",
      })
    ).status,
  ).toBe(429);
  // Loopback services without a proxy address are not counted.
  expect((await ask({})).status).toBe(200);
  // Gallery downloads do not use the exhausted API allowance in this region.
  expect(
    (
      await entry.fetch(
        new Request(`${origin}/api/gallery`, {
          headers: { "x-real-ip": "198.51.100.7" },
        }),
        env,
      )
    ).status,
  ).toBe(200);
});

it("negotiates gzip for the domestic public Analytics summary (#2851)", async () => {
  const env = target();
  const read = (encoding: string) =>
    entry.fetch(
      new Request(`${origin}/api/analytics`, {
        headers: { "accept-encoding": encoding },
      }),
      env,
    );
  const plain = await read("identity");
  const compressed = await read("gzip");
  expect(plain.headers.get("content-encoding")).toBeNull();
  expect(compressed.headers.get("content-encoding")).toBe("gzip");
  expect(compressed.headers.get("vary")).toContain("Accept-Encoding");
  expect(compressed.headers.get("cache-control")).toBe("no-store");
  const decoded = JSON.parse(
    gunzipSync(new Uint8Array(await compressed.arrayBuffer())).toString(),
  );
  expect(decoded.days).toEqual(
    ((await plain.json()) as { days: unknown }).days,
  );
});

it("attributes regional page views and keeps a returning browser's first country", async () => {
  const env = target();
  const tracked = await entry.fetch(
    analyticsReport(
      "/api/track",
      { p: "/editor" },
      {
        "x-real-ip": "198.51.100.7",
        "x-canvas-analytics-country": "CN",
      },
    ),
    env,
  );
  expect(tracked.status).toBe(200);
  const cookie = tracked.headers.getSetCookie()[0]!.split(";")[0]!;
  const returning = await entry.fetch(
    analyticsReport(
      "/api/track",
      { p: "/editor" },
      {
        cookie,
        "x-real-ip": "2001:db8::7",
        "x-canvas-analytics-country": "JP",
      },
    ),
    env,
  );
  expect(returning.status).toBe(200);

  const summary = await entry.fetch(
    new Request(`${origin}/api/analytics`),
    env,
  );
  expect(await summary.json()).toMatchObject({
    totals: { pv: 2, uv: 1 },
    countries: [
      { code: "CN", pv: 1, uv: 1 },
      { code: "JP", pv: 1, uv: 0 },
    ],
  });
});

it("uses the regional proxy's country for page-load samples", async () => {
  const env = target();
  const tracked = await entry.fetch(
    analyticsReport(
      "/api/track/load",
      { t: 250, l: 750 },
      {
        "x-real-ip": "2001:db8::7",
        "x-canvas-analytics-country": "JP",
      },
    ),
    env,
  );
  expect(tracked.status).toBe(204);

  const summary = await entry.fetch(
    new Request(`${origin}/api/analytics`),
    env,
  );
  expect(await summary.json()).toMatchObject({
    totals: { pv: 0, uv: 0 },
    loadTimes: { countries: [{ code: "JP", n: 1 }] },
  });
});

it("keeps visits without a valid proxy country in Unknown", async () => {
  const env = target();
  for (const headers of [
    { "x-real-ip": "198.51.100.7" },
    { "x-real-ip": "198.51.100.7", "x-canvas-analytics-country": "CN, JP" },
    { "x-canvas-analytics-country": "JP" },
  ] as Record<string, string>[]) {
    const response = await entry.fetch(
      analyticsReport("/api/track", { p: "/editor" }, headers),
      env,
    );
    expect(response.status).toBe(200);
  }

  const summary = await entry.fetch(
    new Request(`${origin}/api/analytics`),
    env,
  );
  expect(await summary.json()).toMatchObject({
    countries: [{ code: "XX", pv: 3, uv: 3 }],
  });
});

it("runs Production's scheduled work only for the loopback timer's credential", async () => {
  const scheduled = vi
    .spyOn(canvas, "scheduled")
    .mockResolvedValue(undefined as never);
  const env = target();
  const call = (headers: Record<string, string>, method = "POST") =>
    entry.fetch(
      new Request(origin + REGIONAL_SCHEDULED_PATH, { method, headers }),
      env,
    );
  expect((await call({})).status).toBe(404);
  expect(
    (
      await call({
        authorization: "Bearer regional-admin-token",
        "x-real-ip": "198.51.100.7",
      })
    ).status,
  ).toBe(404);
  expect(
    (await call({ authorization: "Bearer regional-admin-token" }, "GET"))
      .status,
  ).toBe(404);
  expect(scheduled).not.toHaveBeenCalled();
  const ran = await call({ authorization: "Bearer regional-admin-token" });
  expect(ran.status).toBe(200);
  expect(scheduled).toHaveBeenCalledTimes(1);
});
