import { describe, expect, it } from "vitest";
import {
  assignBalancedUnitShard,
  parseCliArgs,
  parseShard,
  parseVitestFileList,
} from "./run-unit-shard.mjs";

describe("run-unit-shard", () => {
  it("parses valid shard arguments and rejects invalid ones", () => {
    expect(parseShard("2/5")).toEqual({ index: 2, total: 5 });
    for (const invalid of ["0/5", "6/5", "1/0", "bad", ""]) {
      expect(() => parseShard(invalid)).toThrow();
    }
    expect(() => parseCliArgs(["--shard"])).toThrow(/requires a value/u);
    expect(() => parseCliArgs(["--shard=1/5", "foo.test.ts"])).toThrow(
      /Unexpected positional argument/u,
    );
    expect(parseCliArgs(["--shard=1/5", "--maxWorkers=2"])).toEqual({
      shard: { index: 1, total: 5 },
      extraArgs: ["--maxWorkers=2"],
    });
  });

  it("parses vitest list --filesOnly output and rejects duplicates or malformed lines", () => {
    const parsed = parseVitestFileList(
      "[modules] packages/a/one.test.ts\n[isolated] apps/editor/two.test.tsx\n",
      () => 1234,
    );
    expect(parsed).toEqual([
      {
        project: "modules",
        file: "packages/a/one.test.ts",
        dir: "packages/a",
        size: 1234,
      },
      {
        project: "isolated",
        file: "apps/editor/two.test.tsx",
        dir: "apps/editor",
        size: 1234,
      },
    ]);
    expect(() => parseVitestFileList("not-a-vitest-line", () => 100)).toThrow(
      /Unexpected vitest list/u,
    );
    expect(() =>
      parseVitestFileList(
        "[modules] a.test.ts\n[isolated] a.test.ts\n",
        () => 100,
      ),
    ).toThrow(/Duplicate unit test file/u);
  });

  it("partitions every file once and spreads heavy directories evenly across shards", () => {
    const entries = [
      ...Array.from({ length: 15 }, (_, i) => ({
        project: "modules",
        file: `apps/editor/src/features/simulation/browser-ngspice/sim-${i}.test.ts`,
        dir: "apps/editor/src/features/simulation/browser-ngspice",
        size: 10_000 + i * 500,
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        project: "isolated",
        file: `apps/editor/src/components/ui-${i}.test.tsx`,
        dir: "apps/editor/src/components",
        size: 4_000 + i * 100,
      })),
    ];

    const seen = new Set();
    const simCounts = [];
    const totalCounts = [];
    for (let index = 1; index <= 5; index += 1) {
      const assigned = assignBalancedUnitShard(entries, { index, total: 5 });
      totalCounts.push(assigned.files.length);
      simCounts.push(
        assigned.files.filter((file) => file.includes("browser-ngspice"))
          .length,
      );
      for (const file of assigned.files) {
        expect(seen.has(file)).toBe(false);
        seen.add(file);
      }
    }

    expect(seen.size).toBe(entries.length);
    expect(totalCounts).toEqual([5, 5, 5, 5, 5]);
    expect(simCounts).toEqual([3, 3, 3, 3, 3]);
  });

  it("keeps case-insensitively substring-colliding test files in the same shard", () => {
    const entries = [
      {
        project: "modules",
        file: "apps/editor/src/Foo.test.ts",
        dir: "apps/editor/src",
        size: 1000,
      },
      {
        project: "isolated",
        file: "apps/editor/src/foo.test.tsx",
        dir: "apps/editor/src",
        size: 1200,
      },
      {
        project: "modules",
        file: "apps/editor/src/bar.test.ts",
        dir: "apps/editor/src",
        size: 900,
      },
    ];
    const shards = [1, 2].map(
      (index) => assignBalancedUnitShard(entries, { index, total: 2 }).files,
    );
    const shardWithTs = shards.findIndex((files) =>
      files.includes("apps/editor/src/Foo.test.ts"),
    );
    const shardWithTsx = shards.findIndex((files) =>
      files.includes("apps/editor/src/foo.test.tsx"),
    );
    expect(shardWithTs).toBeGreaterThanOrEqual(0);
    expect(shardWithTsx).toBe(shardWithTs);
  });
});
