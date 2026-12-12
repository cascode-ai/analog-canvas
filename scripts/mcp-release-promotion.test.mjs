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

it("never overwrites a tagged release, including across lost upload responses", async () => {
  let ref,
    release,
    interrupted = false;
  const uploaded = new Map();
  const api = async (href, { method, body }) => {
    const { hostname, pathname, searchParams } = new URL(href);

    if (method === "GET" && pathname.includes("/git/ref/"))
      return ref
        ? Response.json({ object: ref })
        : new Response(null, { status: 404 });
    if (method === "GET" && pathname.endsWith("/releases"))
      return Response.json(release ? [release] : []);
    if (method === "GET" && pathname.endsWith("/assets"))
      return Response.json(
        [...uploaded].map(([name, bytes]) => ({
          name,
          digest: "sha256:" + digest(bytes),
          state: "uploaded",
        })),
      );
    if (method === "POST" && pathname.endsWith("/git/refs") && !ref) {
      ref = JSON.parse(body);
      expect(ref.ref).toBe("refs/tags/mcp-v1.2.3");
    } else if (
      method === "POST" &&
      pathname.endsWith("/releases") &&
      !release
    ) {
      release = { id: 12, ...JSON.parse(body) };
      expect(release.draft).toBe(true);
    } else if (
      method === "POST" &&
      hostname === "uploads.github.com" &&
      release.draft
    ) {
      const name = searchParams.get("name");
      if (uploaded.has(name)) throw Error("Duplicate upload");
      uploaded.set(name, body);
      if (!interrupted) {
        interrupted = true;
        throw Error("response lost");
      }
    } else if (method === "PATCH" && pathname.endsWith("/releases/12")) {
      release = { ...release, ...JSON.parse(body) };
    } else throw Error("Unexpected " + method + " " + href);
    return Response.json(release ?? ref);
  };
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
  expect(release.draft).toBe(false);
});
