import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  AGENT_MCP_VERSION,
  agentMcpBootstrapManifest,
} from "@icm/agent-adapter";
import { AgentSessionClient, AgentSessionError } from "@icm/agent-client";
import { FakeAgentHttp } from "../../../packages/agent-client/src/test-support/fake-relay.js";
import { callTool, listToolDefinitions, toolGroups } from "./tools.js";
import type { ToolSessionState } from "./tools.js";
import { readResourceContent } from "./resources.js";
import { assembleServer, resolveConfig } from "./server.js";
import { TOOL_LISTING_BUDGET } from "./tool-contracts.js";

const MAX_TOOL_DESCRIPTION_LENGTH = 900;

async function toolSession(
  http: FakeAgentHttp = new FakeAgentHttp(),
): Promise<{ session: ToolSessionState; http: FakeAgentHttp }> {
  const client = new AgentSessionClient({
    http,
  });
  const session: ToolSessionState = { client };
  return { session, http };
}

function parseText(result: {
  content: { type: string; text?: string }[];
}): unknown {
  expect(result.content[0]?.type).toBe("text");
  return JSON.parse(result.content[0]!.text!);
}

// The first tool listing builds every tool's contract: about a second
// alone, and past the 5 s a test gets beside the full suite on a CI runner.
// Each worker builds them once, here, outside any one test's time.
beforeAll(() => void listToolDefinitions(), 30_000);

// What the tools do with the editor is tested against the real editor, in
// apps/editor/src/agent/mcp-*-live.test.ts. These never reach an editor.
describe("mcp tool surface", () => {
  it.each([
    { action: "list" },
    { action: "read", galleryEntryId: "entry" },
    { action: "read-many", galleryEntryIds: ["entry"] },
  ])(
    "negotiates rights with older Gallery readers for $action",
    async (args) => {
      const { session } = await toolSession();
      const resource = vi
        .spyOn(session.client, "projectResource")
        .mockRejectedValueOnce(
          new AgentSessionError(
            "INVALID_REQUEST",
            "Old reader",
            "request-rejected",
            400,
          ),
        )
        .mockRejectedValue(
          new AgentSessionError(
            "PERMISSION_DENIED",
            "Denied",
            "request-rejected",
            403,
          ),
        );
      await callTool("gallery_circuits", args, session);
      expect(resource).toHaveBeenCalledTimes(2);
      expect(resource.mock.calls[0]![0]).toHaveProperty("includeRights", true);
      if (args.action === "list") {
        expect(resource.mock.calls[1]![0]).toHaveProperty(
          "includeRights",
          true,
        );
        expect(resource.mock.calls[1]![0]).not.toHaveProperty(
          "includeDiscovery",
        );
      } else
        expect(resource.mock.calls[1]![0]).not.toHaveProperty("includeRights");
      expect(resource.mock.calls[1]![0].requestId).not.toEqual(
        resource.mock.calls[0]![0].requestId,
      );
    },
  );
  it("still lists on readers predating both discovery and rights", async () => {
    const { session } = await toolSession();
    const invalid = new AgentSessionError(
      "INVALID_REQUEST",
      "Old reader",
      "request-rejected",
      400,
    );
    const resource = vi
      .spyOn(session.client, "projectResource")
      .mockRejectedValue(invalid);
    await callTool("gallery_circuits", { action: "list" }, session);
    expect(resource).toHaveBeenCalledTimes(3);
    expect(resource.mock.calls[2]![0]).not.toHaveProperty("includeRights");
  });
  it("classifies invalid arguments without dispatching or echoing submitted values", async () => {
    const { session, http } = await toolSession();
    const result = await callTool(
      "simulation",
      {
        request: { operation: "capabilities" },
        waitMs: "private-invalid-value",
      },
      session,
    );
    expect(result.isError).toBe(true);
    expect(parseText(result)).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_TOOL_INPUT",
        recovery: "fix-input",
        issues: [{ path: ["waitMs"], code: "invalid_type" }],
      },
    });
    expect(JSON.stringify(result)).not.toContain("private-invalid-value");
    expect(http.circuitCalls).toHaveLength(0);
  });
  it.each([500, 429, 408, 400])(
    "classifies HTTP %s without changing the retry identity",
    async (httpStatus) => {
      const { session } = await toolSession();
      vi.spyOn(session.client, "simulationResource").mockRejectedValue(
        new AgentSessionError(
          "HTTP_ERROR",
          `HTTP ${httpStatus}`,
          "request-rejected",
          httpStatus,
        ),
      );
      const result = await callTool(
        "simulation",
        {
          requestId: "same-start",
          request: {
            operation: "start",
            preparedId: "prepared",
            digest: "a".repeat(64),
          },
        },
        session,
      );
      expect(parseText(result)).toMatchObject({
        ok: false,
        requestId: "same-start",
        error: {
          httpStatus,
          stage: "start",
          recovery: httpStatus === 400 ? "fix-input" : "retry-same-request",
        },
      });
      expect(session.client.simulationResource).toHaveBeenCalledTimes(1);
    },
  );
  it("reports the actual runtime origin without remote pairing for local readiness", async () => {
    const { session, http } = await toolSession();
    const result = parseText(
      await callTool("connection_status", { refresh: false }, session),
    );
    expect(result).toMatchObject({ runtime: { apiBaseUrl: http.baseUrl } });
  });
  it("names the bound origin, and says so when ANALOG_CANVAS_API_URL was unset", async () => {
    const defaulted = resolveConfig({});
    expect(defaulted).toMatchObject({
      apiBaseUrl: "https://analog-canvas.tokenzhang.com",
      apiBaseUrlDefaulted: true,
    });
    expect(
      resolveConfig({ ANALOG_CANVAS_API_URL: "http://localhost:18082" }),
    ).not.toHaveProperty("apiBaseUrlDefaulted");
    const http = new FakeAgentHttp({
      baseUrl: "https://analog-canvas.tokenzhang.com",
    });
    const session: ToolSessionState = {
      client: new AgentSessionClient({ http }),
      apiBaseUrlDefaulted: true,
    };
    const { runtime } = parseText(
      await callTool("connection_status", { refresh: false }, session),
    ) as { runtime: Record<string, unknown> };
    expect(runtime).toMatchObject({
      apiBaseUrl: "https://analog-canvas.tokenzhang.com",
      apiOrigin: "https://analog-canvas.tokenzhang.com",
      apiOriginSource: "default",
      note: expect.stringContaining("ANALOG_CANVAS_API_URL is unset"),
    });
    const { serverInfo } = assembleServer(defaulted, session);
    expect(serverInfo.instructions).toContain(
      "This server is bound to https://analog-canvas.tokenzhang.com",
    );
    expect(serverInfo.instructions).toContain("ANALOG_CANVAS_API_URL is unset");
    const local = assembleServer(undefined, {
      client: new AgentSessionClient({
        http: new FakeAgentHttp({ baseUrl: "http://localhost:18082/" }),
      }),
    });
    expect(local.serverInfo.instructions).toContain(
      "This server is bound to http://localhost:18082 ",
    );
    expect(local.serverInfo.instructions).not.toContain("unset");
  });
  it("reports an outdated adapter from the origin's manifest, read once per session (#1844)", async () => {
    const [major] = AGENT_MCP_VERSION.split(".").map(Number);
    const latestVersion = `${major! + 1}.0.0`;
    const served = {
      ...agentMcpBootstrapManifest("https://relay.test"),
      version: latestVersion,
    };
    const { session, http } = await toolSession(
      new FakeAgentHttp({ manifest: () => served }),
    );
    const status = async (refresh: boolean) =>
      parseText(await callTool("connection_status", { refresh }, session)) as {
        runtime: Record<string, unknown>;
      };
    // Local only: nothing read yet, so nothing to report.
    expect((await status(false)).runtime).not.toHaveProperty("latestVersion");
    expect(http.manifestReads).toBe(0);
    const outdated = {
      version: AGENT_MCP_VERSION,
      latestVersion,
      status: "outdated",
      upgrade: {
        manifestUrl: "https://relay.test/api/agent/mcp-manifest.json",
        hosts: {
          codex: served.hosts.codex.command,
          claudeCode: served.hosts.claudeCode.command,
        },
      },
    };
    expect((await status(true)).runtime).toMatchObject(outdated);
    expect((await status(false)).runtime).toMatchObject(outdated);
    expect((await status(true)).runtime).toMatchObject(outdated);
    expect(http.manifestReads).toBe(1);
  });
  it("reports no release when the manifest is current or unreachable (#1844)", async () => {
    const current = await toolSession();
    expect(
      parseText(
        await callTool("connection_status", { refresh: true }, current.session),
      ),
    ).toMatchObject({
      runtime: { latestVersion: AGENT_MCP_VERSION, status: "current" },
    });
    let reachable = false;
    const unreachable = await toolSession(
      new FakeAgentHttp({
        manifest: () => {
          if (!reachable) throw new Error("fetch failed");
          return agentMcpBootstrapManifest("https://relay.test");
        },
      }),
    );
    const result = await callTool(
      "connection_status",
      { refresh: true },
      unreachable.session,
    );
    expect(result).not.toHaveProperty("isError");
    const { runtime } = parseText(result) as {
      runtime: Record<string, unknown>;
    };
    expect(runtime).toEqual({
      version: AGENT_MCP_VERSION,
      apiBaseUrl: "https://relay.test",
      apiOrigin: "https://relay.test",
      apiOriginSource: "configured",
    });
    // A failed read is not kept: the next network read tries again.
    reachable = true;
    expect(
      parseText(
        await callTool(
          "connection_status",
          { refresh: true },
          unreachable.session,
        ),
      ),
    ).toMatchObject({ runtime: { latestVersion: AGENT_MCP_VERSION } });
    expect(unreachable.http.manifestReads).toBe(2);
  });
  // Every Agent context pays for every description on every turn, so a long
  // workflow or policy text belongs in a reference the description links to.
  it("gives every tool a description within the length cap and a JSON-schema input", () => {
    const tools = listToolDefinitions();
    for (const tool of tools) {
      expect(tool.description.length, tool.name).toBeGreaterThan(10);
      expect(tool.description.length, tool.name).toBeLessThanOrEqual(
        MAX_TOOL_DESCRIPTION_LENGTH,
      );
      expect(tool.inputSchema.type).toBe("object");
    }
    // The full edit union must not be inlined into default tool descriptions.
    const serialized = JSON.stringify(tools);
    expect(serialized).not.toContain("align_instances");
    expect(serialized).not.toContain("add_power_rail");
  });
  // A host that loads every tool pays for the whole listing on every request;
  // it was 335.7 kB at 0.17.138 with no test noticing (#2697). An exact
  // contract the listing leaves out stays in describe_tool.
  it("keeps the tools/list payload and each tool within the context budget", () => {
    const tools = listToolDefinitions();
    expect(Buffer.byteLength(JSON.stringify({ tools }))).toBeLessThanOrEqual(
      160_000,
    );
    for (const tool of tools)
      expect(
        Buffer.byteLength(JSON.stringify(tool)),
        tool.name,
      ).toBeLessThanOrEqual(TOOL_LISTING_BUDGET);
  });
  // connect's access.tools is what an Agent takes as this server's surface.
  it("groups every listed tool, and only listed tools, for connect", () => {
    expect(Object.values(toolGroups()).flat().sort()).toEqual(
      listToolDefinitions()
        .map((tool) => tool.name)
        .sort(),
    );
  });
  it("links the Gallery and User Components descriptions to the guidance moved out of them", () => {
    const tools = listToolDefinitions();
    const reference = readResourceContent(
      "analog-canvas://reference/mcp-tools",
    ).text;
    for (const name of ["gallery_circuits", "user_components"])
      expect(tools.find((t) => t.name === name)!.description).toContain(
        "analog-canvas://reference/mcp-tools",
      );
    expect(reference).toContain('scope:"ai-seats"');
    expect(reference).toContain("takeOver:true");
    expect(reference).toContain("idempotencyKey");
    expect(reference).toContain("publicationVersion:1");
  });

  it("caches listToolDefinitions so repeated calls return the cached catalog", () => {
    const first = listToolDefinitions();
    const second = listToolDefinitions();
    expect(second).toBe(first);
  });
});
