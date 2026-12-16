#!/usr/bin/env node
/**
 * Unified entry point for per-group Razavi symbol asset generators.
 *
 * Replaces 30 individual `symbols:*` npm scripts in package.json while keeping
 * every generator file intact (referenced as `converterPath` in component
 * definitions).
 *
 *   pnpm symbols:generate --list
 *   pnpm symbols:generate <group>... [--check]
 *   pnpm symbols:generate --all [--check]
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REPO_ROOT = resolve(import.meta.dirname, "..");

export const SYMBOL_GENERATOR_GROUPS = {
  mos: "scripts/generate-razavi-mos-assets.mjs",
  peripherals: "scripts/generate-razavi-peripheral-assets.mjs",
  inductor: "scripts/generate-razavi-inductor-asset.mjs",
  magnetic: "scripts/generate-razavi-magnetic-components.mjs",
  opamp: "scripts/generate-razavi-opamp-asset.mjs",
  converters: "scripts/generate-converter-assets.mjs",
  "lettered-amps": "scripts/generate-lettered-amplifiers.mjs",
  "swap-inputs": "scripts/generate-input-swapped-amplifiers.mjs",
  logic: "scripts/generate-razavi-logic-gate-assets.mjs",
  "buffer-dff": "scripts/generate-razavi-buffer-dff-assets.mjs",
  "delay-cell": "scripts/generate-razavi-delay-cell-asset.mjs",
  common: "scripts/generate-razavi-common-assets.mjs",
  zener: "scripts/generate-razavi-zener-asset.mjs",
  battery: "scripts/generate-razavi-battery-asset.mjs",
  "signal-flow": "scripts/generate-razavi-signal-flow-assets.mjs",
};

export function resolveGeneratorTargets(argv) {
  const args = argv.filter((value) => value !== "--");
  const list = args.includes("--list");
  const all = args.includes("--all");
  const check = args.includes("--check");
  const names = args.filter(
    (value) => value !== "--list" && value !== "--all" && value !== "--check",
  );
  if (list) {
    if (all || check || names.length > 0) {
      throw new Error("Cannot combine --list with other arguments");
    }
    return { list: true, check: false, scripts: [] };
  }
  if (all && names.length > 0) {
    throw new Error("Cannot combine --all with explicit symbol group names");
  }
  const selectedNames = all ? Object.keys(SYMBOL_GENERATOR_GROUPS) : names;
  if (selectedNames.length === 0) {
    throw new Error(
      `Usage: pnpm symbols:generate [--list | --all | <group>...] [--check]\nGroups: ${Object.keys(SYMBOL_GENERATOR_GROUPS).join(", ")}`,
    );
  }
  const scripts = selectedNames.map((name) => {
    if (!Object.hasOwn(SYMBOL_GENERATOR_GROUPS, name)) {
      throw new Error(
        `Unknown symbol generator group "${name}". Known groups: ${Object.keys(SYMBOL_GENERATOR_GROUPS).join(", ")}`,
      );
    }
    return { name, script: SYMBOL_GENERATOR_GROUPS[name] };
  });
  return { list: false, check, scripts };
}

function main() {
  let plan;
  try {
    plan = resolveGeneratorTargets(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
    return;
  }
  if (plan.list) {
    for (const [name, script] of Object.entries(SYMBOL_GENERATOR_GROUPS)) {
      process.stdout.write(`${name.padEnd(16)} ${script}\n`);
    }
    return;
  }
  for (const { script } of plan.scripts) {
    const scriptPath = resolve(REPO_ROOT, script);
    const run = spawnSync(
      process.execPath,
      [scriptPath, ...(plan.check ? ["--check"] : [])],
      { cwd: REPO_ROOT, stdio: "inherit" },
    );
    if (run.error) {
      process.stderr.write(`${run.error.message}\n`);
      process.exitCode = 1;
      return;
    }
    if (run.status !== 0) {
      process.exitCode = run.status ?? 1;
      return;
    }
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  main();
}
