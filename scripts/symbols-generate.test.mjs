import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  resolveGeneratorTargets,
  SYMBOL_GENERATOR_GROUPS,
} from "./symbols-generate.mjs";

describe("symbols-generate", () => {
  it("maps every registered group to an existing generator script", () => {
    const entries = Object.entries(SYMBOL_GENERATOR_GROUPS);
    expect(entries.length).toBe(15);
    for (const [, script] of entries) {
      expect(existsSync(script), `${script} should exist`).toBe(true);
    }
  });

  it("resolves single groups, multiple groups, --all, --list, and --check flags", () => {
    expect(resolveGeneratorTargets(["--list"])).toEqual({
      list: true,
      check: false,
      scripts: [],
    });
    expect(resolveGeneratorTargets(["mos", "battery", "--check"])).toEqual({
      list: false,
      check: true,
      scripts: [
        { name: "mos", script: "scripts/generate-razavi-mos-assets.mjs" },
        {
          name: "battery",
          script: "scripts/generate-razavi-battery-asset.mjs",
        },
      ],
    });
    expect(resolveGeneratorTargets(["--all", "--check"]).scripts.length).toBe(
      15,
    );
  });

  it("rejects empty, conflicting, prototype-key, or unknown group arguments", () => {
    expect(() => resolveGeneratorTargets([])).toThrow(/Usage:/u);
    expect(() => resolveGeneratorTargets(["--list", "mos"])).toThrow(
      /Cannot combine --list/u,
    );
    expect(() => resolveGeneratorTargets(["--all", "mos"])).toThrow(
      /Cannot combine --all/u,
    );
    expect(() => resolveGeneratorTargets(["nonexistent"])).toThrow(
      /Unknown symbol generator group/u,
    );
    expect(() => resolveGeneratorTargets(["toString"])).toThrow(
      /Unknown symbol generator group/u,
    );
  });

  it("exits cleanly with status 1 and no stack trace on invalid CLI arguments", () => {
    const cli = resolve(import.meta.dirname, "symbols-generate.mjs");
    const run = spawnSync(process.execPath, [cli, "unknown-group"], {
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      'Unknown symbol generator group "unknown-group"',
    );
    expect(run.stderr).not.toContain("at resolveGeneratorTargets");
  });
});
