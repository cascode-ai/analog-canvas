import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

const kit = join(import.meta.dirname, "canvas-kit.mjs");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const made = [];
afterEach(() => {
  for (const root of made.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "Canvas kit "));
  made.push(root);
  const groups = ["tool", "runtime", "private"];
  const files = groups.map((group) => {
    mkdirSync(join(root, group));
    writeFileSync(join(root, group, "item"), group);
    return { path: group + "/item", sha256: hash(group) };
  });
  writeFileSync(join(root, "private", "unlisted"), "stay behind");
  const manifest = join(root, "approved.json");
  const target = join(root, "new trial");
  const text = JSON.stringify({ format: 1, files });
  writeFileSync(manifest, text);
  return {
    root,
    target,
    manifest,
    digest: hash(text),
    prepare: [
      "prepare",
      hash(text),
      target,
      manifest,
      ...groups.map((g) => join(root, g)),
    ],
  };
}
function invoke(...args) {
  return spawnSync(process.execPath, [kit, ...args], { encoding: "utf8" });
}
it("prepares only approved bytes and verifies after moving the directory", () => {
  const { target, digest, root, prepare } = fixture();
  expect(invoke(...prepare).status).toBe(0);
  expect(existsSync(join(target, "private", "unlisted"))).toBe(false);
  const moved = join(root, "moved operator kit");
  renameSync(target, moved);
  expect(invoke("verify", digest, moved).status).toBe(0);
  expect(readFileSync(join(moved, "private", "item"), "utf8")).toBe("private");
});
it("keeps a failed preparation from depositing private data and refuses to overwrite", () => {
  const { root, target, prepare } = fixture();
  const dependency = join(root, "runtime", "item");
  rmSync(dependency);
  expect(invoke(...prepare).status).toBe(2);
  expect(existsSync(target)).toBe(false);
  writeFileSync(dependency, "corrupt");
  expect(invoke(...prepare).status).toBe(4);
  expect(existsSync(target)).toBe(false);
  writeFileSync(dependency, "runtime");
  mkdirSync(target);
  expect(invoke(...prepare).status).toBe(4);
  expect(readFileSync(join(root, "private", "item"), "utf8")).toBe("private");
});
it("requires the approved manifest and refuses unexpected or replaced files", () => {
  const { prepare, digest, target } = fixture();
  expect(invoke(...prepare).status).toBe(0);
  const verify = ["verify", digest, target];
  expect(invoke("verify", "0".repeat(64), target).status).toBe(4);
  const extra = join(target, "runtime", "extra.spice");
  writeFileSync(extra, "unexpected");
  expect(invoke(...verify).status).toBe(4);
  rmSync(extra);
  writeFileSync(join(target, "private", "item"), "different");
  expect(invoke(...verify).status).toBe(4);
});
it("rejects paths outside the three supply roots", () => {
  const { prepare, manifest, target } = fixture();
  for (const path of [
    "private/../item",
    "tool/C:/x",
    "runtime/x\\y",
    "cache/item",
  ]) {
    const bytes = JSON.stringify({
      format: 1,
      files: [{ path, sha256: hash("item") }],
    });
    writeFileSync(manifest, bytes);
    expect(invoke("prepare", hash(bytes), ...prepare.slice(2)).status).toBe(4);
    expect(existsSync(target)).toBe(false);
  }
});
it.skipIf(process.platform === "win32")(
  "keeps private material owner-only",
  () => {
    const { target, prepare } = fixture();
    expect(invoke(...prepare).status).toBe(0);
    for (const path of [
      target,
      join(target, "private"),
      join(target, "private", "item"),
    ])
      expect(statSync(path).mode & 0o077).toBe(0);
  },
);
it("refuses inconsistent directory casing before copying a kit", () => {
  const { root, manifest, target, prepare } = fixture();
  const files = ["Cell/a", "cell/b"].map((path) => {
    mkdirSync(join(root, "private", path.split("/")[0]), { recursive: true });
    writeFileSync(join(root, "private", path), path);
    return { path: "private/" + path, sha256: hash(path) };
  });
  const bytes = JSON.stringify({ format: 1, files });
  writeFileSync(manifest, bytes);
  expect(invoke("prepare", hash(bytes), ...prepare.slice(2)).status).toBe(4);
  expect(existsSync(target)).toBe(false);
});
