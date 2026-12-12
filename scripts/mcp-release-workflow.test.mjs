import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { workflow, permitsCondition } from "./test-support/workflow.mjs";
import { protectedTag } from "./lib/mcp-promotion.mjs";

const flow = await workflow(".github/workflows/mcp-release.yml");
describe("MCP release publication", () => {
  it("tests the pinned package before uploading it with read-only permissions", () => {
    const { candidate } = flow.jobs;
    expect(flow.permissions.contents).toBe("read");
    expect(flow.concurrency).toEqual({
      group: "mcp-release",
      "cancel-in-progress": "false",
    });
    expect(candidate.steps[0].run).toContain("$RELEASE_NOTES");
    expect(
      permitsCondition(candidate.if, { inputs: { package_only: true } }),
    ).toBe(true);
    expect(
      permitsCondition(candidate.if, { inputs: { package_only: false } }),
    ).toBe(false);
    const steps = candidate.steps;
    for (const step of steps) {
      expect(step.if).toBeUndefined();
      expect(step["continue-on-error"]).toBeUndefined();
    }
    const order = [
      "pnpm mcp:package",
      "--stamp",
      "mcp:distribution:check",
      "mcp-release-smoke",
      "mcp-release-record",
      "actions/upload-artifact",
    ].map((text) =>
      steps.findIndex((step) => (step.run ?? step.uses).includes(text)),
    );
    expect(
      order.every(
        (index, i) => index >= 0 && (i === 0 || index > order[i - 1]),
      ),
    ).toBe(true);
    expect(JSON.stringify(candidate)).not.toMatch(/secrets|contents.*write/u);
  });
  it("allows promotion only from protected main and never rebuilds the archive", () => {
    const job = flow.jobs.promote;
    const allowed = (inputs, ref = "refs/heads/main", ref_protected = true) =>
      permitsCondition(job.if, { inputs, github: { ref, ref_protected } });
    const stable = {
      package_only: false,
      prerelease: false,
      candidate_run: "12",
    };
    expect(allowed(stable)).toBe(true);
    expect(allowed(stable, "refs/heads/test")).toBe(false);
    expect(allowed(stable, undefined, false)).toBe(false);
    expect(allowed({ ...stable, package_only: true })).toBe(false);
    expect(allowed({ ...stable, candidate_run: "" })).toBe(false);
    const steps = JSON.stringify(job.steps);
    expect(steps).toContain("actions/download-artifact");
    expect(steps).toContain("mcp-release-promote");
    expect(steps).not.toMatch(/pnpm|--stamp|mcp:package/u);
    expect(readFileSync(".github/workflows/cloudflare.yml", "utf8")).toContain(
      '      - "v*"',
    );
  });
  it("requires an active, matching update and deletion ban", () => {
    const rule = {
      target: "tag",
      enforcement: "active",
      conditions: { ref_name: { include: ["refs/tags/mcp-v*"], exclude: [] } },
      rules: [{ type: "update" }, { type: "deletion" }],
    };
    expect(protectedTag(rule)).toBe(true);
    for (const patch of [
      { target: "branch" },
      { enforcement: "evaluate" },
      { rules: rule.rules.slice(1) },
      {
        conditions: {
          ref_name: { include: ["~ALL"], exclude: ["refs/tags/*"] },
        },
      },
    ])
      expect(protectedTag({ ...rule, ...patch })).toBe(false);
  });
});
