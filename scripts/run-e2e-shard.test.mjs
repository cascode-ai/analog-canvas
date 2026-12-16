import { describe, expect, it } from "vitest";
import {
  assignBalancedShard,
  extractTestLocations,
  parseCliArgs,
  parseShard,
} from "./run-e2e-shard.mjs";

describe("run-e2e-shard", () => {
  it("parses valid shard specs and rejects invalid ones", () => {
    expect(parseShard("1/8")).toEqual({ index: 1, total: 8 });
    expect(parseShard("3/3")).toEqual({ index: 3, total: 3 });
    for (const invalid of ["0/4", "5/4", "1/0", "bad", ""]) {
      expect(() => parseShard(invalid)).toThrow();
    }
    expect(() => parseCliArgs(["--shard"])).toThrow(/requires a value/u);
    expect(() => parseCliArgs(["--shard=1/2", "--workers"])).toThrow(
      /requires a value/u,
    );
  });

  it("throws when Playwright discovery reports errors", () => {
    expect(() =>
      extractTestLocations({
        errors: [{ message: "forbidOnly error" }],
        suites: [],
      }),
    ).toThrow(/forbidOnly error/u);
  });

  it("extracts unique (file, line) targets and sums multi-case loops", () => {
    const report = {
      config: { rootDir: "/repo/apps/editor/e2e" },
      suites: [
        {
          specs: [
            { file: "task-canvas.spec.ts", line: 100, tests: [{}] },
            { file: "task-canvas.spec.ts", line: 200, tests: [{}, {}] },
            { file: "task-canvas.spec.ts", line: 200, tests: [{}, {}, {}] },
          ],
          suites: [
            {
              specs: [{ file: "gallery-wall.spec.ts", line: 50, tests: [{}] }],
            },
          ],
        },
      ],
    };
    expect(extractTestLocations(report, "/repo")).toEqual([
      {
        file: "task-canvas.spec.ts",
        line: 100,
        target: "apps/editor/e2e/task-canvas.spec.ts:100",
        cases: 1,
      },
      {
        file: "task-canvas.spec.ts",
        line: 200,
        target: "apps/editor/e2e/task-canvas.spec.ts:200",
        cases: 5,
      },
      {
        file: "gallery-wall.spec.ts",
        line: 50,
        target: "apps/editor/e2e/gallery-wall.spec.ts:50",
        cases: 1,
      },
    ]);
  });

  it("partitions every location exactly once and spreads heavy files across all shards", () => {
    const locations = [
      // Heavy spec with 16 single cases + 1 five-case loop
      ...Array.from({ length: 16 }, (_, i) => ({
        file: "task-canvas.spec.ts",
        line: 100 + i * 10,
        target: `apps/editor/e2e/task-canvas.spec.ts:${100 + i * 10}`,
        cases: 1,
      })),
      {
        file: "task-canvas.spec.ts",
        line: 900,
        target: "apps/editor/e2e/task-canvas.spec.ts:900",
        cases: 5,
      },
      // Second spec with 19 cases
      ...Array.from({ length: 19 }, (_, i) => ({
        file: "gallery-wall.spec.ts",
        line: 50 + i * 10,
        target: `apps/editor/e2e/gallery-wall.spec.ts:${50 + i * 10}`,
        cases: 1,
      })),
    ];

    const totalShards = 4;
    const seen = new Set();
    const shardCases = [];
    const taskCanvasPerShard = [];

    for (let index = 1; index <= totalShards; index += 1) {
      const assigned = assignBalancedShard(locations, {
        index,
        total: totalShards,
      });
      shardCases.push(assigned.cases);
      taskCanvasPerShard.push(
        assigned.targets.filter((target) =>
          target.includes("task-canvas.spec.ts"),
        ).length,
      );
      for (const target of assigned.targets) {
        expect(seen.has(target)).toBe(false);
        seen.add(target);
      }
    }

    expect(seen.size).toBe(locations.length);
    expect(shardCases.reduce((a, b) => a + b, 0)).toBe(40);
    // Every shard gets balanced total cases (10 each) and shares task-canvas.
    expect(
      Math.max(...shardCases) - Math.min(...shardCases),
    ).toBeLessThanOrEqual(1);
    expect(Math.min(...taskCanvasPerShard)).toBeGreaterThanOrEqual(1);
  });

  it("returns an empty assignment cleanly when shards outnumber locations", () => {
    const locations = [
      {
        file: "a.spec.ts",
        line: 10,
        target: "apps/editor/e2e/a.spec.ts:10",
        cases: 1,
      },
    ];
    expect(
      assignBalancedShard(locations, { index: 1, total: 3 }).targets,
    ).toEqual(["apps/editor/e2e/a.spec.ts:10"]);
    expect(
      assignBalancedShard(locations, { index: 2, total: 3 }).targets,
    ).toEqual([]);
    expect(
      assignBalancedShard(locations, { index: 3, total: 3 }).targets,
    ).toEqual([]);
  });
});
