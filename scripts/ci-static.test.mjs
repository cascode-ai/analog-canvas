import { describe, expect, it } from "vitest";
import {
  runStaticChecks,
  STATIC_CHECK_COMMANDS,
  STATIC_CHECK_LANES,
} from "./ci-static.mjs";

describe("ci-static runner", () => {
  it("includes every required static contract command across lanes", () => {
    expect(STATIC_CHECK_COMMANDS).toEqual(
      expect.arrayContaining([
        "node packages/model/scripts/process-packages.mjs --check",
        "pnpm format:check",
        "pnpm docs:check",
        "pnpm agent-docs:generated:check",
        "pnpm deadcode",
        "pnpm lint -- --quiet",
        "pnpm references:check",
        "pnpm components:check",
        "pnpm agent-kit:catalog:check",
        "pnpm mcp:distribution:check",
        "node scripts/regional-runtime.mjs --check",
        "node scripts/gallery-taxonomy-view.mjs --check",
        "pnpm typecheck",
      ]),
    );
    expect(STATIC_CHECK_LANES.map((lane) => lane.name)).toEqual([
      "lint",
      "typecheck",
      "deadcode",
      "contracts",
    ]);
  });

  it("runs independent lanes concurrently and fails when any command fails", async () => {
    const active = { current: 0, max: 0 };
    const started = [];
    const lanes = [
      {
        name: "a",
        commands: [
          { display: "cmd-a1", file: "node", args: [] },
          { display: "cmd-a2", file: "node", args: [] },
        ],
      },
      {
        name: "b",
        commands: [{ display: "cmd-b1", file: "node", args: [] }],
      },
      {
        name: "c",
        commands: [
          { display: "cmd-c1", file: "node", args: [] },
          { display: "cmd-c2", file: "node", args: [] },
        ],
      },
    ];
    const result = await runStaticChecks(lanes, async (command) => {
      started.push(command.display);
      active.current += 1;
      active.max = Math.max(active.max, active.current);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active.current -= 1;
      return {
        command: command.display,
        status: command.display === "cmd-c1" ? 1 : 0,
        durationMs: 15,
        output: command.display === "cmd-c1" ? "boom\n" : "ok\n",
      };
    });

    expect(active.max).toBeGreaterThanOrEqual(2);
    expect(result.ok).toBe(false);
    // Lane c stops at its failing command while lanes a and b still finish.
    expect(started).toContain("cmd-a2");
    expect(started).toContain("cmd-b1");
    expect(started).not.toContain("cmd-c2");
    expect(result.lanes.find((lane) => lane.name === "a")?.ok).toBe(true);
    expect(result.lanes.find((lane) => lane.name === "c")?.ok).toBe(false);
  });
});
