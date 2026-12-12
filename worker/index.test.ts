import { expectConsoleErrors } from "../scripts/test-support/expected-errors";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** wrangler.jsonc allows comments and trailing commas; JSON does not. */
function wranglerConfig(file = "wrangler.jsonc"): {
  assets: {
    binding?: string;
    run_worker_first?: boolean | string[];
    not_found_handling?: string;
  };
  triggers?: { crons?: string[] };
  services?: { binding: string; service: string }[];
  ratelimits?: { name: string; simple: { limit: number; period: number } }[];
} {
  const source = readFileSync(resolve(process.cwd(), file), "utf8");
  const stripped = source
    .replace(/^\s*\/\/.*$/gmu, "")
    .replace(/,(\s*[}\]])/gu, "$1");
  return JSON.parse(stripped) as ReturnType<typeof wranglerConfig>;
}

describe("assets binding wiring", () => {
  it("schedules the netlist mark pass on Production", () => {
    // Stored Gallery marks answer the rule that produced them. Without a
    // tick, a deployed rule change would leave every one of them stale
    // until somebody remembered to press a button. The retired Preview Worker
    // deliberately has no cron; its no-trigger contract lives beside its
    // dormant Wrangler configuration.
    expect(wranglerConfig().triggers?.crons ?? []).not.toHaveLength(0);
  });

  it("routes asset requests through the Worker, with a binding to fetch", () => {
    // This test previously pinned the opposite, on the belief that listing
    // "/assets/*" in run_worker_first made env.ASSETS.fetch re-enter the
    // Worker and produce 1101. That belief was wrong, and it was expensive:
    // it left the shell-for-a-missing-chunk bug unfixable in principle.
    //
    // Measured against workerd locally: with the binding declared, a Worker
    // that runs first for /assets/* and calls env.ASSETS.fetch gets the
    // asset back for a hit and the SPA shell for a miss. No re-entry, no
    // 1101. The 1101 came from the binding being ABSENT, so env.ASSETS was
    // undefined and the first request to reach that line threw — which the
    // same local harness reproduced exactly, by omitting the binding.
    const { assets } = wranglerConfig();
    expect(assets.binding).toBe("ASSETS");
    // Every path reaches it: /assets/* and /api/*, the Gallery paths, whose
    // shell it enriches or whose direct document it returns, and every
    // other path, where it separates "a hashed file that is gone" from "a
    // route with no file", and a page the app serves from a path no page
    // serves, which answers 404 (#2159). Wrangler refuses "/*" listed
    // beside the paths it covers, so the setting is the boolean.
    expect(assets.run_worker_first).toBe(true);
    expect(assets.not_found_handling).toBe("single-page-application");
  });

  it("hands AnalogArena's pages to the Worker, which forwards them to analog-arena", () => {
    // Without these the asset layer answers /schematic with the editor's
    // shell and the forwarding never runs, /arena never redirects, and
    // chip-arena.com's / and /analytics show Analog Canvas's own pages;
    // /api/* already reaches the Worker.
    const config = wranglerConfig();
    expect(config.assets.run_worker_first).toBe(true);
    expect(config.services).toContainEqual({
      binding: "ARENA",
      service: "analog-arena",
    });
  });
});

describe("the /api flood limit", () => {
  it("is bound on Production", () => {
    expect(wranglerConfig().ratelimits).toContainEqual(
      expect.objectContaining({
        name: "API_RATE_LIMITER",
        simple: expect.objectContaining({ period: 60 }),
      }),
    );
  });

  it("refuses an address past its allowance, except the Owner's jobs and Arena", async () => {
    const { default: worker } = await import("./index");
    const keys: string[] = [];
    let limiterFails = false;
    const env = {
      API_RATE_LIMITER: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key);
          if (limiterFails) throw new Error("limiter unavailable");
          return { success: false };
        },
      },
      GALLERY_BACKUP_TOKEN: "backup-token",
    } as unknown as Parameters<typeof worker.fetch>[1];
    const call = (path: string, headers: Record<string, string>) =>
      worker.fetch(
        new Request(`https://canvas.test${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ operation: "capabilities" }),
        }),
        env,
      );
    const address = { "cf-connecting-ip": "203.0.113.7" };

    const refused = await call("/api/simulate", address);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    // Not the daily allowances' refusal, and it names the usage policy.
    expect(await refused.json()).toMatchObject({
      error: "too-many-requests",
      usage: expect.stringContaining("free to read, download in bulk"),
    });
    expect(keys).toEqual(["203.0.113.7"]);

    // Owner backup jobs, a local request with no client address and
    // AnalogArena's forwarded API are not counted.
    const backup = { ...address, authorization: "Bearer backup-token" };
    const retired = await call("/api/simulate", backup);
    expect(retired.status).toBe(410);
    expect(await retired.json()).toMatchObject({
      error: "hosted-simulation-retired",
    });
    expect((await call("/api/simulate", {})).status).toBe(410);
    expectConsoleErrors(["Arena unreachable", new Error("no ARENA binding")]);
    expect((await call("/api/arena/battle", address)).status).not.toBe(429);
    expect(keys).toHaveLength(1);

    // A limiter that fails lets the request through.
    limiterFails = true;
    expect((await call("/api/simulate", address)).status).toBe(410);
  });
});

describe("hosted simulation", () => {
  it("returns 410 hosted-simulation-retired for /api/simulate and /api/simulation/*", async () => {
    const { default: worker } = await import("./index");
    const call = (path: string, body?: unknown) =>
      worker.fetch(
        new Request(`https://canvas.test${path}`, {
          method: body === undefined ? "GET" : "POST",
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        {} as Parameters<typeof worker.fetch>[1],
      );
    for (const response of [
      await call("/api/simulate", { operation: "run", netlist: "* R" }),
      await call("/api/simulate", { operation: "capabilities" }),
      await call("/api/simulation/runs", {}),
      await call("/api/simulation/runs/run-1"),
    ]) {
      expect(response.status).toBe(410);
      expect(await response.json()).toMatchObject({
        error: "hosted-simulation-retired",
      });
    }
  });

  it("acknowledges any residual legacy queue batch via the dormant queue handler", async () => {
    const { default: worker } = await import("./index");
    let acked = 0;
    await worker.queue({
      ackAll() {
        acked += 1;
      },
    });
    expect(acked).toBe(1);
  });
});

describe("the scheduled pass", () => {
  it("refreshes derived cards and monitors regional pulls when netlist marks fail", async () => {
    const { default: worker } = await import("./index");
    const operations: string[] = [];
    const env = {
      PROJECT_REGION: "overseas",
      PROJECT_SYNC_TOKEN: "sync-token",
      RESEND_API_KEY: "rk",
      AUTH_EMAIL_FROM: "noreply@canvas.test",
      ADMIN_EMAILS: "owner@canvas.test",
      GALLERY: {
        getByName: () => ({
          fetch: async (input: string) => {
            const operation = new URL(input).pathname.slice(1);
            operations.push(operation);
            if (operation === "netlistable-refresh")
              throw new Error("Gallery busy");
            if (operation === "sync-watchdog")
              return Response.json({ action: null, lastPullAt: null });
            return Response.json({ forgotten: true });
          },
        }),
      },
    };
    await expect(
      worker.scheduled(
        { scheduledTime: 0, cron: "*/5 * * * *" },
        env as unknown as Parameters<typeof worker.scheduled>[1],
      ),
    ).rejects.toThrow("Gallery busy");
    expect(operations[0]).toBe("netlistable-refresh");
    expect(operations).toContain("refresh-gallery-cards");
    expect(operations).not.toContain("publish-legacy-simulation");
    expect(operations.at(-1)).toBe("sync-watchdog");
  });

  it("defers the next scheduled Gallery Sim group until replication has headroom", async () => {
    const { default: worker } = await import("./index");
    let received = 100;
    let observedAt = Date.now();
    const marks: number[] = [];
    const limits: number[] = [];
    vi.stubGlobal("fetch", async () =>
      Response.json({
        region: "cn",
        received: { epoch: "current", sequence: received },
        observedAt,
        confirmedLastFiveMinutes: 40,
      }),
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const env = {
      RESOURCE_REGION: "overseas",
      RESOURCE_ACTION_PEER: "https://peer.canvas.test",
      RESOURCE_SYNC_PEER_TOKEN: "test-peer-token",
      GALLERY: {
        getByName: () => ({
          fetch: async (input: string, init: RequestInit) => {
            const operation = new URL(input).pathname.slice(1);
            if (operation === "resource-sync/status")
              return Response.json({
                region: "overseas",
                epoch: "current",
                sequence: 300,
                pending: received === 100 ? 100 : 2,
              });
            if (operation === "netlistable-refresh") {
              marks.push(JSON.parse(String(init.body)).limit);
              return Response.json({ scanned: 0, remaining: 0 });
            }
            if (operation === "publish-legacy-simulation")
              limits.push(JSON.parse(String(init.body)).limit);
            if (operation === "testbench-privacy")
              return Response.json({
                moved: { galleryEntries: 0, galleryEntryVersions: 0 },
              });
            return Response.json({ updated: 0, remaining: 0, pending: 0 });
          },
        }),
      },
    } as unknown as Parameters<typeof worker.scheduled>[1];
    const event = { scheduledTime: 0, cron: "*/5 * * * *" };
    await worker.scheduled(event, env);
    expect(limits).toEqual([]);
    expect(marks).toEqual([]);
    received = 290;
    observedAt = Date.now() - 130000;
    await worker.scheduled(event, env);
    expect(marks).toEqual([]);
    observedAt = Date.now();
    await worker.scheduled({ ...event, foregroundWaitMs: 500 }, env);
    expect(marks).toEqual([]);
    await worker.scheduled(event, env);
    expect(marks).toEqual([8]);
    expect(limits).toEqual([8]);
    await worker.scheduled({ ...event, foregroundWaitMs: 50 }, env);
    expect(limits).toEqual([8, 8]);
  });

  it("completes scheduled gallery maintenance and regional pull monitoring without hosted simulation checks", async () => {
    const { default: worker } = await import("./index");
    const operations: string[] = [];
    const env = {
      PROJECT_REGION: "overseas",
      PROJECT_SYNC_TOKEN: "sync-token",
      RESEND_API_KEY: "rk",
      AUTH_EMAIL_FROM: "noreply@canvas.test",
      ADMIN_EMAILS: "owner@canvas.test",
      GALLERY: {
        getByName: () => ({
          fetch: async (input: string) => {
            const operation = new URL(input).pathname.slice(1);
            operations.push(operation);
            if (operation === "sync-watchdog")
              return Response.json({ action: null, lastPullAt: null });
            return Response.json({
              updated: 0,
              remaining: 0,
              forgotten: true,
              pending: 0,
            });
          },
        }),
      },
    };
    await expect(
      worker.scheduled(
        { scheduledTime: 0, cron: "*/5 * * * *" },
        env as unknown as Parameters<typeof worker.scheduled>[1],
      ),
    ).resolves.toBeUndefined();
    expect(operations).not.toContain("simulation-check-next");
    expect(operations).toContain("publish-legacy-simulation");
    expect(operations).toContain("refresh-gallery-cards");
    expect(operations).toContain("sync-watchdog");
  });

  it("short-circuits /assets/ and /downloads/mcp/ straight to ASSETS before API limiters", async () => {
    const { default: worker } = await import("./index");
    let rateLimiterCalls = 0;
    const assetPaths: string[] = [];
    const env = {
      API_RATE_LIMITER: {
        limit: async () => {
          rateLimiterCalls += 1;
          return { success: false };
        },
      },
      ASSETS: {
        fetch: async (request: Request) => {
          const path = new URL(request.url).pathname;
          assetPaths.push(path);
          return new Response("asset-body", {
            status: 200,
            headers: { "content-type": "text/javascript; charset=utf-8" },
          });
        },
      },
    } as unknown as Parameters<typeof worker.fetch>[1];

    const js = await worker.fetch(
      new Request("https://canvas.test/assets/app-12345678.js", {
        headers: { "cf-connecting-ip": "203.0.113.9" },
      }),
      env,
    );
    const mcp = await worker.fetch(
      new Request("https://canvas.test/downloads/mcp/pkg.tgz", {
        method: "HEAD",
        headers: { "cf-connecting-ip": "203.0.113.9" },
      }),
      env,
    );
    expect(js.status).toBe(200);
    expect(mcp.status).toBe(200);
    expect(rateLimiterCalls).toBe(0);
    expect(assetPaths).toEqual([
      "/assets/app-12345678.js",
      "/downloads/mcp/pkg.tgz",
    ]);
  });
});
