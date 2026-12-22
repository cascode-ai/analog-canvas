import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  generateKeyPairSync,
  sign,
  type KeyPairKeyObjectResult,
} from "node:crypto";
import { createRequire } from "node:module";
import {
  BROWSER_LAUNCH_PATH,
  BROWSER_LAUNCH_PENDING_PROJECT,
  BROWSER_LAUNCH_RENEWAL_PATH,
  DEVICE_TOKEN_CHALLENGE_PATH,
  DEVICE_TOKEN_PATH,
  DEVICE_TRUST_PATH,
  browserLaunchProofText,
  deviceTokenProofText,
} from "@icm/agent-adapter/browser-launch";
import mcpDistribution from "../config/agent-mcp-distribution.json";
import {
  REQUEST_LEDGER_KEY_PREFIX,
  SESSION_STATE_KEY,
  fileOperationScopes,
  projectOperationScopes,
  requestLedgerKey,
  simulationOperationScopes,
} from "./agent-session-runtime";

import {
  encodeTransactionReceipt,
  TRANSACTION_RECEIPT_ENCODING,
  AgentTransactSuccessResponseSchema,
  AGENT_SSE_KEEPALIVE_INTERVAL_MS,
  AGENT_MCP_BOOTSTRAP_FORMAT,
  AgentFileResourceRequestSchema,
  AgentProjectResourceRequestSchema,
  AgentSessionMachine,
  AgentSessionScopeSchema,
  AgentSimulationResourceRequestSchema,
  agentMcpServerName,
  agentSiteTag,
  type AgentMcpBootstrapManifest,
  type AgentSessionScope,
  type PersistedAgentSessionState,
} from "@icm/agent-adapter";
import {
  emptyAgentProject,
  liveAgentEditor,
} from "../apps/editor/src/agent/live-agent-editor.test-support";
import {
  HostedSimulationService,
  dividerFolder,
} from "../apps/editor/src/agent/live-simulation.test-support";
import {
  agentOperatingKit,
  type AgentOperatingKit,
} from "@icm/agent-adapter/kit";

import {
  AgentSessionDO,
  relayHeaders,
  routeAgentSessionRequest,
  type AgentSessionNamespaceLike,
  type AgentSessionRouterEnv,
} from "./agent-session";
import { MemoryStorage } from "./agent-session.test-support";
import { AUTH_SESSION_COOKIE } from "./auth-do";
import { ApiTokenExpired, ownerTokenUserOf } from "./auth";
import { AgentDeviceTrustDirectory } from "./agent-device-trust";
import { purgeTrustedDevices } from "./agent-device-directory";
import {
  adminOf,
  environment,
  makerOf,
  signIn,
  sqliteState,
} from "./gallery.test-support";
import { serializeProject } from "@icm/project-protocol";
import { createHeartbeat } from "../apps/editor/src/agent/transport-liveness";
import { routeAnalyticsRequest } from "../apps/editor/analytics/routes";
import {
  ANALYTICS_OPT_OUT_COOKIE,
  AnalyticsDO,
  type AgentTrafficTally,
  type AnalyticsSummary,
} from "../apps/editor/analytics/worker";
import {
  agentEditReport,
  type AgentAnsweredRequest,
} from "../apps/editor/src/agent/agent-edit-report";

/**
 * The relay and manifest share this object. Restore the original minimum
 * even when the site already declares one.
 */
function setMinimumAdapter(minimumVersion: string | undefined) {
  const declaration = mcpDistribution as { minimumVersion?: string };
  const original = declaration.minimumVersion;
  if (minimumVersion === undefined) delete declaration.minimumVersion;
  else declaration.minimumVersion = minimumVersion;
  return () => {
    if (original === undefined) delete declaration.minimumVersion;
    else declaration.minimumVersion = original;
  };
}

async function withMinimumAdapter<T>(
  minimumVersion: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const restore = setMinimumAdapter(minimumVersion);
  try {
    return await run();
  } finally {
    restore();
  }
}

it("requires import and all existing edit scopes for staged Cell body writes", () => {
  expect(
    fileOperationScopes({
      apiVersion: "3.0",
      requestId: "body",
      operation: "import-cell",
      candidateId: "c",
      sourceDocumentId: "s",
      targetDocumentId: "t",
      mode: "append",
      expectedStructureRevision: 0,
      expectedRevision: 0,
    }),
  ).toEqual([
    "project.import",
    "circuit.edit.geometry",
    "circuit.edit.connectivity",
    "circuit.edit.presentation",
  ]);
});

it("requires no spending grant for static authoring help without relaxing run access", () => {
  const scopes = (op: object) =>
    simulationOperationScopes(
      AgentSimulationResourceRequestSchema.parse({
        apiVersion: "3.0",
        requestId: "scope",
        ...op,
      }),
    );
  expect(scopes({ operation: "authoring-help", name: "embed" })).toEqual([]);
  expect(scopes({ operation: "capabilities" })).toEqual([]);
  expect(
    scopes({ operation: "start", preparedId: "p", digest: "a".repeat(64) }),
  ).toEqual(["simulation.run"]);
  expect(scopes({ operation: "read", runId: "r" })).toEqual(["simulation.run"]);
  expect(scopes({ operation: "catalog", runId: "r" })).toEqual([
    "simulation.run",
  ]);
  expect(scopes({ operation: "record", runId: "r" })).toEqual([
    "simulation.run",
  ]);
  expect(
    scopes({ operation: "record", runId: "r", format: "run.json" }),
  ).toEqual(["simulation.run"]);
  expect(scopes({ operation: "history-usage" })).toEqual(["simulation.run"]);
  expect(scopes({ operation: "history-delete", runId: "r" })).toEqual([
    "simulation.run",
  ]);
});

it("authorizes Project-owned Testbench files by Project grants, without simulation.run", () => {
  const scopes = (input: unknown) =>
    fileOperationScopes(
      AgentFileResourceRequestSchema.parse({
        apiVersion: "3.0",
        requestId: "files",
        operation: "simulation-input",
        input,
      }),
    );
  expect(
    scopes({
      action: "list",
      owner: { kind: "project-folder", folderId: "s" },
    }),
  ).toEqual(["project.download"]);
  expect(
    scopes({
      action: "read",
      owner: { kind: "project-folder", folderId: "s" },
      path: "testbench.spice",
    }),
  ).toEqual(["project.download"]);
  expect(scopes({ action: "list" })).toEqual(["simulation.run"]);
  expect(
    scopes({
      action: "update",
      owner: { kind: "session-workspace", workspaceId: "w" },
      expectedRevision: 0,
    }),
  ).toEqual(["simulation.run"]);
  expect(
    scopes({
      action: "update",
      owner: { kind: "project-folder", folderId: "s" },
      expectedRevision: 0,
    }),
  ).toEqual(["project.import"]);
  expect(scopes({ action: "artifact", artifactId: "a" })).toEqual([
    "simulation.run",
  ]);
});

it("opens a staged import under the Project import scope", () => {
  expect(
    fileOperationScopes(
      AgentFileResourceRequestSchema.parse({
        apiVersion: "3.0",
        requestId: "open-candidate",
        operation: "open",
        candidateId: "candidate-1",
      }),
    ),
  ).toEqual(["project.import"]);
});

it("authorizes Gallery, Project Code and Netlist operations by their real effects", () => {
  const scopes = (operation: Record<string, unknown>) =>
    projectOperationScopes(
      AgentProjectResourceRequestSchema.parse({
        apiVersion: "3.0",
        requestId: "projects",
        ...operation,
      }),
    );
  expect(scopes({ operation: "list-gallery" })).toEqual(["circuit.snapshot"]);
  const target = {
    projectId: "project",
    projectSessionId: "session",
    draftId: "draft",
    sessionId: "open-epoch",
  };
  expect(
    scopes({ operation: "components", request: { action: "authoring-read" } }),
  ).toEqual(["circuit.snapshot"]);
  expect(
    scopes({
      operation: "components",
      request: {
        action: "authoring-apply",
        target,
        expectedCandidateRevision: 0,
        dryRun: true,
      },
    }),
  ).toEqual(["circuit.snapshot"]);
  for (const action of ["authoring-save", "authoring-apply"])
    expect(
      scopes({
        operation: "components",
        request: { action, target, expectedCandidateRevision: 0 },
      }),
    ).toEqual([
      "project.import",
      "circuit.edit.geometry",
      "circuit.edit.connectivity",
      "circuit.edit.presentation",
    ]);
  expect(
    scopes({
      operation: "components",
      request: { action: "read", componentId: "native-model" },
    }),
  ).toEqual(["circuit.snapshot"]);
  expect(
    scopes({
      operation: "components",
      request: {
        action: "publish",
        componentId: "native-model",
        idempotencyKey: "publish",
        projectId: "project",
        expectedStructureRevision: 0,
        selection: { kind: "component", symbolId: "symbol" },
      },
    }),
  ).toEqual(["components.publish"]);
  expect(
    scopes({
      operation: "components",
      request: {
        action: "inspect",
        projectId: "project",
        expectedStructureRevision: 0,
        selection: { kind: "component", symbolId: "symbol" },
      },
    }),
  ).toEqual(["circuit.snapshot"]);
  expect(
    scopes({
      operation: "components",
      request: {
        action: "insert",
        componentId: "native-model",
        expectedLibraryRevision: 1,
        projectId: "project",
        targetDocumentId: "main",
        expectedStructureRevision: 0,
        expectedRevision: 0,
        position: { x: 0, y: 0 },
      },
    }),
  ).toEqual([
    "project.import",
    "circuit.edit.geometry",
    "circuit.edit.connectivity",
    "circuit.edit.presentation",
  ]);
  expect(
    scopes({
      operation: "insert-gallery-entry",
      galleryEntryId: "g1",
      targetDocumentId: "main",
      expectedRevision: 0,
      expectedStructureRevision: 0,
      position: { x: 0, y: 0 },
    }),
  ).toEqual([
    "project.import",
    "circuit.edit.geometry",
    "circuit.edit.connectivity",
    "circuit.edit.presentation",
  ]);
  expect(
    scopes({ operation: "read-gallery-entries", galleryEntryIds: ["g1"] }),
  ).toEqual(["circuit.snapshot"]);
  // Publishing is its own grant: drawing a circuit is not publishing it.
  expect(scopes({ operation: "publish-gallery-entry", name: "Amp" })).toEqual([
    "gallery.publish",
  ]);
  expect(
    scopes({ operation: "update-gallery-entry", galleryEntryId: "g1" }),
  ).toEqual(["gallery.publish"]);
  expect(scopes({ operation: "read-project-code" })).toEqual([
    "project.download",
  ]);
  expect(
    scopes({
      operation: "replace-project-code",
      projectCode: "{}",
      expectedStructureRevision: 0,
    }),
  ).toEqual([
    "circuit.edit.geometry",
    "circuit.edit.connectivity",
    "circuit.edit.presentation",
  ]);
  expect(
    scopes({
      operation: "replace-netlist",
      netlist: ".end\n",
      expectedStructureRevision: 0,
    }),
  ).toEqual(["circuit.edit.connectivity", "circuit.edit.presentation"]);
  expect(scopes({ operation: "list-projects" })).toEqual(["project.import"]);
});

describe("agent-session relay", () => {
  it("emits no-store and allowlisted CORS headers", () => {
    const headers = relayHeaders("https://editor.example");
    expect(headers.get("cache-control")).toBe("no-store");
    expect(headers.get("access-control-allow-origin")).toBe(
      "https://editor.example",
    );
    expect(headers.get("vary")).toBe("Origin");

    const denied = relayHeaders(null);
    expect(denied.get("access-control-allow-origin")).toBeNull();
    expect(denied.get("cache-control")).toBe("no-store");
  });
});

function routedFixture(
  dropDeviceRevocation?: (sessionId: string) => boolean,
  regional: Partial<AgentSessionRouterEnv> = {},
) {
  const objects = new Map<string, AgentSessionDO>();
  const storages = new Map<string, MemoryStorage>();
  const sockets = new Map<string, WebSocket[]>();
  const namespace: AgentSessionNamespaceLike = {
    getByName(name) {
      let object = objects.get(name);
      if (!object) {
        const storage = storages.get(name) ?? new MemoryStorage();
        storages.set(name, storage);
        object = new AgentSessionDO(
          { storage, getWebSockets: () => sockets.get(name) ?? [] },
          {
            ...regional,
            AGENT_ALLOWED_ORIGIN: "https://editor.example",
            AGENT_SESSION: namespace,
          },
        );
        objects.set(name, object);
      }
      return {
        fetch: (input, init) => {
          const request = new Request(input, init);
          if (
            new URL(request.url).pathname === "/revoke-trusted-device" &&
            dropDeviceRevocation?.(name)
          )
            return Promise.resolve(new Response(null, { status: 503 }));
          return object!.fetch(request);
        },
      };
    },
  };
  return {
    env: {
      ...regional,
      AGENT_SESSION: namespace,
      AGENT_ALLOWED_ORIGIN: "https://editor.example",
    },
    objects,
    storages,
    sockets,
  };
}

async function withRegions(
  run: (context: {
    cn: ReturnType<typeof routedFixture>;
    overseas: ReturnType<typeof routedFixture>;
    send: (
      env: AgentSessionRouterEnv,
      path: string,
      body: unknown,
    ) => Promise<Response>;
  }) => Promise<void>,
) {
  const cn = routedFixture(undefined, {
    RESOURCE_REGION: "cn",
    RESOURCE_ACTION_PEER: "https://overseas.example",
    RESOURCE_SYNC_TOKEN: "cn-peer-secret",
    RESOURCE_SYNC_PEER_TOKEN: "overseas-peer-secret",
  });
  const overseas = routedFixture(undefined, {
    RESOURCE_REGION: "overseas",
    RESOURCE_ACTION_PEER: "https://cn.example",
    RESOURCE_SYNC_TOKEN: "overseas-peer-secret",
    RESOURCE_SYNC_PEER_TOKEN: "cn-peer-secret",
  });
  const send = async (
    env: AgentSessionRouterEnv,
    path: string,
    body: unknown,
  ) =>
    (await routeAgentSessionRequest(
      new Request("https://editor.example" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      env,
    ))!;
  const peer = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      const env =
        new URL(req.url).hostname === "cn.example" ? cn.env : overseas.env;
      return (await routeAgentSessionRequest(req, env))!;
    });
  try {
    await run({ cn, overseas, send });
  } finally {
    peer.mockRestore();
  }
}

it("redeems a Claim and resumes its connector through the other region", async () => {
  await withRegions(async ({ cn, overseas, send }) => {
    const created = await send(cn.env, "/api/agent/sessions", {
      projectId: "project",
      projectSessionId: "workspace",
      documentIds: ["main"],
      scopes: ["circuit.snapshot"],
    });
    const { session } = await created.json();
    // The installed MCP launch parser accepts site_UUID, without a package update.
    expect(session.sessionId).toMatch(/^[a-f0-9]{8}_[a-f0-9-]{36}$/u);
    const detached = await send(overseas.env, "/api/agent/sessions", {
      projectId: BROWSER_LAUNCH_PENDING_PROJECT,
      projectSessionId: "browser-task",
      browserLaunch: true,
      documentIds: [],
      scopes: ["circuit.snapshot"],
    });
    const launch = (await detached.json()).session;
    expect(
      (await send(cn.env, "/api/agent/claims", { claimCode: launch.claimCode }))
        .status,
    ).toBe(200);
    const approval = await routeAgentSessionRequest(
      new Request("https://editor.example" + BROWSER_LAUNCH_PATH, {
        method: "POST",
        headers: {
          origin: "https://editor.example",
          "sec-fetch-site": "same-origin",
          "sec-fetch-mode": "same-origin",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          sessionId: launch.sessionId,
          grant: launch.launchGrant,
        }),
      }),
      cn.env,
    );
    expect(approval?.status).toBe(200);
    const claim = await send(overseas.env, "/api/agent/claims", {
      claimCode: session.claimCode,
    });
    expect(claim.status).toBe(200);
    const credential = await claim.json();
    const resumed = await send(overseas.env, "/api/agent/connectors/resume", {
      sessionId: session.sessionId,
      connectorToken: credential.connectorToken,
    });
    expect(resumed.status).toBe(200);
    const { agentToken } = await resumed.json();
    const status = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${session.sessionId}/status`,
        { headers: { authorization: `Bearer ${agentToken}` } },
      ),
      overseas.env,
    );
    expect(status?.status).toBe(200);
    expect(await status!.json()).toMatchObject({
      authorization: "active",
      editor: "detached",
    });
    const browser = editorEnd(editorFor("project", "main"), () =>
      cn.objects.get(session.sessionId)!,
    );
    cn.sockets.set(session.sessionId, [browser.socket]);
    const snapshot = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${session.sessionId}/circuit`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${agentToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            apiVersion: "3.0",
            requestId: "regional-snapshot",
            operation: "snapshot",
            documentId: "main",
          }),
        },
      ),
      overseas.env,
    );
    expect(snapshot?.status).toBe(200);
    expect(await snapshot!.json()).toMatchObject({
      ok: true,
      operation: "snapshot",
    });
    expect(browser.families).toEqual(["circuit"]);
  });
});

it("finds a legacy session without replaying a failed mutation in either region", async () => {
  await withRegions(async ({ cn, overseas, send }) => {
    const legacyEnv = { ...cn.env };
    delete legacyEnv.RESOURCE_REGION;
    const created = await send(legacyEnv, "/api/agent/sessions", {
      projectId: "legacy",
      projectSessionId: "legacy-workspace",
      documentIds: ["main"],
      scopes: ["circuit.snapshot"],
    });
    const { session } = await created.json();
    const claimed = await send(overseas.env, "/api/agent/claims", {
      claimCode: session.claimCode,
    });
    expect(claimed.status).toBe(200);
    const { agentToken } = await claimed.json();
    const call = (env: AgentSessionRouterEnv, method: string, token: string) =>
      routeAgentSessionRequest(
        new Request(
          `https://editor.example/api/agent/sessions/${session.sessionId}`,
          { method, headers: { authorization: `Bearer ${token}` } },
        ),
        env,
      );
    expect((await call(overseas.env, "DELETE", "forged"))?.status).toBe(401);
    const transport = vi.mocked(globalThis.fetch).getMockImplementation()!;
    let deliveries = 0;
    const drop = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        deliveries++;
        await transport(input, init);
        throw new Error("reply lost after owner committed");
      });
    try {
      const result = await call(overseas.env, "DELETE", agentToken);
      expect(result?.status).toBe(503);
      expect(await result!.json()).toMatchObject({
        error: { code: "REQUEST_TIMEOUT" },
      });
      expect(deliveries).toBe(1);
    } finally {
      drop.mockImplementation(transport);
    }
    const status = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${session.sessionId}/status`,
        { headers: { authorization: `Bearer ${agentToken}` } },
      ),
      cn.env,
    );
    expect(await status!.json()).toMatchObject({
      error: { code: "SESSION_REVOKED" },
    });
  });
});

it("keeps cross-region device approval revocable in the approving account's directory", async () => {
  await withRegions(async ({ cn, overseas, send }) => {
    const auth = environment();
    const cookie = await makerOf(auth);
    cn.env.AUTH = auth.AUTH!;
    overseas.env.AUTH = auth.AUTH!;
    const created = await send(overseas.env, "/api/agent/sessions", {
      projectId: BROWSER_LAUNCH_PENDING_PROJECT,
      projectSessionId: "trust-task",
      browserLaunch: true,
      documentIds: [],
      scopes: AgentSessionScopeSchema.options,
    });
    const { session } = await created.json();
    const claimed = await send(cn.env, "/api/agent/claims", {
      claimCode: session.claimCode,
    });
    const { agentToken } = await claimed.json();
    const key = generateKeyPairSync("ed25519");
    const proof = sign(
      null,
      Buffer.from(
        browserLaunchProofText(
          "https://editor.example",
          session.sessionId,
          session.launchGrant,
        ),
      ),
      key.privateKey,
    );
    const approval = await routeAgentSessionRequest(
      new Request("https://editor.example" + BROWSER_LAUNCH_PATH, {
        method: "POST",
        headers: {
          origin: "https://editor.example",
          "sec-fetch-site": "same-origin",
          "sec-fetch-mode": "same-origin",
          cookie,
        },
        body: new URLSearchParams({
          sessionId: session.sessionId,
          grant: session.launchGrant,
          approval: "trust",
          deviceKey: key.publicKey.export({ format: "jwk" }).x!,
          deviceProof: proof.toString("base64url"),
          deviceName: "regional-test",
        }),
      }),
      cn.env,
    );
    expect(approval?.status).toBe(200);
    expect(await approval!.json()).toMatchObject({
      trustedAccount: expect.any(String),
    });
    const listed = await routeAgentSessionRequest(
      new Request("https://editor.example" + DEVICE_TRUST_PATH, {
        headers: { cookie },
      }),
      overseas.env,
    );
    const { devices } = await listed!.json();
    expect(devices).toHaveLength(1);
    const next = (
      await (
        await send(cn.env, "/api/agent/sessions", {
          projectId: BROWSER_LAUNCH_PENDING_PROJECT,
          projectSessionId: "next-regional-trusted-task",
          browserLaunch: true,
          documentIds: [],
          scopes: AgentSessionScopeSchema.options,
        })
      ).json()
    ).session;
    const nextClaim = await (
      await send(overseas.env, "/api/agent/claims", {
        claimCode: next.claimCode,
      })
    ).json();
    const nextProof = sign(
      null,
      Buffer.from(
        browserLaunchProofText(
          "https://editor.example",
          next.sessionId,
          next.launchGrant,
        ),
      ),
      key.privateKey,
    );
    const automatic = await routeAgentSessionRequest(
      new Request("https://editor.example" + BROWSER_LAUNCH_PATH, {
        method: "POST",
        headers: {
          origin: "https://editor.example",
          "sec-fetch-site": "same-origin",
          "sec-fetch-mode": "same-origin",
          cookie,
        },
        body: new URLSearchParams({
          sessionId: next.sessionId,
          grant: next.launchGrant,
          approval: "auto",
          deviceKey: key.publicKey.export({ format: "jwk" }).x!,
          deviceProof: nextProof.toString("base64url"),
        }),
      }),
      overseas.env,
    );
    expect(automatic?.status).toBe(200);
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(
      new Error("peer offline"),
    );
    const incomplete = await routeAgentSessionRequest(
      new Request("https://editor.example" + DEVICE_TRUST_PATH, {
        headers: { cookie },
      }),
      overseas.env,
    );
    expect(incomplete?.status).toBe(503);
    const transport = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementationOnce(async (input, init) => {
      await transport(input, init);
      throw new Error("revocation reply lost");
    });
    const uncertain = await routeAgentSessionRequest(
      new Request(
        "https://editor.example" + DEVICE_TRUST_PATH + "/" + devices[0].id,
        {
          method: "DELETE",
          headers: {
            cookie,
            origin: "https://editor.example",
            "sec-fetch-site": "same-origin",
          },
        },
      ),
      overseas.env,
    );
    expect(uncertain?.status).toBe(503);
    const revoked = await routeAgentSessionRequest(
      new Request(
        "https://editor.example" + DEVICE_TRUST_PATH + "/" + devices[0].id,
        {
          method: "DELETE",
          headers: {
            origin: "https://editor.example",
            "sec-fetch-site": "same-origin",
            cookie,
          },
        },
      ),
      overseas.env,
    );
    expect(revoked?.status).toBe(204);
    const status = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${session.sessionId}/status`,
        {
          headers: { authorization: `Bearer ${agentToken}` },
        },
      ),
      overseas.env,
    );
    expect(await status!.json()).toMatchObject({
      error: { code: "SESSION_REVOKED" },
    });
    const nextStatus = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${next.sessionId}/status`,
        { headers: { authorization: `Bearer ${nextClaim.agentToken}` } },
      ),
      cn.env,
    );
    expect(await nextStatus!.json()).toMatchObject({
      error: { code: "SESSION_REVOKED" },
    });
  });
});

it("stops trusting both regional grants from a legacy task's panel and can retry an unavailable peer", async () => {
  await withRegions(async ({ cn, overseas, send }) => {
    const auth = environment();
    const cookie = await makerOf(auth);
    cn.env.AUTH = auth.AUTH!;
    overseas.env.AUTH = auth.AUTH!;
    const origin = "https://editor.example";
    const key = generateKeyPairSync("ed25519");
    const open = async (site: typeof cn, approval: "trust" | "auto") => {
      const { session } = await (
        await send(site.env, "/api/agent/sessions", {
          projectId: BROWSER_LAUNCH_PENDING_PROJECT,
          projectSessionId: crypto.randomUUID(),
          browserLaunch: true,
          documentIds: [],
          scopes: AgentSessionScopeSchema.options,
        })
      ).json();
      const { agentToken } = await (
        await send(site.env, "/api/agent/claims", {
          claimCode: session.claimCode,
        })
      ).json();
      const proof = sign(
        null,
        Buffer.from(
          browserLaunchProofText(
            origin,
            session.sessionId,
            session.launchGrant,
          ),
        ),
        key.privateKey,
      );
      const result = await routeAgentSessionRequest(
        new Request(origin + BROWSER_LAUNCH_PATH, {
          method: "POST",
          headers: {
            origin,
            "sec-fetch-site": "same-origin",
            "sec-fetch-mode": "same-origin",
            cookie,
          },
          body: new URLSearchParams({
            sessionId: session.sessionId,
            grant: session.launchGrant,
            approval,
            deviceKey: key.publicKey.export({ format: "jwk" }).x!,
            deviceProof: proof.toString("base64url"),
          }),
        }),
        site.env,
      );
      const editorSecret = result!.ok
        ? (await result!.clone().json()).editorSecret
        : "";
      return {
        id: session.sessionId as string,
        response: result!,
        control: () =>
          routeAgentSessionRequest(
            new Request(
              `${origin}/api/agent/sessions/${session.sessionId}/control`,
              {
                method: "POST",
                headers: {
                  "x-editor-secret": editorSecret,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ action: "untrust-device" }),
              },
            ),
            site.env,
          ),
        status: async () =>
          await (await routeAgentSessionRequest(
            new Request(
              `${origin}/api/agent/sessions/${session.sessionId}/status`,
              { headers: { authorization: `Bearer ${agentToken}` } },
            ),
            site.env,
          ))!.json(),
      };
    };
    const first = await open(cn, "trust"),
      second = await open(overseas, "trust");
    expect(first.response.status).toBe(200);
    expect(second.response.status).toBe(200);
    // Restore the pre-routing link shape; its physical directory key did not change.
    const storage = cn.storages.get(first.id)!;
    const stored = (await storage.get<
      PersistedAgentSessionState & { deviceTrust: { directory: string } }
    >(SESSION_STATE_KEY))!;
    stored.deviceTrust.directory = stored.deviceTrust.directory.replace(
      /^cn_/u,
      "",
    );
    await storage.put(SESSION_STATE_KEY, stored);
    cn.objects.delete(first.id);
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(
      new Error("peer unavailable"),
    );
    expect((await first.control())?.status).toBe(503);
    expect((await first.status()).error).toBeUndefined();
    expect((await first.control())?.status).toBe(200);
    expect(await first.status()).toMatchObject({
      error: { code: "SESSION_REVOKED" },
    });
    expect(await second.status()).toMatchObject({
      error: { code: "SESSION_REVOKED" },
    });
    const listed = await routeAgentSessionRequest(
      new Request(origin + DEVICE_TRUST_PATH, { headers: { cookie } }),
      overseas.env,
    );
    expect((await listed!.json()).devices).toEqual([]);
    expect((await open(overseas, "auto")).response.status).toBe(403);
  });
});

it("rejects unauthenticated peer RPC, wrong-owner forwarding and foreign-site Claims", async () => {
  await withRegions(async ({ cn, overseas, send }) => {
    const created = await send(cn.env, "/api/agent/sessions", {
      projectId: "guard",
      projectSessionId: "guard-task",
      documentIds: ["main"],
      scopes: ["circuit.snapshot"],
    });
    const { session } = await created.json();
    const path = `/api/agent/region/${session.sessionId}/status`;
    const denied = await routeAgentSessionRequest(
      new Request("https://cn.example" + path),
      cn.env,
    );
    expect(denied?.status).toBe(403);
    const wrong = await routeAgentSessionRequest(
      new Request("https://overseas.example" + path, {
        headers: { "x-canvas-agent-peer": "overseas-peer-secret" },
      }),
      overseas.env,
    );
    expect(wrong?.status).toBe(503);
    const invalid = await routeAgentSessionRequest(
      new Request(
        `https://cn.example/api/agent/region/${session.sessionId}/create`,
        {
          method: "POST",
          headers: { "x-canvas-agent-peer": "cn-peer-secret" },
          body: "{}",
        },
      ),
      cn.env,
    );
    expect(invalid?.status).toBe(404);
    const foreign = await routeAgentSessionRequest(
      new Request("https://another.example/api/agent/claims", {
        method: "POST",
        body: JSON.stringify({ claimCode: session.claimCode }),
      }),
      overseas.env,
    );
    expect(foreign?.status).toBe(421);
    const missing = await send(overseas.env, "/api/agent/claims", {
      claimCode: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa.missing",
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({
      error: { code: "SESSION_NOT_FOUND" },
    });
  });
});

it("trusts a proven installation for one account and origin, then revokes its active tasks", async () => {
  const origin = "https://editor.example";
  let unreachableSession: string | null = null;
  const fixture = routedFixture(
    (sessionId) => sessionId === unreachableSession,
  );
  const env = {
    ...fixture.env,
    AUTH: {
      getByName: () => ({
        fetch: async (_input: string | Request, init?: RequestInit) => {
          const cookie = new Headers(init?.headers).get("cookie");
          const id =
            cookie === "icm_session=a"
              ? "owner-a"
              : cookie === "icm_session=b"
                ? "owner-b"
                : undefined;
          return Response.json({ user: id ? { id } : null });
        },
      }),
    },
  };
  const key = generateKeyPairSync("ed25519");
  const call = async (path: string, init?: RequestInit, site = origin) => {
    const result = await routeAgentSessionRequest(
      new Request(site + path, init),
      env,
    );
    expect(result).toBeInstanceOf(Response);
    return result!;
  };
  const post = (path: string, payload: object, site = origin) =>
    call(
      path,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      },
      site,
    );
  const launch = async (site = origin) => {
    const created = await post(
      "/api/agent/sessions",
      {
        browserLaunch: true,
        projectSessionId: crypto.randomUUID(),
        projectId: BROWSER_LAUNCH_PENDING_PROJECT,
        documentIds: [],
        scopes: AgentSessionScopeSchema.options,
      },
      site,
    );
    expect(created.status).toBe(200);
    const { session } = (await created.json()) as {
      session: { sessionId: string; launchGrant: string; claimCode: string };
    };
    const claim = await post(
      "/api/agent/claims",
      { claimCode: session.claimCode },
      site,
    );
    expect(claim.status).toBe(200);
    const { agentToken } = (await claim.json()) as { agentToken: string };
    return {
      ...session,
      headers: { authorization: `Bearer ${agentToken}` },
      site,
    };
  };
  const approve = (
    task: Awaited<ReturnType<typeof launch>>,
    approval: "once" | "trust" | "auto",
    options: {
      account?: string;
      signingKey?: typeof key;
      signatureSite?: string;
    } = {},
  ) => {
    const {
      account = "a",
      signingKey = key,
      signatureSite = task.site,
    } = options;
    const proof = sign(
      null,
      Buffer.from(
        browserLaunchProofText(signatureSite, task.sessionId, task.launchGrant),
      ),
      signingKey.privateKey,
    );
    return call(
      BROWSER_LAUNCH_PATH,
      {
        method: "POST",
        headers: {
          origin: task.site,
          "sec-fetch-site": "same-origin",
          "sec-fetch-mode": "same-origin",
          cookie: `icm_session=${account}`,
        },
        body: new URLSearchParams({
          sessionId: task.sessionId,
          grant: task.launchGrant,
          deviceKey: signingKey.publicKey.export({ format: "jwk" }).x!,
          deviceProof: proof.toString("base64url"),
          deviceName: `Work laptop${String.fromCharCode(0x202e)} (win32)`,
          approval,
        }),
      },
      task.site,
    );
  };
  const first = await launch();
  expect((await approve(first, "auto")).status).toBe(403);
  expect(
    (
      await approve(first, "trust", {
        signatureSite: "https://elsewhere.example",
      })
    ).status,
  ).toBe(403);
  const consent = await approve(first, "trust");
  expect(consent.status).toBe(200);
  const firstApproval = (await consent.json()) as {
    scopes: string[];
    editorSecret: string;
    trustedAccount: string;
  };
  const allowed = firstApproval.scopes;
  // The editor learns which account trusts the device, to end the task
  // when the browser leaves that account.
  expect(firstApproval.trustedAccount).toBe("owner-a");
  // A trusted task holds what a once-approved task does.
  expect(allowed).toEqual(AgentSessionScopeSchema.options);
  const used = await approve(first, "trust");
  expect(used.status).toBe(409);
  // A used grant keeps a reason of its own, apart from the device limits.
  expect(await used.json()).toEqual({
    ok: false,
    reason: "launch-unavailable",
  });

  const otherSite = await launch("https://another-editor.example");
  expect((await approve(otherSite, "auto")).status).toBe(403);
  const second = await launch();
  // The page offers sign-in rather than blaming the device.
  const signedOut = await approve(second, "trust", { account: "nobody" });
  expect(signedOut.status).toBe(403);
  expect(await signedOut.json()).toEqual({ ok: false, reason: "signed-out" });
  // An unproven installation is refused before sign-in matters.
  const unproven = await approve(second, "trust", {
    account: "nobody",
    signatureSite: "https://elsewhere.example",
  });
  expect(unproven.status).toBe(403);
  expect(await unproven.text()).not.toContain("signed-out");
  expect((await approve(second, "auto", { account: "b" })).status).toBe(403);
  expect(
    (
      await approve(second, "auto", {
        signingKey: generateKeyPairSync("ed25519"),
      })
    ).status,
  ).toBe(403);
  expect((await approve(second, "auto")).status).toBe(200);
  const observed = await call(
    `/api/agent/sessions/${second.sessionId}/status`,
    { headers: second.headers },
  );
  expect(await observed.json()).toMatchObject({ scopes: allowed });
  // Account operations and simulation reach the trusted task's editor, which
  // answers them as it would a once-approved task's.
  const trustedEditor = {
    readyState: WebSocket.OPEN,
    send(text: string) {
      const envelope = JSON.parse(text) as {
        kind: string;
        payload: { apiVersion: string; requestId: string; operation: string };
      };
      if (!envelope.kind.endsWith("-request")) return;
      const family = envelope.kind.slice(0, -"-request".length);
      const { apiVersion, requestId, operation } = envelope.payload;
      const answer =
        family === "simulation"
          ? { ok: true, resources: [] }
          : operation === "publish-gallery-entry"
            ? { ok: true, galleryEntryId: "g1", url: "/g/g1" }
            : operation === "list-projects"
              ? { ok: true, projects: [] }
              : operation === "list-gallery"
                ? { ok: true, entries: [], nextCursor: null, total: 0 }
                : { ok: true, result: { action: "open", applied: true } };
      void fixture.objects.get(second.sessionId)!.webSocketMessage(
        trustedEditor as unknown as WebSocket,
        JSON.stringify({
          ...envelope,
          kind: `${family}-response`,
          payload: { apiVersion, requestId, operation, ...answer },
        }),
      );
    },
    close: vi.fn(),
  };
  fixture.sockets.set(second.sessionId, [
    trustedEditor as unknown as WebSocket,
  ]);
  for (const request of [
    { operation: "list-projects" },
    {
      operation: "workspace",
      request: { action: "open", cloudProjectId: "private" },
    },
    { operation: "list-gallery", scope: "ai-seats" },
    { operation: "publish-gallery-entry", name: "Amp" },
  ]) {
    const allowedRequest = await call(
      `/api/agent/sessions/${second.sessionId}/projects`,
      {
        method: "POST",
        headers: { ...second.headers, "content-type": "application/json" },
        body: JSON.stringify({
          apiVersion: "3.0",
          requestId: crypto.randomUUID(),
          ...request,
        }),
      },
    );
    expect(allowedRequest.status, JSON.stringify(request)).toBe(200);
    expect(await allowedRequest.json(), JSON.stringify(request)).toMatchObject({
      ok: true,
      operation: request.operation,
    });
  }
  const started = await call(
    `/api/agent/sessions/${second.sessionId}/simulation`,
    {
      method: "POST",
      headers: { ...second.headers, "content-type": "application/json" },
      body: JSON.stringify({
        apiVersion: "3.0",
        requestId: crypto.randomUUID(),
        operation: "start",
        preparedId: "prepared",
        digest: "a".repeat(64),
      }),
    },
  );
  expect(started.status).toBe(200);
  expect(await started.json()).toMatchObject({ ok: true, operation: "start" });
  fixture.sockets.delete(second.sessionId);

  const firstSocket = {
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    close: vi.fn(),
  };
  fixture.sockets.set(first.sessionId, [firstSocket as unknown as WebSocket]);
  await fixture.objects.get(first.sessionId)!.webSocketMessage(
    firstSocket as unknown as WebSocket,
    JSON.stringify({
      protocolVersion: "1.0",
      sessionId: first.sessionId,
      kind: "heartbeat",
      nonce: "local-project",
      contextRevision: "local-context",
      projectId: "local-project",
      documentIds: ["local-cell"],
    }),
  );
  const pending = call(`/api/agent/sessions/${first.sessionId}/circuit`, {
    method: "POST",
    headers: { ...first.headers, "content-type": "application/json" },
    body: JSON.stringify({
      apiVersion: "3.0",
      requestId: "pending-local-snapshot",
      operation: "snapshot",
      documentId: "local-cell",
    }),
  });
  await vi.waitFor(() =>
    expect(firstSocket.send).toHaveBeenCalledWith(
      expect.stringContaining('"kind":"circuit-request"'),
    ),
  );
  const storage = fixture.storages.get(first.sessionId)!;
  const beforeRevocation = await storage.get(SESSION_STATE_KEY);
  const explicitEnd = await call(
    `/api/agent/sessions/${first.sessionId}/control`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-editor-secret": firstApproval.editorSecret,
      },
      body: JSON.stringify({ action: "revoke" }),
    },
  );
  expect(explicitEnd.status).toBe(200);
  expect(await (await pending).json()).toMatchObject({
    error: { code: "SESSION_REVOKED" },
  });
  expect(await storage.get(SESSION_STATE_KEY)).toBeUndefined();
  // Simulate eviction after the marker committed but before old state was cleaned.
  await storage.put(SESSION_STATE_KEY, beforeRevocation);

  const devices = await call(DEVICE_TRUST_PATH, {
    headers: { cookie: "icm_session=a" },
  });
  const {
    devices: [device],
  } = (await devices.json()) as {
    devices: {
      id: string;
      name?: string;
      trustedAt: number;
      lastUsedAt?: number;
    }[];
  };
  expect(device?.id).toMatch(/^[a-f0-9]{64}$/u);
  // The label loses its direction override; the second task renewed its use.
  expect(device?.name).toBe("Work laptop (win32)");
  expect(device!.lastUsedAt).toBeGreaterThanOrEqual(device!.trustedAt);
  const revoke = (cookie: string) =>
    call(`${DEVICE_TRUST_PATH}/${device!.id}`, {
      method: "DELETE",
      headers: { cookie, origin, "sec-fetch-site": "same-origin" },
    });
  expect((await revoke("icm_session=b")).status).toBe(204);
  const stillTrusted = await launch();
  expect((await approve(stillTrusted, "auto")).status).toBe(200);
  unreachableSession = second.sessionId;
  const socket = {
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    close: vi.fn(),
  } as unknown as WebSocket;
  fixture.sockets.set(second.sessionId, [socket]);
  expect((await revoke("icm_session=a")).status).toBe(204);
  expect(socket.close).not.toHaveBeenCalled();
  await fixture.objects.get(second.sessionId)!.webSocketMessage(socket, "{}");
  expect(socket.close).toHaveBeenCalledWith(4003, "Agent session revoked");
  for (const task of [first, second, stillTrusted]) {
    fixture.objects.delete(task.sessionId); // Restore the revocation tombstone on eviction.
    const status = await call(`/api/agent/sessions/${task.sessionId}/status`, {
      headers: task.headers,
    });
    expect(await status.json()).toMatchObject({
      error: { code: "SESSION_REVOKED" },
    });
  }
  const fresh = await launch();
  expect((await approve(fresh, "auto")).status).toBe(403);
  const once = await approve(fresh, "once");
  expect(once.status).toBe(200);
  const onceApproval = (await once.json()) as { scopes: string[] };
  expect(onceApproval.scopes).toEqual(allowed);
  // Only a trusted task is bound to an account.
  expect(onceApproval).not.toHaveProperty("trustedAccount");
});

it("does not authorize an automatic task before a trusted-device enrollment commits", async () => {
  const directory = new AgentDeviceTrustDirectory(new MemoryStorage());
  const deviceId = "a".repeat(64);
  const grant = (action: string, sessionId: string, trustId?: string) =>
    directory.handle(
      new Request("https://agent-session.internal/device-trust/grant", {
        method: "POST",
        body: JSON.stringify({ action, sessionId, deviceId, trustId }),
      }),
    );
  const pending = await grant("trust", "first");
  const { trustId } = (await pending.json()) as { trustId: string };
  expect((await grant("auto", "concurrent")).status).toBe(403);
  expect((await grant("remove-session", "first", trustId)).status).toBe(200);
  expect((await grant("commit", "first", trustId)).status).toBe(409);
  expect((await grant("auto", "fresh")).status).toBe(403);
});

/**
 * Browser launches from one installation for a signed-in account: by default
 * one the stub AUTH knows by its cookie, or any a real AuthDO signed in.
 */
function trustedLaunches(
  signedIn: {
    AUTH: NonNullable<AgentSessionRouterEnv["AUTH"]>;
    cookie: string;
  } = {
    AUTH: {
      getByName: () => ({
        fetch: async (_input: string | Request, init?: RequestInit) =>
          Response.json({
            user:
              new Headers(init?.headers).get("cookie") === "icm_session=member"
                ? { id: "member" }
                : null,
          }),
      }),
    },
    cookie: "icm_session=member",
  },
) {
  const origin = "https://editor.example";
  const account = "member";
  const { AUTH, cookie } = signedIn;
  // The relay and each session object reach the same AUTH.
  const { env } = routedFixture(undefined, { AUTH });
  const key = generateKeyPairSync("ed25519");
  const call = async (path: string, init?: RequestInit) => {
    const result = await routeAgentSessionRequest(
      new Request(origin + path, init),
      env,
    );
    expect(result).toBeInstanceOf(Response);
    return result!;
  };
  const post = (path: string, payload: object) =>
    call(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  const open = async (
    approval: "once" | "trust" | "auto",
    installation = key,
    signedInAs = cookie,
  ) => {
    const created = await post("/api/agent/sessions", {
      browserLaunch: true,
      projectSessionId: crypto.randomUUID(),
      projectId: BROWSER_LAUNCH_PENDING_PROJECT,
      documentIds: [],
      scopes: AgentSessionScopeSchema.options,
    });
    const { session } = (await created.json()) as {
      session: { sessionId: string; launchGrant: string; claimCode: string };
    };
    const claim = await post("/api/agent/claims", {
      claimCode: session.claimCode,
    });
    const { agentToken } = (await claim.json()) as { agentToken: string };
    const proof = sign(
      null,
      Buffer.from(
        browserLaunchProofText(origin, session.sessionId, session.launchGrant),
      ),
      installation.privateKey,
    );
    const approved = await call(BROWSER_LAUNCH_PATH, {
      method: "POST",
      headers: {
        origin,
        "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "same-origin",
        cookie: signedInAs,
      },
      body: new URLSearchParams({
        sessionId: session.sessionId,
        grant: session.launchGrant,
        deviceKey: installation.publicKey.export({ format: "jwk" }).x!,
        deviceProof: proof.toString("base64url"),
        approval,
      }),
    });
    const control = async (action: string) => {
      const { editorSecret } = (await approved.clone().json()) as {
        editorSecret: string;
      };
      return call(`/api/agent/sessions/${session.sessionId}/control`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-editor-secret": editorSecret,
        },
        body: JSON.stringify({ action }),
      });
    };
    const status = async () =>
      (await call(`/api/agent/sessions/${session.sessionId}/status`, {
        headers: { authorization: `Bearer ${agentToken}` },
      }).then((response) => response.json())) as {
        error?: { code: string; message: string };
      };
    return { approved, control, status };
  };
  const devices = async (signedInAs = cookie) =>
    (
      (await (
        await call(DEVICE_TRUST_PATH, { headers: { cookie: signedInAs } })
      ).json()) as {
        devices: { id: string; lastUsedAt?: number }[];
      }
    ).devices;
  return { origin, account, cookie, env, key, call, post, open, devices };
}

/** The prompt that a loopback navigation opens for a launch from one installation. */
async function launchPrompt(deviceName = "Work laptop", clockScale?: string) {
  const { env } = routedFixture(
    undefined,
    clockScale ? { AGENT_LAUNCH_CLOCK_SCALE: clockScale } : {},
  );
  const origin = "https://editor.example";
  const created = await routeAgentSessionRequest(
    new Request(origin + "/api/agent/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        browserLaunch: true,
        projectSessionId: crypto.randomUUID(),
        projectId: BROWSER_LAUNCH_PENDING_PROJECT,
        documentIds: [],
        scopes: AgentSessionScopeSchema.options,
      }),
    }),
    env,
  );
  const { session } = (await created!.json()) as {
    session: { sessionId: string; launchGrant: string };
  };
  const key = generateKeyPairSync("ed25519");
  const proof = sign(
    null,
    Buffer.from(
      browserLaunchProofText(origin, session.sessionId, session.launchGrant),
    ),
    key.privateKey,
  );
  const prompt = await routeAgentSessionRequest(
    new Request(origin + BROWSER_LAUNCH_PATH, {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:4100",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        sessionId: session.sessionId,
        grant: session.launchGrant,
        deviceKey: key.publicKey.export({ format: "jwk" }).x!,
        deviceProof: proof.toString("base64url"),
        deviceName,
      }),
    }),
    env,
  );
  expect(prompt!.status).toBe(200);
  return { prompt: prompt!, html: await prompt!.text(), origin };
}

/** The prompt running as a browser runs it, given Canvas's answers to its requests. */
async function launchPromptPage(
  answers: {
    me: () => Response | Promise<Response>;
    providers?: () => Response;
    approval?: () => Response;
    renewal?: (body: URLSearchParams) => Response;
  },
  clockScale?: string,
) {
  const { html, origin } = await launchPrompt(undefined, clockScale);
  // jsdom ships no type declarations; the prompt needs only its window.
  const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
    JSDOM: new (
      html: string,
      options: object,
    ) => { window: Window & typeof globalThis };
  };
  const { window } = new JSDOM(html, {
    url: origin + BROWSER_LAUNCH_PATH,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(page: Window) {
      page.fetch = async (path, init) =>
        path === "/api/auth/me"
          ? answers.me()
          : path === "/api/auth/providers"
            ? (answers.providers?.() ??
              Response.json({ github: true, google: true, email: true }))
            : path === BROWSER_LAUNCH_RENEWAL_PATH
              ? (answers.renewal?.(
                  new URLSearchParams(String(init?.body ?? "")),
                ) ?? Response.json({ ok: true }))
              : (answers.approval?.() ??
                Response.json(
                  { ok: false, reason: "signed-out" },
                  { status: 403 },
                ));
    },
  });
  const element = (id: string) => window.document.getElementById(id)!;
  return { window, element };
}

it("names the account and installation on the launch prompt as inert text", async () => {
  const name = "</script><b>Laptop</b>";
  const { prompt, html } = await launchPrompt(name);
  const styleNonce = /<style nonce="([^"]+)">/u.exec(html)?.[1];
  expect(styleNonce).toBeTruthy();
  expect(prompt.headers.get("content-security-policy")).toContain(
    `style-src 'nonce-${styleNonce}'`,
  );
  expect(prompt.headers.get("content-security-policy")).not.toContain(
    "unsafe-inline",
  );
  expect(html).toContain("Allow and remember this device");
  // The page reads the signed-in account itself; the name stays script data.
  expect(html).toContain('"/api/auth/me"');
  expect(html).not.toContain(name);
  expect(html).toContain(
    name.replace(
      /[<>]/gu,
      (character) =>
        "\\" + "u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
    ),
  );
});

it("leads with remembering the device for a signed-in account, or when the account cannot be read", async () => {
  for (const [me, account, actingAs] of [
    [
      () => Response.json({ user: { displayName: "Ada" } }),
      "Signed in to Canvas as Ada.",
      "Ada",
    ],
    [
      () => new Response(null, { status: 500 }),
      "Canvas account status is unavailable.",
      "your account",
    ],
    [
      () => Promise.reject(new TypeError("offline")),
      "Canvas account status is unavailable.",
      "your account",
    ],
  ] as const) {
    const { window, element } = await launchPromptPage({ me });
    await vi.waitFor(() =>
      expect(element("account").textContent).toBe(account),
    );
    expect(element("trust").hidden).toBe(false);
    expect(element("trust").textContent).toBe("Allow and remember this device");
    expect(element("trust").className).toBe("primary");
    expect(element("allow").textContent).toBe("Only this time");
    expect(element("allow").className).toBe("");
    expect(element("signin").hidden).toBe(true);
    // Remembering names the account the Agent acts as, what it may do, and
    // where the trust ends.
    expect(element("remember").hidden).toBe(false);
    expect(element("trusted-account").textContent).toBe(actingAs);
    expect(element("remember").textContent).toMatch(
      /edit, simulate, publish to the Gallery, and read and write your Cloud Projects[\s\S]*Agent panel or Account settings/u,
    );
    window.close();
  }
});

it("asks a signed-out person to sign in in another tab, then offers to remember the device on return", async () => {
  let user: { displayName: string } | null = null;
  const { window, element } = await launchPromptPage({
    me: () => Response.json({ user }),
  });
  await vi.waitFor(() =>
    expect(element("account").textContent).toBe("Not signed in to Canvas."),
  );
  expect(element("trust").hidden).toBe(true);
  expect(element("remember").hidden).toBe(true);
  expect(element("allow").textContent).toBe("Allow this time");
  expect(element("allow").className).toBe("primary");
  expect(element("signin").hidden).toBe(false);
  expect(element("signin").textContent).toContain(
    "Sign in to Canvas to remember this device.",
  );
  // This tab keeps its empty storage and one-use approval for the return.
  expect(
    [...element("signin").querySelectorAll("a")].map((link) => [
      link.textContent,
      link.getAttribute("href"),
      link.target,
      link.rel,
    ]),
  ).toEqual([
    [
      "Sign in with GitHub",
      "/api/auth/github/start?return=%2F",
      "_blank",
      "noopener",
    ],
    [
      "Sign in with Google",
      "/api/auth/google/start?return=%2F",
      "_blank",
      "noopener",
    ],
  ]);
  user = { displayName: "Ada" };
  window.dispatchEvent(new window.Event("focus"));
  await vi.waitFor(() => expect(element("trust").hidden).toBe(false));
  expect(element("signin").hidden).toBe(true);
  expect(element("allow").textContent).toBe("Only this time");
  expect(element("account").textContent).toBe("Signed in to Canvas as Ada.");
  window.close();
});

it("starts sign-in from the launch prompt through the regional login where Canvas uses one", async () => {
  const { window, element } = await launchPromptPage({
    me: () => Response.json({ user: null }),
    providers: () =>
      Response.json({
        github: true,
        google: true,
        email: true,
        central: true,
        loginUrl: "/api/auth/regional/start",
      }),
  });
  await vi.waitFor(() =>
    expect(
      [...element("signin").querySelectorAll("a")].map((link) =>
        link.getAttribute("href"),
      ),
    ).toEqual([
      "/api/auth/regional/start?provider=github&return=%2F",
      "/api/auth/regional/start?provider=google&return=%2F",
    ]),
  );
  window.close();
});

it("explains in words why the launch prompt's automatic trust failed", async () => {
  for (const [approval, words] of [
    [
      () => Response.json({ ok: false, reason: "task-limit" }, { status: 409 }),
      "This device already has the maximum number of active Canvas tasks. Disconnect some of its Canvas tasks, or wait: task leases end within an hour.",
    ],
    [
      () =>
        Response.json(
          { ok: false, reason: "launch-unavailable" },
          { status: 409 },
        ),
      "This request expired or was already used. Ask the Agent to open Canvas again.",
    ],
    [
      () => new Response(null, { status: 503 }),
      "Device trust is unavailable at the moment. Try again.",
    ],
    [
      () => new Response(null, { status: 500 }),
      "Canvas could not approve this request.",
    ],
  ] as const) {
    const { window, element } = await launchPromptPage({
      me: () => Response.json({ user: { displayName: "Ada" } }),
      approval,
    });
    await vi.waitFor(() =>
      expect(element("status").textContent).toContain(words),
    );
    expect(element("status").textContent).not.toMatch(/HTTP|\b\d{3}\b/u);
    window.close();
  }
});

it("keeps a launch its open page renews for at most 30 minutes, lapsing 3 minutes after the last renewal (#2828)", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const origin = "https://editor.example";
    const { env } = routedFixture();
    const call = async (path: string, init: RequestInit) =>
      (await routeAgentSessionRequest(new Request(origin + path, init), env))!;
    const json = (path: string, body: object) =>
      call(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const launch = async () => {
      const created = await json("/api/agent/sessions", {
        browserLaunch: true,
        projectSessionId: crypto.randomUUID(),
        projectId: BROWSER_LAUNCH_PENDING_PROJECT,
        documentIds: [],
        scopes: AgentSessionScopeSchema.options,
      });
      const { session } = (await created.json()) as {
        session: { sessionId: string; launchGrant: string; claimCode: string };
      };
      const claim = await json("/api/agent/claims", {
        claimCode: session.claimCode,
      });
      const { agentToken } = (await claim.json()) as { agentToken: string };
      return { ...session, agentToken };
    };
    type Launch = Awaited<ReturnType<typeof launch>>;
    // The page's own requests: same-origin forms naming the launch.
    const fromPage = (path: string, task: Launch, sameOrigin = true) =>
      call(path, {
        method: "POST",
        headers: {
          ...(sameOrigin
            ? {
                origin,
                "sec-fetch-site": "same-origin",
                "sec-fetch-mode": "same-origin",
              }
            : {}),
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          sessionId: task.sessionId,
          grant: task.launchGrant,
        }),
      });
    const renew = (task: Launch) => fromPage(BROWSER_LAUNCH_RENEWAL_PATH, task);
    const approve = (task: Launch) => fromPage(BROWSER_LAUNCH_PATH, task);
    // What an Agent retrying the task asks before opening another page.
    const retire = (task: Launch) =>
      call(`/api/agent/sessions/${task.sessionId}/detached-editor`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${task.agentToken}` },
      });
    const minutes = (value: number) => value * 60_000;
    const unavailable = { ok: false, reason: "launch-unavailable" };

    const start = Date.now();
    const closed = await launch();
    vi.setSystemTime(start + minutes(2));
    expect(await (await renew(closed)).json()).toEqual({
      ok: true,
      expiresAt: start + minutes(5),
    });
    // Past the grant's first 3 minutes, the open page still holds it.
    vi.setSystemTime(start + minutes(4));
    expect((await retire(closed)).status).toBe(409);
    // The page closed after its last renewal: 3 minutes later it lapsed.
    vi.setSystemTime(start + minutes(5));
    const lapsed = await renew(closed);
    expect(lapsed.status).toBe(409);
    expect(await lapsed.json()).toEqual(unavailable);
    expect(await (await approve(closed)).json()).toEqual(unavailable);
    expect((await retire(closed)).status).toBe(204);

    const kept = await launch();
    const created = Date.now();
    // Only the page renews: another site's request names the launch in vain.
    expect(
      (await fromPage(BROWSER_LAUNCH_RENEWAL_PATH, kept, false)).status,
    ).toBe(403);
    for (let at = 2; at <= 28; at += 2) {
      vi.setSystemTime(created + minutes(at));
      expect((await renew(kept)).status).toBe(200);
    }
    vi.setSystemTime(created + minutes(29));
    // No renewal reaches past 30 minutes after the launch was created.
    expect(await (await renew(kept)).json()).toEqual({
      ok: true,
      expiresAt: created + minutes(30),
    });
    vi.setSystemTime(created + minutes(29.5));
    const used = await launch();
    expect((await approve(used)).status).toBe(200);
    // An approved grant renews no more.
    expect(await (await renew(used)).json()).toEqual(unavailable);
    vi.setSystemTime(created + minutes(30));
    expect(await (await approve(kept)).json()).toEqual(unavailable);
  } finally {
    vi.useRealTimers();
  }
});

it("renews the launch while its prompt is open and explains a lapsed launch in words (#2828)", async () => {
  const renewals: URLSearchParams[] = [];
  let lapsed = false;
  // The page renews every 30 s; this relay runs its launch clock 1000 times faster.
  const { window, element } = await launchPromptPage(
    {
      me: () => Response.json({ user: { displayName: "Ada" } }),
      renewal: (body) => {
        renewals.push(body);
        return lapsed
          ? Response.json(
              { ok: false, reason: "launch-unavailable" },
              { status: 409 },
            )
          : Response.json({ ok: true });
      },
    },
    "0.001",
  );
  await vi.waitFor(() => expect(renewals.length).toBeGreaterThanOrEqual(2));
  expect([...renewals[0]!.keys()]).toEqual(["sessionId", "grant"]);
  expect(renewals[0]!.get("grant")).toMatch(/^launch-/u);
  expect(element("status").textContent).toBe("");
  lapsed = true;
  await vi.waitFor(() =>
    expect(element("status").textContent).toBe(
      "This request expired or was already used. Ask the Agent to open Canvas again.",
    ),
  );
  expect(element("status").textContent).not.toMatch(/HTTP|\b\d{3}\b/u);
  // A lapsed launch is never renewed again.
  const count = renewals.length;
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(renewals).toHaveLength(count);
  window.close();
});

it("lets a trusted tab stop trusting its device, which ends the device's tasks", async () => {
  const { open, devices } = trustedLaunches();
  const once = await open("once");
  expect((await once.control("untrust-device")).status).toBe(409);
  const first = await open("trust");
  expect(first.approved.status).toBe(200);
  const second = await open("auto");
  expect(second.approved.status).toBe(200);
  expect(await devices()).toHaveLength(1);

  expect(await (await first.control("untrust-device")).json()).toMatchObject({
    ok: true,
    status: "revoked",
  });
  for (const task of [first, second])
    expect(await task.status()).toMatchObject({
      error: {
        code: "SESSION_REVOKED",
        message: expect.stringContaining("no longer trusted"),
      },
    });
  expect(await devices()).toEqual([]);
  // The next task from this installation asks again.
  expect((await open("auto")).approved.status).toBe(403);
  expect((await once.status()).error).toBeUndefined();
});

it("tells the launch page which trusted-device limit refused the trust", async () => {
  const { open } = trustedLaunches();
  for (let device = 0; device < 16; device++)
    expect(
      (await open("trust", generateKeyPairSync("ed25519"))).approved.status,
    ).toBe(200);
  const seventeenth = (await open("trust", generateKeyPairSync("ed25519")))
    .approved;
  expect(seventeenth.status).toBe(409);
  expect(await seventeenth.json()).toEqual({
    ok: false,
    reason: "device-limit",
  });

  const busy = generateKeyPairSync("ed25519");
  const { open: openBusy } = trustedLaunches();
  expect((await openBusy("trust", busy)).approved.status).toBe(200);
  for (let task = 1; task < 32; task++)
    expect((await openBusy("auto", busy)).approved.status).toBe(200);
  const tooMany = (await openBusy("auto", busy)).approved;
  expect(tooMany.status).toBe(409);
  expect(await tooMany.json()).toEqual({ ok: false, reason: "task-limit" });
});

it("tells the Agent whether the device of an ended trusted task is still trusted", async () => {
  const { open, devices } = trustedLaunches();
  const once = await open("once");
  await once.control("revoke");
  expect(await once.status()).toMatchObject({
    error: { code: "SESSION_REVOKED", message: "Session has been revoked" },
  });
  // Disconnect in the tab ends the task; the device stays trusted.
  const ended = await open("trust");
  await ended.control("revoke");
  const stillTrusted = {
    error: {
      code: "SESSION_REVOKED",
      message: expect.stringContaining("is still trusted"),
    },
  };
  expect(await ended.status()).toMatchObject(stillTrusted);
  expect(await devices()).toHaveLength(1);
  // The browser leaving the trusting account ends the task, not the trust.
  const unbound = await open("once");
  expect((await unbound.control("account-changed")).status).toBe(409);
  expect((await unbound.status()).error).toBeUndefined();
  const switched = await open("auto");
  expect(
    await (await switched.control("account-changed")).json(),
  ).toMatchObject({ ok: true, status: "revoked" });
  expect(await switched.status()).toMatchObject({
    error: {
      code: "SESSION_REVOKED",
      message: expect.stringMatching(/signed out or switched.*still trusted/u),
    },
  });
  expect(await devices()).toHaveLength(1);
  const untrusted = await open("auto");
  await untrusted.control("untrust-device");
  expect(await untrusted.status()).toMatchObject({
    error: { message: expect.stringContaining("no longer trusted") },
  });
  // A task keeps the answer it ended with.
  expect(await ended.status()).toMatchObject(stillTrusted);
});

it("forgets an account's trusted devices and ends their tasks when it is deleted", async () => {
  const { origin, account, env, open, devices } = trustedLaunches();
  const task = await open("trust");
  expect(task.approved.status).toBe(200);
  expect(await purgeTrustedDevices(env.AGENT_SESSION, origin, account)).toBe(
    true,
  );
  expect(await task.status()).toMatchObject({
    error: {
      code: "SESSION_REVOKED",
      message: expect.stringContaining("no longer trusted"),
    },
  });
  expect(await devices()).toEqual([]);
  expect((await open("auto")).approved.status).toBe(403);
  // Isolated Auth tests run without the binding: there is nothing to forget.
  expect(await purgeTrustedDevices(undefined, origin, account)).toBe(true);
});

describe("device tokens (#2832)", () => {
  type Installation = KeyPairKeyObjectResult;
  type Exchanged = {
    token?: string;
    expiresAt?: string;
    account?: { id: string; displayName: string; isOwner: boolean };
    accounts?: { id: string; displayName: string; isOwner: boolean }[];
    origin?: string;
    error?: string;
    message?: string;
  };

  /** Launches and exchanges against a real AuthDO, signed in as a maker. */
  async function deviceTokens() {
    const auth = environment();
    const maker = await makerOf(auth);
    const idOf = (email: string) =>
      auth.authSql
        .exec<{ id: string }>("SELECT id FROM users WHERE email = ?", email)
        .one().id;
    // Runs once, just before the relay asks AuthDO to issue a token.
    const hooks: { beforeIssue?: () => Promise<unknown> } = {};
    const issuing: NonNullable<AgentSessionRouterEnv["AUTH"]> = {
      getByName: (name) => {
        const stub = auth.AUTH!.getByName(name);
        return {
          fetch: async (input, init) => {
            const run = hooks.beforeIssue;
            if (
              run &&
              init?.method === "POST" &&
              String(input).endsWith("/internal/device-token")
            ) {
              delete hooks.beforeIssue;
              await run();
            }
            return stub.fetch(input, init);
          },
        };
      },
    };
    const launches = trustedLaunches({ AUTH: issuing, cookie: maker });
    const { origin, post } = launches;
    const publicKey = (installation: Installation) =>
      installation.publicKey.export({ format: "jwk" }).x!;
    const challenge = async (installation = launches.key) =>
      (
        (await (
          await post(DEVICE_TOKEN_CHALLENGE_PATH, {
            publicKey: publicKey(installation),
          })
        ).json()) as { challenge: string }
      ).challenge;
    const exchange = async (
      options: {
        installation?: Installation;
        signer?: Installation;
        value?: string;
        account?: string;
        issue?: false;
      } = {},
    ) => {
      const installation = options.installation ?? launches.key;
      const value = options.value ?? (await challenge(installation));
      const response = await post(DEVICE_TOKEN_PATH, {
        publicKey: publicKey(installation),
        challenge: value,
        signature: sign(
          null,
          Buffer.from(deviceTokenProofText(origin, value)),
          (options.signer ?? installation).privateKey,
        ).toString("base64url"),
        ...(options.account ? { account: options.account } : {}),
        ...(options.issue === false ? { issue: false } : {}),
      });
      return {
        status: response.status,
        body: (await response.json()) as Exchanged,
      };
    };
    const bearer = (token: string) =>
      ownerTokenUserOf(
        new Request(origin + "/api/board/changes", {
          headers: { Authorization: `Bearer ${token}` },
        }),
        auth,
      );
    return {
      ...launches,
      auth,
      hooks,
      maker,
      makerId: idOf("maker@example.com"),
      idOf,
      challenge,
      exchange,
      bearer,
    };
  }

  it("exchanges a remembered device's signed challenge for an hour's token of its account", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.parse("2026-12-10T00:00:00.000Z");
      vi.setSystemTime(start);
      const devices = await deviceTokens();
      expect((await devices.open("trust")).approved.status).toBe(200);
      vi.setSystemTime(start + 10 * 60_000);
      const { status, body } = await devices.exchange();
      expect(status).toBe(200);
      expect(body).toEqual({
        token: expect.stringMatching(/^acot_/u),
        expiresAt: "2026-12-10T01:10:00.000Z",
        account: {
          id: devices.makerId,
          displayName: expect.any(String),
          isOwner: false,
        },
        origin: devices.origin,
      });
      expect((await devices.bearer(body.token!))?.id).toBe(devices.makerId);
      // Settings lists no token, only the device's last use.
      expect((await devices.devices())[0]?.lastUsedAt).toBe(
        start + 10 * 60_000,
      );
      vi.setSystemTime(start + 70 * 60_000);
      await expect(devices.bearer(body.token!)).rejects.toBeInstanceOf(
        ApiTokenExpired,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes each challenge once, within a minute, from the device it was issued to", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const devices = await deviceTokens();
      await devices.open("trust");
      const refused = {
        status: 401,
        body: { error: "challenge-invalid", message: expect.any(String) },
      };
      const value = await devices.challenge();
      expect((await devices.exchange({ value })).status).toBe(200);
      expect(await devices.exchange({ value })).toEqual(refused);

      const stale = await devices.challenge();
      vi.setSystemTime(Date.now() + 60_000);
      expect(await devices.exchange({ value: stale })).toEqual(refused);

      const foreign = await devices.challenge(generateKeyPairSync("ed25519"));
      expect(await devices.exchange({ value: foreign })).toEqual(refused);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a signature from another key and a malformed request", async () => {
    const devices = await deviceTokens();
    await devices.open("trust");
    expect(
      await devices.exchange({ signer: generateKeyPairSync("ed25519") }),
    ).toEqual({
      status: 401,
      body: { error: "proof-invalid", message: expect.any(String) },
    });
    const malformed = await devices.post(DEVICE_TOKEN_PATH, {
      publicKey: "short",
    });
    expect(malformed.status).toBe(400);
    expect((await devices.post(DEVICE_TOKEN_CHALLENGE_PATH, {})).status).toBe(
      400,
    );
  });

  it("tells a device no account remembers how to become remembered", async () => {
    const devices = await deviceTokens();
    // Allowed once, the device stays unremembered.
    expect((await devices.open("once")).approved.status).toBe(200);
    const { status, body } = await devices.exchange();
    expect(status).toBe(403);
    expect(body).toEqual({
      error: "not-remembered",
      message: expect.stringContaining("Allow and remember this device"),
    });
  });

  it("asks which account when several remember the device, and --whoami lists them", async () => {
    const devices = await deviceTokens();
    const second = await signIn(devices.auth.authDurable, "second@example.com");
    const secondId = devices.idOf("second@example.com");
    expect((await devices.open("trust")).approved.status).toBe(200);
    expect(
      (await devices.open("trust", devices.key, second)).approved.status,
    ).toBe(200);
    const accounts = [
      { id: devices.makerId, displayName: expect.any(String), isOwner: false },
      { id: secondId, displayName: expect.any(String), isOwner: false },
    ];
    const ambiguous = await devices.exchange();
    expect(ambiguous).toEqual({
      status: 409,
      body: {
        error: "account-required",
        message: expect.stringContaining("--account"),
        accounts,
      },
    });
    const chosen = await devices.exchange({ account: secondId });
    expect(chosen.status).toBe(200);
    expect(chosen.body.account?.id).toBe(secondId);
    const unknown = await devices.exchange({ account: "nobody" });
    expect(unknown).toMatchObject({
      status: 404,
      body: { error: "account-not-found", accounts },
    });

    const whoami = await devices.exchange({ issue: false });
    expect(whoami).toEqual({
      status: 200,
      body: { origin: devices.origin, accounts },
    });
  });

  it("ends a device's tokens when Settings, its tab or account deletion stops trusting it", async () => {
    const devices = await deviceTokens();
    const token = async () => (await devices.exchange()).body.token!;
    await devices.open("trust");
    const fromSettings = await token();
    const [device] = await devices.devices();
    const revoked = await devices.call(`${DEVICE_TRUST_PATH}/${device!.id}`, {
      method: "DELETE",
      headers: {
        origin: devices.origin,
        "sec-fetch-site": "same-origin",
        cookie: devices.maker,
      },
    });
    expect(revoked.status).toBe(204);
    expect(await devices.bearer(fromSettings)).toBeNull();
    expect((await devices.exchange()).status).toBe(403);

    const task = await devices.open("trust");
    const fromTab = await token();
    expect((await task.control("untrust-device")).status).toBe(200);
    expect(await devices.bearer(fromTab)).toBeNull();
    expect((await devices.exchange()).status).toBe(403);

    // Deleting the account removes its tokens with it; the device is forgotten.
    await devices.open("trust");
    expect((await devices.exchange()).status).toBe(200);
    expect(
      await purgeTrustedDevices(
        devices.env.AGENT_SESSION,
        devices.origin,
        devices.makerId,
      ),
    ).toBe(true);
    expect((await devices.exchange()).status).toBe(403);
  });

  it("ends a token issued while its device's trust was being stopped", async () => {
    const devices = await deviceTokens();
    const task = await devices.open("trust");
    devices.hooks.beforeIssue = async () =>
      expect((await task.control("untrust-device")).status).toBe(200);
    expect(await devices.exchange()).toEqual({
      status: 403,
      body: { error: "not-remembered", message: expect.any(String) },
    });
    expect(
      devices.auth.authSql
        .exec<{
          count: number;
        }>("SELECT COUNT(*) AS count FROM owner_tokens WHERE source = 'device'")
        .one().count,
    ).toBe(0);
  });
});

it("exchanges a device token in either region for a device remembered in the other (#2832)", async () => {
  await withRegions(async ({ cn, overseas, send }) => {
    const auth = environment();
    const cookie = await makerOf(auth);
    cn.env.AUTH = auth.AUTH!;
    overseas.env.AUTH = auth.AUTH!;
    const key = generateKeyPairSync("ed25519");
    const publicKey = key.publicKey.export({ format: "jwk" }).x!;
    const { session } = await (
      await send(overseas.env, "/api/agent/sessions", {
        projectId: BROWSER_LAUNCH_PENDING_PROJECT,
        projectSessionId: "remembered-task",
        browserLaunch: true,
        documentIds: [],
        scopes: AgentSessionScopeSchema.options,
      })
    ).json();
    await send(overseas.env, "/api/agent/claims", {
      claimCode: session.claimCode,
    });
    const approval = await routeAgentSessionRequest(
      new Request("https://editor.example" + BROWSER_LAUNCH_PATH, {
        method: "POST",
        headers: {
          origin: "https://editor.example",
          "sec-fetch-site": "same-origin",
          "sec-fetch-mode": "same-origin",
          cookie,
        },
        body: new URLSearchParams({
          sessionId: session.sessionId,
          grant: session.launchGrant,
          approval: "trust",
          deviceKey: publicKey,
          deviceProof: sign(
            null,
            Buffer.from(
              browserLaunchProofText(
                "https://editor.example",
                session.sessionId,
                session.launchGrant,
              ),
            ),
            key.privateKey,
          ).toString("base64url"),
        }),
      }),
      cn.env,
    );
    expect(approval?.status).toBe(200);
    for (const env of [cn.env, overseas.env]) {
      const { challenge } = await (
        await send(env, DEVICE_TOKEN_CHALLENGE_PATH, { publicKey })
      ).json();
      const exchanged = await send(env, DEVICE_TOKEN_PATH, {
        publicKey,
        challenge,
        signature: sign(
          null,
          Buffer.from(
            deviceTokenProofText("https://editor.example", challenge),
          ),
          key.privateKey,
        ).toString("base64url"),
      });
      expect(exchanged.status).toBe(200);
      const { token } = await exchanged.json();
      expect(
        await ownerTokenUserOf(
          new Request("https://editor.example/api/board/changes", {
            headers: { Authorization: `Bearer ${token}` },
          }),
          auth,
        ),
      ).not.toBeNull();
    }
  });
});

type LiveEditor = ReturnType<typeof liveAgentEditor>;

it("lets a Claim session ask its editor for a review delivery", async () => {
  const { env, objects, sockets } = routedFixture();
  const post = (path: string, input: object, token?: string) =>
    routeAgentSessionRequest(
      new Request(`https://editor.example${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(input),
      }),
      env,
    );
  let pairings = 0;
  const paired = async (
    scopes: AgentSessionScope[],
    body: object = {
      apiVersion: "3.0",
      requestId: "claim-review",
      operation: "review",
    },
  ) => {
    const create = await post("/api/agent/sessions", {
      projectId: "project",
      projectSessionId: `workspace-${++pairings}`,
      documentIds: ["main"],
      scopes,
    });
    expect(create?.status).toBe(200);
    const { session } = (await create!.json()) as {
      session: { sessionId: string; claimCode: string };
    };
    const claimed = await post("/api/agent/claims", {
      claimCode: session.claimCode,
    });
    expect(claimed?.status).toBe(200);
    const { agentToken } = (await claimed!.json()) as { agentToken: string };
    const browser = editorEnd(editorFor("project", "main"), () =>
      objects.get(session.sessionId)!,
    );
    sockets.set(session.sessionId, [browser.socket]);
    const review = await post(
      `/api/agent/sessions/${session.sessionId}/files`,
      body,
      agentToken,
    );
    return { review: review!, families: browser.families };
  };
  // The editor, not the relay, decides whether this tab holds a delivery.
  const granted = await paired(["project.import", "project.download"]);
  expect(granted.families).toEqual(["file"]);
  expect(await granted.review.json()).toMatchObject({
    operation: "review",
    ok: false,
    error: { code: "REVIEW_WORKSPACE_REQUIRED" },
  });
  // A review action an adapter before 0.17.104 sends is refused unforwarded.
  const retired = await paired(["project.import", "project.download"], {
    apiVersion: "3.0",
    requestId: "claim-review-read",
    operation: "review",
    input: { action: "read" },
  });
  expect(retired.review.status).toBe(400);
  expect(retired.families).toEqual([]);
  expect(await retired.review.json()).toMatchObject({
    error: { code: "FILE_CONTENT_INVALID" },
  });
  // A review reads the netlist back, as a Project download does.
  for (const scopes of [
    ["project.download"],
    ["project.import"],
  ] satisfies AgentSessionScope[][]) {
    const ungranted = await paired(scopes);
    expect(ungranted.review.status).toBe(403);
    expect(ungranted.families).toEqual([]);
    expect(await ungranted.review.json()).toMatchObject({
      error: { code: "TOKEN_SCOPE_INSUFFICIENT" },
    });
  }
});

/** A live editor whose Project and Cell carry the session's identities. */
function editorFor(
  projectId: string,
  documentId: string,
  options: Omit<Parameters<typeof liveAgentEditor>[0] & {}, "project"> = {},
): LiveEditor {
  const project = emptyAgentProject();
  project.id = projectId;
  project.documents[0]!.id = documentId;
  project.topDocumentId = documentId;
  project.simulationFolders = [dividerFolder("divider", "Divider")];
  return liveAgentEditor({ ...options, project });
}

/**
 * The browser end of a session, as the session hook is: it takes each request
 * the relay sends over the socket, has the real editor answer it, and sends
 * the answer back in a response envelope with the hook's timing. Only the
 * envelope is this test's; every answer is the editor's own.
 */
function editorEnd(
  editor: LiveEditor,
  object: () => AgentSessionDO,
  seen: (envelope: { kind: string }) => void = () => {},
  reply: (payload: unknown) => unknown = (payload) => payload,
  /** Further fields of each response envelope, or of one answer's. */
  extra:
    | Record<string, unknown>
    | ((family: string, payload: unknown) => Record<string, unknown>) = {},
) {
  const families: string[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send(text: string) {
      const envelope = JSON.parse(text) as { kind: string; payload: unknown };
      seen(envelope);
      if (!envelope.kind.endsWith("-request")) return;
      const family = envelope.kind.slice(0, -"-request".length);
      families.push(family);
      void editorAnswer(editor, family, envelope.payload)
        .then(reply)
        .then((payload) =>
          object().webSocketMessage(
            socket,
            JSON.stringify({
              ...envelope,
              kind: `${family}-response`,
              timing: { workMs: 42, visibility: "hidden" },
              ...(typeof extra === "function" ? extra(family, payload) : extra),
              payload,
            }),
          ),
        );
    },
  } as unknown as WebSocket;
  return { socket, families };
}

async function editorAnswer(
  editor: LiveEditor,
  family: string,
  payload: unknown,
): Promise<unknown> {
  switch (family) {
    case "circuit":
      return editor.service.handle(payload);
    case "file":
      return editor.fileHost.handle(
        AgentFileResourceRequestSchema.parse(payload),
      );
    case "project":
      return editor.projectHost.handle(
        AgentProjectResourceRequestSchema.parse(payload),
      );
    case "simulation":
      return editor.simulationHost!.handle(
        AgentSimulationResourceRequestSchema.parse(payload),
      );
  }
  throw new Error(`The editor answers no ${family} request`);
}

describe("public Agent session routes", () => {
  it("answers the Agent the same whether or not the editor reports an edit (#2792)", async () => {
    const replies = [];
    for (const extra of [{}, { edit: { projectId: "project" } }]) {
      const { env, objects, sockets } = routedFixture();
      const post = async (path: string, body: unknown, token?: string) =>
        (await routeAgentSessionRequest(
          new Request(`https://editor.example${path}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify(body),
          }),
          env,
        ))!;
      const scopes: AgentSessionScope[] = ["circuit.edit.geometry"];
      const { session } = (await (
        await post("/api/agent/sessions", {
          projectSessionId: "project:1",
          projectId: "project",
          documentIds: ["main"],
          scopes,
        })
      ).json()) as { session: { sessionId: string; claimCode: string } };
      const { agentToken } = (await (
        await post("/api/agent/claims", { claimCode: session.claimCode })
      ).json()) as { agentToken: string };
      const browser = editorEnd(
        editorFor("project", "main", { scopes }),
        () => objects.get(session.sessionId)!,
        undefined,
        undefined,
        extra,
      );
      sockets.set(session.sessionId, [browser.socket]);
      const place = () =>
        post(
          `/api/agent/sessions/${session.sessionId}/circuit`,
          {
            apiVersion: "3.0",
            requestId: "place-1",
            operation: "transact",
            documentId: "main",
            transactionId: "place-1",
            expectedRevision: 0,
            edits: [
              {
                kind: "add_instance",
                instance: {
                  id: "U1",
                  symbolId: "adc",
                  placement: {
                    position: { x: 200, y: 100 },
                    rotation: 0,
                    mirror: "none",
                  },
                },
              },
            ],
          },
          agentToken,
        );
      // The first answer comes from the editor, the retry from the ledger.
      for (const response of [await place(), await place()])
        replies.push({
          report: "edit" in extra,
          status: response.status,
          headers: [...response.headers.keys()].sort(),
          editorMs: response.headers.get("x-agent-editor-ms"),
          body: await response.text(),
        });
      expect(browser.families).toEqual(["circuit"]);
    }
    expect(JSON.parse(replies[0]!.body)).toMatchObject({
      ok: true,
      revision: 1,
    });
    const answers = replies.map(({ report: _report, ...reply }) => reply);
    expect(answers.slice(2)).toEqual(answers.slice(0, 2));
  });

  it("enforces appearance grants and replays a drawing order receipt without moving twice", async () => {
    const { env, objects, sockets } = routedFixture();
    const post = async (path: string, body: unknown, token?: string) => {
      const response = await routeAgentSessionRequest(
        new Request(`https://editor.example${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        }),
        env,
      );
      if (!response) throw new Error(`No Agent route for ${path}`);
      return response.json();
    };
    const arrangement = (scopes: AgentSessionScope[]) => {
      const project = emptyAgentProject();
      project.documents[0]!.instances.push(
        ...["a", "b", "c"].map((id, index) => ({
          id,
          symbolId: "adc",
          placement: {
            position: { x: 100 + index * 20, y: 100 },
            rotation: 0 as const,
            mirror: "none" as const,
          },
        })),
      );
      return liveAgentEditor({ project, scopes });
    };
    async function claim(scopes: AgentSessionScope[]) {
      const editor = arrangement(scopes);
      const created = (await post("/api/agent/sessions", {
        projectSessionId: crypto.randomUUID(),
        projectId: editor.controller.project.id,
        documentIds: ["main"],
        scopes,
      })) as { session: { sessionId: string; claimCode: string } };
      const { sessionId, claimCode } = created.session;
      const { agentToken } = (await post("/api/agent/claims", {
        claimCode,
      })) as { agentToken: string };
      sockets.set(sessionId, [
        editorEnd(editor, () => objects.get(sessionId)!).socket,
      ]);
      return (input: unknown) =>
        post(`/api/agent/sessions/${sessionId}/circuit`, input, agentToken);
    }
    const reorder = {
      apiVersion: "3.0",
      requestId: "advance-a",
      operation: "transact",
      documentId: "main",
      expectedRevision: 0,
      transactionId: "advance-a",
      edits: [
        {
          kind: "reorder_drawing_objects",
          objectIds: ["a"],
          position: { kind: "forward" },
        },
      ],
    };
    const geometryOnly = await claim(["circuit.edit.geometry"]);
    const missingPresentation = { error: { code: "TOKEN_SCOPE_INSUFFICIENT" } };
    expect(await geometryOnly(reorder)).toMatchObject(missingPresentation);
    expect(
      await geometryOnly({
        ...reorder,
        requestId: "place-with-fill",
        edits: [
          {
            kind: "add_instance",
            instance: {
              id: "new-adc",
              symbolId: "adc",
              placement: {
                position: { x: 200, y: 100 },
                rotation: 0,
                mirror: "none",
              },
              bodyFill: { kind: "background" },
            },
          },
        ],
      }),
    ).toMatchObject(missingPresentation);

    const presentation = await claim([
      "circuit.snapshot",
      "circuit.edit.presentation",
    ]);
    const first = await presentation(reorder);
    expect(first).toMatchObject({
      ok: true,
      applied: true,
      revision: 1,
      terminalConnectivityChanged: false,
    });
    expect(await presentation(reorder)).toEqual(first);
    const snapshot = (await presentation({
      apiVersion: "3.0",
      requestId: "read-order",
      operation: "snapshot",
      documentId: "main",
      drawingPresentation: true,
    })) as {
      revision: number;
      snapshot: {
        document: { drawingOrder: Array<{ kind: string; id?: string }> };
      };
    };
    expect(snapshot.revision).toBe(1);
    expect(
      snapshot.snapshot.document.drawingOrder
        .filter((entry) => entry.kind === "instance")
        .map((entry) => entry.id),
    ).toEqual(["b", "a", "c"]);
  });

  it("relays typed simulation failures without revoking a session and replays a receipt once", async () => {
    const { env, objects, sockets } = routedFixture();
    const post = (path: string, body: unknown, token?: string) =>
      routeAgentSessionRequest(
        new Request(`https://editor.example${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        }),
        env,
      );
    const created = (await (await post("/api/agent/sessions", {
      projectSessionId: "p:sim",
      projectId: "p",
      documentIds: ["doc"],
      scopes: ["simulation.run"],
    }))!.json()) as { session: { sessionId: string; claimCode: string } };
    const claim = (await (await post("/api/agent/claims", {
      claimCode: created.session.claimCode,
    }))!.json()) as { agentToken: string };
    const id = created.session.sessionId;
    const service = new HostedSimulationService();
    const browser = editorEnd(
      editorFor("p", "doc", {
        scopes: ["simulation.run"],
        simulationService: service.fetch,
      }),
      () => objects.get(id)!,
    );
    sockets.set(id, [browser.socket]);
    const path = `/api/agent/sessions/${id}/simulation`,
      base = { apiVersion: "3.0" };
    const override = await post(
      path,
      {
        ...base,
        requestId: "unsaved",
        operation: "run",
        source: {
          kind: "project-folder",
          folderId: "divider",
          expectedStructureRevision: 0,
          variant: { environment: { temperatureC: 125 } },
        },
      },
      claim.agentToken,
    );
    expect(override!.status).toBe(400);
    expect(await override!.json()).toMatchObject({
      error: {
        code: "SIMULATION_REQUEST_INVALID",
        message: expect.stringMatching(/save.*SPICE/i),
      },
    });
    expect(browser.families).toHaveLength(0);
    expect(service.executions).toBe(0);
    // A folder the Project lacks: the editor's typed failure passes through.
    const error = await post(
      path,
      {
        ...base,
        requestId: "bad",
        operation: "prepare",
        source: {
          kind: "project-folder",
          folderId: "folder-1",
          expectedStructureRevision: 0,
        },
      },
      claim.agentToken,
    );
    expect(error!.status).toBe(200);
    expect(await error!.json()).toMatchObject({
      ok: false,
      error: { stage: "prepare" },
    });
    // The session survives it: the divider prepares, and its start runs once.
    const prepared = (await (await post(
      path,
      {
        ...base,
        requestId: "prepare",
        operation: "prepare",
        source: {
          kind: "project-folder",
          folderId: "divider",
          expectedStructureRevision: 0,
        },
      },
      claim.agentToken,
    ))!.json()) as { ok: boolean; prepared: { id: string; digest: string } };
    expect(prepared.ok).toBe(true);
    const start = {
      ...base,
      requestId: "once",
      operation: "start",
      preparedId: prepared.prepared.id,
      digest: prepared.prepared.digest,
    };
    const run = (await (await post(path, start, claim.agentToken))!.json()) as {
      ok: boolean;
      run: { id: string };
    };
    expect(run.ok).toBe(true);
    expect(
      await (await post(path, start, claim.agentToken))!.json(),
    ).toMatchObject({ ok: true, run: { id: run.run.id } });
    expect(browser.families).toEqual([
      "simulation",
      "simulation",
      "simulation",
    ]);
    // The start's receipt comes back once the run is accepted; its execution
    // reaches the simulator just after. The repeated start never reached the
    // editor (three requests above), so it cannot add a second execution.
    await expect.poll(() => service.executions).toBe(1);
    expect(
      (await post(path, { ...start, requestId: "other" }, "wrong-token"))!
        .status,
    ).toBe(401);
    expect(browser.families).toHaveLength(3);
  });
  it("publishes the exact Agent API contract", async () => {
    const { env } = routedFixture();
    const response = await routeAgentSessionRequest(
      new Request("https://editor.example/api/agent/openapi.json"),
      env,
    );
    expect(response?.status).toBe(200);
    const contract = await response!.json();
    expect(contract).toMatchObject({
      openapi: "3.1.0",
      paths: {
        "/api/agent/claims": { post: { operationId: "agentClaimRedeem" } },
      },
    });
  });

  it("publishes the small static Agent Kit without creating another API operation", async () => {
    const { env } = routedFixture();
    const response = await routeAgentSessionRequest(
      new Request("https://editor.example/api/agent/kit"),
      env,
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    const kit = (await response!.json()) as AgentOperatingKit;
    expect(kit).toEqual(agentOperatingKit);
  });

  it.each([false, true])(
    "publishes a compact versioned MCP bootstrap manifest with npm=%s",
    async (npmPublished) => {
      const original = mcpDistribution.npmPublished;
      mcpDistribution.npmPublished = npmPublished;
      try {
        const { env } = routedFixture();
        const response = await routeAgentSessionRequest(
          new Request("https://editor.example/api/agent/mcp-manifest.json"),
          env,
        );
        expect(response?.status).toBe(200);
        expect(response?.headers.get("cache-control")).toBe(
          "public, max-age=300",
        );
        const manifest = (await response!.json()) as AgentMcpBootstrapManifest;
        const serverName = agentMcpServerName("https://editor.example");
        expect(serverName).toMatch(/^analog-canvas-[0-9a-f]{16}$/u);
        expect(manifest).toMatchObject({
          format: AGENT_MCP_BOOTSTRAP_FORMAT,
          name: serverName,
          version: mcpDistribution.version,
          fallback: {
            kitUrl: "https://editor.example/api/agent/kit",
            openApiUrl: "https://editor.example/api/agent/openapi.json",
          },
        });
        expect(manifest.launch.args.join(" ")).toContain(
          npmPublished
            ? `${mcpDistribution.packageName}@${mcpDistribution.version}`
            : mcpDistribution.release.asset,
        );
        expect(manifest.installation.command).toContain(
          '--install --origin "https://editor.example" --host config',
        );
        expect(manifest.hosts.codex.command).toContain(
          '--origin "https://editor.example" --host codex',
        );
        expect(manifest.launch.env.ANALOG_CANVAS_API_URL).toBe(
          "https://editor.example",
        );
        expect(manifest.hosts.cursor.config.mcpServers[serverName]).toEqual(
          manifest.launch,
        );
      } finally {
        mcpDistribution.npmPublished = original;
      }
    },
  );

  it("gives the declared minimum adapter release in the manifest, and none when unset", async () => {
    const { env } = routedFixture();
    const manifest = async () =>
      (await (await routeAgentSessionRequest(
        new Request("https://editor.example/api/agent/mcp-manifest.json"),
        env,
      ))!.json()) as AgentMcpBootstrapManifest;
    await withMinimumAdapter("0.17.110", async () => {
      await withMinimumAdapter("0.17.111", async () => {
        expect((await manifest()).minimumVersion).toBe("0.17.111");
      });
      expect((await manifest()).minimumVersion).toBe("0.17.110");
    });
    await withMinimumAdapter(undefined, async () => {
      expect(await manifest()).not.toHaveProperty("minimumVersion");
    });
    await withMinimumAdapter("0.17.120", async () => {
      expect(await manifest()).toMatchObject({
        format: AGENT_MCP_BOOTSTRAP_FORMAT,
        version: mcpDistribution.version,
        minimumVersion: "0.17.120",
      });
    });
  });

  it("names each site's MCP server apart in every host entry", async () => {
    const { env } = routedFixture();
    const names = await Promise.all(
      ["https://analog-canvas.example", "http://localhost:18082"].map(
        async (origin) => {
          const response = await routeAgentSessionRequest(
            new Request(`${origin}/api/agent/mcp-manifest.json`),
            env,
          );
          const manifest =
            (await response!.json()) as AgentMcpBootstrapManifest;
          expect(Object.keys(manifest.hosts.cursor.config.mcpServers)).toEqual([
            manifest.name,
          ]);
          return manifest.name;
        },
      ),
    );
    expect(names).toEqual([
      agentMcpServerName("https://analog-canvas.example"),
      agentMcpServerName("http://localhost:18082"),
    ]);
    expect(names[0]).not.toBe(names[1]);
  });

  it("allows only one concurrent creation for a session object", async () => {
    const storage = new MemoryStorage();
    const object = new AgentSessionDO(
      { storage },
      { AGENT_ALLOWED_ORIGIN: "https://editor.example" },
    );
    const body = JSON.stringify({
      sessionId: "fixed-session",
      projectSessionId: "project:1",
      projectId: "project",
      documentIds: ["document-main"],
      scopes: ["circuit.snapshot"],
    });
    const [first, second] = await Promise.all([
      object.fetch(
        new Request("https://agent-session.internal/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      ),
      object.fetch(
        new Request("https://agent-session.internal/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      ),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
  });

  it("preserves a claimed session when its editor is detached without a page exit", async () => {
    const { env } = routedFixture();
    const origin = "https://editor.example";
    const call = (path: string, init?: RequestInit) =>
      routeAgentSessionRequest(new Request(origin + path, init), env);
    const post = (body: unknown) => ({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const created = await call(
      "/api/agent/sessions",
      post({
        projectSessionId: "project:recover",
        projectId: "project",
        documentIds: ["document-main"],
        scopes: ["circuit.snapshot"],
      }),
    );
    const { session } = await created!.json();
    const claimed = await call(
      "/api/agent/claims",
      post({ claimCode: session.claimCode }),
    );
    const { agentToken } = await claimed!.json();
    const path = `/api/agent/sessions/${session.sessionId}`;
    const headers = { authorization: `Bearer ${agentToken}` };

    expect(
      (await call(`${path}/detached-editor`, { method: "DELETE", headers }))
        ?.status,
    ).toBe(409);
    const status = await call(`${path}/status`, { headers });
    expect(await status!.json()).toMatchObject({
      ok: true,
      authorization: "active",
      editor: "detached",
    });
  });

  it("gates the File Resource independently from Circuit edit scopes", async () => {
    const { env } = routedFixture();
    const createdResponse = await routeAgentSessionRequest(
      new Request("https://editor.example/api/agent/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectSessionId: "project:files",
          projectId: "project",
          documentIds: ["document-main"],
          scopes: ["project.download"],
        }),
      }),
      env,
    );
    const created = (await createdResponse!.json()) as {
      session: { sessionId: string; claimCode: string };
    };
    const claimResponse = await routeAgentSessionRequest(
      new Request("https://editor.example/api/agent/claims", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ claimCode: created.session.claimCode }),
      }),
      env,
    );
    const claim = (await claimResponse!.json()) as { agentToken: string };
    const response = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${created.session.sessionId}/files`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${claim.agentToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            apiVersion: "3.0",
            requestId: "not-visual-download",
            operation: "download",
            artifact: "svg",
            documentId: "document-main",
          }),
        },
      ),
      env,
    );
    expect(response?.status).toBe(403);
    expect(await response!.json()).toMatchObject({
      error: { code: "TOKEN_SCOPE_INSUFFICIENT" },
    });
  });

  it("tags new sessions with their site and refuses another site's Claim and connector", async () => {
    const { env, objects } = routedFixture();
    const route = (origin: string, path: string, body: unknown) =>
      routeAgentSessionRequest(
        new Request(`${origin}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        env,
      );
    const created = (await (await route(
      "https://editor.example",
      "/api/agent/sessions",
      {
        projectSessionId: "project:site",
        projectId: "project",
        documentIds: ["document-main"],
        scopes: ["circuit.snapshot"],
      },
    ))!.json()) as { session: { sessionId: string; claimCode: string } };
    const { sessionId, claimCode } = created.session;
    expect(sessionId).toMatch(
      new RegExp(`^${agentSiteTag("https://editor.example")}_[0-9a-f-]{36}$`),
    );

    const elsewhere = await route(
      "http://localhost:18082",
      "/api/agent/claims",
      {
        claimCode,
      },
    );
    expect(elsewhere!.status).toBe(421);
    const refusal = (await elsewhere!.json()) as {
      error: { code: string; message: string };
    };
    expect(refusal.error.code).toBe("CLAIM_WRONG_SITE");
    expect(refusal.error.message).toContain("http://localhost:18082");
    expect(refusal.error.message).toContain("copied connection message");
    // Refused before any session object is addressed.
    expect([...objects.keys()]).toEqual([sessionId]);

    const claimed = await route("https://editor.example", "/api/agent/claims", {
      claimCode,
    });
    expect(claimed!.status).toBe(200);
    const { connectorToken } = (await claimed!.json()) as {
      connectorToken: string;
    };
    const resumedElsewhere = await route(
      "http://localhost:18082",
      "/api/agent/connectors/resume",
      { sessionId, connectorToken },
    );
    expect(resumedElsewhere!.status).toBe(421);
    expect(await resumedElsewhere!.json()).toMatchObject({
      ok: false,
      error: { code: "CLAIM_WRONG_SITE" },
    });
  });

  it("treats loopback names as one site and keeps legacy untagged sessions working anywhere", async () => {
    const { env } = routedFixture();
    const route = (origin: string, path: string, body: unknown) =>
      routeAgentSessionRequest(
        new Request(`${origin}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        env,
      );
    const local = (await (await route(
      "http://127.0.0.1:5173",
      "/api/agent/sessions",
      {
        projectSessionId: "project:loopback",
        projectId: "project",
        documentIds: ["document-main"],
        scopes: ["circuit.snapshot"],
      },
    ))!.json()) as { session: { claimCode: string } };
    expect(
      (await route("http://localhost:5173", "/api/agent/claims", {
        claimCode: local.session.claimCode,
      }))!.status,
    ).toBe(200);

    // A session created before site tags has a bare UUID.
    const legacyId = crypto.randomUUID();
    const legacy = (await (
      await env.AGENT_SESSION.getByName(legacyId).fetch(
        "https://agent-session.internal/create",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sessionId: legacyId,
            projectSessionId: "project:legacy",
            projectId: "project",
            documentIds: ["document-main"],
            scopes: ["circuit.snapshot"],
          }),
        },
      )
    ).json()) as { session: { claimCode: string } };
    const claimed = await route("http://localhost:18082", "/api/agent/claims", {
      claimCode: `${legacyId}.${legacy.session.claimCode}`,
    });
    expect(claimed!.status).toBe(200);
    const { connectorToken } = (await claimed!.json()) as {
      connectorToken: string;
    };
    expect(
      (await route(
        "https://another-site.example",
        "/api/agent/connectors/resume",
        { sessionId: legacyId, connectorToken },
      ))!.status,
    ).toBe(200);
  });

  it("refuses a reused Claim, answers its redeemer's retry and reports the takeover", async () => {
    const { env } = routedFixture();
    const route = (path: string, body: unknown, key?: string) =>
      routeAgentSessionRequest(
        new Request(`https://editor.example${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(key ? { "x-agent-redemption": key } : {}),
          },
          body: JSON.stringify(body),
        }),
        env,
      );
    const created = (await (await route("/api/agent/sessions", {
      projectSessionId: "project:single-use",
      projectId: "project",
      documentIds: ["document-main"],
      scopes: ["circuit.snapshot"],
    }))!.json()) as { session: { sessionId: string; claimCode: string } };
    const { sessionId, claimCode } = created.session;
    type Credentials = { agentToken: string; connectorToken: string };
    const first = await route(
      "/api/agent/claims",
      { claimCode },
      "chat-one-key-0001",
    );
    expect(first!.status).toBe(200);
    const original = (await first!.json()) as Credentials;

    const second = await route(
      "/api/agent/claims",
      { claimCode },
      "chat-two-key-0002",
    );
    expect(second!.status).toBe(409);
    expect(await second!.json()).toMatchObject({
      ok: false,
      error: {
        code: "CLAIM_ALREADY_REDEEMED",
        message: expect.stringContaining("matching connector"),
      },
    });
    const status = (token: string) =>
      routeAgentSessionRequest(
        new Request(
          `https://editor.example/api/agent/sessions/${sessionId}/status`,
          { headers: { authorization: `Bearer ${token}` } },
        ),
        env,
      );
    // The refused chat displaced nobody.
    expect((await status(original.agentToken))!.status).toBe(200);

    const retry = await route(
      "/api/agent/claims",
      { claimCode },
      "chat-one-key-0001",
    );
    expect(retry!.status).toBe(200);
    const replacement = (await retry!.json()) as Credentials;
    expect(replacement.agentToken).not.toBe(original.agentToken);

    const replacedBearer = await status(original.agentToken);
    expect(replacedBearer!.status).toBe(409);
    expect(await replacedBearer!.json()).toMatchObject({
      error: { code: "SESSION_TAKEN_OVER" },
    });
    const replacedConnector = await route("/api/agent/connectors/resume", {
      sessionId,
      connectorToken: original.connectorToken,
    });
    expect(replacedConnector!.status).toBe(409);
    expect(await replacedConnector!.json()).toMatchObject({
      error: { code: "SESSION_TAKEN_OVER" },
    });
    expect((await status(replacement.agentToken))!.status).toBe(200);
  });

  it("tells the editor which adapter release paired on each claim and resume (#1844)", async () => {
    onTestFinished(setMinimumAdapter(undefined));
    const { env, sockets, storages } = routedFixture();
    const route = (path: string, body: unknown, version?: string) =>
      routeAgentSessionRequest(
        new Request(`https://editor.example${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(version ? { "x-agent-adapter-version": version } : {}),
          },
          body: JSON.stringify(body),
        }),
        env,
      );
    const created = (await (await route("/api/agent/sessions", {
      projectSessionId: "project:adapter",
      projectId: "project",
      documentIds: ["document-main"],
      scopes: ["circuit.snapshot"],
    }))!.json()) as { session: { sessionId: string; claimCode: string } };
    const id = created.session.sessionId;
    const events: unknown[] = [];
    sockets.set(id, [
      {
        readyState: WebSocket.OPEN,
        send: (text: string) => events.push(JSON.parse(text).payload),
      } as unknown as WebSocket,
    ]);
    const adapterEvents = () =>
      events.filter(
        (event) => (event as { type: string }).type === "agent.adapter",
      );
    const claim = (await (await route(
      "/api/agent/claims",
      { claimCode: created.session.claimCode },
      "0.17.83",
    ))!.json()) as { connectorToken: string };
    expect(adapterEvents()).toEqual([
      { type: "agent.adapter", sessionId: id, version: "0.17.83" },
    ]);
    expect(storages.get(id)!.values.get("agent-adapter-version")).toBe(
      "0.17.83",
    );
    // An adapter naming no release, or a malformed one, is shown as unknown.
    const resumed = await route(
      "/api/agent/connectors/resume",
      { sessionId: id, connectorToken: claim.connectorToken },
      "latest",
    );
    expect(resumed!.status).toBe(200);
    expect(await resumed!.json()).toMatchObject({
      ok: true,
      sessionId: id,
      connectorToken: claim.connectorToken,
    });
    expect(adapterEvents()).toEqual([
      { type: "agent.adapter", sessionId: id, version: "0.17.83" },
      { type: "agent.adapter", sessionId: id },
    ]);
    expect(storages.get(id)!.values.get("agent-adapter-version")).toBeNull();
  });

  it("tells the editor the release an adapter has downloaded for its next launch (#2814)", async () => {
    onTestFinished(setMinimumAdapter(undefined));
    const { env, sockets, storages } = routedFixture();
    const route = (path: string, body: unknown, headers: object = {}) =>
      routeAgentSessionRequest(
        new Request(`https://editor.example${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        }),
        env,
      );
    const created = (await (await route("/api/agent/sessions", {
      projectSessionId: "project:staged",
      projectId: "project",
      documentIds: ["document-main"],
      scopes: ["circuit.snapshot"],
    }))!.json()) as { session: { sessionId: string; claimCode: string } };
    const id = created.session.sessionId;
    const events: unknown[] = [];
    sockets.set(id, [
      {
        readyState: WebSocket.OPEN,
        send: (text: string) => events.push(JSON.parse(text).payload),
      } as unknown as WebSocket,
    ]);
    const adapterEvents = () =>
      events.filter(
        (event) => (event as { type: string }).type === "agent.adapter",
      );
    const installation = {
      processId: crypto.randomUUID(),
      auto: "off",
      installed: "0.17.142",
      next: "0.17.142",
    };
    const claim = (await (await route(
      "/api/agent/claims",
      { claimCode: created.session.claimCode },
      {
        "x-agent-adapter-state": JSON.stringify(installation),
        "x-agent-adapter-version": "0.17.141",
        "x-agent-adapter-staged": "0.17.142",
      },
    ))!.json()) as { connectorToken: string; agentToken: string };
    expect(adapterEvents()).toEqual([
      {
        type: "agent.adapter",
        sessionId: id,
        installation,
        version: "0.17.141",
        staged: "0.17.142",
      },
    ]);
    expect(storages.get(id)!.values.get("agent-adapter-staged")).toBe(
      "0.17.142",
    );
    const recovered = { ...installation, next: "0.17.141", failed: "0.17.142" };
    const report = (token: string, processId = recovered.processId) =>
      route(
        "/api/agent/sessions/" + id + "/adapter",
        {},
        {
          authorization: "Bearer " + token,
          "x-agent-adapter-version": "0.17.141",
          "x-agent-adapter-state": JSON.stringify({ ...recovered, processId }),
        },
      );
    expect((await report("wrong"))?.ok).toBe(false);
    expect((await report(claim.agentToken, crypto.randomUUID()))?.status).toBe(
      409,
    );
    expect(adapterEvents()).toHaveLength(1);
    expect((await report(claim.agentToken))?.ok).toBe(true);
    expect(adapterEvents().at(-1)).toEqual({
      type: "agent.adapter",
      sessionId: id,
      version: "0.17.141",
      installation: recovered,
    });
    // A malformed staged release, or none, is not shown.
    await route(
      "/api/agent/connectors/resume",
      { sessionId: id, connectorToken: claim.connectorToken },
      {
        "x-agent-adapter-version": "0.17.142",
        "x-agent-adapter-staged": "next",
      },
    );
    expect(adapterEvents().at(-1)).toEqual({
      type: "agent.adapter",
      sessionId: id,
      version: "0.17.142",
    });
    expect(storages.get(id)!.values.get("agent-adapter-staged")).toBeNull();
  });

  it("refuses an adapter below the minimum before redemption, keeping the Claim and connector (#2812)", async () => {
    const { env, sockets, storages } = routedFixture();
    const installation = {
      processId: crypto.randomUUID(),
      auto: "off",
      installed: "0.17.138",
      next: "0.17.138",
    };
    const route = (path: string, body: unknown, version?: string) =>
      routeAgentSessionRequest(
        new Request(`https://editor.example${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(version === "0.17.119"
              ? { "x-agent-adapter-state": JSON.stringify(installation) }
              : {}),
            ...(version ? { "x-agent-adapter-version": version } : {}),
          },
          body: JSON.stringify(body),
        }),
        env,
      );
    const created = (await (await route("/api/agent/sessions", {
      projectSessionId: "project:minimum",
      projectId: "project",
      documentIds: ["document-main"],
      scopes: ["circuit.snapshot"],
    }))!.json()) as { session: { sessionId: string; claimCode: string } };
    const id = created.session.sessionId;
    const events: unknown[] = [];
    sockets.set(id, [
      {
        readyState: WebSocket.OPEN,
        send: (text: string) => events.push(JSON.parse(text).payload),
      } as unknown as WebSocket,
    ]);
    const adapterEvents = () =>
      events.filter(
        (event) => (event as { type: string }).type === "agent.adapter",
      );
    const refusal = {
      ok: false,
      error: {
        code: "ADAPTER_UPDATE_REQUIRED",
        minimumVersion: "0.17.120",
        manifestUrl: "https://editor.example/api/agent/mcp-manifest.json",
      },
    };

    await withMinimumAdapter("0.17.120", async () => {
      // Only a valid credential earns the refusal: a wrong Claim or connector
      // is answered as before and tells the editor nothing.
      const wrongClaim = await route(
        "/api/agent/claims",
        { claimCode: `${id}.not-the-code` },
        "0.17.119",
      );
      expect(wrongClaim!.status).toBe(401);
      expect(await wrongClaim!.json()).toMatchObject({
        error: { code: "CLAIM_INVALID" },
      });
      const wrongConnector = await route(
        "/api/agent/connectors/resume",
        { sessionId: id, connectorToken: "not-a-connector" },
        "0.17.119",
      );
      expect(wrongConnector!.status).toBe(401);
      expect(adapterEvents()).toEqual([]);

      const refused = await route(
        "/api/agent/claims",
        { claimCode: created.session.claimCode },
        "0.17.119",
      );
      expect(refused!.status).toBe(426);
      const body = (await refused!.json()) as {
        error: { message: string; nextAction: string };
      };
      expect(body).toMatchObject(refusal);
      // Existing adapters show only the message, so it names the way out.
      expect(body.error.message).toContain("0.17.119");
      expect(body.error.message).toContain(refusal.error.manifestUrl);
      expect(body.error.nextAction).toContain(refusal.error.manifestUrl);
      // The waiting editor learns which release was refused; nothing paired.
      expect(adapterEvents()).toEqual([
        {
          type: "agent.adapter",
          sessionId: id,
          version: "0.17.119",
          installation,
          required: "0.17.120",
        },
      ]);
      expect(storages.get(id)!.values.has("agent-adapter-version")).toBe(false);

      // The same Claim still pairs an adapter at the minimum.
      const claimed = await route(
        "/api/agent/claims",
        { claimCode: created.session.claimCode },
        "0.17.120",
      );
      expect(claimed!.status).toBe(200);
      const { connectorToken } = (await claimed!.json()) as {
        connectorToken: string;
      };
      expect(adapterEvents().at(-1)).toEqual({
        type: "agent.adapter",
        sessionId: id,
        version: "0.17.120",
      });

      const refusedResume = await route(
        "/api/agent/connectors/resume",
        { sessionId: id, connectorToken },
        "0.9.200",
      );
      expect(refusedResume!.status).toBe(426);
      expect(await refusedResume!.json()).toMatchObject(refusal);
      expect(storages.get(id)!.values.get("agent-adapter-version")).toBe(
        "0.17.120",
      );
      // The connector survives the refusal.
      const resumed = await route(
        "/api/agent/connectors/resume",
        { sessionId: id, connectorToken },
        "0.17.138",
      );
      expect(resumed!.status).toBe(200);
      // A request naming no release (raw HTTP Kit, scripts) is unaffected.
      const unnamed = await route("/api/agent/connectors/resume", {
        sessionId: id,
        connectorToken,
      });
      expect(unnamed!.status).toBe(200);
    });
  });

  it("does not reopen a revoked browser session from a retained editor proof", async () => {
    const storage = new MemoryStorage();
    const object = new AgentSessionDO(
      { storage },
      { AGENT_ALLOWED_ORIGIN: "https://editor.example" },
    );
    const createdResponse = await object.fetch(
      new Request("https://agent-session.internal/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "session-terminal",
          projectSessionId: "project:1",
          projectId: "project",
          documentIds: ["document-main"],
          scopes: ["circuit.snapshot"],
        }),
      }),
    );
    const created = (await createdResponse.json()) as {
      session: { editorSecret: string };
    };
    const revoked = await object.fetch(
      new Request("https://agent-session.internal/control", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-editor-secret": created.session.editorSecret,
        },
        body: JSON.stringify({ action: "revoke" }),
      }),
    );
    expect(revoked.status).toBe(200);

    const reconnect = await object.fetch(
      new Request("https://agent-session.internal/editor", {
        headers: {
          upgrade: "websocket",
          "sec-websocket-protocol": `icm-agent-session, ${created.session.editorSecret}`,
        },
      }),
    );
    expect(reconnect.status).toBe(409);
    expect(await reconnect.json()).toMatchObject({
      error: { code: "SESSION_REVOKED" },
    });
  });

  it("retains only a bounded replacement reason across relay restart", async () => {
    const storage = new MemoryStorage();
    const object = new AgentSessionDO({ storage }, {});
    const created = (await (
      await object.fetch(
        new Request("https://agent-session.internal/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sessionId: "replaced",
            projectSessionId: "project:1",
            projectId: "project",
            documentIds: ["document-main"],
            scopes: ["circuit.snapshot"],
          }),
        }),
      )
    ).json()) as { session: { editorSecret: string } };
    const response = await object.fetch(
      new Request("https://agent-session.internal/control", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-editor-secret": created.session.editorSecret,
        },
        body: JSON.stringify({ action: "replace-project" }),
      }),
    );
    expect(response.status).toBe(200);
    await object.webSocketClose();
    expect([...storage.values.keys()]).toEqual(["project-replaced-until"]);
    const restarted = new AgentSessionDO({ storage }, {});
    for (const path of ["status", "resume-connector", "editor"]) {
      const result = await restarted.fetch(
        new Request(`https://agent-session.internal/${path}`),
      );
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({
        error: { code: "PROJECT_REPLACED" },
      });
    }
    const deadline = storage.alarm!;
    const now = vi.spyOn(Date, "now").mockReturnValue(deadline + 1);
    try {
      await restarted.alarm();
      expect(storage.values.size).toBe(0);
    } finally {
      now.mockRestore();
    }
  });

  it("renews on presence only with the editor attached, and on Keep connected", async () => {
    let sockets: WebSocket[] = [];
    const object = new AgentSessionDO(
      { storage: new MemoryStorage(), getWebSockets: () => sockets },
      {},
    );
    const created = (await (
      await object.fetch(
        new Request("https://agent-session.internal/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sessionId: "present",
            projectSessionId: "project:1",
            projectId: "project",
            documentIds: ["document-main"],
            scopes: ["circuit.snapshot"],
          }),
        }),
      )
    ).json()) as { session: { editorSecret: string } };
    const control = async (action: string) =>
      (await (
        await object.fetch(
          new Request("https://agent-session.internal/control", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-editor-secret": created.session.editorSecret,
            },
            body: JSON.stringify({ action }),
          }),
        )
      ).json()) as { renewed: boolean; expiresAt: string };
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start + 20 * 60_000);
    try {
      // A tab no longer attached is not a person present.
      expect(await control("presence")).toMatchObject({ renewed: false });
      const send = vi.fn();
      sockets = [{ readyState: WebSocket.OPEN, send } as unknown as WebSocket];
      expect(await control("presence")).toMatchObject({
        renewed: true,
        expiresAt: new Date(start + 50 * 60_000).toISOString(),
      });
      // The editor hears the new deadline, as after any renewal.
      expect(String(send.mock.calls.at(-1)?.[0])).toContain("session.renewed");
      // Keep connected is the person's own choice, attached or not.
      sockets = [];
      clock.mockReturnValue(start + 45 * 60_000);
      expect(await control("keep-alive")).toMatchObject({
        renewed: true,
        expiresAt: new Date(start + 75 * 60_000).toISOString(),
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("acknowledges the editor close handshake so the browser can reconnect", async () => {
    const close = vi.fn();
    const socket = {
      readyState: WebSocket.CLOSING,
      close,
    } as unknown as WebSocket;
    const object = new AgentSessionDO(
      { storage: new MemoryStorage(), getWebSockets: () => [] },
      {},
    );
    await object.webSocketClose(socket);
    expect(close).toHaveBeenCalledOnce();
  });

  it("does not mark the editor offline when a replacement socket is open", async () => {
    const storage = new MemoryStorage();
    const replacement = { readyState: WebSocket.OPEN } as WebSocket;
    const object = new AgentSessionDO(
      { storage, getWebSockets: () => [replacement] },
      { AGENT_ALLOWED_ORIGIN: "https://editor.example" },
    );
    const put = vi.spyOn(storage, "put");
    await object.webSocketClose({ readyState: WebSocket.CLOSED } as WebSocket);
    expect(put).not.toHaveBeenCalled();
  });

  it("fails a request owned by the replaced editor socket without waiting for its timeout", async () => {
    const { env, objects, sockets } = routedFixture();
    const createdResponse = await routeAgentSessionRequest(
      new Request("https://editor.example/api/agent/sessions", {
        method: "POST",
        headers: {
          origin: "https://editor.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          projectSessionId: "project:replacement",
          projectId: "project",
          documentIds: ["document-main"],
          scopes: ["circuit.snapshot"],
        }),
      }),
      env,
    );
    const created = (await createdResponse!.json()) as {
      session: { sessionId: string; claimCode: string };
    };
    const claimResponse = await routeAgentSessionRequest(
      new Request("https://editor.example/api/agent/claims", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ claimCode: created.session.claimCode }),
      }),
      env,
    );
    const claim = (await claimResponse!.json()) as { agentToken: string };
    let forwarded!: () => void;
    const wasForwarded = new Promise<void>((resolve) => {
      forwarded = resolve;
    });
    const oldSocket = {
      readyState: WebSocket.OPEN,
      send: () => forwarded(),
      close: vi.fn(),
    } as unknown as WebSocket;
    sockets.set(created.session.sessionId, [oldSocket]);
    const responsePromise = routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${created.session.sessionId}/circuit`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${claim.agentToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            apiVersion: "3.0",
            requestId: "request-on-old-socket",
            operation: "snapshot",
            documentId: "document-main",
          }),
        },
      ),
      env,
    );
    await wasForwarded;
    const replacement = {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
    } as unknown as WebSocket;
    sockets.set(created.session.sessionId, [oldSocket, replacement]);

    await objects.get(created.session.sessionId)!.webSocketClose(oldSocket);

    const response = await responsePromise;
    expect(response?.status).toBe(503);
    expect(await response!.json()).toMatchObject({
      error: {
        code: "EDITOR_DISCONNECTED",
        message: expect.stringContaining("outcome is unknown"),
      },
    });
    for (const name of [
      "server",
      "restore",
      "pre-forward",
      "forward",
      "post-forward",
    ])
      expect(
        Number(response!.headers.get(`x-agent-${name}-ms`)),
      ).toBeGreaterThanOrEqual(0);
    expect(response!.headers.has("x-agent-forward-ms")).toBe(true);
  });

  it("acknowledges a session-bound browser heartbeat outside business dispatch", async () => {
    const storage = new MemoryStorage();
    const object = new AgentSessionDO(
      { storage },
      { AGENT_ALLOWED_ORIGIN: "https://editor.example" },
    );
    await object.fetch(
      new Request("https://agent-session.internal/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "session-heartbeat",
          projectSessionId: "project:1",
          projectId: "project",
          documentIds: ["document-main"],
          scopes: ["circuit.snapshot"],
        }),
      }),
    );
    const send = vi.fn();
    await object.webSocketMessage(
      { send, readyState: WebSocket.OPEN } as unknown as WebSocket,
      JSON.stringify({
        protocolVersion: "1.0",
        sessionId: "session-heartbeat",
        kind: "heartbeat",
        nonce: "heartbeat-1",
        projectId: "project",
        documentIds: ["document-main", "new-cell"],
      }),
    );

    expect(await storage.get(SESSION_STATE_KEY)).toMatchObject({
      documentIds: ["document-main", "new-cell"],
    });
    expect(send).toHaveBeenCalledOnce();
    expect(JSON.parse(send.mock.calls[0]![0] as string)).toEqual({
      protocolVersion: "1.0",
      sessionId: "session-heartbeat",
      kind: "heartbeat-ack",
      nonce: "heartbeat-1",
    });
    const before = await storage.get<{ expiresAt: number }>(SESSION_STATE_KEY);
    // Opening another Cell leads the roster with it, and is no activity.
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    await object.webSocketMessage(
      { send, readyState: WebSocket.OPEN } as unknown as WebSocket,
      JSON.stringify({
        protocolVersion: "1.0",
        sessionId: "session-heartbeat",
        kind: "heartbeat",
        nonce: "opened-new-cell",
        projectId: "project",
        documentIds: ["new-cell", "document-main"],
      }),
    );
    now.mockRestore();
    expect(await storage.get(SESSION_STATE_KEY)).toMatchObject({
      documentIds: ["new-cell", "document-main"],
      expiresAt: before!.expiresAt,
    });
    const heartbeat = {
      protocolVersion: "1.0",
      sessionId: "session-heartbeat",
      kind: "heartbeat",
      nonce: "context-2",
      contextRevision: "gallery",
      projectId: "no-active-project",
      documentIds: [],
    };
    await object.webSocketMessage(
      { send, readyState: WebSocket.OPEN } as unknown as WebSocket,
      JSON.stringify(heartbeat),
    );
    expect(await storage.get(SESSION_STATE_KEY)).toMatchObject({
      contextRevision: "gallery",
      documentIds: [],
      expiresAt: before!.expiresAt,
    });
    // A closing transport cannot resurrect its old Project roster.
    await object.webSocketMessage(
      { send, readyState: WebSocket.CLOSED } as unknown as WebSocket,
      JSON.stringify({
        ...heartbeat,
        contextRevision: "old",
        documentIds: ["old-cell"],
      }),
    );
    expect(await storage.get(SESSION_STATE_KEY)).toMatchObject({
      contextRevision: "gallery",
      documentIds: [],
    });
  });

  it("tells an Agent naming a Cell of the tab's previous Project how to follow it (#2291)", async () => {
    const { env, objects, sockets } = routedFixture();
    const createdResponse = await routeAgentSessionRequest(
      new Request("https://editor.example/api/agent/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectSessionId: "project:follow",
          projectId: "gallery-ag-1744",
          documentIds: ["ag-1744-main"],
          scopes: ["circuit.snapshot"],
        }),
      }),
      env,
    );
    const created = (await createdResponse!.json()) as {
      session: { sessionId: string; claimCode: string };
    };
    const { sessionId } = created.session;
    const claimResponse = await routeAgentSessionRequest(
      new Request("https://editor.example/api/agent/claims", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ claimCode: created.session.claimCode }),
      }),
      env,
    );
    const { agentToken } = (await claimResponse!.json()) as {
      agentToken: string;
    };
    // The paired tab opens another Gallery circuit.
    const socket = {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
    } as unknown as WebSocket;
    sockets.set(sessionId, [socket]);
    await objects.get(sessionId)!.webSocketMessage(
      socket,
      JSON.stringify({
        protocolVersion: "1.0",
        sessionId,
        kind: "heartbeat",
        nonce: "opened-ag-1755",
        contextRevision: "context-ag-1755",
        projectId: "gallery-ag-1755",
        documentIds: ["ag-1755-main"],
      }),
    );
    const snapshot = (headers: Record<string, string>) =>
      routeAgentSessionRequest(
        new Request(
          `https://editor.example/api/agent/sessions/${sessionId}/circuit`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${agentToken}`,
              "content-type": "application/json",
              ...headers,
            },
            body: JSON.stringify({
              apiVersion: "3.0",
              requestId: crypto.randomUUID(),
              operation: "snapshot",
              documentId: "ag-1744-main",
            }),
          },
        ),
        env,
      );

    // A client still on the old context is told to read the new one, which
    // its client does before the next call.
    const behind = await snapshot({ "x-agent-context": "context-ag-1744" });
    expect(behind?.status).toBe(409);
    expect(await behind!.json()).toMatchObject({
      error: {
        code: "PROJECT_CONTEXT_STALE",
        message: expect.stringContaining("connect()"),
      },
    });
    // One that read it yet names the old Cell learns how to follow the tab.
    const stale = await snapshot({ "x-agent-context": "context-ag-1755" });
    expect(stale?.status).toBe(403);
    expect(await stale!.json()).toMatchObject({
      error: {
        code: "TOKEN_SCOPE_INSUFFICIENT",
        message: expect.stringMatching(
          /Its Cell IDs: ag-1755-main\. Call connect\(\)/u,
        ),
      },
    });
    const status = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${sessionId}/status`,
        { headers: { authorization: `Bearer ${agentToken}` } },
      ),
      env,
    );
    expect(await status!.json()).toMatchObject({
      projectId: "gallery-ag-1755",
      documentIds: ["ag-1755-main"],
    });
  });

  it("keeps an idle Agent event stream alive with SSE comments", async () => {
    const storage = new MemoryStorage();
    const object = new AgentSessionDO(
      { storage },
      { AGENT_ALLOWED_ORIGIN: "https://editor.example" },
    );
    const createdResponse = await object.fetch(
      new Request("https://agent-session.internal/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "session-events",
          projectSessionId: "project:1",
          projectId: "project",
          documentIds: ["document-main"],
          scopes: ["circuit.snapshot"],
        }),
      }),
    );
    const created = (await createdResponse.json()) as {
      session: { claimCode: string };
    };
    const claimResponse = await object.fetch(
      new Request("https://agent-session.internal/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: created.session.claimCode }),
      }),
    );
    const claim = (await claimResponse.json()) as { agentToken: string };

    vi.useFakeTimers();
    try {
      const response = await object.fetch(
        new Request("https://agent-session.internal/events", {
          headers: { authorization: `Bearer ${claim.agentToken}` },
        }),
      );
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      expect(decoder.decode((await reader.read()).value)).toBe(
        ": connected\n\n",
      );
      const before = await storage.get(SESSION_STATE_KEY);
      const keepalive = reader.read();
      await vi.advanceTimersByTimeAsync(AGENT_SSE_KEEPALIVE_INTERVAL_MS);
      expect(decoder.decode((await keepalive).value)).toBe(": keepalive\n\n");
      expect(await storage.get(SESSION_STATE_KEY)).toEqual(before);
      await reader.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it("creates a real Project-bound session and redeems a body claim", async () => {
    const { env, storages } = routedFixture();
    const createdResponse = await routeAgentSessionRequest(
      new Request("https://editor.example/api/agent/sessions", {
        method: "POST",
        headers: {
          origin: "https://editor.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          projectSessionId: "project:1",
          projectId: "project",
          documentIds: ["document-main"],
          scopes: ["circuit.snapshot"],
        }),
      }),
      env,
    );
    expect(createdResponse?.status).toBe(200);
    const created = (await createdResponse!.json()) as {
      session: {
        sessionId: string;
        editorSecret: string;
        claimCode: string;
        expiresAt: number;
      };
    };
    expect(
      created.session.claimCode.startsWith(`${created.session.sessionId}.`),
    ).toBe(true);
    expect(storages.get(created.session.sessionId)?.alarm).toBe(
      created.session.expiresAt - 60_000,
    );

    const claimResponse = await routeAgentSessionRequest(
      new Request("https://editor.example/api/agent/claims", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ claimCode: created.session.claimCode }),
      }),
      env,
    );
    expect(claimResponse?.status).toBe(200);
    const claim = (await claimResponse!.json()) as {
      sessionId: string;
      agentToken: string;
    };
    expect(claim.sessionId).toBe(created.session.sessionId);
    expect(claim.agentToken).toBeTruthy();

    const offline = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${claim.sessionId}/circuit`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${claim.agentToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            apiVersion: "3.0",
            requestId: "snapshot-1",
            operation: "snapshot",
            documentId: "document-main",
          }),
        },
      ),
      env,
    );
    expect(offline?.status).toBe(503);
    expect(await offline!.json()).toMatchObject({
      error: {
        code: "EDITOR_OFFLINE",
        message: expect.stringContaining("before dispatch"),
      },
    });

    const disconnected = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${claim.sessionId}`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${claim.agentToken}` },
        },
      ),
      env,
    );
    expect(disconnected?.status).toBe(204);
    expect(storages.get(claim.sessionId)?.values.size).toBe(0);
  });

  it("rejects foreign origins before allocating a session", async () => {
    const { env } = routedFixture();
    const response = await routeAgentSessionRequest(
      new Request("https://editor.example/api/agent/sessions", {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: "{}",
      }),
      env,
    );
    expect(response?.status).toBe(403);
  });

  it("rejects an oversized claim before allocating or parsing it", async () => {
    const { env } = routedFixture();
    const response = await routeAgentSessionRequest(
      new Request("https://editor.example/api/agent/claims", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ claimCode: "x".repeat(9_000) }),
      }),
      env,
    );
    expect(response?.status).toBe(413);
    expect(await response!.json()).toMatchObject({
      error: { code: "REQUEST_TOO_LARGE" },
    });
  });

  it("forwards through the browser socket and enforces granted scopes", async () => {
    const { env, objects, storages, sockets } = routedFixture();
    const createdResponse = await routeAgentSessionRequest(
      new Request("https://editor.example/api/agent/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectSessionId: "project:1",
          projectId: "project",
          documentIds: ["document-main"],
          scopes: ["circuit.snapshot", "circuit.edit.geometry"],
        }),
      }),
      env,
    );
    const created = (await createdResponse!.json()) as {
      session: { sessionId: string; claimCode: string };
    };
    const claimResponse = await routeAgentSessionRequest(
      new Request("https://editor.example/api/agent/claims", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ claimCode: created.session.claimCode }),
      }),
      env,
    );
    const claim = (await claimResponse!.json()) as { agentToken: string };
    const browser = editorEnd(
      editorFor("project", "document-main", {
        scopes: ["circuit.snapshot", "circuit.edit.geometry"],
      }),
      () => objects.get(created.session.sessionId)!,
    );
    sockets.set(created.session.sessionId, [browser.socket]);

    const invalid = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${created.session.sessionId}/circuit`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${claim.agentToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            apiVersion: "3.0",
            requestId: "invalid-edit-1",
            operation: "transact",
            documentId: "document-main",
            transactionId: "invalid-edit-1",
            expectedRevision: 0,
            edits: [
              {
                kind: "add_instance",
                instance: {
                  id: "VIN",
                  symbolId: "port",
                  symbolVariantId: "",
                  placement: null,
                },
              },
            ],
          }),
        },
      ),
      env,
    );
    expect(invalid?.status).toBe(400);
    expect(await invalid!.json()).toMatchObject({
      operation: "error",
      ok: false,
      error: { code: "INVALID_REQUEST" },
      diagnostics: [
        {
          code: "SCHEMA_VIOLATION",
          path: ["edits", 0, "instance", "symbolVariantId"],
        },
      ],
    });
    expect(browser.families).toHaveLength(0);

    const snapshot = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${created.session.sessionId}/circuit`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${claim.agentToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            apiVersion: "3.0",
            requestId: "snapshot-1",
            operation: "snapshot",
            documentId: "document-main",
          }),
        },
      ),
      env,
    );
    expect(snapshot?.status).toBe(200);
    expect(await snapshot!.json()).toMatchObject({
      ok: true,
      revision: 0,
      snapshot: { document: { id: "document-main" } },
    });
    expect(browser.families).toEqual(["circuit"]);
    const phase = (name: string) => {
      expect(snapshot!.headers.has(`x-agent-${name}-ms`)).toBe(true);
      return Number(snapshot!.headers.get(`x-agent-${name}-ms`));
    };
    expect(
      Math.abs(
        phase("server") -
          phase("pre-forward") -
          phase("forward") -
          phase("post-forward"),
      ),
    ).toBeLessThanOrEqual(2);
    expect(phase("restore")).toBeLessThanOrEqual(phase("pre-forward"));
    // Exact replay is a cache hit, not a second editor dispatch; its timings
    // describe this request, never the first request's editor measurements.
    const cached = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${created.session.sessionId}/circuit`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${claim.agentToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            apiVersion: "3.0",
            requestId: "snapshot-1",
            operation: "snapshot",
            documentId: "document-main",
          }),
        },
      ),
      env,
    );
    expect(cached!.headers.get("x-agent-cache")).toBe("hit");
    expect(cached!.headers.get("x-agent-forward-ms")).toBe("0");
    expect(cached!.headers.has("x-agent-editor-ms")).toBe(false);
    expect(browser.families).toEqual(["circuit"]);
    // Where the time went, beside an unchanged body (#1227).
    expect(snapshot!.headers.get("x-agent-editor-ms")).toBe("42");
    expect(snapshot!.headers.get("x-agent-editor-visibility")).toBe("hidden");
    expect(
      Number(snapshot!.headers.get("x-agent-relay-ms")),
    ).toBeGreaterThanOrEqual(0);
    // Any process holding the token reads the session's recent requests.
    const activity = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${created.session.sessionId}/activity`,
        { headers: { authorization: `Bearer ${claim.agentToken}` } },
      ),
      env,
    );
    expect(activity?.status).toBe(200);
    expect(await activity!.json()).toMatchObject({
      ok: true,
      operations: [
        {
          requestId: "snapshot-1",
          resource: "circuit",
          operation: "snapshot",
          ok: true,
          revision: 0,
          editorVisibility: "hidden",
        },
        { requestId: "snapshot-1", cache: "hit", forwardMs: 0 },
      ],
    });
    const anonymous = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${created.session.sessionId}/activity`,
      ),
      env,
    );
    expect(anonymous?.status).toBe(401);
    expect(
      JSON.stringify([
        ...(storages.get(created.session.sessionId)?.values.values() ?? []),
      ]),
    ).not.toContain("revision");

    const geometryEdit = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${created.session.sessionId}/circuit`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${claim.agentToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            apiVersion: "3.0",
            requestId: "edit-1",
            operation: "transact",
            documentId: "document-main",
            transactionId: "tx-1",
            expectedRevision: 0,
            edits: [{ kind: "noop" }],
          }),
        },
      ),
      env,
    );
    expect(geometryEdit?.status).toBe(200);
    expect(await geometryEdit!.json()).toMatchObject({ ok: true });
    expect(browser.families).toHaveLength(2);

    const forbidden = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${created.session.sessionId}/circuit`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${claim.agentToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            apiVersion: "3.0",
            requestId: "presentation-edit-1",
            operation: "transact",
            documentId: "document-main",
            transactionId: "tx-2",
            expectedRevision: 3,
            edits: [
              {
                kind: "patch_instance_netlist_parameters",
                instanceId: "M1",
                set: { name: "changed" },
              },
            ],
          }),
        },
      ),
      env,
    );
    expect(forbidden?.status).toBe(403);
    expect(browser.families).toHaveLength(2);

    const semanticForbidden = await routeAgentSessionRequest(
      new Request(
        `https://editor.example/api/agent/sessions/${created.session.sessionId}/circuit`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${claim.agentToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            apiVersion: "3.0",
            requestId: "semantic-without-scope",
            operation: "transact",
            documentId: "document-main",
            transactionId: "semantic-without-scope-tx",
            expectedRevision: 3,
            semanticIntent: { kind: "fit-document" },
          }),
        },
      ),
      env,
    );
    expect(semanticForbidden?.status).toBe(403);
    expect(browser.families).toHaveLength(2);
  });
});

describe("Agent idle expiry", () => {
  const idleMs = 30 * 60_000;
  it.each([
    ["expired", "SESSION_EXPIRED"],
    ["revoked", "SESSION_REVOKED"],
  ] as const)(
    "answers a restored %s task while its device directory is delayed",
    async (status, code) => {
      const storage = new MemoryStorage();
      const now =
        status === "expired" ? Date.now() - idleMs - 1_000 : Date.now();
      const created = AgentSessionMachine.create({
        sessionId: "expired-task",
        projectSessionId: "project:1",
        projectId: "project",
        documentIds: ["doc"],
        scopes: ["circuit.snapshot"],
        now,
        random: () => crypto.randomUUID(),
      });
      const claimed = created.machine.redeemClaim(
        created.session.claimCode,
        now,
      );
      if (!claimed.ok) throw new Error("fixture claim failed");
      if (status === "revoked") created.machine.revoke();
      await storage.put(SESSION_STATE_KEY, {
        ...created.machine.serialize(),
        deviceTrust: {
          directory: "directory",
          deviceId: "device",
          trustId: "trust",
        },
      });
      let finishCleanup!: () => void;
      const cleanup = new Promise<void>((resolve) => {
        finishCleanup = resolve;
      });
      let gate!: Promise<void>;
      let leaves = 0;
      const object = new AgentSessionDO(
        {
          storage,
          blockConcurrencyWhile: (callback) => {
            gate = callback();
          },
        },
        {
          AGENT_SESSION: {
            getByName: () => ({
              fetch: async (input, init) => {
                const request = new Request(input, init);
                const body = (await request.json()) as { action: string };
                if (body.action === "remove-session") leaves++;
                await cleanup;
                return Response.json({ trusted: true });
              },
            }),
          },
        },
      );
      try {
        expect(
          await Promise.race([
            gate.then(() => "ready"),
            new Promise((resolve) =>
              setTimeout(() => resolve("initialization blocked"), 100),
            ),
          ]),
        ).toBe("ready");
        const response = await object.fetch(
          new Request("https://internal/status", {
            headers: { authorization: `Bearer ${claimed.claim.agentToken}` },
          }),
        );
        expect(await response.json()).toMatchObject({
          error: { code },
        });
        expect(storage.alarm).not.toBeNull();
        expect(leaves).toBe(0);
      } finally {
        finishCleanup();
        await gate;
      }
      await object.alarm();
      expect(leaves).toBe(1);
      expect(storage.values.size).toBe(0);
    },
  );
  async function fixture() {
    const storage = new MemoryStorage();
    const created = AgentSessionMachine.create({
      sessionId: "idle-session",
      projectSessionId: "project:1",
      projectId: "project",
      documentIds: ["doc"],
      scopes: [
        "circuit.snapshot",
        "project.download",
        "project.import",
        "simulation.run",
      ],
      now: Date.now(),
      random: () => crypto.randomUUID(),
    });
    const claimed = created.machine.redeemClaim(
      created.session.claimCode,
      Date.now(),
    );
    if (!claimed.ok) throw new Error("fixture claim failed");
    await storage.put(SESSION_STATE_KEY, created.machine.serialize());
    const messages: Array<{
      kind: string;
      payload?: { type?: string; expiresAt?: string };
    }> = [];
    let object: AgentSessionDO;
    const browser = editorEnd(
      editorFor("project", "doc", {
        scopes: [
          "circuit.snapshot",
          "project.download",
          "project.import",
          "simulation.run",
        ],
        simulationService: new HostedSimulationService().fetch,
      }),
      () => object,
      (envelope) => messages.push(envelope),
    );
    const socket = browser.socket;
    const makeObject = () =>
      new AgentSessionDO({ storage, getWebSockets: () => [socket] }, {});
    object = makeObject();
    const post = (
      path: string,
      body: unknown,
      token = claimed.claim.agentToken,
    ) =>
      object.fetch(
        new Request(`https://internal/${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(body),
        }),
      );
    const heartbeat = () =>
      object.webSocketMessage(
        socket,
        JSON.stringify({
          protocolVersion: "1.0",
          sessionId: "idle-session",
          kind: "heartbeat",
          nonce: "ping",
          projectId: "project",
          documentIds: ["doc"],
        }),
      );
    const edit = () =>
      object.webSocketMessage(
        socket,
        JSON.stringify({
          protocolVersion: "1.0",
          sessionId: "idle-session",
          messageId: "human-edit",
          requestId: "human-edit",
          sentAt: new Date().toISOString(),
          kind: "event",
          payload: {
            type: "document.revision-changed",
            sessionId: "idle-session",
            documentId: "doc",
            revision: 1,
            actorKind: "human",
            changedObjectIds: ["R1"],
          },
        }),
      );
    return {
      storage,
      messages,
      post,
      heartbeat,
      edit,
      claim: claimed.claim,
      alarm: () => object.alarm(),
      restore: () => {
        object = makeObject();
      },
    };
  }

  it.each([
    ["circuit", { operation: "snapshot", documentId: "doc" }],
    ["files", { operation: "download", artifact: "project" }],
    [
      "simulation",
      {
        operation: "prepare",
        source: {
          kind: "project-folder",
          folderId: "folder",
          expectedStructureRevision: 0,
        },
      },
    ],
    ["projects", { operation: "read-project-code" }],
  ])(
    "renews admitted %s operations, persists and reschedules the deadline",
    async (path, request) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const start = Date.now();
        const f = await fixture();
        vi.setSystemTime(start + idleMs - 1);
        const result = await f.post(path, {
          apiVersion: "3.0",
          requestId: "work",
          ...request,
        });
        expect(result.status).toBe(200);
        const deadline = Date.now() + idleMs;
        expect(await f.storage.get(SESSION_STATE_KEY)).toMatchObject({
          expiresAt: deadline,
        });
        expect(f.storage.alarm).toBe(deadline - 60_000);
        expect(f.messages).toContainEqual(
          expect.objectContaining({
            payload: {
              type: "session.renewed",
              sessionId: "idle-session",
              expiresAt: new Date(deadline).toISOString(),
            },
          }),
        );
        f.restore();
        vi.setSystemTime(start + idleMs + 1);
        await f.heartbeat();
        await f.alarm(); // A stale alarm must not expire or warn about the old deadline.
        expect(f.storage.alarm).toBe(deadline - 60_000);
        expect(
          f.messages.some(
            (message) => message.payload?.type === "session.expiring",
          ),
        ).toBe(false);
        vi.setSystemTime(deadline - 60_000);
        await f.alarm();
        expect(f.storage.alarm).toBe(deadline);
        vi.setSystemTime(deadline);
        await f.alarm();
        expect(f.storage.values.size).toBe(0);
        expect(f.messages.at(-1)?.payload?.type).toBe("session.expired");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("counts manual edits but ignores heartbeats, probes, credential refresh and invalid requests", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now();
      const f = await fixture();
      vi.setSystemTime(start + 20 * 60_000);
      await f.heartbeat();
      await f.post("circuit", {
        apiVersion: "3.0",
        requestId: "probe",
        operation: "capabilities",
      });
      await f.post("resume-connector", {
        connectorToken: f.claim.connectorToken,
      });
      await f.post(
        "circuit",
        {
          apiVersion: "3.0",
          requestId: "unauthorized",
          operation: "snapshot",
          documentId: "doc",
        },
        "wrong-token",
      );
      expect(await f.storage.get(SESSION_STATE_KEY)).toMatchObject({
        expiresAt: start + idleMs,
      });
      await f.edit();
      const deadline = Date.now() + idleMs;
      expect(await f.storage.get(SESSION_STATE_KEY)).toMatchObject({
        expiresAt: deadline,
      });
      vi.setSystemTime(deadline);
      await f.heartbeat();
      await f.edit(); // A late trusted browser message cannot resurrect a session.
      expect(
        await (
          await f.post("resume-connector", {
            connectorToken: f.claim.connectorToken,
          })
        ).json(),
      ).toMatchObject({ error: { code: "SESSION_EXPIRED" } });
      expect(f.storage.values.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Agent request ledger", () => {
  /** A claimed session whose editor answers every Circuit request. */
  async function session(
    onForward: () => void = () => {},
    reply?: (payload: unknown) => unknown,
  ) {
    const storage = new MemoryStorage();
    const created = AgentSessionMachine.create({
      sessionId: "ledger-session",
      projectSessionId: "project:1",
      projectId: "project",
      documentIds: ["doc"],
      scopes: ["circuit.snapshot", "circuit.edit.geometry"],
      limits: { rateLimit: { windowMs: 60_000, maxRequests: 1_000 } },
      now: Date.now(),
      random: () => crypto.randomUUID(),
    });
    const claimed = created.machine.redeemClaim(
      created.session.claimCode,
      Date.now(),
    );
    if (!claimed.ok) throw new Error("fixture claim failed");
    await storage.put(SESSION_STATE_KEY, created.machine.serialize());
    let object: AgentSessionDO;
    const browser = editorEnd(
      editorFor("project", "doc", {
        scopes: ["circuit.snapshot", "circuit.edit.geometry"],
      }),
      () => object,
      (envelope) => {
        if (envelope.kind === "circuit-request") onForward();
      },
      reply,
    );
    const socket = browser.socket;
    /** A fresh object on the same storage, as after eviction or a deploy. */
    const open = () => {
      object = new AgentSessionDO(
        { storage, getWebSockets: () => [socket] },
        {},
      );
    };
    open();
    const edit = (
      requestId: string,
      transactionId = requestId,
      headers?: Record<string, string>,
      expectedRevision = 0,
    ) =>
      object.fetch(
        new Request("https://internal/circuit", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${claimed.claim.agentToken}`,
            "x-icm-agent-write-receipt": "request",
            ...headers,
          },
          body: JSON.stringify({
            apiVersion: "3.0",
            requestId,
            operation: "transact",
            documentId: "doc",
            transactionId,
            expectedRevision,
            edits: [{ kind: "noop" }],
          }),
        }),
      );
    const setContext = (contextRevision: string, documentIds: string[]) =>
      object.webSocketMessage(
        socket,
        JSON.stringify({
          protocolVersion: "1.0",
          sessionId: "ledger-session",
          kind: "heartbeat",
          nonce: contextRevision,
          contextRevision,
          projectId: "project",
          documentIds,
        }),
      );
    return {
      storage,
      open,
      edit,
      setContext,
      forwarded: () => browser.families.length,
    };
  }

  it("returns the full large transaction and preserves proof on a retry after relay restart", async () => {
    const diagnostic = {
      code: "ERC_DANGLING_WIRE",
      severity: "warning" as const,
      message: "A loose wire. ".repeat(200),
    };
    const diagnostics = Array.from({ length: 6500 }, (_, i) => ({
      ...diagnostic,
      objectIds: ["wire-" + i],
    }));
    expect(JSON.stringify(diagnostics).length).toBeGreaterThan(16_000_000);
    const s = await session(undefined, async (payload) => {
      const result = AgentTransactSuccessResponseSchema.parse(payload);
      return {
        encoding: TRANSACTION_RECEIPT_ENCODING,
        data: await encodeTransactionReceipt({ ...result, diagnostics }),
      };
    });
    const first = await s.edit("large-write");
    expect(first.status).toBe(200);
    expect(first.headers.get("x-icm-agent-write-receipt")).toBe("complete");
    expect(
      ((await first.json()) as { diagnostics: unknown[] }).diagnostics,
    ).toEqual(diagnostics);
    s.open();
    const retry = await s.edit("large-write");
    expect(retry.status).toBe(409);
    expect(retry.headers.get("x-icm-agent-write-receipt")).toBe("complete");
    expect(await retry.json()).toMatchObject({
      error: {
        code: "REQUEST_RESULT_UNAVAILABLE",
        message: expect.stringContaining("Do not replay"),
      },
    });
    expect(s.forwarded()).toBe(1);
  });

  it("preserves completion when a successful write has an unencodable receipt", async () => {
    const s = await session(undefined, (payload) => {
      const { apiVersion, requestId, operation, ok, applied, revision } =
        AgentTransactSuccessResponseSchema.parse(payload);
      return {
        encoding: TRANSACTION_RECEIPT_ENCODING,
        completed: { apiVersion, requestId, operation, ok, applied, revision },
      };
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await s.edit("oversize-confirmed");
      expect(response.status).toBe(409);
      expect(response.headers.get("x-icm-agent-write-receipt")).toBe(
        "complete",
      );
      expect(await response.json()).toMatchObject({
        error: { code: "REQUEST_RESULT_UNAVAILABLE" },
      });
      s.open();
    }
    expect(s.forwarded()).toBe(1);
  });

  it.each([-60_000, 60_000])(
    "keeps elapsed relay timings stable when the wall clock jumps by %d ms",
    async (jump) => {
      let wall = Date.now();
      let elapsed = 100;
      const s = await session(() => {
        wall += jump;
        elapsed += 50;
      });
      const wallClock = vi.spyOn(Date, "now").mockImplementation(() => wall);
      const elapsedClock = vi
        .spyOn(performance, "now")
        .mockImplementation(() => elapsed);
      try {
        const response = await s.edit("clock-jump");
        expect(response.status).toBe(200);
        expect(response.headers.get("x-agent-relay-ms")).toBe("50");
        expect(response.headers.get("x-agent-forward-ms")).toBe("50");
        expect(response.headers.get("x-agent-server-ms")).toBe("50");
        expect(s.forwarded()).toBe(1);
      } finally {
        wallClock.mockRestore();
        elapsedClock.mockRestore();
      }
    },
  );

  it("stores each completed write once under its own key and keeps the session state small", async () => {
    const s = await session();
    const stateBytes = () =>
      JSON.stringify(s.storage.values.get(SESSION_STATE_KEY)).length;
    const put = vi.spyOn(s.storage, "put");
    const first = await s.edit("write-0");
    expect(first.status).toBe(200);
    expect(first.headers.get("x-icm-agent-write-receipt")).toBe("complete");
    const afterFirst = stateBytes();
    for (let index = 1; index < 200; index += 1)
      expect((await s.edit(`write-${index}`)).status).toBe(200);
    expect(s.forwarded()).toBe(200);

    const ledgerKeys = [...s.storage.values.keys()].filter((key) =>
      key.startsWith(REQUEST_LEDGER_KEY_PREFIX),
    );
    expect(ledgerKeys).toHaveLength(200);
    // Each written once.
    const ledgerPuts = put.mock.calls
      .map(([key]) => key)
      .filter((key) => key.startsWith(REQUEST_LEDGER_KEY_PREFIX));
    expect(ledgerPuts).toHaveLength(200);
    expect(new Set(ledgerPuts).size).toBe(200);
    expect(s.storage.values.get(requestLedgerKey("write-7"))).toMatchObject({
      circuitWriteSucceeded: true,
    });
    // Before, each completed write added its record to this one value.
    expect(s.storage.values.get(SESSION_STATE_KEY)).toMatchObject({
      requestLedger: [],
    });
    expect(stateBytes()).toBeLessThan(2 * afterFirst);

    s.open();
    const retry = await s.edit("write-7");
    expect(retry.status).toBe(409);
    expect(retry.headers.get("x-icm-agent-write-receipt")).toBe("complete");
    expect(await retry.json()).toMatchObject({
      error: { code: "REQUEST_RESULT_UNAVAILABLE" },
    });
    const reused = await s.edit("write-7", "another-transaction");
    expect(reused.headers.has("x-icm-agent-write-receipt")).toBe(false);
    expect(await reused.json()).toMatchObject({
      error: { code: "REQUEST_ID_REUSED" },
    });
    expect(s.forwarded()).toBe(200);
  });

  it("proves a completed write on exact retry while preserving current Project refusals", async () => {
    const s = await session();
    const headers = { "x-agent-context": "original" };
    await s.setContext("original", ["doc"]);
    expect((await s.edit("before-switch", "tx", headers)).status).toBe(200);
    await s.setContext("switched", ["next-doc"]);
    s.open();
    const stale = await s.edit("before-switch", "tx", headers);
    expect(stale.status).toBe(409);
    expect(stale.headers.get("x-icm-agent-write-receipt")).toBe("complete");
    expect(await stale.json()).toMatchObject({
      error: { code: "PROJECT_CONTEXT_STALE" },
    });
    const changed = await s.edit("before-switch", "other-tx", headers);
    expect(changed.headers.has("x-icm-agent-write-receipt")).toBe(false);
    const unauthorized = await s.edit("before-switch", "tx", {
      ...headers,
      authorization: "Bearer invalid",
    });
    expect(unauthorized.headers.has("x-icm-agent-write-receipt")).toBe(false);
    await s.setContext("gallery", []);
    const gallery = await s.edit("before-switch", "tx", headers);
    expect(gallery.status).toBe(409);
    expect(gallery.headers.get("x-icm-agent-write-receipt")).toBe("complete");
    expect(await gallery.json()).toMatchObject({
      error: { code: "NO_ACTIVE_PROJECT" },
    });
    expect(s.forwarded()).toBe(1);
  });

  it("preserves idempotency for a failed Circuit operation without proving a successful write", async () => {
    const s = await session();
    const result = await s.edit("stale", "tx", undefined, 9);
    expect(await result.json()).toMatchObject({
      error: { code: "STALE_REVISION" },
    });
    expect(result.headers.has("x-icm-agent-write-receipt")).toBe(false);
    s.open();
    const retry = await s.edit("stale", "tx", undefined, 9);
    expect(await retry.json()).toMatchObject({
      error: { code: "REQUEST_RESULT_UNAVAILABLE" },
    });
    expect(retry.headers.has("x-icm-agent-write-receipt")).toBe(false);
    expect(s.forwarded()).toBe(1);
  });

  it("proves the old write after its Cell leaves the active Project roster", async () => {
    const s = await session();
    const headers = { "x-agent-context": "project-tab" };
    await s.setContext("project-tab", ["doc", "another-doc"]);
    expect((await s.edit("before-delete", "tx", headers)).status).toBe(200);
    await s.setContext("project-tab", ["another-doc"]);
    const retry = await s.edit("before-delete", "tx", headers);
    expect(retry.status).toBe(403);
    expect(await retry.json()).toMatchObject({
      error: { code: "TOKEN_SCOPE_INSUFFICIENT" },
    });
    expect(retry.headers.get("x-icm-agent-write-receipt")).toBe("complete");
    expect(s.forwarded()).toBe(1);
  });

  it("moves completed writes out of a session state saved before, on restore", async () => {
    const s = await session();
    expect((await s.edit("before-deploy")).status).toBe(200);
    const key = requestLedgerKey("before-deploy");
    const { payloadHash, startedAt, completedAt } = s.storage.values.get(
      key,
    ) as {
      payloadHash: string;
      startedAt: number;
      completedAt: number;
    };
    const record = { payloadHash, startedAt, completedAt };
    const state = s.storage.values.get(
      SESSION_STATE_KEY,
    ) as PersistedAgentSessionState;
    // As the relay saved a live session before: the record inside the state.
    s.storage.values.delete(key);
    s.storage.values.set(SESSION_STATE_KEY, {
      ...state,
      requestLedger: [["before-deploy", { ...record, replayMode: "write" }]],
    });

    s.open();
    const retry = await s.edit("before-deploy");
    expect(retry.headers.has("x-icm-agent-write-receipt")).toBe(false);
    expect(await retry.json()).toMatchObject({
      error: { code: "REQUEST_RESULT_UNAVAILABLE" },
    });
    expect(s.storage.values.get(key)).toEqual(record);
    expect(s.storage.values.get(SESSION_STATE_KEY)).toMatchObject({
      requestLedger: [],
    });
    expect(s.forwarded()).toBe(1);
  });
});

describe("Agent edit statistics (#2793)", () => {
  const scopes: AgentSessionScope[] = [
    "circuit.snapshot",
    "circuit.edit.geometry",
    "circuit.edit.connectivity",
    "circuit.edit.presentation",
    "project.import",
  ];

  /** The Gallery's answer for its one entry, a resistor. */
  function galleryEntry(id: string) {
    const project = emptyAgentProject("Gallery");
    project.documents[0]!.instances.push({
      id: "gallery-r",
      reference: "R1",
      symbolId: "resistor",
      placement: { position: { x: 100, y: 100 }, rotation: 0, mirror: "none" },
      netlist: { parameters: { value: "1k" } },
    });
    return (async (input: RequestInfo | URL) =>
      String(input) === `/api/gallery/${id}`
        ? Response.json({
            entry: { id, name: project.name },
            projectText: serializeProject(project),
          })
        : new Response(null, { status: 404 })) as typeof fetch;
  }

  /**
   * A site's relay with the real analytics object and accounts. A browser
   * binds each session with the headers a same-origin page sends, and its
   * editor reports the edits it judged, as the session hook does.
   */
  function countingSite(keyed = true, accountsReachable = true) {
    const accounts = environment();
    /** An account region that cannot say who a session cookie belongs to. */
    const unreachable = {
      getByName: () => ({
        fetch: async () =>
          Response.json(
            { error: "session-region-unavailable" },
            { status: 503 },
          ),
      }),
    } as unknown as typeof accounts.AUTH;
    const analytics = new AnalyticsDO(
      sqliteState() as unknown as ConstructorParameters<typeof AnalyticsDO>[0],
    );
    /** Every traffic tally the relay sent, in order. */
    const trafficSent: AgentTrafficTally[] = [];
    const ANALYTICS = {
      getByName: () => ({
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          if (new URL(request.url).pathname === "/agent-traffic")
            trafficSent.push(await request.clone().json());
          return analytics.fetch(request);
        },
      }),
    };
    const { env, objects, sockets } = routedFixture(undefined, {
      ...(keyed ? { AGENT_STATS_KEY: "statistics-key" } : {}),
      ANALYTICS,
      AUTH: accountsReachable ? accounts.AUTH! : unreachable!,
    });
    const post = async (
      path: string,
      body: unknown,
      headers: Record<string, string> = {},
    ) =>
      (await routeAgentSessionRequest(
        new Request(`https://editor.example${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        }),
        env,
      ))!;
    /** A browser on this site, as its cookies and privacy signals say. */
    const browser = (cookie = "", signals: Record<string, string> = {}) => ({
      origin: "https://editor.example",
      "sec-fetch-site": "same-origin",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0",
      ...(cookie ? { cookie } : {}),
      ...signals,
    });
    /** A session the editor on `projectId` created and an Agent claimed. */
    const session = async (
      projectId: string,
      binding: Record<string, string>,
      /** An Agent opened Canvas and the browser approved it, once. */
      launch = false,
      /** The MCP adapter release that claimed it; none for a plain client. */
      adapterVersion?: string,
    ) => {
      const created = (await (
        await post(
          "/api/agent/sessions",
          launch
            ? {
                browserLaunch: true,
                projectSessionId: `${projectId}:tab`,
                projectId: BROWSER_LAUNCH_PENDING_PROJECT,
                documentIds: [],
                scopes,
              }
            : {
                projectSessionId: `${projectId}:tab`,
                projectId,
                documentIds: ["main"],
                scopes,
              },
          launch ? {} : binding,
        )
      ).json()) as {
        session: { sessionId: string; claimCode: string; launchGrant: string };
      };
      const { sessionId, claimCode, launchGrant } = created.session;
      const { agentToken } = (await (
        await post(
          "/api/agent/claims",
          { claimCode },
          adapterVersion ? { "x-agent-adapter-version": adapterVersion } : {},
        )
      ).json()) as { agentToken: string };
      if (launch) {
        const approved = await routeAgentSessionRequest(
          new Request(`https://editor.example${BROWSER_LAUNCH_PATH}`, {
            method: "POST",
            headers: {
              ...binding,
              "sec-fetch-mode": "same-origin",
              "content-type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({
              sessionId,
              grant: launchGrant,
              approval: "once",
            }),
          }),
          env,
        );
        expect(approved?.status).toBe(200);
      }
      const editor = editorFor(projectId, "main", {
        scopes,
        projectHost: { fetch: galleryEntry("g1") },
      });
      const end = editorEnd(
        editor,
        () => objects.get(sessionId)!,
        undefined,
        undefined,
        (family, payload) => {
          if (family !== "circuit" && family !== "file" && family !== "project")
            return {};
          const edit = agentEditReport(
            { family, response: payload } as AgentAnsweredRequest,
            editor.controller.project.id,
          );
          return edit ? { edit } : {};
        },
      );
      sockets.set(sessionId, [end.socket]);
      // The approved page tells the relay which Project it opened.
      if (launch)
        await objects.get(sessionId)!.webSocketMessage(
          end.socket,
          JSON.stringify({
            ...createHeartbeat(sessionId, "opened"),
            projectId,
            contextRevision: "opened",
            documentIds: ["main"],
          }),
        );
      /** What this session's Agent sent and was answered, in bodies. */
      const traffic = { requests: 0, requestBytes: 0, responseBytes: 0 };
      const bytes = (text: string) => new TextEncoder().encode(text).length;
      const agent = async (
        resource: string,
        request: object,
        headers: Record<string, string> = {},
      ) => {
        const body = { apiVersion: "3.0", ...request };
        const answer = await (
          await post(`/api/agent/sessions/${sessionId}/${resource}`, body, {
            authorization: `Bearer ${agentToken}`,
            ...(launch ? { "x-agent-context": "opened" } : {}),
            ...headers,
          })
        ).text();
        traffic.requests += 1;
        traffic.requestBytes += bytes(JSON.stringify(body));
        traffic.responseBytes += bytes(answer);
        return JSON.parse(answer) as Record<string, unknown>;
      };
      /** A request whose bearer the session does not know. */
      const stranger = () =>
        post(
          `/api/agent/sessions/${sessionId}/circuit`,
          {
            apiVersion: "3.0",
            requestId: "x",
            operation: "snapshot",
            documentId: "main",
          },
          { authorization: "Bearer not-this-session" },
        );
      const sent = new Map<string, object>();
      /** One request placing `count` resistors, its dry run or its retry. */
      const place = (requestId: string, count = 1, dryRun = false) => {
        const request = sent.get(requestId) ?? {
          requestId,
          operation: "transact",
          documentId: "main",
          transactionId: requestId,
          expectedRevision: editor.controller.document.revision,
          edits: Array.from({ length: count }, (_, index) => ({
            kind: "add_instance",
            instance: {
              id: `${requestId}-${index}`,
              reference: `R${sent.size * 100 + index + 1}`,
              symbolId: "resistor",
              placement: {
                position: { x: 100 + 40 * index, y: 100 + 40 * sent.size },
                rotation: 0,
                mirror: "none",
              },
              netlist: { parameters: { value: "1k" } },
            },
          })),
          ...(dryRun ? { dryRun } : {}),
        };
        sent.set(requestId, request);
        return agent("circuit", request);
      };
      /** The Agent ends the session. */
      const close = () =>
        routeAgentSessionRequest(
          new Request(
            `https://editor.example/api/agent/sessions/${sessionId}`,
            {
              method: "DELETE",
              headers: { authorization: `Bearer ${agentToken}` },
            },
          ),
          env,
        );
      return { editor, agent, place, traffic, stranger, close };
    };
    /** X / Y / Z, with and without the team, as `/api/analytics` gives. */
    const figures = async () => {
      const summary = (await (await routeAnalyticsRequest(
        new Request("https://editor.example/api/analytics"),
        { ANALYTICS, ANALYTICS_KEY: undefined },
      ))!.json()) as AnalyticsSummary;
      const none = { projects: 0, edits: 0, sessions: 0 };
      const xyz = (figure: typeof none) =>
        `${figure.projects} / ${figure.edits} / ${figure.sessions}`;
      return {
        all: xyz(summary.agent?.all ?? none),
        external: xyz(summary.agent?.external ?? none),
      };
    };
    /** The `agent` part of `/api/analytics`. */
    const agentSummary = async () =>
      (
        (await (await routeAnalyticsRequest(
          new Request("https://editor.example/api/analytics"),
          { ANALYTICS, ANALYTICS_KEY: undefined },
        ))!.json()) as AnalyticsSummary
      ).agent;
    return {
      accounts,
      session,
      browser,
      figures,
      agentSummary,
      env,
      trafficSent,
    };
  }

  /** Let the relay's background tallies land. */
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

  it("counts the six samples of #2749 from what reaches /api/analytics", async () => {
    const site = countingSite();
    const alice = site.browser(
      "canvas_vid=11111111-1111-4111-8111-111111111111",
    );
    const bob = site.browser("canvas_vid=22222222-2222-4222-8222-222222222222");

    // 1: a Gallery circuit opened; a read, a dry run, one request placing
    // 20 parts, and that request again after its reply was lost.
    const first = await site.session("gallery-g1", alice);
    expect(
      await first.agent("circuit", {
        requestId: "read",
        operation: "snapshot",
        documentId: "main",
      }),
    ).toMatchObject({ ok: true });
    const dry = await first.place("dry", 1, true);
    expect(dry, JSON.stringify(dry)).toMatchObject({
      ok: true,
      applied: false,
    });
    const placed = await first.place("twenty", 20);
    expect(placed).toMatchObject({ ok: true, applied: true });
    // The Agent's reply, and the ledger's replay of it, say nothing of counts.
    expect(await first.place("twenty")).toEqual(placed);
    expect(JSON.stringify(placed)).not.toMatch(/"edit"|projectId/u);
    await vi.waitFor(async () =>
      expect((await site.figures()).external).toBe("1 / 1 / 1"),
    );

    // 2: the same person, a second session, the same Project.
    const second = await site.session("gallery-g1", alice);
    await second.place("again");
    await vi.waitFor(async () =>
      expect((await site.figures()).external).toBe("1 / 2 / 2"),
    );

    // 3: another person opens the same Gallery circuit.
    const third = await site.session("gallery-g1", bob);
    await third.place("bob");
    await vi.waitFor(async () =>
      expect((await site.figures()).external).toBe("2 / 3 / 3"),
    );

    // 4: in that session, a Gallery drawing inserted.
    expect(
      await third.agent("projects", {
        requestId: "insert",
        operation: "insert-gallery-entry",
        galleryEntryId: "g1",
        targetDocumentId: "main",
        expectedRevision: third.editor.controller.document.revision,
        expectedStructureRevision:
          third.editor.controller.project.structureRevision,
        position: { x: 400, y: 300 },
      }),
    ).toMatchObject({ ok: true });
    await vi.waitFor(async () =>
      expect((await site.figures()).external).toBe("2 / 4 / 3"),
    );

    // 5: an administrator signed in.
    const admin = await site.session(
      "admin-project",
      site.browser(await adminOf(site.accounts)),
    );
    await admin.place("admin");
    await vi.waitFor(async () =>
      expect(await site.figures()).toEqual({
        all: "3 / 5 / 4",
        external: "2 / 4 / 3",
      }),
    );

    // 6: a browser that chose Stop counting me.
    const refused = await site.session(
      "refused-project",
      site.browser("canvas_optout=1"),
    );
    expect(await refused.place("refused")).toMatchObject({ applied: true });
    await settled();
    expect(await site.figures()).toEqual({
      all: "3 / 5 / 4",
      external: "2 / 4 / 3",
    });
  });

  it("binds a launch when the browser approves it", async () => {
    const site = countingSite();
    const approved = await site.session(
      "launched-project",
      site.browser(await makerOf(site.accounts)),
      true,
    );
    expect(await approved.place("launched")).toMatchObject({ applied: true });
    await vi.waitFor(async () =>
      expect(await site.figures()).toEqual({
        all: "1 / 1 / 1",
        external: "1 / 1 / 1",
      }),
    );
  });

  it("counts an Agent's authenticated requests and their bytes, retries and refusals included (#2794)", async () => {
    const site = countingSite();
    const outside = await site.session("p-outside", site.browser());
    expect(
      await outside.agent("circuit", {
        requestId: "read",
        operation: "snapshot",
        documentId: "main",
      }),
    ).toMatchObject({ ok: true });
    const placed = await outside.place("one");
    expect(placed).toMatchObject({ applied: true });
    // The retry is a request too.
    expect(await outside.place("one")).toEqual(placed);
    // Refused after the relay knew the Agent: still a request.
    expect(
      await outside.agent("simulation", { requestId: "sim", operation: "run" }),
    ).toMatchObject({ ok: false });
    // A bearer the session does not know is no Agent request of it.
    expect((await outside.stranger()).status).toBe(401);
    expect(outside.traffic.requests).toBe(4);
    const of = (figures: typeof outside.traffic) => ({
      requests: figures.requests,
      requestBytes: figures.requestBytes,
      responseBytes: figures.responseBytes,
      toolCalls: 0,
      toolCallRequests: 0,
      toolTextInputTokens: 0,
      toolTextOutputTokens: 0,
      mcpRequests: 0,
      legacyMcpRequests: 0,
    });
    await vi.waitFor(async () =>
      expect((await site.agentSummary())?.traffic).toEqual({
        all: of(outside.traffic),
        external: of(outside.traffic),
      }),
    );

    // The team adds to everyone's figures, not to those outside it.
    const team = await site.session(
      "p-team",
      site.browser(await adminOf(site.accounts)),
    );
    await team.place("team");
    const both = {
      all: of({
        requests: outside.traffic.requests + team.traffic.requests,
        requestBytes: outside.traffic.requestBytes + team.traffic.requestBytes,
        responseBytes:
          outside.traffic.responseBytes + team.traffic.responseBytes,
      }),
      external: of(outside.traffic),
    };
    await vi.waitFor(async () =>
      expect((await site.agentSummary())?.traffic).toEqual(both),
    );

    // Ending a session sends its days again; the store merges, never adds.
    expect((await outside.close())?.status).toBe(204);
    await settled();
    expect((await site.agentSummary())?.traffic).toEqual(both);
  });

  it("counts an MCP tool call once per id and tool text by its growth, on the day it grew (#2795)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-07T23:59:00Z"));
      const site = countingSite();
      const { agent } = await site.session("p-tools", site.browser());
      const read = (requestId: string, headers: Record<string, string> = {}) =>
        agent(
          "circuit",
          { requestId, operation: "snapshot", documentId: "main" },
          headers,
        );
      const tool = (call: string | null, text: string) => ({
        ...(call ? { "x-agent-tool-call": call } : {}),
        "x-agent-tool-text": text,
      });
      const day =
        (requests: number, calls: number, named: number) =>
        (input: number, output: number) => ({
          requests,
          toolCalls: calls,
          toolCallRequests: named,
          toolTextInputTokens: input,
          toolTextOutputTokens: output,
        });
      /** A day as the store keeps it: what was sent, merged by maximum. */
      const merged = (date: string) => {
        const sent = site.trafficSent.filter((tally) => tally.day === date);
        return Object.fromEntries(
          (
            [
              "requests",
              "toolCalls",
              "toolCallRequests",
              "toolTextInputTokens",
              "toolTextOutputTokens",
            ] as const
          ).map((field) => [
            field,
            Math.max(0, ...sent.map((tally) => tally[field])),
          ]),
        );
      };

      // One call, two requests; an older MCP's request names none.
      await read("a1", tool("call-a", "mcp-1,0,0"));
      await read("a2", tool("call-a", "mcp-1,0,0"));
      await read("older-mcp");
      // The second call carries the first one's text; resent, then an
      // older running total arriving late.
      await read("b1", tool("call-b", "mcp-1,30,40"));
      await read("b2", tool("call-b", "mcp-1,30,40"));
      await read("late", tool(null, "mcp-1,10,5"));
      // A request counts as it is answered: let the day settle.
      await vi.waitFor(() =>
        expect(merged("2026-12-07")).toEqual(day(6, 2, 4)(30, 40)),
      );

      // Past midnight: call-b again counts no new call; the growth since
      // 30,40 belongs to the new day.
      vi.setSystemTime(new Date("2026-12-08T00:01:00Z"));
      await read("c1", tool("call-b", "mcp-1,50,45"));
      // A restarted adapter resumes the session: its totals, under a new id,
      // count from 0 though they are below mcp-1's.
      await read("d1", tool("call-d", "mcp-2,4,1"));
      await read("garbled", {
        "x-agent-tool-call": "not an id",
        "x-agent-tool-text": "mcp-1,-1,2",
      });
      await read("unnamed", tool(null, "90,90"));
      await vi.waitFor(() =>
        expect(merged("2026-12-08")).toEqual(day(4, 1, 2)(24, 6)),
      );
      expect(merged("2026-12-07")).toEqual(day(6, 2, 4)(30, 40));
      await vi.waitFor(async () =>
        expect((await site.agentSummary())?.traffic?.all).toMatchObject(
          // Six of ten requests named a tool call.
          day(10, 3, 6)(54, 46),
        ),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells the requests of a current MCP adapter, an older one and a plain client apart (#2749)", async () => {
    onTestFinished(setMinimumAdapter(undefined));
    const site = countingSite();
    const current = await site.session(
      "p-current",
      site.browser(),
      false,
      "0.17.138",
    );
    const older = await site.session(
      "p-older",
      site.browser(),
      false,
      "0.17.137",
    );
    const plain = await site.session("p-plain", site.browser());
    for (const [index, session] of [current, older, older, plain].entries())
      expect(await session.place(`client-${index}`)).toMatchObject({
        applied: true,
      });
    await vi.waitFor(async () =>
      expect((await site.agentSummary())?.traffic?.all).toMatchObject({
        requests: 4,
        mcpRequests: 3,
        legacyMcpRequests: 2,
      }),
    );
    // Every tally the relay sent carries both client totals.
    expect(
      site.trafficSent.every(
        (tally) =>
          typeof tally.mcpRequests === "number" &&
          typeof tally.legacyMcpRequests === "number",
      ),
    ).toBe(true);
  });

  it("counts the edits and traffic of a session created without a browser", async () => {
    const site = countingSite();
    const unbound = await site.session("p-unbound", {});
    expect(await unbound.place("unbound")).toMatchObject({ applied: true });
    await vi.waitFor(async () =>
      expect(await site.figures()).toEqual({
        all: "1 / 1 / 1",
        external: "1 / 1 / 1",
      }),
    );
    expect((await site.agentSummary())?.traffic?.all.requests).toBe(1);
  });

  it("lets an Agent send its tool-call and tool-text headers past CORS, counting both with its edit (#2794, #2795)", async () => {
    const site = countingSite();
    const headers = [
      "x-agent-tool-call",
      "x-agent-tool-text",
      "x-agent-redemption",
    ];
    const preflight = (await routeAgentSessionRequest(
      new Request("https://editor.example/api/agent/sessions/any/circuit", {
        method: "OPTIONS",
        headers: {
          origin: "https://editor.example",
          "access-control-request-method": "POST",
          "access-control-request-headers": headers.join(", "),
        },
      }),
      site.env,
    ))!;
    expect(preflight.status).toBe(204);
    expect(
      preflight.headers.get("access-control-allow-headers")!.split(/,\s*/u),
    ).toEqual(expect.arrayContaining(headers));

    const { editor, agent } = await site.session("p-headers", site.browser());
    const placed = await agent(
      "circuit",
      {
        requestId: "with-headers",
        operation: "transact",
        documentId: "main",
        transactionId: "with-headers",
        expectedRevision: editor.controller.document.revision,
        edits: [
          {
            kind: "add_instance",
            instance: {
              id: "r1",
              reference: "R1",
              symbolId: "resistor",
              placement: {
                position: { x: 100, y: 100 },
                rotation: 0,
                mirror: "none",
              },
              netlist: { parameters: { value: "1k" } },
            },
          },
        ],
      },
      { "x-agent-tool-call": "call-1", "x-agent-tool-text": "mcp-1,12,345" },
    );
    expect(placed).toMatchObject({ ok: true, applied: true });
    await vi.waitFor(async () =>
      expect((await site.agentSummary())?.traffic?.all).toMatchObject({
        requests: 1,
        toolCalls: 1,
        toolCallRequests: 1,
        toolTextInputTokens: 12,
        toolTextOutputTokens: 345,
      }),
    );
    await vi.waitFor(async () =>
      expect(await site.figures()).toEqual({
        all: "1 / 1 / 1",
        external: "1 / 1 / 1",
      }),
    );
  });

  it("counts automated sessions, and one bound while its accounts were unreachable as not signed in", async () => {
    const site = countingSite(true, false);
    const sessions = [
      // An automated browser, as a crawler filter would refuse it.
      await site.session(
        "p-headless",
        site.browser("", {
          "user-agent": "Mozilla/5.0 HeadlessChrome/131.0",
          "sec-ch-ua": '"HeadlessChrome";v="131"',
        }),
      ),
      // A signed-in browser whose account region is down.
      await site.session(
        "p-region-down",
        site.browser(`${AUTH_SESSION_COOKIE}=signed-in`),
      ),
    ];
    for (const [index, session] of sessions.entries())
      expect(await session.place(`edit-${index}`)).toMatchObject({
        applied: true,
      });
    await vi.waitFor(async () =>
      expect(await site.figures()).toEqual({
        all: "2 / 2 / 2",
        external: "2 / 2 / 2",
      }),
    );
  });

  it("counts no session that asked not to be counted, or on a site without the key", async () => {
    const unbound = countingSite();
    const sessions = [
      await unbound.session("p-dnt", unbound.browser("", { dnt: "1" })),
      await unbound.session("p-gpc", unbound.browser("", { "sec-gpc": "1" })),
      await unbound.session(
        "p-opted-out",
        unbound.browser(`${ANALYTICS_OPT_OUT_COOKIE}=1`),
      ),
    ];
    // A launch the browser approved while asking not to be counted.
    const launch = countingSite();
    const launched = await launch.session(
      "p-launch",
      launch.browser("", { dnt: "1" }),
      true,
    );
    expect(await launched.place("launched")).toMatchObject({ applied: true });
    await settled();
    expect((await launch.figures()).all).toBe("0 / 0 / 0");
    const keyless = countingSite(false);
    sessions.push(await keyless.session("p-keyless", keyless.browser()));
    for (const [index, session] of sessions.entries())
      expect(await session.place(`edit-${index}`)).toMatchObject({
        applied: true,
      });
    await settled();
    for (const site of [unbound, keyless])
      expect(await site.figures()).toEqual({
        all: "0 / 0 / 0",
        external: "0 / 0 / 0",
      });
  });
});
