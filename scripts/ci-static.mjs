#!/usr/bin/env node
/**
 * Run the repository static contracts concurrently across independent lanes.
 *
 * `lint` is the only lane that builds `packages/*` into `dist/`. Both
 * `typecheck` (tsconfig.check.json maps `@icm/*` to `src/` and excludes
 * `dist/**`) and `deadcode` (config/knip.config.js maps `dist/*` to `src/`) read
 * source files directly, and all remaining contract checks are read-only, so
 * the four lanes execute safely in parallel without racing on build outputs.
 */
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const PNPM = "pnpm";
const NODE = process.execPath;

function quoteWindowsArg(value) {
  if (/^[A-Za-z0-9_./:@=-]+$/u.test(value)) return value;
  return `"${value.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, "$1$1")}"`;
}

function resolveSpawn(command) {
  if (process.platform === "win32" && command.file === PNPM) {
    const line = [command.file, ...command.args].map(quoteWindowsArg).join(" ");
    return {
      file: process.env.ComSpec ?? "cmd.exe",
      args: ["/d", "/s", "/c", line],
    };
  }
  return { file: command.file, args: command.args };
}

const cmd = (display, file, args) => ({ display, file, args });

export const STATIC_CHECK_LANES = [
  {
    name: "lint",
    commands: [cmd("pnpm lint -- --quiet", PNPM, ["lint", "--", "--quiet"])],
  },
  {
    name: "typecheck",
    commands: [cmd("pnpm typecheck", PNPM, ["typecheck"])],
  },
  {
    name: "deadcode",
    commands: [cmd("pnpm deadcode", PNPM, ["deadcode"])],
  },
  {
    name: "contracts",
    commands: [
      cmd("node packages/model/scripts/process-packages.mjs --check", NODE, [
        "packages/model/scripts/process-packages.mjs",
        "--check",
      ]),
      cmd("pnpm format:check", PNPM, ["format:check"]),
      cmd("pnpm docs:check", PNPM, ["docs:check"]),
      cmd("pnpm agent-docs:generated:check", PNPM, [
        "agent-docs:generated:check",
      ]),
      cmd("pnpm references:check", PNPM, ["references:check"]),
      cmd("pnpm components:check", PNPM, ["components:check"]),
      cmd("pnpm agent-kit:catalog:check", PNPM, ["agent-kit:catalog:check"]),
      cmd("pnpm mcp:distribution:check", PNPM, ["mcp:distribution:check"]),
      cmd("node scripts/regional-runtime.mjs --check", NODE, [
        "scripts/regional-runtime.mjs",
        "--check",
      ]),
      cmd("node scripts/gallery-taxonomy-view.mjs --check", NODE, [
        "scripts/gallery-taxonomy-view.mjs",
        "--check",
      ]),
    ],
  },
];

export const STATIC_CHECK_COMMANDS = STATIC_CHECK_LANES.flatMap((lane) =>
  lane.commands.map((command) => command.display),
);

function runCommand(command, env = process.env) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const { file, args } = resolveSpawn(command);
    const child = spawn(file, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.on("error", (error) => {
      resolve({
        command: command.display,
        status: 1,
        durationMs: performance.now() - startedAt,
        output: `${output}${error.message}\n`,
      });
    });
    child.on("close", (code, signal) => {
      const detail =
        code === null && signal ? `${output}Terminated by ${signal}\n` : output;
      resolve({
        command: command.display,
        status: code ?? 1,
        durationMs: performance.now() - startedAt,
        output: detail,
      });
    });
  });
}

export async function runStaticChecks(
  lanes = STATIC_CHECK_LANES,
  runner = runCommand,
) {
  const startedAt = performance.now();
  const laneResults = await Promise.all(
    lanes.map(async (lane) => {
      const laneStart = performance.now();
      const steps = [];
      for (const command of lane.commands) {
        const result = await runner(command);
        steps.push(result);
        if (result.status !== 0) {
          return {
            name: lane.name,
            ok: false,
            durationMs: performance.now() - laneStart,
            steps,
          };
        }
      }
      return {
        name: lane.name,
        ok: true,
        durationMs: performance.now() - laneStart,
        steps,
      };
    }),
  );
  return {
    ok: laneResults.every((lane) => lane.ok),
    durationMs: performance.now() - startedAt,
    lanes: laneResults,
  };
}

function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

async function main() {
  const summary = await runStaticChecks();
  for (const lane of summary.lanes) {
    const failed = lane.steps.find((step) => step.status !== 0);
    if (failed) {
      process.stderr.write(
        `\n[ci:static] FAILED lane=${lane.name} command="${failed.command}" (${formatSeconds(failed.durationMs)})\n`,
      );
      if (failed.output) {
        process.stderr.write(failed.output);
        if (!failed.output.endsWith("\n")) process.stderr.write("\n");
      }
    } else {
      const lastOutput = lane.steps
        .map((step) => step.output.trim())
        .filter(Boolean)
        .at(-1);
      const detail =
        lane.name === "lint" && lastOutput
          ? ` (${lastOutput.split("\n").at(-1)})`
          : "";
      process.stdout.write(
        `[ci:static] ok ${lane.name} (${formatSeconds(lane.durationMs)})${detail}\n`,
      );
    }
  }
  process.stdout.write(
    `[ci:static] ${summary.ok ? "passed" : "failed"} in ${formatSeconds(summary.durationMs)} wall\n`,
  );
  process.exitCode = summary.ok ? 0 : 1;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  await main();
}
