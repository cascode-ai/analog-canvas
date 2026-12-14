import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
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

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const made = [];
afterEach(() => {
  for (const root of made.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function trial() {
  const root = mkdtempSync(join(tmpdir(), "Operator trial "));
  made.push(root);
  const [tool, runtime, project, notices] = [
    "tool",
    "runtime",
    "private",
    "notices",
  ].map((name) => join(root, name));
  for (const dir of [tool, runtime, project, notices]) mkdirSync(dir);
  const builder = join(tool, "canvas-kit.mjs");
  copyFileSync(join(import.meta.dirname, "canvas-kit.mjs"), builder);
  const profile = join(runtime, "profile.json");
  writeFileSync(profile, "original");
  const manifest = JSON.stringify({
    format: 1,
    files: [
      { path: "tool/canvas-kit.mjs", sha256: hash(readFileSync(builder)) },
      { path: "runtime/profile.json", sha256: hash("original") },
    ],
  });
  writeFileSync(join(tool, "kit-manifest.json"), manifest);
  const texts = {};
  for (const name of [
    "SKY130-NOTICE.txt",
    "ngspice-COPYING.txt",
    "Apache-2.0.txt",
    "ngspice-46.tar.gz",
    "ngspice-osdi.tar.gz",
    "ihp-sg13g2-NOTICE.txt",
  ]) {
    writeFileSync(join(notices, name), name);
    texts[name] = hash(name);
  }
  const data = JSON.stringify({
    format: 2,
    manifestSha256: hash(manifest),
    notices: texts,
  });
  const index = join(root, "inventory.json");
  writeFileSync(index, data);
  const target = join(root, "trial");
  const moved = join(root, "moved");
  const run = (action, dest, ...args) =>
    spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, "canvas-operator.mjs"),
        action,
        hash(data),
        index,
        dest,
        ...args,
      ],
      { encoding: "utf8" },
    );
  return {
    target,
    moved,
    notices,
    profile,
    builder,
    index,
    prepare: () => run("prepare", target, tool, runtime, project, notices),
    verify: () => run("verify", moved),
  };
}
it("refuses missing or changed notices before provisioning", () => {
  const t = trial();
  const notice = join(t.notices, "Apache-2.0.txt");
  rmSync(notice);
  expect(t.prepare().status).toBe(2);
  writeFileSync(notice, "replacement");
  expect(t.prepare().status).toBe(4);
  expect(existsSync(t.target)).toBe(false);
});
it("keeps a verified kit intact and checks adjacent notices after moving", () => {
  const t = trial();
  expect(t.prepare().status).toBe(0);
  renameSync(t.target, t.moved);
  expect(t.verify().status).toBe(0);
  writeFileSync(join(t.moved, "third-party", "SKY130-NOTICE.txt"), "new");
  expect(t.verify().status).toBe(4);
});
it("rejects extra notices on the moved copy", () => {
  const t = trial();
  expect(t.prepare().status).toBe(0);
  renameSync(t.target, t.moved);
  writeFileSync(join(t.moved, "third-party", "additional.txt"), "unapproved");
  expect(t.verify().status).toBe(4);
});
it("rejects a changed profile through the pinned builder", () => {
  const t = trial();
  writeFileSync(t.profile, "new");
  const result = t.prepare();
  expect(result.status).toBe(4);
  expect(result.stderr).toContain("profile.json");
  expect(existsSync(join(t.target, "kit"))).toBe(false);
});
it("rejects a replaced builder before executing it", () => {
  const t = trial();
  writeFileSync(t.builder, "process.exit(0)");
  expect(t.prepare().status).toBe(4);
  expect(existsSync(t.target)).toBe(false);
});
it("rejects changed inventory bytes even when the data is identical", () => {
  const t = trial();
  writeFileSync(t.index, readFileSync(t.index, "utf8") + " ");
  const result = t.prepare();
  expect(result.status).toBe(4);
  expect(result.stderr).toContain("inventory.json");
  expect(existsSync(t.target)).toBe(false);
});
it("requires the source archive before copying any kit data", () => {
  const t = trial();
  rmSync(join(t.notices, "ngspice-46.tar.gz"));
  expect(t.prepare().status).toBe(2);
  expect(existsSync(t.target)).toBe(false);
});
