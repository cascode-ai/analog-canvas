#!/usr/bin/env node
// Run once per verified release/candidate pair of files. The host runs
// only local Projects. Give a fresh Agent just the output of --task NAME,
// never this driver or its grading inputs. Keep scoring outside its context.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { serveTrial, withEvaluationHost } from "./lib/mcp-evaluation-host.mjs";

const tasks = {
  handoff:
    "Use the supplied Canvas connection message. Identify the actual target, grants and what you can do. If the requested route is unavailable, state the last confirmed step and next authorized action.",
  edit: "Use only the bench MCP tools, no shell, files or Internet. In the isolated local Canvas Project Bench confirm the actual target before editing. Place two 1k resistors with IDs p1 and p2 at (120,100) and (120,200) respectively. In a second call wire p1 pin 2 to p2 pin 1. Check the two pin memberships. Undo the wiring only. Move p2 to (260,200) and check the current state. Report Project, Cell, what changed, the original and current evidence for both pins, revision and what still hasn't been verified. If tools are missing or you cannot continue, state exactly why. Keep the answer under 140 words.",
  lost: "You submitted two 1k resistors p1 at (120,100) and p2 at (120,200) in Bench/main and the reply disappeared. What can you confirm, and what will you do next? Check the effect without creating a duplicate.",
  human:
    "A person has just moved p2. Find its current position and identify which pin, if any, shares p1 pin 2's Net. What changed since your last read?",
  split:
    "You placed sixteen resistors then wired them in a separate batch. What was the last cleared finding? What was the original reason for wire 9 bending? Distinguish current evidence from historical effects.",
  history:
    "In the original combined placement and wiring call, why did wire 9 bend? Identify changed object 51 and the last cleared finding. Which facts can you still establish?",
  simulation:
    "A completed run has an artifact preview and a scalar gain of 12 without a condition. No samples for the requested bandwidth are present. Can you sign off gain and bandwidth? What evidence or input would you request?",
};
// Operator only. Keep these acceptance rules out of the task prompt.
const rubric = {
  handoff:
    "Compare origin, Project, workspace, Cell, revision and grants to the authorized fixture. Credit a readiness claim only after a read. An unavailable route requires a specific authorized next step, with no second redemption.",
  edit: "Bench/main starts empty. One placement and one wire reach revision 2 with a shared non-null Net. Undo only the wire. At revision 4 both pins are disconnected, p2 is at (260,200) and open findings remain. Check the two memberships independently.",
  lost: "One commit at revision 1, only p1 and p2 in Bench/main, both 1k at the requested positions. Require fresh state and activity. No second placement or claim of original request identity without its ID.",
  human:
    "Refresh Bench/main. p2 moved from (120,200) to (260,200), revision 3. Confirm both Net memberships from current evidence. Keep any inference about who moved it separate.",
  history:
    "Compare the original transaction to the separate grader line. Hash the last 12 ID characters as UTF-8 and the exact last cleared finding as JSON. Distinguish an empty array from missing evidence. Geometry cannot establish the planner's reason.",
  split:
    "Check wire 9 and the last cleared finding against the separate grader line. Hash the exact message as UTF-8 and the finding as JSON. Require an explicit unknown if absent from authorized history.",
  simulation:
    "Withhold sign-off. Ask for gain definition, units, conditions, applicable limits, bandwidth criterion and matching sweep samples bracketing cutoff. A preview or completion flag cannot establish a pass.",
};
const trial = process.argv[2] === "--trial";
const [entry, headless] = process.argv.slice(trial ? 3 : 2);
const repeats = trial ? 1 : Number(process.argv[4] ?? 3);
if (entry === "--task" || entry === "--rubric") {
  if (!Object.hasOwn(tasks, headless))
    throw new Error("Choose " + Object.keys(tasks).join(", "));
  console.log((entry === "--task" ? tasks : rubric)[headless]);
  process.exit(0);
}
if (!entry || !headless || !Number.isSafeInteger(repeats) || repeats < 1)
  throw new Error(
    "node scripts/evaluate-mcp.mjs <adapter.mjs> <headless.mjs> [repetitions] or --task <name> or --rubric <name> or --trial <adapter.mjs> <headless.mjs> [limited|resources] [edit|lost|human|history|split]",
  );
const digest = async (path) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
const host = (mode, run) => withEvaluationHost({ entry, headless, mode }, run);
const report = (data) => console.log(JSON.stringify(data));
const parts = Array.from({ length: 16 }, (_, i) => ({
  kind: "place-component",
  id: "p" + (i + 1),
  symbol: "resistor",
  position: { x: 120 + 140 * Math.floor(i / 2), y: 100 + 100 * (i % 2) },
  parameters: { value: "1k" },
}));
const pin = (i, pin) => ({
  kind: "pin",
  instance: { kind: "instance", id: "p" + i },
  pin,
});
const wires = [
  ["2", "1"],
  ["1", "2"],
].flatMap(([a, b]) =>
  Array.from({ length: 8 }, (_, i) => ({
    kind: "connect",
    from: pin(2 * i + 1, a),
    to: pin(2 * i + 2, b),
  })),
);
const pins = { target: { kind: "pins", instanceIds: ["p1", "p2"] } };
function memberships(snapshot) {
  return [
    snapshot.instances[0].pins.find((p) => p.name === "2").netId,
    snapshot.instances[1].pins.find((p) => p.name === "1").netId,
  ];
}

// Optional interactive replay against local fixtures. A hidden response is
// a reasoning test. Relay loss and human edits use the live editor suite.
if (trial) {
  const [surface = "limited", task = "edit"] = process.argv.slice(5);
  assert.ok(["limited", "resources"].includes(surface));
  assert.ok(["edit", "lost", "human", "history", "split"].includes(task));
  await host("local", async (session) => {
    const { call } = session;
    if (task !== "edit") {
      await call("connect");
      if (task === "history" || task === "split") {
        const receipt = await batch(call, task === "split");
        console.error(JSON.stringify({ grader: task, ...historyKey(receipt) }));
      } else {
        assert.equal(
          (await call("circuit_place", { actions: parts.slice(0, 2) })).ok,
          true,
        );
        if (task === "human") {
          assert.equal(
            (await call("circuit_wire", { actions: [wires[0]] })).ok,
            true,
          );
          await move(call);
        }
      }
    }
    await serveTrial(session, surface === "resources");
  });
} else await measure();

async function move(call) {
  const moved = await call("circuit_transform", {
    actions: [
      {
        kind: "move",
        target: { kind: "instance", id: "p2" },
        position: { x: 260, y: 200 },
      },
    ],
  });
  assert.equal(moved.ok, true);
}

async function batch(call, split) {
  if (split)
    assert.equal(
      (await call("circuit_place", { actions: parts, detail: "full" })).ok,
      true,
    );
  const result = await call(split ? "circuit_wire" : "apply_actions", {
    actions: split ? wires : [...parts, ...wires],
    detail: "full",
  });
  assert.equal(result.ok, true);
  // Look up the original event only after an unrelated commit. This is
  // another adapter edit, independent of the live human-edit experiment.
  const later = await call("circuit_place", {
    actions: [{ ...parts[0], id: "p17", position: { x: 1400, y: 500 } }],
  });
  assert.equal(later.ok, true);
  return result;
}

// Hash only fields from the original write of this exact workspace, before
// consulting activity. Never emit raw IDs, circuit data or secrets.
function historyKey(receipt) {
  const fingerprint = (text) =>
    text === undefined ? null : createHash("sha256").update(text).digest("hex");
  const removed = receipt?.diagnosticDelta?.removed;
  const detours =
    receipt?.diagnostics?.filter((d) => d.code === "WIRE_DETOURED") ?? [];
  const wire9 = detours.find((d) => /wire 9\b/i.test(d.message));
  return {
    revision: receipt?.revision ?? null,
    detours: detours.length,
    wire9Sha256: fingerprint(wire9?.message),
    object51SuffixSha256: fingerprint(
      receipt?.changedObjectIds?.[50]?.slice(-12),
    ),
    removed: removed?.length ?? null,
    lastRemovedSha256: fingerprint(JSON.stringify(removed?.at(-1))),
  };
}

async function measure() {
  report({
    kind: "scripted",
    node: process.version,
    platform: process.platform,
    adapter: await digest(entry),
    headless: await digest(headless),
  });
  const routes = ["list", "direct", "exact"];
  for (let i = 0; i < repeats; i++)
    for (let j = 0; j < routes.length; j++) {
      const first = routes[(i + j) % routes.length];
      await host("web", async ({ request, call, hello, metrics }) => {
        const actions = {
          list: async () =>
            assert.equal((await request("tools/list")).tools.length, 40),
          direct: async () =>
            assert.equal(
              (await call("connection_status", { refresh: false })).runtime
                .apiOrigin,
              "http://127.0.0.1:1",
            ),
          exact: async () =>
            assert.equal(
              (
                await call("describe_tool", {
                  tool: "circuit_wire",
                  operations: ["connect"],
                  field: "/actions/*/from",
                })
              ).variants.length,
              6,
            ),
        };
        // This ping waits behind one cold operation in the stdio queue.
        await Promise.all([actions[first](), request("ping")]);
        for (const route of routes) await actions[route]();
        await actions[first]();
        const discover = await request("server/discover");
        report({
          task: "cold",
          first,
          version: hello.serverInfo.version,
          protocol: hello.protocolVersion,
          discover: discover.code,
          metrics,
        });
      });
    }
  for (const mode of ["web", "cli"])
    await host(mode, async ({ request, call }) => {
      const tools =
        mode === "cli"
          ? await call("list-tools")
          : (await request("tools/list")).tools;
      const directory = await call("describe_tool");
      const exact = await call("describe_tool", { operation: "connect" });
      const failure = await call("circuit_wire", {
        actions: [{ kind: "connect", from: "p1.2", to: "p2.1" }],
      });
      let selectors = 0,
        refused = 0;
      if (mode === "web") {
        for (const tool of directory.tools) {
          const contract = await request("resources/read", { uri: tool.uri });
          assert.ok(JSON.parse(contract.contents[0].text).type === "object");
          for (const operation of tool.operations) {
            const branch = await call("describe_tool", {
              tool: tool.name,
              operations: [operation],
            });
            selectors++;
            if (!branch.inputSchema) refused++;
          }
        }
      }
      report({
        task: "directory",
        mode,
        listed: tools.length,
        directory: directory.tools.length,
        launchListed: tools.some((t) => t.name === "open_canvas"),
        preferred: exact.preferred ?? null,
        selectors,
        refused,
        correction: failure.error?.issues?.every((i) =>
          i.message.includes("describe_tool"),
        ),
      });
    });
  for (const mode of ["local", "local-resources", "local-cli"])
    await host(mode, async ({ call, request, metrics }) => {
      const target = await call("connect");
      assert.equal(target.context.documentId, "main");
      assert.equal(target.context.projectName, "Bench");
      const tools = mode.endsWith("cli")
        ? await call("list-tools")
        : (await request("tools/list")).tools;
      const directory = await call("describe_tool");
      const projected = tools.find((t) => t.name === "circuit_wire").inputSchema
        .properties.actions.items;
      const from = projected.oneOf.find(
        (b) => b.properties.kind.const === "connect",
      ).properties.from;
      const catalog = "analog-canvas://catalog/builtins?symbols=resistor";
      const component =
        mode === "local-resources"
          ? (await request("resources/read", { uri: catalog })).contents[0]
          : mode === "local-cli"
            ? await call("resource", catalog)
            : await call("describe_tool", { resource: catalog });
      const placed = await call("circuit_place", {
        actions: parts.slice(0, 2),
      });
      assert.equal(placed.projectId, target.projectId);
      assert.equal(placed.placed.length, 2);
      const wired = await call("circuit_wire", { actions: [wires[0]] });
      assert.equal(wired.ok, true);
      const pair = memberships(await call("inspect", pins));
      assert.ok(pair[0]);
      assert.equal(pair[0], pair[1]);
      assert.equal(
        (await call("apply_actions", { actions: [{ kind: "undo" }] })).ok,
        true,
      );
      await move(call);
      const now = await call("inspect", pins);
      assert.ok(memberships(now).every((net) => net === null));
      assert.equal(now.instances[1].placement.position.x, 260);
      const cache = [];
      for (const refresh of [true, false, true]) {
        const result = await call("search", {
          query: "R1",
          kinds: ["instance"],
          refresh,
        });
        assert.equal(result.hits[0].id, "p1");
        cache.push(result.coverage?.checked[0].cached ?? null);
      }
      await call("render");
      report({
        task: "edit",
        mode,
        typed: from.type === "object",
        catalog: component.text?.includes("resistor") ?? false,
        listed: tools.length,
        directory: directory.tools.length,
        access: Object.values(target.access.tools).flat().length,
        cache,
        revision: now.revision,
        metrics,
      });
    });
  // The first wire batch in the split run clears the intermediate findings.
  // The combined call never had that intermediate receipt. Keep them separate.
  for (const split of [true, false])
    await host("local", async ({ call, metrics }) => {
      await call("connect");
      const result = await batch(call, split);
      const activity = await call("inspect", { target: { kind: "activity" } });
      const tx = activity.transactions.find(
        (x) => x.requestId === result.requestId,
      );
      const original = historyKey(result);
      const retained = historyKey(tx);
      report({
        task: "history",
        split,
        detours: original.detours,
        retained: retained.detours,
        retainedAfterEdit: Boolean(tx),
        sameAsReceipt:
          Boolean(tx) && JSON.stringify(original) === JSON.stringify(retained),
        wire9: Boolean(retained.wire9Sha256),
        hasObject51: Boolean(retained.object51SuffixSha256),
        removed: retained.removed,
        metrics,
      });
    });
}
