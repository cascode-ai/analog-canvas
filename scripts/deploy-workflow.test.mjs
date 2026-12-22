import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

/**
 * The deploy pipeline's own contract.
 *
 * On 2026-09-01 a bad deploy served 500s for twenty minutes. The pipeline
 * DETECTED it — six failed verification attempts — went red, and left
 * production broken, because detection was all it could do. These assertions
 * exist so the recovery path cannot quietly disappear the way it was quietly
 * absent, and because this file is one nobody exercises until the day it
 * matters.
 */
const workflow = readFileSync(".github/workflows/cloudflare.yml", "utf8");
const candidateAction = readFileSync(
  ".github/actions/build-deployment-candidate/action.yml",
  "utf8",
);
const retirementWorkflow = readFileSync(
  ".github/workflows/retire-preview.yml",
  "utf8",
);

function step(name) {
  const start = workflow.indexOf(`- name: ${name}`);
  expect(start).toBeGreaterThan(-1);
  const next = workflow.indexOf("\n      - ", start + 1);
  return workflow.slice(start, next === -1 ? undefined : next);
}

const temporary = [];
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true });
});

/**
 * Run a step's own shell script as the runner does. `commands` replaces the
 * outside world: a name and the script that answers for it, whose calls are
 * returned in order.
 */
function runStep(name, { commands, env = {}, cwd = process.cwd() }) {
  const directory = mkdtempSync(join(tmpdir(), "icm-deploy-step-"));
  temporary.push(directory);
  const bin = join(directory, "bin");
  mkdirSync(bin);
  const log = join(directory, "calls");
  writeFileSync(log, "");
  for (const [command, body] of Object.entries(commands))
    writeFileSync(
      join(bin, command),
      `#!/bin/bash\necho "${command} $*" >> "$CALLS"\n${body}\n`,
      { mode: 0o755 },
    );
  const output = join(directory, "output");
  const script = step(name)
    .split("        run: |\n")[1]
    .replaceAll(/^ {10}/gmu, "");
  const result = spawnSync("bash", ["-e", "-c", script], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      ...env,
      PATH: bin + delimiter + process.env.PATH,
      CALLS: log,
      RUNNER_TEMP: directory,
      GITHUB_OUTPUT: output,
    },
  });
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    calls: readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
    outputs: existsSync(output) ? readFileSync(output, "utf8") : "",
  };
}

describe("production entrances (Deployment rationale)", () => {
  it("releases only commits that are already on main", () => {
    // Tags and manual dispatches must never become a way to ship unmerged code.
    const resolve = step("Resolve the release commit");
    expect(workflow).toContain("fetch-depth: 0");
    expect(resolve).toContain(
      'git merge-base --is-ancestor "$release_sha" origin/main',
    );
    expect(resolve).toContain("is not on main");
  });

  it.skipIf(process.platform === "win32")(
    "syncs secrets and buckets for every configuration change since the release now serving",
    () => {
      const cwd = mkdtempSync(join(tmpdir(), "icm-deploy-history-"));
      temporary.push(cwd);
      const git = (...args) => {
        const result = spawnSync("git", args, { cwd, encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
      };
      git("init", "-q");
      const commit = (file) => {
        writeFileSync(join(cwd, file), String(Math.random()));
        git("add", file);
        git(
          ...["-c", "user.name=Test", "-c", "user.email=test@example.com"],
          ...["commit", "-q", "-m", file],
        );
        return git("rev-parse", "HEAD");
      };
      const released = commit("editor.ts");
      const failedDeploy = commit("wrangler.jsonc");
      const pushed = commit("editor.ts");
      git("update-ref", "refs/remotes/origin/main", pushed);
      const resolve = (live, before = failedDeploy) => {
        const run = runStep("Resolve the release commit", {
          cwd,
          env: { EVENT_NAME: "push", REF_TYPE: "branch", BEFORE_SHA: before },
          commands: { curl: live ? `echo '${live}'` : "exit 22" },
        });
        expect(run.status, run.output).toBe(0);
        const synced = run.outputs.includes("sync_secrets=true");
        expect(run.outputs.includes("reconcile_resources=true")).toBe(synced);
        return synced;
      };
      const serving = (sha) =>
        JSON.stringify({ commit: sha, manifest: "/release.json" });

      // The deploy of the configuration change failed, so it is still due.
      expect(resolve(serving(released))).toBe(true);
      expect(resolve(serving(failedDeploy))).toBe(false);
      // Unreadable, unknown or this same commit: the push itself decides.
      for (const live of [
        "",
        "<!doctype html>",
        serving("f".repeat(40)),
        serving(pushed),
      ]) {
        expect(resolve(live)).toBe(false);
        expect(resolve(live, released)).toBe(true);
      }
    },
    // It starts some twenty shells and Git processes.
    30_000,
  );

  it("has no staging job and deploys no environment", () => {
    // env.staging inherited the production custom domain on 2026-09-03 and
    // took the public site down. No second hosted channel replaces it.
    expect(workflow).not.toContain("Deploy staging");
    expect(workflow).not.toContain("--env");
    expect(workflow).not.toContain("STAGING_ACCESS_KEY");
  });
});

describe("retired Preview data boundary", () => {
  it("never deletes the retired Preview's storage", () => {
    expect(retirementWorkflow).not.toMatch(/wrangler (?:[^\n]* )?delete\b/u);
    expect(retirementWorkflow).not.toContain("r2 bucket delete");
    expect(retirementWorkflow).not.toContain("queues delete");
  });
});

describe("Cloudflare deploy workflow", () => {
  it("runs the lockfile's Wrangler, one version for every step", () => {
    for (const source of [workflow, retirementWorkflow, candidateAction]) {
      expect(source).toContain("pnpm exec wrangler");
      expect(source).not.toMatch(/dlx|wrangler@/u);
    }
  });

  it("serves Production on its own domains alone", () => {
    const config = readFileSync("wrangler.jsonc", "utf8");
    expect(config).toMatch(/"workers_dev": false/u);
    expect(config).toMatch(/"preview_urls": false/u);
  });

  it("publishes regional approval only after all live checks, using the protected CI credential", () => {
    const approval = step("Publish regional verification receipt");
    expect(workflow.indexOf(approval)).toBeGreaterThan(
      workflow.indexOf("node scripts/deployment-candidate.mjs verify-live"),
    );
    expect(approval).toContain("steps.verify.outcome == 'success'");
    expect(approval).toContain("regional-verification.mjs");
    expect(approval).toContain("r2 object put");
    expect(approval).toContain("--remote");
    expect(approval).toContain("secrets.CLOUDFLARE_API_TOKEN");
  });

  it.skipIf(process.platform === "win32").each([
    [2, 3, 0],
    [99, 5, 1],
  ])(
    "uploads the receipt again when Cloudflare refuses it %i time(s): %i attempts, exit %i",
    (refusals, attempts, status) => {
      const run = runStep("Publish regional verification receipt", {
        env: { CANDIDATE_DIR: "/candidate", RELEASE_SHA: "abc" },
        commands: {
          node: "echo receipt-key.json",
          pnpm: `[ "$(grep -c '^pnpm' "$CALLS")" -gt ${refusals} ]`,
          sleep: "exit 0",
        },
      });
      const uploads = run.calls.filter((call) => call.startsWith("pnpm"));
      expect(uploads).toHaveLength(attempts);
      expect(new Set(uploads).size).toBe(1);
      expect(uploads[0]).toContain(
        "r2 object put analog-canvas-regional-releases/receipt-key.json --remote",
      );
      expect(run.status).toBe(status);
    },
  );
  it("requires no retired hosted simulator secret or simulation queue", () => {
    expect(workflow).not.toContain("SIMULATION_UPSTREAM_TOKEN");
    expect(workflow).not.toContain("analog-canvas-simulation-production");
  });

  it("verifies the pinned MCP release before deploying", () => {
    const precheck = step("Verify the pinned MCP release before deployment");
    expect(precheck).toContain(
      "node scripts/verify-agent-manifest.mjs --asset-only",
    );
    expect(precheck).toContain("GH_TOKEN: ${{ github.token }}");
    expect(workflow.indexOf(precheck)).toBeLessThan(
      workflow.indexOf("- name: Deploy the verified candidate"),
    );
  });

  it("passes GH_TOKEN only to the GitHub API verification and regional-release steps", () => {
    const verify = step("Verify production deployment");
    expect(verify).toContain("GH_TOKEN: ${{ github.token }}");
    expect(workflow.match(/\b(?:GH_TOKEN|GITHUB_TOKEN)\b/gu)).toHaveLength(2);
    const installStart = candidateAction.indexOf(
      "- name: Install dependencies",
    );
    const regionalStart = candidateAction.indexOf(
      "- name: Add the regional release",
    );
    const packageStart = candidateAction.indexOf(
      "- name: Package the candidate",
    );
    expect(installStart).toBeGreaterThan(-1);
    expect(regionalStart).toBeGreaterThan(installStart);
    expect(packageStart).toBeGreaterThan(regionalStart);
    expect(candidateAction.slice(regionalStart, packageStart)).toContain(
      "GH_TOKEN: ${{ github.token }}",
    );
    expect(
      candidateAction.match(/\b(?:GH_TOKEN|GITHUB_TOKEN)\b/gu),
    ).toHaveLength(1);
  });

  it("requires a missing hashed asset to answer 404", () => {
    // This check once asserted the opposite: it required the shell at 200,
    // which was the #493 bug recorded as the expected answer. It then rolled
    // back the fix for that bug, correctly obeying a wrong instruction. The
    // assertion exists so the old expectation cannot come back quietly.
    const verifySection = workflow.slice(
      workflow.indexOf("Verify production deployment"),
      workflow.indexOf("Roll back a failed deployment"),
    );
    expect(verifySection).toContain("App-deploy-smoke-missing.js");
    expect(verifySection).toMatch(/"404 "\*\)/u);
    expect(verifySection).toContain("must answer 404");
  });

  it("records the rollback target before the production deploy", () => {
    // Scoped to the production job: the staging job deploys too, and a naive
    // search finds its deploy first. Staging deliberately has no rollback —
    // nothing public is serving from it, so a bad staging deploy is a failed
    // gate rather than an outage.
    const productionJob = workflow.slice(workflow.indexOf("  deploy:\n"));
    const capture = productionJob.indexOf("Record the version to roll back to");
    const deploy = productionJob.indexOf("pnpm exec wrangler deploy");
    expect(capture).toBeGreaterThan(-1);
    expect(deploy).toBeGreaterThan(-1);
    // Read after deploying, the "previous" version is the broken one.
    expect(capture).toBeLessThan(deploy);
  });

  it("rolls back post-deploy failures, including secret sync and verification", () => {
    const rollback = workflow.indexOf("Roll back a failed deployment");
    const deploy = workflow.indexOf("id: deploy_worker");
    const secrets = workflow.indexOf("name: Sync worker secrets");
    const verify = workflow.indexOf("id: verify");
    expect(deploy).toBeGreaterThan(-1);
    expect(secrets).toBeGreaterThan(deploy);
    expect(verify).toBeGreaterThan(secrets);
    expect(rollback).toBeGreaterThan(verify);
    // A failed sync skips verification but still leaves a changed Worker, and
    // Wrangler activates the new version before it applies routes and crons.
    // A failure before the deploy step must not roll back the serving version.
    expect(step("Roll back a failed deployment")).toMatch(
      /if: failure\(\) && \(steps\.deploy_worker\.outcome == 'success' \|\| steps\.deploy_worker\.outcome == 'failure'\)\n/u,
    );
  });

  it.skipIf(process.platform === "win32").each([
    ["success", "new", "a failed check", 1],
    ["failure", "new", "triggers that failed after activation", 1],
    ["failure", "old", "an upload refused before activation", 0],
    ["failure", "", "a serving version that cannot be read", 1],
  ])(
    "after a deploy step's %s with %j serving, answers %s with %i rollback(s)",
    (outcome, serving, _case, rollbacks) => {
      const run = runStep("Roll back a failed deployment", {
        env: {
          ROLLBACK_VERSION: "old",
          DEPLOY_OUTCOME: outcome,
          GITHUB_SHA: "abc",
        },
        commands: {
          pnpm: `if [ "$3" = deployments ]; then ${
            serving
              ? `echo '[{"created_on":"2026-12-22T00:00:00Z","versions":[{"version_id":"${serving}","percentage":100}]}]'`
              : "exit 1"
          }; fi`,
          curl: "exit 0",
        },
      });
      expect(
        run.calls.filter((call) =>
          call.startsWith("pnpm exec wrangler rollback old"),
        ),
      ).toHaveLength(rollbacks);
      expect(run.output).toContain(
        rollbacks
          ? "was rolled back to old"
          : "Production is still serving old",
      );
      expect(run.status).toBe(1);
    },
  );

  it("re-verifies after rolling back", () => {
    // A rollback that is not checked is just a second unverified deploy.
    const rollbackSection = workflow.slice(
      workflow.indexOf("Roll back a failed deployment"),
    );
    expect(rollbackSection).toContain("/editor");
    expect(rollbackSection).toContain("did not restore");
  });

  it("fails the job even when the rollback succeeds", () => {
    // Recovery is not success: a red run is how anyone learns this happened.
    const rollbackSection = workflow.slice(
      workflow.indexOf("Roll back a failed deployment"),
    );
    expect(rollbackSection).toContain("was rolled back");
    expect(rollbackSection.trimEnd().endsWith("exit 1")).toBe(true);
  });

  it("says so loudly when it cannot roll back at all", () => {
    // The one outcome worse than a failed deploy is a failed deploy nobody
    // can undo. It must not be reported the same way as a successful undo.
    expect(workflow).toContain("no rollback target was recorded");
    expect(workflow).toContain("needs a human");
  });
});
