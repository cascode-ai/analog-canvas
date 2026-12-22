import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  verifyStagedSite,
  releaseInterfaces,
  verifySiteRelease,
  verifyAgentManifest,
  verifyMcpAsset,
  onceSpread,
} from "./verify-agent-manifest.mjs";

/**
 * The manifest answering 200 is the check that existed before; these tests
 * pin the part that actually protects installers: the pinned asset must
 * serve bytes, and the served declaration must be this checkout's own.
 */
const MANIFEST_PATH = "/api/agent/mcp-manifest.json";
const VERSION = "0.15.7";
const DIGEST = createHash("sha256").update("asset-bytes").digest("hex");
const PINNED_URL = `https://github.com/cascode-ai/analog-canvas/releases/download/mcp-v${VERSION}/analog-canvas-mcp-server-${VERSION}.tgz`;
const MIRROR_PATH = `/downloads/mcp/analog-canvas-mcp-server-${VERSION}.tgz`;

const distribution = {
  schemaVersion: 1,
  name: "analog-canvas",
  version: VERSION,
  release: {
    buildPlatform: "linux",
    repository: "cascode-ai/analog-canvas",
    tag: `mcp-v${VERSION}`,
    asset: `analog-canvas-mcp-server-${VERSION}.tgz`,
    sha256: DIGEST,
  },
};

const manifest = (overrides = {}) => ({
  format: "analog-canvas-mcp-bootstrap-v1",
  name: "analog-canvas",
  version: VERSION,
  distribution: { downloadUrl: PINNED_URL, sha256: DIGEST },
  ...overrides,
});

/** A self-consistent declaration for `version` that pins its own release. */
const manifestFor = (version) => ({
  format: "analog-canvas-mcp-bootstrap-v1",
  name: "analog-canvas",
  version,
  distribution: {
    downloadUrl: `https://github.com/cascode-ai/analog-canvas/releases/download/mcp-v${version}/analog-canvas-mcp-server-${version}.tgz`,
    sha256: DIGEST,
  },
});

describe("verify-agent-manifest", () => {
  let server;
  let baseUrl;
  let state;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const moved = request.url === "/moved-manifest";
      if (request.url === MANIFEST_PATH || moved) {
        response.statusCode = moved ? 200 : state.manifestStatus;
        if (response.statusCode === 302)
          response.setHeader("location", "/moved-manifest");
        response.setHeader("content-type", "application/json");
        response.end(
          response.statusCode === 200 ? JSON.stringify(state.manifest) : "no",
        );
        return;
      }
      if (request.url === "/asset.tgz" || request.url === MIRROR_PATH) {
        response.statusCode = state.assetStatus;
        response.end(state.assetBytes);
        return;
      }
      response.statusCode = 404;
      response.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  /** Route the pinned GitHub URL to the local asset so tests stay hermetic. */
  function fetchImpl(url, init) {
    const href = String(url);
    if (href === PINNED_URL) return fetch(`${baseUrl}/asset.tgz`, init);
    if (new URL(href).origin !== baseUrl)
      throw new Error(`Unexpected test request: ${href}`);
    return fetch(href, init);
  }

  function freshState() {
    return {
      manifestStatus: 200,
      manifest: manifest(),
      assetStatus: 200,
      assetBytes: "asset-bytes",
    };
  }

  it("waits while a location still serves the version before, and reports one that never changes", async () => {
    const served = [manifest({ version: "0.15.6" }), manifest()];
    let checks = 0;
    const check = () => {
      checks += 1;
      const body = served.length > 1 ? served.shift() : served[0];
      return verifyAgentManifest({
        baseUrl: "https://canvas.test",
        distribution,
        verifyAsset: false,
        fetchImpl: async () => Response.json(body),
      });
    };
    await expect(onceSpread(check, { delayMs: 0 })).resolves.toMatchObject({
      version: VERSION,
    });
    served.splice(0, served.length, manifest({ version: "0.15.6" }));
    await expect(
      onceSpread(check, { attempts: 3, delayMs: 0 }),
    ).rejects.toThrow();
    expect(checks).toBe(5);
  });

  it("passes when the pinned asset answers and the declaration matches", async () => {
    state = freshState();
    await expect(
      verifyAgentManifest({ baseUrl, distribution, fetchImpl }),
    ).resolves.toMatchObject({
      version: VERSION,
      assetUrl: PINNED_URL,
      assetStatus: 200,
    });
  });

  it("rejects wrong archive bytes even when the server answers 200", async () => {
    state = freshState();
    state.assetBytes = "wrong archive bytes";
    await expect(
      verifyAgentManifest({ baseUrl, distribution, fetchImpl }),
    ).rejects.toThrow(/bytes do not match/su);
  });

  it("rejects a partial response instead of treating it as a complete archive", async () => {
    state = freshState();
    state.assetStatus = 206;
    await expect(verifyMcpAsset({ distribution, fetchImpl })).rejects.toThrow(
      /answered 206/su,
    );
  });

  it("checks the candidate asset before the new manifest is deployed", async () => {
    state = freshState();
    state.manifestStatus = 503;
    await expect(
      verifyMcpAsset({ distribution, fetchImpl }),
    ).resolves.toMatchObject({ version: VERSION, assetStatus: 200 });
  });

  it.each([
    { kind: "pinned bytes", bytes: "asset-bytes", metadata: {}, error: null },
    {
      kind: "wrong bytes",
      bytes: "other-bytes",
      metadata: {},
      error: /bytes do not match/su,
    },
    {
      kind: "another tag",
      bytes: "asset-bytes",
      metadata: { tag_name: "mcp-v0.15.6" },
      error: /Could not download the pinned MCP archive/su,
    },
    {
      kind: "a draft",
      bytes: "asset-bytes",
      metadata: { draft: true },
      error: /Could not download the pinned MCP archive/su,
    },
    {
      kind: "no matching asset",
      bytes: "asset-bytes",
      metadata: { assets: [] },
      error: /Could not download the pinned MCP archive/su,
    },
  ])(
    "checks $kind from the GitHub release API after a download timeout",
    async ({ bytes, metadata, error }) => {
      const releaseApi = `https://api.github.com/repos/cascode-ai/analog-canvas/releases/tags/mcp-v${VERSION}`;
      const assetApi =
        "https://api.github.com/repos/cascode-ai/analog-canvas/releases/assets/42";
      let assetReads = 0;
      const fetchImpl = async (url, init) => {
        if (String(url) === PINNED_URL)
          return new Response("gateway timeout", { status: 504 });
        if (String(url) === releaseApi)
          return Response.json({
            tag_name: distribution.release.tag,
            draft: false,
            assets: [
              { id: 17, name: "another-file", state: "uploaded" },
              { id: 42, name: distribution.release.asset, state: "uploaded" },
            ],
            ...metadata,
          });
        expect(String(url)).toBe(assetApi);
        assetReads += 1;
        expect(new Headers(init.headers).get("accept")).toBe(
          "application/octet-stream",
        );
        return new Response(bytes);
      };
      const result = verifyMcpAsset({
        distribution,
        fetchImpl,
        retryDelayMs: 0,
      });
      if (!error)
        await expect(result).resolves.toMatchObject({
          version: VERSION,
          assetUrl: PINNED_URL,
          assetStatus: 200,
          assetSource: "github-api",
        });
      else await expect(result).rejects.toThrow(error);
      expect(assetReads).toBe(Object.keys(metadata).length ? 0 : 1);
    },
  );

  it("checks the serving declaration without a second GitHub dependency", async () => {
    state = freshState();
    state.assetStatus = 503;
    await expect(
      verifyAgentManifest({
        baseUrl,
        distribution,
        fetchImpl,
        verifyAsset: false,
      }),
    ).resolves.toMatchObject({ version: VERSION, assetUrl: PINNED_URL });
  });

  it("verifies bytes from the archive the serving site advertises", async () => {
    state = freshState();
    state.manifest.distribution.downloadUrl = baseUrl + MIRROR_PATH;
    const requests = [];
    const observed = (url, init) => {
      requests.push(String(url));
      return fetchImpl(url, init);
    };
    await expect(
      verifyAgentManifest({
        baseUrl,
        distribution,
        fetchImpl: observed,
        requireSiteArchive: true,
      }),
    ).resolves.toMatchObject({
      assetUrl: baseUrl + MIRROR_PATH,
      assetStatus: 200,
    });
    expect(requests).toEqual([baseUrl + MANIFEST_PATH, baseUrl + MIRROR_PATH]);
    state.assetBytes = "wrong archive";
    await expect(
      verifyAgentManifest({ baseUrl, distribution, fetchImpl: observed }),
    ).rejects.toThrow(/bytes do not match/su);
  });

  it("rejects the old download route when a site archive is required", async () => {
    state = freshState();
    await expect(
      verifyAgentManifest({
        baseUrl,
        distribution,
        fetchImpl,
        requireSiteArchive: true,
      }),
    ).rejects.toThrow(/must advertise its own pinned MCP archive/su);
  });

  it("refuses a redirected installation manifest", async () => {
    state = freshState();
    state.manifestStatus = 302;
    await expect(
      verifyAgentManifest({ baseUrl, distribution, fetchImpl }),
    ).rejects.toThrow(/answered 302/su);
  });

  it("keeps explicit throttling even when discarding the response fails", async () => {
    const fetchImpl = async (url) => {
      expect(String(url)).toBe(PINNED_URL);
      const response = new Response("rate limited", { status: 429 });
      response.body.getReader(); // Canceling a locked response body rejects.
      return response;
    };
    await expect(
      verifyMcpAsset({ distribution, fetchImpl, retryDelayMs: 0 }),
    ).rejects.toThrow(/answered 429/su);
  });

  it("fails with the release-ordering remedy when the pinned asset is missing", async () => {
    state = freshState();
    state.assetStatus = 404;
    await expect(
      verifyAgentManifest({ baseUrl, distribution, fetchImpl }),
    ).rejects.toThrow(
      new RegExp(
        `answered 404.*Create the GitHub Release for mcp-v${VERSION}`,
        "su",
      ),
    );
  });

  it("refuses a manifest advertising another version", async () => {
    state = freshState();
    state.manifest = manifestFor("0.15.6");
    await expect(
      verifyAgentManifest({ baseUrl, distribution, fetchImpl }),
    ).rejects.toThrow(/serving another release/su);
  });

  it("refuses a manifest pinning another digest", async () => {
    state = freshState();
    state.manifest = manifest();
    state.manifest.distribution.sha256 = "b".repeat(64);
    await expect(
      verifyAgentManifest({ baseUrl, distribution, fetchImpl }),
    ).rejects.toThrow(/manifest is stale/su);
  });

  it("refuses a served minimum adapter release this checkout does not declare", async () => {
    state = freshState();
    state.manifest = manifest({ minimumVersion: "0.15.2" });
    await expect(
      verifyAgentManifest({ baseUrl, distribution, verifyAsset: false }),
    ).rejects.toThrow(/minimum adapter release 0\.15\.2.*declares none/su);
    await expect(
      verifyAgentManifest({
        baseUrl,
        distribution: { ...distribution, minimumVersion: "0.15.2" },
        verifyAsset: false,
      }),
    ).resolves.toMatchObject({ version: VERSION });
    state.manifest = manifest();
    await expect(
      verifyAgentManifest({
        baseUrl,
        distribution: { ...distribution, minimumVersion: "0.15.2" },
        verifyAsset: false,
      }),
    ).rejects.toThrow(/minimum adapter release none.*declares 0\.15\.2/su);
  });

  it("retries a transient manifest failure and succeeds", async () => {
    state = freshState();
    let manifestAttempts = 0;
    const flakyFetch = async (url, init) => {
      if (String(url).endsWith(MANIFEST_PATH) && manifestAttempts === 0) {
        manifestAttempts += 1;
        return new Response("no", { status: 503 });
      }
      return fetchImpl(url, init);
    };
    await expect(
      verifyAgentManifest({
        baseUrl,
        distribution,
        fetchImpl: flakyFetch,
        retryDelayMs: 1,
      }),
    ).resolves.toMatchObject({ version: VERSION });
    expect(manifestAttempts).toBe(1);
  });

  it("does not retry a deterministic manifest 404", async () => {
    state = freshState();
    state.manifestStatus = 404;
    let manifestAttempts = 0;
    const countingFetch = async (url, init) => {
      if (String(url).endsWith(MANIFEST_PATH)) manifestAttempts += 1;
      return fetchImpl(url, init);
    };
    await expect(
      verifyAgentManifest({
        baseUrl,
        distribution,
        fetchImpl: countingFetch,
        retryDelayMs: 1,
      }),
    ).rejects.toThrow(/answered 404/su);
    expect(manifestAttempts).toBe(1);
  });
});

describe("MCP site acceptance", () => {
  const supported = {
    interfaces: {
      "agent-api": { writes: "3.0", oldestRead: "3.0" },
      "project-file": { writes: 92, oldestRead: 24 },
    },
  };
  const policy = {
    ...distribution,
    node: ">=24.0.0",
    npmPublished: false,
    packageName: "@analog-canvas/mcp-server",
  };
  const origin = "https://one.test";
  const served = manifest({
    requirements: { node: policy.node },
    distribution: {
      downloadUrl: origin + MIRROR_PATH,
      sha256: DIGEST,
      packageName: policy.packageName,
      npmPublished: false,
    },
  });
  it("rejects a partial staged origin before activation, then verifies each recovered copy independently", async () => {
    const root = mkdtempSync(join(tmpdir(), "mcp-sites-"));
    try {
      for (const baseUrl of [origin, "https://two.test"]) {
        const dir = join(root, new URL(baseUrl).hostname);
        const path = join(dir, "downloads/mcp");
        mkdirSync(path, { recursive: true });
        const manifest = {
          ...served,
          distribution: {
            ...served.distribution,
            downloadUrl: baseUrl + MIRROR_PATH,
          },
        };
        const check = () =>
          verifyStagedSite({
            dir,
            baseUrl,
            manifest,
            interfaces: supported,
            distribution: policy,
          });
        writeFileSync(join(path, policy.release.asset), "asset-bytes");
        await expect(check()).rejects.toThrow();
        writeFileSync(
          join(path, "interfaces-" + VERSION + ".json"),
          JSON.stringify(supported),
        );
        await expect(check()).resolves.toMatchObject({
          origin: baseUrl,
          adoption: "unknown",
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  for (const fault of [
    "redirect",
    "mismatch",
    "minimum",
    "node",
    "interface",
    "interruption",
    "none",
  ]) {
    it(
      "accepts only a verified origin and keeps adoption separate: " + fault,
      async () => {
        const check = verifySiteRelease({
          baseUrl: origin,
          distribution: policy,
          interfaces: supported,
          retryDelayMs: 0,
          fetchImpl: async (url, init) => {
            expect(init.redirect).toBe("manual");
            const { pathname, origin: actual } = new URL(url);
            expect(actual).toBe(origin);
            if (pathname === MANIFEST_PATH) {
              if (fault === "minimum")
                return Response.json({ ...served, minimumVersion: "9.0.0" });
              if (fault === "node")
                return Response.json({
                  ...served,
                  requirements: { node: "*" },
                });
              return Response.json(served);
            }
            if (pathname === MIRROR_PATH) {
              if (fault === "redirect")
                return Response.redirect("https://two.test");
              if (fault === "interruption") throw Error("stopped");
              return new Response(fault === "mismatch" ? "bad" : "asset-bytes");
            }
            expect(pathname).toBe(
              "/downloads/mcp/interfaces-" + VERSION + ".json",
            );
            return Response.json(fault === "interface" ? {} : supported);
          },
        });
        if (fault === "none")
          await expect(check).resolves.toMatchObject({
            origin,
            version: VERSION,
            adoption: "unknown",
          });
        else await expect(check).rejects.toThrow();
      },
    );
  }
});

it("stages only interfaces bound to published evidence and usable by the site", async () => {
  const interfaces = JSON.parse(
    readFileSync("apps/mcp-server/interfaces.json"),
  );
  const sha = (value) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const policy = structuredClone(distribution);
  const record = {
    version: VERSION,
    interfaces,
    assets: {
      [policy.release.asset]: DIGEST,
      "interfaces.json": sha(interfaces),
      "analog-canvas-headless-0.15.7.mjs": sha("engine"),
      "golden.json": sha("golden"),
    },
  };
  const target = "c".repeat(40);
  const serve = async (url, fault) => {
    if (url.includes("/git/ref/"))
      return Response.json({
        object: {
          type: "commit",
          sha: fault === "tag" ? "a".repeat(40) : target,
        },
      });
    if (url.includes("/contents/"))
      return Response.json({
        content: Buffer.from(JSON.stringify(policy)).toString("base64"),
      });
    if (url.includes("/releases/tags/")) {
      const assets = Object.entries({
        ...record.assets,
        "mcp-candidate.json": sha(record),
      }).map(([name, value]) => ({
        name,
        digest: "sha256:" + value,
        state: "uploaded",
      }));
      if (fault === "missing") assets.splice(2, 1);
      if (fault === "golden") assets[3].digest = "sha256:" + "0".repeat(64);
      return Response.json({
        tag_name: policy.release.tag,
        target_commitish: target,
        draft: false,
        prerelease: fault === "preview",
        assets,
      });
    }
    return Response.json(
      url.endsWith("/interfaces.json") ? interfaces : record,
    );
  };
  policy.release.evidenceSha256 = sha(record);
  await expect(releaseInterfaces(policy, serve)).resolves.toEqual(interfaces);
  for (const fault of ["missing", "golden", "tag", "preview"])
    await expect(
      releaseInterfaces(policy, (url) => serve(url, fault)),
    ).rejects.toThrow();
  record.version = "9.9.9";
  await expect(releaseInterfaces(policy, serve)).rejects.toThrow(/Unverified/u);
  record.version = VERSION;
  for (const name of ["rnl", "eda-source", "agent-api"]) {
    const saved = interfaces.interfaces[name].writes;
    interfaces.interfaces[name].writes = "3.00";
    record.assets["interfaces.json"] = sha(interfaces);
    policy.release.evidenceSha256 = sha(record);
    await expect(releaseInterfaces(policy, serve)).rejects.toThrow(
      /Incompatible/u,
    );
    interfaces.interfaces[name].writes = saved;
  }
});

it("authenticates only api.github.com requests when GH_TOKEN or GITHUB_TOKEN is set", async () => {
  const prevGh = process.env.GH_TOKEN;
  const prevGithub = process.env.GITHUB_TOKEN;
  const interfaces = JSON.parse(
    readFileSync("apps/mcp-server/interfaces.json"),
  );
  const sha = (value) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const policy = structuredClone(distribution);
  const record = {
    version: VERSION,
    interfaces,
    assets: {
      [policy.release.asset]: DIGEST,
      "interfaces.json": sha(interfaces),
      "analog-canvas-headless-0.15.7.mjs": sha("engine"),
      "golden.json": sha("golden"),
    },
  };
  policy.release.evidenceSha256 = sha(record);
  const target = "c".repeat(40);
  const seen = [];
  const fetchImpl = async (url, init) => {
    const href = String(url);
    seen.push({ href, auth: new Headers(init?.headers).get("authorization") });
    if (href === PINNED_URL)
      return new Response("gateway timeout", { status: 504 });
    if (href.includes("/git/ref/"))
      return Response.json({ object: { type: "commit", sha: target } });
    if (href.includes("/contents/"))
      return Response.json({
        content: Buffer.from(JSON.stringify(policy)).toString("base64"),
      });
    if (href.includes("/releases/tags/")) {
      const assets = Object.entries({
        ...record.assets,
        "mcp-candidate.json": sha(record),
      }).map(([name, value], index) => ({
        id: index + 1,
        name,
        digest: "sha256:" + value,
        state: "uploaded",
      }));
      return Response.json({
        tag_name: policy.release.tag,
        target_commitish: target,
        draft: false,
        prerelease: false,
        assets,
      });
    }
    if (href.includes("/releases/assets/")) return new Response("asset-bytes");
    return Response.json(
      href.endsWith("/interfaces.json") ? interfaces : record,
    );
  };

  try {
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    await releaseInterfaces(policy, fetchImpl);
    expect(seen.length).toBeGreaterThanOrEqual(4);
    expect(seen.every((entry) => entry.auth === null)).toBe(true);

    seen.length = 0;
    process.env.GH_TOKEN = "gh-test-token";
    process.env.GITHUB_TOKEN = "ignored-fallback-token";
    await releaseInterfaces(policy, fetchImpl);
    await verifyMcpAsset({ distribution: policy, fetchImpl, retryDelayMs: 0 });
    const apiCalls = seen.filter((entry) =>
      entry.href.startsWith("https://api.github.com/"),
    );
    const nonApiCalls = seen.filter(
      (entry) => !entry.href.startsWith("https://api.github.com/"),
    );
    expect(apiCalls.length).toBeGreaterThanOrEqual(5);
    expect(nonApiCalls.length).toBeGreaterThanOrEqual(2);
    expect(
      apiCalls.every((entry) => entry.auth === "Bearer gh-test-token"),
    ).toBe(true);
    expect(nonApiCalls.every((entry) => entry.auth === null)).toBe(true);

    seen.length = 0;
    process.env.GH_TOKEN = "   ";
    process.env.GITHUB_TOKEN = "github-fallback-token";
    await releaseInterfaces(policy, fetchImpl);
    const fallbackApiCalls = seen.filter((entry) =>
      entry.href.startsWith("https://api.github.com/"),
    );
    expect(fallbackApiCalls.length).toBeGreaterThanOrEqual(3);
    expect(
      fallbackApiCalls.every(
        (entry) => entry.auth === "Bearer github-fallback-token",
      ),
    ).toBe(true);
  } finally {
    if (prevGh === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = prevGh;
    if (prevGithub === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGithub;
  }
});
