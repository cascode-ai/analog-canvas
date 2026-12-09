import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { EDA_SOURCE_ASSETS } from "./eda-source-golden.mjs";

const workflow = readFileSync(".github/workflows/mcp-release.yml", "utf8");
const [publishJob, signJob = ""] = workflow.split(/\r?\n {2}sign:\r?\n/u);
const stepsOf = (job) => job.split(/\r?\n {6}- /u).slice(1);
const steps = stepsOf(publishJob);
const signSteps = stepsOf(signJob);
const find = (text, within = steps) =>
  within.findIndex((step) => step.includes(text));

describe("MCP release publication", () => {
  it("checks a published build's committed digest and signature before upload, never restamping", () => {
    const check = find("run: pnpm mcp:distribution:check");
    const upload = find("name: mcp-candidate-${{ github.sha }}");
    expect(check).toBeGreaterThanOrEqual(0);
    expect(upload).toBeGreaterThan(check);
    expect(workflow).not.toContain("--stamp");
    for (const text of [
      "run: pnpm mcp:release:package",
      "run: pnpm mcp:distribution:check",
      "name: mcp-candidate-${{ github.sha }}",
      "name: Publish immutable GitHub Release",
    ])
      expect(steps[find(text)], text).toContain(
        "if: ${{ !inputs.package_only }}",
      );
    expect(steps[find("name: mcp-unsigned-${{ github.sha }}")]).toMatch(
      /^if: inputs\.package_only\r?\n/u,
    );
  });

  it("signs a package_only candidate in its own job, then stamps, checks and uploads it (#2811)", () => {
    expect(signJob).toMatch(/\n {4}needs: publish\r?\n/u);
    expect(signJob).toMatch(/\n {4}if: inputs\.package_only\r?\n/u);
    const order = [
      "name: mcp-unsigned-${{ github.sha }}",
      "run: node scripts/mcp-release-sign.mjs",
      "run: node scripts/mcp-release-bump.mjs --from-ci-artifact output/mcp",
      "run: node scripts/check-mcp-distribution.mjs",
      "name: mcp-candidate-${{ github.sha }}",
    ].map((text) => find(text, signSteps));
    expect(
      order.every((at) => at >= 0),
      String(order),
    ).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("reads the signing key only in the sign job's environment, where no dependency runs", () => {
    expect(publishJob).not.toContain("environment:");
    expect(signJob).toMatch(/\n {4}environment: mcp-release-signing\r?\n/u);
    expect(signJob).toMatch(/\n {4}permissions:\r?\n {6}contents: read\r?\n/u);
    expect(workflow.match(/secrets\.MCP_RELEASE_SIGNING_KEY/gu)).toHaveLength(
      1,
    );
    expect(
      signSteps.filter((step) => step.includes("MCP_RELEASE_SIGNING_KEY")),
    ).toEqual([
      signSteps[find("run: node scripts/mcp-release-sign.mjs", signSteps)],
    ]);
    // No install, package cache or package-manager script shares the key's job.
    for (const text of ["pnpm", "npm ", "npx", "cache:"])
      expect(signJob, text).not.toContain(text);
    expect(signJob).toContain("persist-credentials: false");
    // Deploys, CI and every other workflow never see the key or its environment.
    for (const name of readdirSync(".github/workflows")) {
      if (name === "mcp-release.yml") continue;
      const other = readFileSync(`.github/workflows/${name}`, "utf8");
      expect(other, name).not.toContain("MCP_RELEASE_SIGNING_KEY");
      expect(other, name).not.toContain("mcp-release-signing");
    }
  });

  it("publishes the plugin interfaces beside the assets SHA256SUMS.txt lists", () => {
    expect(steps[find("name: Publish immutable GitHub Release")]).toContain(
      '"output/mcp/interfaces.json"',
    );
  });

  it("publishes the eda-source schema and golden files (#2710)", () => {
    const publish = steps[find("name: Publish immutable GitHub Release")];
    for (const name of Object.values(EDA_SOURCE_ASSETS))
      expect(publish).toContain(`"output/mcp/${name}"`);
  });
});
