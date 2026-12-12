import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it, onTestFinished } from "vitest";

function repository() {
  const cwd = mkdtempSync(join(tmpdir(), "validation-scope-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args],
      { cwd, encoding: "utf8" },
    ).trim();
  function write(path, text = "fixture\n") {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  function commit(message) {
    git("add", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  }
  function run(script, ...args) {
    const result = spawnSync(
      process.execPath,
      [resolve(import.meta.dirname, "..", script), ...args],
      { cwd, encoding: "utf8" },
    );
    return { status: result.status, output: result.stdout + result.stderr };
  }
  function plan(...args) {
    const result = run("gate-plan.mjs", "--json", ...args);
    expect(result.status, result.output).toBe(0);
    return JSON.parse(result.output);
  }
  git("init", "--quiet", "-b", "main");
  git("config", "core.autocrlf", "false");
  git("config", "user.name", "Gate test");
  git("config", "user.email", "gate-test@example.invalid");
  write("README.md");
  const base = commit("initial");
  return { git, write, commit, run, plan, base };
}

it("plans only the working copy before committing and rejects an ambiguous parent", () => {
  const { base, plan, run, git, write } = repository();
  expect(plan("--base", base)).toMatchObject({ base, head: base, paths: [] });
  for (const flag of ["HEAD", "missing-ref", ""]) {
    const result = run("gate-plan.mjs", "--base", flag);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/base/u);
  }
  expect(run("verify-pr.mjs", "--base", "HEAD").output).toContain("HEAD~1");
  write("apps/editor/analytics/Analytics.tsx");
  git("add", "apps");
  write("README.md", "change");
  write("unknown/新 file.txt");
  for (const args of [["--working-copy"], ["--base", "main"]]) {
    const result = plan(...args);
    expect(result).toMatchObject({
      base,
      head: base,
      paths: [
        "README.md",
        "apps/editor/analytics/Analytics.tsx",
        "unknown/新 file.txt",
      ],
      requiresFull: true,
      fullReasons: expect.arrayContaining([
        "unclassified non-documentation path: unknown/新 file.txt",
      ]),
    });
    expect(result.gates.map((gate) => gate.id)).not.toContain("test-impact");
  }
}, 30_000);

it("shows the effective fork point and the exact paths for one or several commits", () => {
  const { base, plan, git, write, commit } = repository();
  git("switch", "-qc", "feature");
  write("apps/editor/analytics/Analytics.tsx");
  const first = commit("first");
  write("scripts/change.mjs");
  const head = commit("second");
  git("switch", "-q", "main");
  write("docs/main.md");
  commit("other change");
  git("switch", "-q", "feature");
  for (const [ref, expected] of [
    ["HEAD~1", first],
    ["main", base],
    [base, base],
  ]) {
    const result = plan("--base", ref);
    expect(result).toMatchObject({
      base: expected,
      head,
      paths: git("diff", "--name-only", expected, head).split("\n"),
    });
    expect(result.gates.map((gate) => gate.id)).toContain("test-impact");
  }
}, 30_000);

const updated = "Test-Impact: tests-updated";
const noChange = "Test-Impact: no-test-change — comment only";

it("checks each original commit against its own changes through a merge", () => {
  const { base, git, commit, write, run } = repository();
  git("switch", "-qc", "feature");
  write("apps/editor/analytics/Analytics.tsx");
  const missing = commit("missing Analytics decision");
  write("packages/model/src/schema.ts");
  write("packages/model/src/schema.test.ts");
  const good = commit(`ordinary implementation\n\n${updated}`);
  write("packages/model/src/foo.test.ts");
  commit("tests only");
  write("docs/something.md");
  commit("docs only");
  git("switch", "-q", "main");
  git(
    "merge",
    "--no-ff",
    "-q",
    "feature",
    "-m",
    `merge\n\n${updated}\n${noChange}`,
  );
  const result = run("check-test-impact.mjs", "--base", base);
  expect(result.status).toBe(1);
  expect(result.output).toContain(missing);
  expect(result.output).toContain(good);
  expect(result.output).toContain("apps/editor/analytics/Analytics.tsx");
  expect(run("check-test-impact.mjs", "--base", missing).status).toBe(0);
}, 30_000);

it("cannot borrow working-copy tests or declarations for a committed implementation", () => {
  const { base, git, commit, write, run } = repository();
  write("apps/editor/analytics/Analytics.tsx");
  commit(`claimed tests\n\n${updated}`);
  write("scripts/change.test.mjs");
  git("add", ".");
  expect(run("check-test-impact.mjs", "--base", base).status).toBe(1);
  git("commit", "--amend", "-qm", `implementation and tests\n\n${updated}`);
  write("scripts/other.mjs");
  expect(run("check-test-impact.mjs", "--base", base).status).toBe(0);
}, 30_000);

it.each([true, false])(
  "validates original squash inputs (valid declarations: %s)",
  (valid) => {
    const { base, git, write, commit, run } = repository();
    git("switch", "-qc", "feature");
    write("apps/editor/analytics/Analytics.tsx");
    const first = commit(valid ? `first\n\n${noChange}` : "missing");
    write("scripts/change.mjs");
    write("scripts/change.test.mjs");
    const second = commit(`second\n\n${updated}`);
    const check = (...args) =>
      run("check-test-impact.mjs", "--base", base, ...args);
    expect(check().status).toBe(valid ? 0 : 1);
    git("remote", "add", "origin", ".");
    git("update-ref", "refs/pull/123/head", second);
    git("switch", "-q", "main");
    git("merge", "--squash", "-q", "feature");
    commit(`squash (#123)\n\n${updated}\n\n${noChange}\n\n${updated}`);
    expect(check().status).toBe(1);
    const args = [
      "--merge-group",
      `refs/heads/gh-readonly-queue/main/pr-123-${base}`,
    ];
    const queued = check(...args);
    expect(queued.status, queued.output).toBe(valid ? 0 : 1);
    expect(queued.output).toContain(first);
    expect(queued.output).toContain(second);
    git("update-ref", "refs/pull/123/head", first);
    expect(check(...args).status).not.toBe(0);
  },
  45_000,
);

it("checks implementation added by a merge itself, apart from parent changes", () => {
  const { base, git, write, commit, run } = repository();
  git("switch", "-qc", "feature");
  write("docs/feature.md");
  commit("feature documentation");
  git("switch", "-q", "main");
  write("docs/main.md");
  commit("main documentation");
  git("merge", "--no-ff", "--no-commit", "-q", "feature");
  write("apps/editor/analytics/Analytics.tsx");
  const merge = commit("merge and add implementation");
  const result = run("check-test-impact.mjs", "--base", base);
  expect(result.status).toBe(1);
  expect(result.output).toContain(merge);
  expect(result.output).toContain("apps/editor/analytics/Analytics.tsx");
  expect(result.output).not.toContain("docs/feature.md");
  git(
    "commit",
    "--amend",
    "-qm",
    `merge and add implementation\n\n${noChange}`,
  );
  expect(run("check-test-impact.mjs", "--base", base).status).toBe(0);
}, 30_000);

it("keeps explicit path plans separate from Git ranges", () => {
  const { run, plan } = repository();
  expect(plan("--path", "a.md", "--path", "b.md").paths).toEqual([
    "a.md",
    "b.md",
  ]);
  for (const script of ["gate-plan.mjs", "ci-plan.mjs"]) {
    const result = run(script, "--path", "a.md", "--base", "HEAD");
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("--path");
  }
}, 30_000);
