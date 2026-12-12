import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { it, expect } from "vitest";
import { githubTarget } from "./lib/mcp-github.mjs";
import { promote } from "./lib/mcp-promotion.mjs";
import { digest } from "./lib/mcp-candidate.mjs";
const archive = Buffer.from("original archive");
const files = new Map([
  ["archive", archive],
  ["engine", Buffer.from("matching engine")],
]);
const spec = {
  tag: "mcp-v1.2.3",
  source: "1".repeat(40),
  files,
  notes: "migration",
  archive: "archive",
  npmPublished: false,
};
function target() {
  const state = { tag: null, release: null, assets: new Map(), npm: null };
  return {
    state,
    read: async () => state,
    createTag: async () => {
      state.tag = spec.source;
    },
    createDraft: async () => {
      state.release = { draft: true, preview: false, notes: spec.notes };
    },
    upload: async (name, bytes) => state.assets.set(name, digest(bytes)),
    publish: async () => {
      state.release.draft = false;
    },
    publishNpm: async () => {
      state.npm = digest(archive);
    },
  };
}
it("continues from an interrupted draft, retaining the same tag and exact bytes", async () => {
  const remote = target();
  let first = true;
  const upload = remote.upload;
  remote.upload = async (name, bytes) => {
    if (name === "engine" && first) {
      first = false;
      throw Error("interruption");
    }
    if (remote.state.assets.has(name)) throw Error("overwrite");
    await upload(name, bytes);
  };
  await expect(promote(spec, remote)).rejects.toThrow("interruption");
  expect(remote.state.release.draft).toBe(true);
  await promote(spec, remote);
  await promote(spec, remote);
  expect(remote.state.assets.get("archive")).toBe(digest(archive));
  expect(remote.state.release.draft).toBe(false);
  expect(remote.state.npm).toBeNull();
});

it.each([
  ["tag", { tag: "conflicting" }],
  ["asset", { assets: new Map([["engine", "wrong"]]) }],
  ["npm", { npm: "wrong" }],
  [
    "preview",
    { tag: spec.source, release: { preview: true, notes: spec.notes } },
  ],
  [
    "published",
    {
      tag: spec.source,
      release: { preview: false, notes: spec.notes, draft: false },
    },
  ],
])("rejects conflicting %s before any external write", async (_, existing) => {
  const remote = target();
  Object.assign(remote.state, existing);
  const before = structuredClone(remote.state);
  await expect(
    promote({ ...spec, npmPublished: true, authorizeNpm: true }, remote),
  ).rejects.toThrow();
  expect(remote.state).toEqual(before);
});
it("requires both the channel and authorization, then resumes after GitHub publication", async () => {
  const remote = target();
  for (const opts of [{ npmPublished: true }, { authorizeNpm: true }]) {
    await expect(promote({ ...spec, ...opts }, remote)).rejects.toThrow(/npm/u);
    expect(remote.state.tag).toBeNull();
  }
  const enabled = { ...spec, npmPublished: true, authorizeNpm: true };
  await promote(enabled, remote);
  expect(remote.state.npm).toBe(digest(archive));
  await promote(enabled, remote);
});
it("refuses an upload that changes bytes before making the draft public", async () => {
  const remote = target();
  remote.upload = async (name) => remote.state.assets.set(name, "different");
  await expect(promote(spec, remote)).rejects.toThrow();
  expect(remote.state.release.draft).toBe(true);
});

it("uses a separate non-Latest preview namespace even with stable credentials", async () => {
  const remote = target();
  await expect(promote({ ...spec, preview: true }, remote)).rejects.toThrow(
    /tag/u,
  );
  expect(remote.state.tag).toBeNull();
});

function fakeGithubRouter(state, digestHex, hooks = {}) {
  return async (href, { method = "GET", body } = {}) => {
    const { hostname, pathname, searchParams } = new URL(String(href));
    if (method === "GET" && pathname.includes("/git/ref/"))
      return state.ref
        ? Response.json({ object: state.ref })
        : new Response(null, { status: 404 });
    if (method === "GET" && pathname.endsWith("/releases"))
      return Response.json(state.release ? [state.release] : []);
    if (method === "GET" && pathname.endsWith("/assets"))
      return Response.json(state.assets);
    if (method === "POST" && pathname.endsWith("/git/refs") && !state.ref) {
      state.ref = JSON.parse(body);
      hooks.onTag?.(state.ref);
    } else if (
      method === "POST" &&
      pathname.endsWith("/releases") &&
      !state.release
    ) {
      state.release = { id: 12, ...JSON.parse(body) };
      hooks.onDraft?.(state.release);
    } else if (
      method === "POST" &&
      hostname === "uploads.github.com" &&
      state.release?.draft
    ) {
      const name = searchParams.get("name");
      if (state.assets.some((asset) => asset.name === name))
        throw Error("Duplicate upload");
      state.assets.push({
        name,
        digest: "sha256:" + digestHex(body),
        state: "uploaded",
      });
      hooks.onUpload?.(name, body);
    } else if (method === "PATCH" && pathname.endsWith("/releases/12")) {
      state.release = { ...state.release, ...JSON.parse(body) };
    } else throw Error("Unexpected " + method + " " + href);
    return Response.json(state.release ?? state.ref);
  };
}

it("never overwrites a tagged release, including across lost upload responses", async () => {
  const state = { ref: null, release: null, assets: [] };
  let interrupted = false;
  const uploaded = new Map();
  const api = fakeGithubRouter(state, digest, {
    onTag: (ref) => expect(ref.ref).toBe("refs/tags/mcp-v1.2.3"),
    onDraft: (draft) => expect(draft.draft).toBe(true),
    onUpload: (name, body) => {
      uploaded.set(name, body);
      if (!interrupted) {
        interrupted = true;
        throw Error("response lost");
      }
    },
  });
  const connect = () =>
    githubTarget(
      { ...spec, preview: false },
      { release: { repository: "example/repo" } },
      api,
    );
  await expect(promote(spec, connect())).rejects.toThrow("response lost");
  await promote(spec, connect());
  await promote(spec, connect());
  expect(uploaded).toEqual(files);
  expect(state.release.draft).toBe(false);
});

it.skipIf(process.platform === "win32")(
  "promotes a verified stable candidate from main without querying tag rulesets",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-promote-"));
    try {
      const git = (...args) =>
        execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
      git("init");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.com");

      mkdirSync(join(dir, "config"), { recursive: true });
      mkdirSync(join(dir, "apps/mcp-server"), { recursive: true });
      mkdirSync(join(dir, "fixtures/eda-source"), { recursive: true });
      mkdirSync(join(dir, "output/mcp"), { recursive: true });

      const policy = {
        packageName: "@analog-canvas/mcp-server",
        version: "1.2.3",
        minimumVersion: "1.2.0",
        npmPublished: false,
        release: {
          repository: "example/repo",
          tag: "mcp-v1.2.3",
          asset: "analog-canvas-mcp-1.2.3.tgz",
          buildPlatform: "linux",
          sha256: "",
          evidenceSha256: "",
        },
      };
      const interfaces = JSON.stringify({ protocol: "1" });
      const fixture = JSON.stringify({ fixture: true });
      const lockfile = "lockfileVersion: '9.0'\n";
      writeFileSync(
        join(dir, "config/agent-mcp-distribution.json"),
        JSON.stringify(policy, null, 2),
      );
      writeFileSync(join(dir, "apps/mcp-server/interfaces.json"), interfaces);
      writeFileSync(join(dir, "fixtures/eda-source/sample.json"), fixture);
      writeFileSync(join(dir, "pnpm-lock.yaml"), lockfile);
      git("add", "config", "apps", "fixtures", "pnpm-lock.yaml");
      git("commit", "-m", "candidate");
      const candidateSha = git("rev-parse", "HEAD");

      const rawAssets = new Map([
        [policy.release.asset, Buffer.from("tarball-bytes")],
        ["analog-canvas-headless-1.2.3.mjs", Buffer.from("headless-bytes")],
        ["interfaces.json", Buffer.from(interfaces)],
        ["sample.json", Buffer.from(fixture)],
      ]);
      rawAssets.set(
        "SHA256SUMS.txt",
        Buffer.from(
          [...rawAssets]
            .map(([name, bytes]) => `${digest(bytes)}  ${name}\n`)
            .join(""),
        ),
      );
      rawAssets.set(
        "mcp-bootstrap-release.json",
        Buffer.from(
          JSON.stringify({
            version: policy.version,
            tag: policy.release.tag,
            asset: policy.release.asset,
            sha256: digest(rawAssets.get(policy.release.asset)),
            headless: {
              asset: "analog-canvas-headless-1.2.3.mjs",
              sha256: digest(rawAssets.get("analog-canvas-headless-1.2.3.mjs")),
            },
          }),
        ),
      );
      const npm = execFileSync("npm", ["--version"], {
        encoding: "utf8",
      }).trim();
      const record = {
        assets: Object.fromEntries(
          [...rawAssets].map(([name, bytes]) => [name, digest(bytes)]),
        ),
        version: policy.version,
        source: candidateSha,
        run: 99,
        attempt: 1,
        sourceDigest: execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import { sourceDigest } from ${JSON.stringify(pathToFileURL(resolve("scripts/lib/mcp-candidate.mjs")).href)};
             console.log(sourceDigest("HEAD", ${JSON.stringify(policy)}));`,
          ],
          { cwd: dir, encoding: "utf8" },
        ).trim(),
        interfaces: JSON.parse(interfaces),
        tools: {
          platform: "linux",
          node: "24.20.0",
          pnpm: "11.16.0",
          npm,
        },
        lockfile: digest(Buffer.from(lockfile)),
        notes: "Promote stable candidate without tag rulesets.",
      };
      const evidence = Buffer.from(JSON.stringify(record));
      rawAssets.set("mcp-candidate.json", evidence);
      for (const [name, bytes] of rawAssets)
        writeFileSync(join(dir, "output/mcp", name), bytes);

      policy.release.sha256 = digest(rawAssets.get(policy.release.asset));
      policy.release.evidenceSha256 = digest(evidence);
      writeFileSync(
        join(dir, "config/agent-mcp-distribution.json"),
        JSON.stringify(policy, null, 2),
      );
      git("add", "config/agent-mcp-distribution.json");
      git("commit", "-m", "stamp");
      const acceptedSha = git("rev-parse", "HEAD");

      const runPath = join(dir, "output/run.json");
      writeFileSync(
        runPath,
        JSON.stringify({
          id: 99,
          run_attempt: 1,
          head_sha: candidateSha,
          html_url: "https://github.com/example/repo/actions/runs/99",
        }),
      );

      const statePath = join(dir, "output/github-state.json");
      writeFileSync(
        statePath,
        JSON.stringify({ ref: null, release: null, assets: [] }),
      );
      const mockPath = join(dir, "output/mock-fetch.mjs");
      writeFileSync(
        mockPath,
        `import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const statePath = ${JSON.stringify(statePath)};
const digestHex = (bytes) => createHash("sha256").update(bytes).digest("hex");
${fakeGithubRouter.toString()}
globalThis.fetch = async (input, init) => {
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const response = await fakeGithubRouter(state, digestHex)(input, init);
  writeFileSync(statePath, JSON.stringify(state));
  return response;
};`,
      );

      const stdout = execFileSync(
        process.execPath,
        [
          "--import",
          pathToFileURL(mockPath).href,
          resolve("scripts/mcp-release-promote.mjs"),
          runPath,
        ],
        {
          cwd: dir,
          env: {
            ...process.env,
            GITHUB_REF: "refs/heads/main",
            GITHUB_REF_PROTECTED: "true",
            GITHUB_REPOSITORY: "example/repo",
            ACCEPTED_SHA: acceptedSha,
            GH_TOKEN: "test-token",
            PREVIEW: "false",
            AUTHORIZE_NPM: "false",
          },
          encoding: "utf8",
        },
      );
      expect(JSON.parse(stdout)).toEqual({
        tag: "mcp-v1.2.3",
        source: acceptedSha,
        validation: "https://github.com/example/repo/actions/runs/99",
        published: true,
        activated: false,
      });
      const published = JSON.parse(readFileSync(statePath, "utf8"));
      expect(published.ref).toEqual({
        ref: "refs/tags/mcp-v1.2.3",
        sha: acceptedSha,
      });
      expect(published.release.draft).toBe(false);
      expect(published.assets).toHaveLength(rawAssets.size);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
