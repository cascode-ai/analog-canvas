import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

/** wrangler.jsonc allows comments and trailing commas; JSON does not. */
function readConfig(file: string): {
  name?: string;
  workers_dev?: boolean;
  preview_urls?: boolean;
  routes?: { pattern: string; custom_domain?: boolean }[];
  vars?: Record<string, string>;
  assets?: unknown;
  triggers?: unknown;
  durable_objects?: {
    bindings: { name: string; class_name: string; script_name?: string }[];
  };
  r2_buckets?: { binding: string; bucket_name: string }[];
  queues?: unknown;
  migrations: {
    tag: string;
    new_sqlite_classes?: string[];
    deleted_classes?: string[];
  }[];
  env?: Record<string, unknown>;
  services?: unknown;
} {
  const source = readFileSync(resolve(process.cwd(), file), "utf8");
  const stripped = source
    .replace(/^\s*\/\/.*$/gmu, "")
    .replace(/,(\s*[}\]])/gu, "$1");
  return JSON.parse(stripped) as ReturnType<typeof readConfig>;
}

describe("the retired Preview storage authority", () => {
  const preview = readConfig("config/wrangler.preview.jsonc");
  const production = readConfig("wrangler.jsonc");

  it("has no public or background execution entrance", () => {
    expect(preview.name).toBe("interactive-circuit-maker-preview");
    expect(preview.routes).toEqual([]);
    expect(preview.workers_dev).toBe(false);
    expect(preview.preview_urls).toBe(false);
    expect(preview.assets).toBeUndefined();
    expect(preview.triggers).toBeUndefined();
    expect(preview.queues).toBeUndefined();
    expect(preview.env).toBeUndefined();
  });

  it("cannot vouch for an account to AnalogArena", () => {
    // Arena trusts the account of any Worker bound to it, so only
    // Production holds that binding; this one keeps no service at all.
    expect(preview.services).toBeUndefined();
  });

  it("keeps the isolated Durable Object and R2 declarations recoverable", () => {
    const bindings = preview.durable_objects!.bindings;
    expect(bindings.map((binding) => binding.name).sort()).toEqual(
      [
        "AGENT_SESSION",
        "ANALYTICS",
        "AUTH",
        "COMPONENT_LIBRARY",
        "GALLERY",
        "SIMULATION_CONTROL",
      ].sort(),
    );
    expect(bindings.every((binding) => binding.script_name === undefined)).toBe(
      true,
    );
    const migrated = new Set(
      preview.migrations.flatMap(
        (migration) => migration.new_sqlite_classes ?? [],
      ),
    );
    for (const binding of bindings) {
      expect(migrated.has(binding.class_name), binding.class_name).toBe(true);
    }
    expect(preview.r2_buckets).toEqual([
      {
        binding: "SIMULATION_ARTIFACTS",
        bucket_name: "analog-canvas-simulation-artifacts-preview",
      },
    ]);
  });

  it("does not weaken the active Production configuration", () => {
    // Analog Canvas's host, and AnalogArena's (docs/specs/analog-arena.md#hosts).
    expect(production.routes).toEqual([
      { pattern: "analog-canvas.tokenzhang.com", custom_domain: true },
      { pattern: "analog-canvas-origin.tokenzhang.com", custom_domain: true },
      { pattern: "chip-arena.com", custom_domain: true },
    ]);
  });

  it("registers no retired hosted simulation upstreams or queues in Production or dormant Preview", () => {
    for (const config of [production, preview]) {
      expect(config.vars?.VACASK_UPSTREAM_URL).toBeUndefined();
      expect(config.vars?.VACASK_PROFILE_ID).toBeUndefined();
      expect(config.vars?.SIMULATION_UPSTREAM_URL).toBeUndefined();
      expect(config.vars?.SG13G2_UPSTREAM_URL).toBeUndefined();
      expect(config.vars?.SIMULATION_DISPATCH).toBeUndefined();
      expect(config.vars?.SIMULATION_DEFAULT_EXECUTOR).toBeUndefined();
      expect(config.queues).toBeUndefined();
    }
  });
});
