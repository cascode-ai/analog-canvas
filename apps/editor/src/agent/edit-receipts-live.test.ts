import { AgentSessionClient, AgentSessionError } from "@icm/agent-client";
import { expect, it } from "vitest";
import { runHttpBatch, runHttpCommand } from "../../../mcp-server/src/http-cli";
import { callTool } from "../../../mcp-server/src/tools";
import { liveAgentEditor, personEdits } from "./live-agent-editor.test-support";

const parts = Array.from({ length: 16 }, (_, i) => ({
  kind: "place-component",
  id: "p" + (i + 1),
  symbol: "resistor",
  position: { x: 120 + 140 * Math.floor(i / 2), y: 100 + 100 * (i % 2) },
  parameters: { value: "1k" },
}));
const pin = (i: number, pin: string) => ({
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
    from: pin(2 * i + 1, a!),
    to: pin(2 * i + 2, b!),
  })),
);

async function connected(options: Parameters<typeof liveAgentEditor>[0] = {}) {
  const editor = liveAgentEditor(options);
  const session = { client: editor.client };
  await editor.client.connect("session-1.code");
  const call = (name: string, args: unknown) => callTool(name, args, session);
  const tool = async (name: string, args: unknown) => {
    const block = (await call(name, args)).content[0]!;
    if (block.type !== "text") throw Error("missing text");
    return JSON.parse(block.text!);
  };
  return { ...editor, session, call, tool };
}

it("keeps every wire decision in split and combined edits and activity", async () => {
  const trials = [];
  for (const split of [false, true]) {
    const { tool } = await connected();
    if (split) await tool("circuit_place", { actions: parts });
    const write = await tool(split ? "circuit_wire" : "apply_actions", {
      actions: split ? wires : [...parts, ...wires],
      detail: "full",
    });
    expect(write).toMatchObject({ ok: true, errors: 0, warnings: 0 });
    const history = await tool("inspect", { target: { kind: "activity" } });
    const receipt = history.transactions.find(
      (item: { requestId: string }) => item.requestId === write.requestId,
    );
    expect(receipt.diagnostics).toEqual(write.diagnostics);
    const detours = write.diagnostics.filter(
      (item: { code: string }) => item.code === "WIRE_DETOURED",
    );
    expect(detours).toHaveLength(8);
    expect(detours[0].message).toMatch(/R1\.2.*on no Net/);
    const snapshot = await tool("inspect", {
      target: { kind: "document" },
      detail: "full",
      refresh: true,
    });
    const { routes, nets } = snapshot;
    expect(routes).toHaveLength(16);
    trials.push(
      routes
        .map((route: { netId: string; polyline: unknown }) => ({
          terminals: nets
            .find((net: { id: string }) => net.id === route.netId)
            .terminals.map((p: { instanceId: string; pinName: string }) => [
              p.instanceId,
              p.pinName,
            ])
            .sort(),
          polyline: route.polyline,
        }))
        .sort((a: { terminals: string[][] }, b: { terminals: string[][] }) =>
          String(a.terminals).localeCompare(String(b.terminals)),
        ),
    );
    expect(
      (await tool("inspect", { target: { kind: "diagnostics" } })).items,
    ).not.toContainEqual(expect.objectContaining({ code: "WIRE_DETOURED" }));
    for (let i = 0; i < 8; i++) {
      expect(detours[i].parameters).toMatchObject({
        wireIndex: i + 8,
        actionIndex: (split ? 8 : 24) + i,
      });
    }
  }
  expect(trials[1]).toEqual(trials[0]);
}, 30_000);

it("distinguishes atomic refusal, partial commit, dry run, no-op and shared undo", async () => {
  const { tool, controller, edits } = await connected();
  const actions = [parts[0], { ...parts[1], id: "p1" }, parts[2]];
  const start = controller.document.revision;
  const refused = await tool("apply_actions", { actions });
  expect(refused).toMatchObject({
    ok: false,
    outcome: "refused",
    applied: false,
    revision: start,
    undoSteps: 0,
    actionSummary: { accepted: [], rejected: [1], unattempted: [0, 2] },
    actionIndex: 1,
    message: expect.any(String),
  });
  const trial = await tool("apply_actions", {
    actions,
    mode: "each",
    dryRun: true,
  });
  expect(trial).toMatchObject({
    ok: true,
    outcome: "partial",
    dryRun: true,
    applied: false,
    revision: start,
    undoSteps: 0,
    actionSummary: { accepted: [0, 2], rejected: [1], unattempted: [] },
  });
  expect(trial.next).toMatch(/nothing committed/i);
  expect(controller.document.instances).toHaveLength(0);
  const noChange = await tool("advanced_transact", {
    edits: [{ kind: "noop" }],
  });
  expect(noChange).toMatchObject({
    outcome: "unchanged",
    applied: false,
    undoSteps: 0,
    revision: start,
  });
  expect(edits).toHaveLength(0);
  const partial = await tool("apply_actions", { actions, mode: "each" });
  expect(partial).toMatchObject({
    ok: true,
    outcome: "partial",
    applied: true,
    dryRun: false,
    undoSteps: 1,
    committedTransactions: 2,
    revision: start + 2,
    actionSummary: { accepted: [0, 2], rejected: [1], unattempted: [] },
    results: [
      { ok: true },
      { ok: false, code: expect.any(String), message: expect.any(String) },
      { ok: true },
    ],
  });
  expect(edits).toHaveLength(1);
  expect(controller.document.instances.map((p) => p.id)).toEqual(["p1", "p3"]);
  const undo = await tool("apply_actions", { actions: [{ kind: "undo" }] });
  expect(undo).toMatchObject({
    outcome: "committed",
    applied: true,
    undoSteps: 0,
  });
  expect(controller.document.instances).toHaveLength(0);
});

it("retrieves the original object 51, cleared finding 64 and wire 9 after a human edit", async () => {
  const { tool, controller, edits } = await connected();
  const placed = await tool("circuit_place", {
    actions: parts,
    detail: "full",
  });
  const wired = await tool("circuit_wire", { actions: wires });
  expect(wired.receiptRef).toEqual(expect.any(String));
  const original = await tool("inspect", { target: { kind: "activity" } });
  const history = original.transactions.find(
    (x: { requestId: string }) => x.requestId === wired.requestId,
  );
  expect(history).toMatchObject({
    operation: "transact",
    transactionId: expect.any(String),
    toRevision: wired.revision,
  });
  expect(history.diagnosticDelta.removed).toHaveLength(64);
  expect(history.diagnosticDelta.removed[63]).toEqual(
    placed.diagnostics.at(-1),
  );
  const combined = await connected();
  const together = await combined.tool("apply_actions", {
    actions: [...parts, ...wires],
  });
  const both = await combined.tool("inspect", { target: { kind: "activity" } });
  const object51 = both.transactions[0].changedObjectIds[50];
  expect(object51).toBeTruthy();
  personEdits(combined.controller, [
    { kind: "move_instance", instanceId: "p16", position: { x: 1160, y: 220 } },
  ]);
  personEdits(controller, [
    { kind: "move_instance", instanceId: "p16", position: { x: 1160, y: 220 } },
  ]);
  const receipt = await tool("inspect", {
    target: { kind: "receipt", ref: wired.receiptRef },
  });
  expect(receipt).toMatchObject({
    ok: true,
    historical: true,
    receipt: { requestId: wired.requestId, revision: wired.revision },
  });
  const prior = await combined.tool("inspect", {
    target: { kind: "receipt", ref: together.receiptRef },
  });
  expect(prior.receipt.changedObjectIds[50]).toBe(object51);
  expect(receipt.receipt.diagnosticDelta.removed[63]).toEqual(
    placed.diagnostics.at(-1),
  );
  expect(receipt.receipt.diagnostics).toContainEqual(
    expect.objectContaining({
      code: "WIRE_DETOURED",
      message: expect.stringMatching(/Wire 9:.*R1\.2.*on no Net/),
    }),
  );
  const r1 = await tool("inspect", {
    target: { kind: "connectivity", id: "p1" },
    refresh: true,
  });
  const r2 = await tool("inspect", {
    target: { kind: "connectivity", id: "p2" },
  });
  const netId = r1.connections.find(
    (connection: { pin: string }) => connection.pin === "2",
  ).netId;
  expect(netId).toBeTruthy();
  expect(r2.connections).toContainEqual({ pin: "1", netId });
  expect(controller.document.revision).toBeGreaterThan(wired.revision);
  expect(edits).toHaveLength(2);
}, 30_000);

it("unions selected evidence and reassembles ordered pages of one original receipt", async () => {
  const { tool, controller } = await connected();
  const placement = await tool("circuit_place", { actions: parts });
  const wired = await tool("circuit_wire", { actions: wires, detail: "full" });
  const target = { kind: "receipt", ref: wired.receiptRef };
  const read = (options: object) =>
    tool("inspect", { target: { ...target, ...options } });
  const { receipt } = await read({});
  expect(receipt.diagnosticDelta.removed).toEqual(
    wired.diagnosticDelta.removed,
  );
  const straight = await read({ wireOrdinals: [1] });
  expect(straight.receipt.actions).toEqual([wires[0]]);
  expect(straight.receipt.resolvedRoutes).toEqual([wired.resolvedRoutes[0]]);
  const selected = await read({
    actionIndices: [0],
    wireOrdinals: [9],
    objectIds: [wired.changedObjectIds.at(-1)],
    diagnosticGroups: ["removed"],
  });
  expect(selected.coverage).toMatchObject({
    complete: true,
    omitted: "selection",
  });
  expect(selected.receipt.actions).toEqual([wires[0], wires[8]]);
  expect(selected.receipt.changedObjectIds).toContain(
    wired.changedObjectIds.at(-1),
  );
  expect(selected.receipt.diagnosticDelta.removed).toEqual(
    wired.diagnosticDelta.removed,
  );
  const event = selected.receipt.diagnostics.find(
    (d: { code: string }) => d.code === "WIRE_DETOURED",
  );
  expect(event).toMatchObject({
    parameters: { actionIndex: 8, wireIndex: 8, routeId: expect.any(String) },
  });
  expect(selected.receipt.resolvedRoutes).toContainEqual(
    expect.objectContaining({
      routeId: event.parameters.routeId,
      polyline: expect.any(Array),
    }),
  );
  const first = await read({ limit: 13 });
  expect(first.coverage).toMatchObject({
    complete: false,
    returned: 13,
    omitted: "page",
  });
  const cursor = first.nextCursor;
  expect(cursor).toBeTruthy();
  expect(await read({ cursor, ref: placement.receiptRef })).toMatchObject({
    ok: false,
    code: "RECEIPT_CURSOR_MISMATCH",
  });
  expect(await read({ cursor, actionIndices: [0] })).toMatchObject({
    ok: false,
    code: "RECEIPT_CURSOR_MISMATCH",
  });
  personEdits(controller, [
    { kind: "move_instance", instanceId: "p16", position: { x: 1160, y: 220 } },
  ]);
  let page = first;
  const assembled = structuredClone(page.receipt);
  let returned = page.coverage.returned;
  while (page.nextCursor) {
    page = await read({ cursor: page.nextCursor });
    expect(page.receipt.revision).toBe(wired.revision);
    returned += page.coverage.returned;
    for (const [key, items] of Object.entries(page.receipt))
      if (Array.isArray(items)) assembled[key].push(...items);
    for (const [key, items] of Object.entries(page.receipt.diagnosticDelta))
      if (Array.isArray(items)) assembled.diagnosticDelta[key].push(...items);
    expect(returned).toBeLessThanOrEqual(first.coverage.total);
  }
  expect(page.coverage.complete).toBe(true);
  expect(returned).toBe(first.coverage.total);
  expect(assembled).toEqual(receipt);
  expect((await read({ actionIndices: [300] })).coverage).toMatchObject({
    matched: 0,
    returned: 0,
    complete: true,
  });
}, 30_000);

it("authorizes every page and activity, isolates clients, rejects stale targets and bounds history", async () => {
  let now = Date.now();
  const { tool, client, http, edits } = await connected({
    client: { now: () => now },
  });
  const written = await tool("apply_actions", { actions: [parts[0]] });
  const target = { kind: "receipt", ref: written.receiptRef };
  const read = () => tool("inspect", { target });
  const another = await connected();
  expect(await another.tool("inspect", { target })).toMatchObject({
    ok: false,
    code: "RECEIPT_UNAVAILABLE",
  });
  const restarted = new AgentSessionClient({ http });
  await restarted.connect("session-1.code");
  expect(await restarted.readReceipt(target.ref)).toMatchObject({
    ok: false,
    code: "RECEIPT_UNAVAILABLE",
  });
  http.observedWorkspace = "another-copy";
  expect(await read()).toMatchObject({
    ok: false,
    code: "RECEIPT_TARGET_MISMATCH",
  });
  http.observedWorkspace = undefined;
  http.contextRevision = "replaced";
  expect(await read()).toMatchObject({
    ok: false,
    code: "RECEIPT_TARGET_MISMATCH",
  });
  expect(await client.recentTransactions()).toHaveLength(0);
  http.contextRevision = undefined;
  const real = http.circuitHandler;
  http.circuitHandler = async () => {
    throw new AgentSessionError(
      "SESSION_PAUSED",
      "Session paused",
      "request-rejected",
    );
  };
  expect(JSON.stringify(await read())).toContain("SESSION_PAUSED");
  const activity = await tool("inspect", { target: { kind: "activity" } });
  expect(activity).toMatchObject({
    session: { operations: expect.any(Array) },
    transactions: [],
    receiptsUnavailable: "SESSION_PAUSED",
  });
  expect(JSON.stringify(activity)).not.toContain(written.receiptRef);
  http.circuitHandler = real;
  expect(await read()).toMatchObject({ ok: true });
  now = written.retention.expiresAt;
  expect(await read()).toMatchObject({ ok: false, code: "RECEIPT_EXPIRED" });
  const next = await tool("apply_actions", { actions: [parts[1]] });
  for (let i = 0; i < next.retention.maxEntries; i++)
    await tool("advanced_transact", { edits: [{ kind: "noop" }] });
  expect(
    await tool("inspect", { target: { ...target, ref: next.receiptRef } }),
  ).toMatchObject({ ok: false, code: "RECEIPT_EVICTED" });
  const kept = (await client.recentTransactions()).at(-1)!;
  http.circuitHandler = async () => {
    throw new AgentSessionError(
      "SESSION_REVOKED",
      "Revoked",
      "unrecoverable-credential",
    );
  };
  const revoked = await tool("inspect", {
    target: { ...target, ref: kept.receiptRef },
  });
  expect(JSON.stringify(revoked)).toContain("SESSION_REVOKED");
  expect(revoked.receipt).toBeUndefined();
  expect(await client.recentTransactions()).toHaveLength(0);
  expect(edits).toHaveLength(2);
}, 30_000);

it("counts structure commits, reports an unshown focus, and returns a removed Cell's evidence inline", async () => {
  const { tool } = await connected();
  const created = await tool("apply_actions", {
    mode: "each",
    actions: [
      { kind: "create-cell", id: "child", name: "Child" },
      { kind: "create-cell", id: "sibling", name: "Sibling" },
    ],
  });
  expect(created).toMatchObject({
    outcome: "committed",
    committedTransactions: 2,
    undoSteps: 1,
    actionSummary: { accepted: [0, 1] },
  });
  const focused = await tool("apply_actions", {
    actions: [
      { kind: "create-cell", id: "third", name: "Third" },
      { kind: "focus", intent: { kind: "fit-document" } },
    ],
  });
  expect(focused).toMatchObject({
    applied: true,
    outcome: "partial",
    committedTransactions: 1,
    actionSummary: { accepted: [0], rejected: [1] },
  });
  const evidence = await tool("inspect", {
    target: {
      kind: "receipt",
      ref: focused.receiptRef,
      diagnosticGroups: ["diagnostics"],
    },
  });
  expect(evidence.receipt.contextDiagnostics).toContainEqual(
    expect.objectContaining({ code: "VIEW_STEP_SKIPPED" }),
  );
  const removed = await tool("apply_actions", {
    documentId: "child",
    actions: [{ kind: "delete-cell", id: "child" }],
  });
  expect(removed).toMatchObject({
    applied: true,
    retention: { scope: "inline", reason: expect.stringMatching(/document/i) },
    actions: [{ kind: "delete-cell", id: "child" }],
  });
  expect(removed.receiptRef).toBeUndefined();
}, 30_000);

it("stops dependent CLI edits on a partial focus failure without per-item results", async () => {
  const { session, controller } = await connected();
  const focus = { kind: "focus", intent: { kind: "fit-document" } };
  async function* lines() {
    yield JSON.stringify({
      tool: "apply_actions",
      args: { actions: [parts[0], focus] },
    });
    yield JSON.stringify({
      tool: "apply_actions",
      args: { actions: [parts[1]] },
    });
  }
  const output: string[] = [];
  const failed = await runHttpBatch({ toolSession: session }, lines(), (line) =>
    output.push(line),
  );
  expect(failed).toBe(2);
  expect(JSON.parse(output[0]!)).toMatchObject({ isError: true });
  expect(JSON.parse(JSON.parse(output[0]!).content[0].text)).toMatchObject({
    outcome: "partial",
    applied: true,
  });
  expect(output[1]).toContain("BATCH_STEP_SKIPPED");
  expect(controller.document.instances).toHaveLength(1);
});

it("delivers every cleared finding inline in one-command CLI mode", async () => {
  const { tool, session } = await connected();
  const original = await tool("circuit_place", {
    actions: parts,
    detail: "full",
  });
  const answer = (await runHttpCommand(
    { toolSession: session },
    "circuit_wire",
    JSON.stringify({ actions: wires }),
  )) as { content: { text: string }[] };
  const report = JSON.parse(answer.content[0]!.text);
  expect(report.retention.scope).toBe("inline");
  expect(report.diagnosticDelta.removed).toHaveLength(64);
  expect(report.diagnosticDelta.removed.at(-1)).toEqual(
    original.diagnostics.at(-1),
  );
  expect(report.receiptRef).toBeUndefined();
  const compact = (await runHttpCommand(
    { toolSession: session },
    "apply_actions",
    JSON.stringify({ actions: [{ kind: "undo" }], detail: "compact" }),
  )) as { content: { text: string }[] };
  const projected = JSON.parse(compact.content[0]!.text);
  expect(projected.diagnosticSummary).toBeDefined();
  expect(projected.fullReceipt.retention.scope).toBe("inline");
  const activity = await tool("inspect", { target: { kind: "activity" } });
  const undone = activity.transactions.find(
    (item: { requestId: string }) => item.requestId === projected.requestId,
  );
  expect(projected.fullReceipt.diagnosticDelta.added).toEqual(
    undone.diagnosticDelta.added,
  );
  expect(projected.fullReceipt.diagnosticDelta.added).toHaveLength(64);
  expect(projected.fullReceipt.diagnosticDelta.added[0].revision).toBe(
    projected.revision,
  );
  expect(projected.revision).toBeGreaterThan(original.revision);
}, 30_000);

it("shows material deviations by default and serves the same evidence without browsing resources", async () => {
  const { call, tool } = await connected();
  const written = await tool("apply_actions", {
    actions: [...parts, ...wires],
  });
  expect(written).toMatchObject({
    outcome: "committed",
    projectId: "project-1",
    documentId: "main",
    changedObjectCount: 64,
    undoSteps: 1,
    committedTransactions: 2,
    autoNamedNets: 16,
    routing: { detours: 8, wireOrdinals: [9, 10, 11, 12, 13, 14, 15, 16] },
    checks: { simulation: "not_run", reference: "not_run" },
    coverage: { complete: false, omitted: "summary" },
    read: {
      tool: "inspect",
      target: { kind: "receipt", ref: written.receiptRef },
    },
  });
  expect(written).not.toHaveProperty("resolvedRoutes");

  const target = { ...written.read.target, wireOrdinals: [9] };
  const text = await tool("inspect", { target });
  const both = await call("inspect", { target, structured: true });
  expect(both.structuredContent).toEqual(text);
  expect(both.content[0]!.text).not.toContain("R1.2");
  expect(text.receipt.diagnostics[0].message).toMatch(/R1\.2.*no Net/);
  const all = await tool("inspect", { target: written.read.target });
  expect(all.receipt.resolvedRoutes).toHaveLength(16);
  expect(JSON.stringify(written).length).toBeLessThan(
    JSON.stringify(all.receipt).length,
  );
  const again = await connected();
  const reply = await again.call("apply_actions", {
    actions: [...parts, ...wires],
    structured: true,
  });
  expect(reply.structuredContent).toMatchObject({
    routing: written.routing,
    checks: written.checks,
    outcome: "committed",
  });
  const explicit = await again.tool("apply_actions", {
    actions: [{ kind: "undo" }],
    detail: "compact",
  });
  expect(explicit.ok).toBe(true);
  expect(explicit.changedObjectCount).toBeGreaterThan(50);
  expect(explicit.changedObjectIds).toHaveLength(50);
}, 30_000);

it("keeps full removal evidence through the shared client's compact call and exact delivery retry", async () => {
  const { client, http, edits, controller } = await connected();
  const initial = await client.applyActions(parts);
  const real = http.circuitHandler;
  let delivered: Awaited<ReturnType<typeof real>> | undefined;
  let first: string | undefined;
  http.circuitHandler = async (call) => {
    if (call.request.operation !== "transact") return real(call);
    if (delivered) {
      expect(call.payload).toBe(first);
      return delivered;
    }
    first = call.payload;
    delivered = await real(call);
    throw new AgentSessionError(
      "NETWORK_FAILURE",
      "response not delivered",
      "network",
    );
  };
  const compact = await client.applyActions(wires, {
    diagnosticDeltaDetail: "compact",
  });
  expect(compact.diagnosticDelta?.removedIds).toHaveLength(64);
  expect(compact.diagnosticDelta?.removed).toHaveLength(0);
  const records = (await client.recentTransactions()).filter(
    (entry) => entry.requestId === compact.requestId,
  );
  expect(records).toHaveLength(1);
  expect(records[0]!.diagnosticDelta?.removed).toEqual(initial.diagnostics);
  expect(
    records[0]!.diagnostics?.filter((note) => note.code === "WIRE_DETOURED"),
  ).toHaveLength(8);
  expect(controller.document.routes).toHaveLength(16);
  expect(edits).toHaveLength(2);
}, 30_000);

it("uses request indexes when consecutive sub-batches number wires locally", async () => {
  const { tool } = await connected();
  const result = await tool("apply_actions", {
    actions: [...parts.slice(0, 2), wires[0], parts[2], wires[8]],
    detail: "full",
  });
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      code: "WIRE_DETOURED",
      message: expect.stringMatching(/^Wire 2:.*R1\.2/),
      parameters: expect.objectContaining({
        actionIndex: 4,
        wireIndex: 1,
        eventIndex: expect.any(Number),
      }),
    }),
  );
  const again = await tool("inspect", {
    target: { kind: "receipt", ref: result.receiptRef, actionIndices: [4] },
  });
  expect(again.receipt.actions).toEqual([wires[8]]);
  expect(again.receipt.diagnostics[0].parameters.actionIndex).toBe(4);
}, 30_000);
