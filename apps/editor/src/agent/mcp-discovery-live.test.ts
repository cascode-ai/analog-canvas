import { AgentSessionError } from "@icm/agent-client";
import { newComponentDefinition } from "../features/user-components/component-definition-edit";
import { readResourceContent } from "../../../mcp-server/src/resources";
import { expect, it } from "vitest";
import { executeOperation } from "../../../mcp-server/src/operations";
import {
  liveAgentEditor,
  emptyAgentProject,
  personEdits,
} from "./live-agent-editor.test-support";

it("searches the selected Cell first and reads only the authorized prefix needed for the same ordered hits", async () => {
  const project = emptyAgentProject();
  for (const id of ["second", "last"]) {
    const cell = emptyAgentProject().documents[0]!;
    cell.id = id;
    cell.name = id;
    cell.netlist!.name = id;
    project.documents.push(cell);
  }
  const { client, http, controller } = liveAgentEditor({ project });
  const call = async (name: string, args: unknown) =>
    (await executeOperation(name, args, { client })) as any;
  await client.connect("session-1.code");
  for (const [id, reference] of [
    ["main", "R1"],
    ["second", "R2"],
    ["last", "R1"],
  ] as const) {
    expect(
      await call("circuit_place", {
        documentId: id,
        actions: [
          {
            kind: "place-component",
            id: "r-" + id,
            reference,
            symbol: "resistor",
            position: { x: 120, y: 100 },
            parameters: { value: "1k" },
          },
        ],
      }),
    ).toMatchObject({ ok: true });
  }
  const search = (query: string, limit: number, refresh = true) =>
    call("search", {
      scope: "project",
      documentId: "second",
      kinds: ["instance"],
      query,
      limit,
      refresh,
    });
  const reads = () =>
    http.circuitCalls.flatMap(({ request }) =>
      request.operation === "snapshot" ? [request.documentId] : [],
    );
  // The relay identified the responding workspace without binding the
  // session to it. Discovery must preserve this observation.
  http.observedWorkspace = "observed-tab";
  expect(client.workspaceId).toBeNull();
  expect(await call("get_context", {})).toMatchObject({
    workspaceId: "observed-tab",
  });
  const all = await search("R", 100);
  expect(all.workspaceId).toBe("observed-tab");
  expect(all.hits.map((h: { documentId: string }) => h.documentId)).toEqual([
    "second",
    "main",
    "last",
  ]);
  for (const [query, limit, expected] of [
    ["R", 1, ["second"]],
    ["R1", 1, ["second", "main"]],
    ["R1", 2, ["second", "main", "last"]],
    ["R", 2, ["second", "main"]],
    ["absent", 1, ["second", "main", "last"]],
  ] as const) {
    const start = reads().length;
    const result = await search(query, limit);
    expect(result.hits).toEqual(
      all.hits
        .filter((h: { name: string }) => h.name.includes(query))
        .slice(0, limit),
    );
    expect(reads().slice(start)).toEqual(expected);
    expect(result.coverage).toMatchObject({
      documents: 3,
      limitReached: result.hits.length === limit,
    });
    expect(
      result.coverage.checked.map(
        (doc: { documentId: string }) => doc.documentId,
      ),
    ).toEqual(expected);
  }
  const baseline = reads().length;
  expect((await search("R", 100, false)).hits).toEqual(all.hits);
  expect(reads()).toHaveLength(baseline);
  personEdits(controller, [
    {
      kind: "set_instance_reference",
      instanceId: "r-main",
      reference: "R3",
    },
  ]);
  const refreshed = await search("R", 100);
  expect(refreshed.coverage.checked[1]).toMatchObject({
    documentId: "main",
    revision: controller.document.revision,
    cached: false,
  });
  expect(refreshed.coverage.complete).toBe(true);
  expect(refreshed.hits[1]).toMatchObject({ id: "r-main", name: "R3" });
  const afterEdit = reads().length;
  expect((await search("R1", 1)).hits).toEqual([all.hits[2]]);
  expect(reads().slice(afterEdit)).toEqual(["second", "main", "last"]);

  // A denial during refresh must not expose a cached or partial answer
  // or cause a probe of any later Cell.
  const send = http.circuitHandler;
  http.circuitHandler = (call) => {
    if (
      call.request.operation === "snapshot" &&
      call.request.documentId === "main"
    )
      throw new AgentSessionError(
        "TOKEN_SCOPE_INSUFFICIENT",
        "Cell read refused",
        "request-rejected",
        403,
      );
    return send(call);
  };
  const beforeDenial = reads().length;
  const denied = await search("R", 3);
  expect(denied).toMatchObject({
    ok: false,
    error: { code: "TOKEN_SCOPE_INSUFFICIENT" },
  });
  expect(denied).not.toHaveProperty("hits");
  expect(reads().slice(beforeDenial)).toEqual(["second", "main"]);

  http.circuitHandler = async (call) => {
    const response = await send(call);
    if (
      call.request.operation === "snapshot" &&
      call.request.documentId === "main"
    )
      http.observedWorkspace = "another-tab";
    return response;
  };
  const beforeSwitch = reads().length;
  const stale = await search("R", 3);
  expect(stale).toMatchObject({
    ok: false,
    error: { code: "STALE_REVISION", recovery: "refresh" },
  });
  expect(stale).not.toHaveProperty("hits");
  expect(reads().slice(beforeSwitch)).toEqual(["second", "main"]);
}, 30000);

it.each(["tools", "resources"])(
  "keeps a private component lookup read-only with %s",
  async (host) => {
    const requests: string[] = [];
    const component = {
      id: "private-filter",
      revision: 1,
      status: "private",
      author: "Owner",
      authorId: "owner",
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
      definition: newComponentDefinition(),
    };
    const { client, controller } = liveAgentEditor({
      scopes: ["circuit.snapshot"],
      projectHost: {
        fetch: async (url, init) => {
          requests.push((init?.method ?? "GET") + " " + String(url));
          return Response.json({ entries: [component], nextCursor: null });
        },
      },
    });
    const session = { client };
    await client.connect("session-1.code");
    const lookup =
      host === "tools"
        ? await executeOperation(
            "describe_tool",
            { tool: "user_components", operations: ["list"] },
            session,
          )
        : JSON.parse(
            readResourceContent(
              "analog-canvas://contract/tools/user_components?operations=list",
            ).text,
          );
    expect(JSON.stringify(lookup)).toContain('"query"');
    const result = await executeOperation(
      "user_components",
      { request: { action: "list", query: "filter" } },
      session,
    );
    expect(result).toMatchObject({
      ok: true,
      result: {
        action: "list",
        entries: [{ id: "private-filter", status: "private" }],
      },
    });
    expect(requests).toEqual(["GET /api/components?q=filter&limit=20"]);
    expect(controller.document.revision).toBe(0);
  },
);

it("reconciles one lost reply from the actual effect, then separates a human move from that edit", async () => {
  const { client, http, controller } = liveAgentEditor();
  await client.connect("session-1.code");
  const send = http.circuitHandler;
  let dropped = false;
  http.circuitHandler = async (call) => {
    const response = await send(call);
    if (!dropped && call.request.operation === "transact") {
      dropped = true;
      throw new AgentSessionError(
        "EDITOR_DISCONNECTED",
        "Reply lost after dispatch",
        "editor-offline",
        503,
      );
    }
    return response;
  };
  const tool = async (name: string, args: unknown) =>
    (await executeOperation(name, args, { client })) as any;
  const reply = await tool("circuit_place", {
    actions: [
      {
        kind: "place-component",
        symbol: "resistor",
        id: "p2",
        parameters: { value: "1k" },
        position: { x: 120, y: 200 },
      },
    ],
  });
  expect(dropped).toBe(true);
  expect(reply.ok).toBe(false);
  const read = () =>
    tool("inspect", { target: { kind: "pins", instanceIds: ["p2"] } });
  expect(await read()).toMatchObject({
    revision: 1,
    instances: [{ id: "p2", placement: { position: { x: 120, y: 200 } } }],
  });
  personEdits(controller, [
    { kind: "move_instance", instanceId: "p2", position: { x: 260, y: 200 } },
  ]);
  expect(await read()).toMatchObject({
    revision: 2,
    instances: [{ id: "p2", placement: { position: { x: 260, y: 200 } } }],
  });
  expect(
    new Set(
      http.circuitCalls
        .filter((c) => c.request.operation === "transact")
        .map((c) => c.request.requestId),
    ).size,
  ).toBe(1);
  expect(controller.document.instances).toHaveLength(1);
}, 30000);
