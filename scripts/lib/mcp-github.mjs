import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { digest } from "./mcp-candidate.mjs";

export function publishedAssets(items) {
  const assets = new Map();
  for (const asset of items) {
    assert.equal(asset.state, "uploaded");
    assert.match(asset.digest, /^sha256:[0-9a-f]{64}$/u);
    assert(!assets.has(asset.name), "Duplicate asset");
    assets.set(asset.name, asset.digest.slice(7));
  }
  return assets;
}

export async function npmDigest(policy, request = fetch) {
  const response = await request(
    "https://registry.npmjs.org/@analog-canvas%2fmcp-server/" + policy.version,
    { redirect: "error" },
  );
  if (response.status === 404) return null;
  assert(response.ok, "Cannot determine npm version");
  const { dist, name, version } = await response.json();
  assert.equal(name, policy.packageName);
  assert.equal(version, policy.version);
  const url = new URL(dist.tarball);
  assert.equal(url.origin, "https://registry.npmjs.org");
  const artifact = await request(url, { redirect: "error" });
  assert.equal(artifact.status, 200);
  return digest(Buffer.from(await artifact.arrayBuffer()));
}

// Drafts are visible only to writers. Enumerate them as well as public releases
// so an interrupted upload never creates a second draft for the same tag.
export function githubTarget(spec, policy, request = fetch) {
  const { tag, source, preview, notes } = spec;
  const base = "/repos/" + policy.release.repository;
  async function api(
    path,
    { method = "GET", data, optional = false, upload } = {},
  ) {
    const response = await request(
      "https://" + (upload ? "uploads" : "api") + ".github.com" + base + path,
      {
        method,
        redirect: "error",
        headers: {
          Authorization: "Bearer " + process.env.GH_TOKEN,
          "Content-Type": upload
            ? "application/octet-stream"
            : "application/json",
        },
        body: upload ?? JSON.stringify(data),
      },
    );
    if (optional && response.status === 404) return null;
    if (!response.ok)
      throw Error(method + " " + path + " answered " + response.status);
    return response.json();
  }
  async function list(path) {
    const all = [];
    for (let page = 1; ; page++) {
      const items = await api(path + "?per_page=100&page=" + page);
      all.push(...items);
      if (items.length < 100) return all;
    }
  }

  let id;
  return {
    async rules() {
      const tags = (await list("/rulesets")).filter(
        (r) => r.target === "tag" && r.enforcement === "active",
      );
      return Promise.all(tags.map((r) => api("/rulesets/" + r.id)));
    },
    async read() {
      const ref = await api("/git/ref/tags/" + tag, { optional: true });
      const matches = (await list("/releases")).filter(
        (r) => r.tag_name === tag,
      );
      assert(matches.length <= 1, "Multiple releases for tag");
      const release = matches[0];
      if (release) id = release.id;
      const assets = publishedAssets(
        release ? await list("/releases/" + id + "/assets") : [],
      );
      return {
        tag: ref?.object.sha,
        release: release && {
          draft: release.draft,
          preview: release.prerelease,
          notes: release.body,
        },
        assets,
        npm: spec.authorizeNpm ? await npmDigest(policy, request) : null,
      };
    },
    createTag: () =>
      api("/git/refs", {
        method: "POST",
        data: { ref: "refs/tags/" + tag, sha: source },
      }),
    async createDraft() {
      const draft = await api("/releases", {
        method: "POST",
        data: {
          tag_name: tag,
          target_commitish: source,
          draft: true,
          prerelease: preview,
          name: "Analog Canvas MCP " + tag,
          body: notes,
        },
      });
      id = draft.id;
    },
    upload: (name, bytes) =>
      api("/releases/" + id + "/assets?name=" + encodeURIComponent(name), {
        method: "POST",
        upload: bytes,
      }),
    publish: () =>
      api("/releases/" + id, {
        method: "PATCH",
        data: {
          draft: false,
          prerelease: preview,
          make_latest: preview ? "false" : "true",
        },
      }),
    publishNpm: () =>
      execFileSync(
        "npm",
        [
          "publish",
          "output/mcp/" + spec.archive,
          "--ignore-scripts",
          "--access",
          "public",
          "--provenance",
        ],
        { stdio: "inherit" },
      ),
  };
}
