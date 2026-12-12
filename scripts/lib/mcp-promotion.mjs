import assert from "node:assert/strict";
import { digest } from "./mcp-candidate.mjs";

export async function promote(spec, remote) {
  const {
    files,
    source,
    archive,
    notes,
    preview = false,
    npmPublished = false,
    authorizeNpm = false,
  } = spec;
  assert.match(
    spec.tag,
    preview ? /^mcp-preview-v\d+\.\d+\.\d+-\d+$/u : /^mcp-v\d+\.\d+\.\d+$/u,
    "Invalid tag for release channel",
  );
  assert(
    npmPublished === authorizeNpm && !(preview && authorizeNpm),
    "npm requires channel enablement and explicit stable authorization",
  );
  const expected = new Map(
    [...files].map(([name, bytes]) => [name, digest(bytes)]),
  );
  async function verified(complete = false) {
    const state = await remote.read();
    if (complete || state.tag || state.release)
      assert.equal(state.tag, source, "Conflicting tag target");
    if (state.release) {
      assert.equal(state.release.preview, preview, "Wrong release channel");
      assert.equal(
        state.release.notes.replaceAll("\r\n", "\n"),
        notes,
        "Conflicting release notes",
      );
    }
    for (const [name, sha] of state.assets)
      assert.equal(sha, expected.get(name), "Conflicting asset " + name);
    if (complete || state.release?.draft === false) {
      assert(state.release, "Missing release");
      assert.equal(state.assets.size, expected.size, "Incomplete release");
    }
    if (state.npm)
      assert.equal(state.npm, expected.get(archive), "Conflicting npm version");
    return state;
  }
  const state = await verified();
  if (!state.tag) await remote.createTag();
  if (!state.release) await remote.createDraft();
  for (const [name, bytes] of files)
    if (!state.assets.has(name)) await remote.upload(name, bytes);
  if ((await verified(true)).release.draft) await remote.publish();
  const published = await verified(true);
  assert.equal(published.release.draft, false);
  if (authorizeNpm && !published.npm) {
    await remote.publishNpm();
    assert.equal(
      (await verified(true)).npm,
      expected.get(archive),
      "npm publication not verified",
    );
  }
}

export function protectedTag(rule) {
  const refs = rule.conditions?.ref_name;
  return (
    rule.target === "tag" &&
    rule.enforcement === "active" &&
    refs?.exclude?.length === 0 &&
    refs.include.some((ref) =>
      ["~ALL", "refs/tags/mcp-v*", "refs/tags/*"].includes(ref),
    ) &&
    ["update", "deletion"].every((type) =>
      rule.rules.some((entry) => entry.type === type),
    )
  );
}
