import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

it("explains why a clean working copy ran no checks", () => {
  const { run, base } = repository();
  const result = run("verify-pr.mjs", "--working-copy");
  expect(result.status, result.output).toBe(0);
  expect(result.output).toContain(`Base: ${base}  Head: ${base}`);
  expect(result.output).toContain("Clean working copy");
  expect(result.output).toContain("no checks ran");
  expect(result.output).not.toContain("Mode: implementation");
});

it("leaves full delivery pending after an empty affected stage for unrelated untracked input", () => {
  const { run, write } = repository();
  write("notes/local.txt");
  const result = run("gate-run.mjs", "--stage", "affected", "--working-copy");
  expect(result.status, result.output).toBe(0);
  expect(result.output).toContain(
    "unclassified non-documentation path: notes/local.txt",
  );
  expect(result.output).toContain("affected: no checks selected");
  expect(result.output).toContain(
    "Pending final: full-delivery (pnpm ci:check)",
  );
});

it("reports failed and unstarted checks through verify:pr including build and browser work", () => {
  const { run, write, commit } = repository();
  const smoke = "apps/editor/e2e/component-insert.spec.ts";
  write(smoke, readFileSync(smoke));
  commit("browser smoke");
  write(
    "package.json",
    JSON.stringify({
      scripts: {
        typecheck: "node --version",
        deadcode: 'node -e "process.exit(1)"',
      },
    }),
  );
  write("apps/editor/src/view.ts");
  const result = run("verify-pr.mjs", "--working-copy", "--mapped");
  expect(result.status, result.output).toBe(1);
  expect(result.output).toContain("gate contract changed: package.json");
  expect(result.output).toContain(
    "Pending final: full-delivery (pnpm ci:check)",
  );
  expect(result.output).toContain("Passed: typecheck");
  expect(result.output).toContain("Failed: deadcode");
  for (const id of ["format", "lint", "unit", "editor-build", "browser"]) {
    expect(result.output).toContain(`Not started: ${id}`);
  }
  expect(result.output).toContain("pnpm test:local");
  expect(result.output).toContain("pnpm test:e2e:local");
}, 30_000);

it("keeps mapped browser evidence and manual performance pending on --no-browser", () => {
  const { run, write, commit, git } = repository();
  write(
    "package.json",
    JSON.stringify({
      scripts: { typecheck: "node --version", deadcode: "node --version" },
    }),
  );
  write("apps/editor/e2e/performance-fixture.ts");
  commit("fixture scripts and performance input");
  git("rm", "-q", "apps/editor/e2e/performance-fixture.ts");
  const result = run("verify-pr.mjs", "--working-copy", "--no-browser");
  expect(result.status, result.output).toBe(0);
  expect(result.output).toContain("Skipped: browser — --no-browser");
  expect(result.output).toContain("Pending browser: pnpm test:e2e:local");
  expect(result.output).toContain("wheel-behavior.spec.ts");
  expect(result.output).toContain(
    "Pending manual evidence: browser-performance",
  );
  expect(result.output).toContain("ICM_PERF=1");
  expect(result.output).toContain("apps/editor/dist/index.html");
  expect(result.output).toContain("Chromium");
  expect(result.output).toContain(
    "node scripts/run-environment-tests.mjs browser-performance",
  );
  expect(result.output).not.toContain("Optional simulation");
}, 30_000);

it("checks each commit's Test-Impact trailer before the slower verify:pr steps", () => {
  const { run, write, commit, git } = repository();
  const checker = resolve(import.meta.dirname, "..", "check-test-impact.mjs");
  const smoke = "apps/editor/e2e/component-insert.spec.ts";
  write(smoke, readFileSync(smoke));
  write(
    "package.json",
    JSON.stringify({
      scripts: {
        "test:impact": `node ${JSON.stringify(checker)}`,
        typecheck: 'node -e "process.exit(1)"',
      },
    }),
  );
  const base = commit("fixture scripts");
  write("worker/change.ts");
  const uncommitted = run("verify-pr.mjs", "--base", base, "--no-browser");
  expect(uncommitted.output).toContain("Skipped: test-impact");
  commit("change\n\nTest-Impact: tests-added");
  const refused = run("verify-pr.mjs", "--base", base, "--no-browser");
  expect(refused.status).toBe(1);
  expect(refused.output).toContain("Failed: test-impact");
  expect(refused.output).toContain("Not started: typecheck");
  // The refusal names both declarations it would accept.
  expect(refused.output).toContain(
    '"tests-added" is neither "tests-updated" alone nor "no-test-change — <evidence>"',
  );
  git("commit", "--amend", "-qm", `change\n\n${noChange}`);
  const accepted = run("verify-pr.mjs", "--base", base, "--no-browser");
  expect(accepted.output).toContain("Passed: test-impact");
  expect(accepted.output).toContain("Failed: typecheck");
}, 30_000);

it.each([
  ["default", [], ["worker/gallery-wall.test.ts"], ["gallery-wall.spec.ts"]],
  [
    "mapped",
    ["--mapped"],
    ["worker/gallery-wall.test.ts", "apps/editor/e2e/new-ui.spec.ts"],
    ["gallery-wall.spec.ts", "new-ui.spec.ts"],
  ],
  [
    "opt-out",
    ["--no-browser"],
    ["apps/editor/e2e/new-ui.spec.ts"],
    ["new-ui.spec.ts"],
  ],
])(
  "keeps browser work outside the %s selection pending",
  (_, options, paths, outstanding) => {
    const { run, write, commit } = repository();
    const smoke = "apps/editor/e2e/component-insert.spec.ts";
    write(smoke, readFileSync(smoke));
    write(
      "package.json",
      JSON.stringify({ scripts: { typecheck: 'node -e "process.exit(1)"' } }),
    );
    commit("fixture scripts and smoke");
    for (const path of paths) write(path);
    const result = run("verify-pr.mjs", "--working-copy", ...options);
    expect(result.status, result.output).toBe(1);
    const pending = result.output.match(/^Pending browser: .*$/mu)?.[0] ?? "";
    for (const file of outstanding) expect(pending).toContain(file);
  },
  30_000,
);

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
