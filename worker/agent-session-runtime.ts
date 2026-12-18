import {
  regionalAgentId,
  regionalAgentNamespace,
  routeAgentRegion,
  type AgentRegionalEnv,
} from "./agent-regional-routing";
import {
  AgentAdapterVersionSchema,
  AgentAdapterInstallationSchema,
  type AgentAdapterInstallation,
  AgentClaimRequestSchema,
  AgentRedemptionKeySchema,
  AgentConnectorResumeRequestSchema,
  DEFAULT_AGENT_SESSION_LIMITS,
  AgentSessionMachine,
  AgentTransportErrorResponseSchema,
  agentEditPermissions,
  agentCircuitOpenApi,
  agentMcpBootstrapManifest,
  agentSessionFromOtherSite,
  agentSiteSessionId,
  agentTransportErrorMessage,
  agentTransportErrorStatus,
  type AgentCircuitRequest,
  type AgentFileResourceRequest,
  type AgentSessionScope,
  type AgentSimulationResourceRequest,
  type AgentProjectResourceRequest,
  type AgentTransportErrorCode,
  type AgentTransportErrorResponse,
} from "@icm/agent-adapter";
import { agentOperatingKit } from "@icm/agent-adapter/kit";
import {
  BROWSER_LAUNCH_PATH,
  BROWSER_LAUNCH_PENDING_PROJECT,
  BROWSER_LAUNCH_RENEWAL_PATH,
  DEVICE_TOKEN_CHALLENGE_PATH,
  DEVICE_TOKEN_PATH,
  DEVICE_TRUST_PATH,
} from "@icm/agent-adapter/browser-launch";
import { editorLaunchPage, renewEditorLaunch } from "./agent-editor-launch";
import {
  bindAgentEdits,
  bindingHeaders,
  type AgentEditStatisticsEnv,
} from "./agent-edit-statistics";
import { sessionUserOf, type AuthEnv } from "./auth";
import { routeTrustedDevices } from "./agent-device-trust";
import { routeDeviceToken } from "./agent-device-token";
import type { AgentArtifactBucket } from "./agent-artifacts";
import {
  LIMIT_ACCOUNT_HEADER,
  LIMIT_ADDRESS_HEADER,
  limitHeaders,
} from "./agent-session-limits";

export const SESSION_STATE_KEY = "agent-session-v1";
/**
 * Each completed write's request record, stored once under its own key so the
 * session state above stays small however long the session runs (#1329).
 */
export const REQUEST_LEDGER_KEY_PREFIX = "agent-request:";
export function requestLedgerKey(requestId: string): string {
  return `${REQUEST_LEDGER_KEY_PREFIX}${requestId}`;
}
/**
 * The release an adapter names on claim or resume, for the editor to show
 * (#1844) and the session to hold to the site's minimum (#2812); ignored when
 * malformed. A refusal points at this origin's manifest.
 */
export function adapterHeaders(
  request: Request,
  origin: string,
): {
  adapterVersion?: string;
  adapterStaged?: string;
  installation?: AgentAdapterInstallation;
  manifestUrl?: string;
} {
  const raw = request.headers.get("x-agent-adapter-state");
  let installation;
  if (raw && raw.length <= 512) {
    try {
      installation = AgentAdapterInstallationSchema.safeParse(
        JSON.parse(raw),
      ).data;
    } catch {
      /* Ignore malformed optional metadata. */
    }
  }
  const parsed = AgentAdapterVersionSchema.safeParse(
    request.headers.get("x-agent-adapter-version"),
  );
  // The release it downloaded for its next launch (#2814).
  const staged = AgentAdapterVersionSchema.safeParse(
    request.headers.get("x-agent-adapter-staged"),
  );
  return parsed.success
    ? {
        adapterVersion: parsed.data,
        ...(installation ? { installation } : {}),
        ...(staged.success ? { adapterStaged: staged.data } : {}),
        manifestUrl: `${origin}/api/agent/mcp-manifest.json`,
      }
    : {};
}

/** The redeemer's own key, telling its retry apart from another adapter. */
function redemptionKey(request: Request): { redemptionKey?: string } {
  const parsed = AgentRedemptionKeySchema.safeParse(
    request.headers.get("x-agent-redemption"),
  );
  return parsed.success ? { redemptionKey: parsed.data } : {};
}

/**
 * Sessions live in this site's Durable Objects only: another site's Claim or
 * connector would reach an empty session here (web-agent-session.md#pairing).
 */
function wrongSite(origin: string, allowedOrigin: string): Response {
  return jsonResponse(
    errorBody(
      "CLAIM_WRONG_SITE",
      `${errorMessage("CLAIM_WRONG_SITE")} This site is ${origin}.`,
    ),
    transportStatus("CLAIM_WRONG_SITE"),
    allowedOrigin,
  );
}

export const EDITOR_SOCKET_TAG = "editor";
export const EDITOR_PROTOCOL = "icm-agent-session";
export const FORWARD_TIMEOUT_MS = 30_000;
/** Simulation start returns a receipt; it uses the ordinary RPC deadline. */
export const SIMULATION_FORWARD_TIMEOUT_MS = FORWARD_TIMEOUT_MS;
export const EXPIRY_WARNING_MS = 60_000;
const CREATE_BODY_LIMIT = 64_000;
const CLAIM_BODY_LIMIT = 8_000;
const CONNECTOR_BODY_LIMIT = 8_000;

export type RelayError = AgentTransportErrorResponse;

export type AgentSessionNamespaceLike = {
  getByName(name: string): {
    fetch(input: string | Request, init?: RequestInit): Promise<Response>;
  };
};

export interface AgentSessionRouterEnv
  extends AgentRegionalEnv, AgentEditStatisticsEnv {
  AGENT_SESSION: AgentSessionNamespaceLike;
  AGENT_ALLOWED_ORIGIN?: string;
  /** A local test relay's faster launch clock (`browserLaunchClock`). */
  AGENT_LAUNCH_CLOCK_SCALE?: string;
  AGENT_MCP_DOWNLOAD_ORIGIN?: string;
  AUTH?: AuthEnv["AUTH"];
}

export type DurableStorageLike = {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  list?(options: { limit: number }): Promise<Map<string, unknown>>;
  delete?(keys: string[]): Promise<number>;
  deleteAll?(): Promise<void>;
  setAlarm?(scheduledTime: number): Promise<void>;
};

export type DurableStateLike = {
  storage: DurableStorageLike;
  blockConcurrencyWhile?(callback: () => Promise<void>): void;
  acceptWebSocket?(socket: WebSocket, tags?: string[]): void;
  getWebSockets?(tag?: string): WebSocket[];
};

export type AgentSessionEnv = AgentRegionalEnv &
  AgentEditStatisticsEnv & {
    AGENT_ALLOWED_ORIGIN?: string;
    /** A local test relay's faster launch clock (`browserLaunchClock`). */
    AGENT_LAUNCH_CLOCK_SCALE?: string;
    SIMULATION_ARTIFACTS?: AgentArtifactBucket;
    AGENT_SESSION?: AgentSessionNamespaceLike;
    /** Revokes a device's tokens when its tab stops trusting it (#2832). */
    AUTH?: AuthEnv["AUTH"];
  };

export type WebSocketPairShape = { 0: WebSocket; 1: WebSocket };
export type WebSocketPairConstructor = new () => WebSocketPairShape;

export type PendingForward = {
  transaction: boolean;
  receivingReceipt?: boolean;
  resolve: (value: unknown, workspaceId?: string) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  socket: WebSocket;
};

export function relayHeaders(allowedOrigin: string | null): Headers {
  const headers = new Headers({
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "access-control-expose-headers":
      "x-agent-context, x-agent-workspace, x-agent-relay-ms, x-agent-editor-ms, x-agent-editor-visibility, x-agent-server-ms, x-agent-restore-ms, x-agent-pre-forward-ms, x-agent-forward-ms, x-agent-post-forward-ms, x-agent-cache",
  });
  if (allowedOrigin !== null) {
    headers.set("access-control-allow-origin", allowedOrigin);
    headers.set("vary", "Origin");
  }
  return headers;
}

function requestOriginAllowed(
  request: Request,
  allowedOrigin: string,
): boolean {
  const origin = request.headers.get("origin");
  return origin === null || origin === allowedOrigin;
}

async function readBoundedText(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false };
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { ok: false };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(bytes) };
}

async function readBoundedJson(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; tooLarge: boolean }> {
  const body = await readBoundedText(request, maxBytes);
  if (!body.ok) return { ok: false, tooLarge: true };
  try {
    return { ok: true, value: JSON.parse(body.text) };
  } catch {
    return { ok: false, tooLarge: false };
  }
}

/** Route the public `/api/agent/*` resource surface to one session DO. */
export async function routeAgentSessionRequest(
  request: Request,
  env: AgentSessionRouterEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/agent/")) return null;
  const peer = await routeAgentRegion(request, env);
  if (peer) return peer;
  env = {
    ...env,
    AGENT_SESSION: regionalAgentNamespace(env.AGENT_SESSION, env),
  };
  if (
    url.pathname === DEVICE_TRUST_PATH ||
    url.pathname.startsWith(DEVICE_TRUST_PATH + "/")
  )
    return routeTrustedDevices(request, env);
  if (
    (url.pathname === DEVICE_TOKEN_PATH ||
      url.pathname === DEVICE_TOKEN_CHALLENGE_PATH) &&
    request.method === "POST"
  ) {
    const body = await readBoundedJson(request, 2048);
    return routeDeviceToken(request, body.ok ? body.value : null, env);
  }
  // Only a top-level loopback form may display the launch prompt. Redeeming
  // its grant is same-origin. Circuit routes retain their ordinary checks.
  if (
    (url.pathname === BROWSER_LAUNCH_PATH ||
      url.pathname === BROWSER_LAUNCH_RENEWAL_PATH) &&
    request.method === "POST"
  ) {
    const form = await readBoundedText(request, 1024);
    if (!form.ok) return new Response(null, { status: 413 });
    const fields = new URLSearchParams(form.text);
    return url.pathname === BROWSER_LAUNCH_PATH
      ? editorLaunchPage(request, fields, env)
      : renewEditorLaunch(request, fields, env);
  }
  const allowedOrigin = env.AGENT_ALLOWED_ORIGIN ?? url.origin;
  if (!requestOriginAllowed(request, allowedOrigin)) {
    return jsonResponse(
      errorBody("UNAUTHORIZED_ORIGIN", errorMessage("UNAUTHORIZED_ORIGIN")),
      403,
      allowedOrigin,
    );
  }
  if (request.method === "OPTIONS") {
    const headers = relayHeaders(allowedOrigin);
    headers.set(
      "access-control-allow-methods",
      "GET, HEAD, PUT, POST, DELETE, OPTIONS",
    );
    // The MCP adapter's tool-call and tool-text headers are accepted before
    // anything counts them (#2794).
    headers.set(
      "access-control-allow-headers",
      "authorization, content-type, x-editor-secret, x-artifact-ref, x-artifact-protocol, x-artifact-lease, x-agent-context, x-agent-workspace, x-agent-redemption, x-agent-tool-call, x-agent-tool-text, range, if-range",
    );
    return new Response(null, { status: 204, headers });
  }
  if (request.method === "GET" && url.pathname === "/api/agent/openapi.json") {
    return jsonResponse(agentCircuitOpenApi, 200, allowedOrigin);
  }
  if (request.method === "GET" && url.pathname === "/api/agent/kit") {
    return jsonResponse(agentOperatingKit, 200, allowedOrigin);
  }
  if (
    request.method === "GET" &&
    url.pathname === "/api/agent/mcp-manifest.json"
  ) {
    const servesArchive = env.AGENT_MCP_DOWNLOAD_ORIGIN === url.origin;
    const response = jsonResponse(
      agentMcpBootstrapManifest(url.origin, servesArchive),
      200,
      allowedOrigin,
    );
    // A prior site archive may disappear when the Worker version changes.
    response.headers.set(
      "cache-control",
      servesArchive ? "no-store" : "public, max-age=300",
    );
    return response;
  }

  if (request.method === "POST" && url.pathname === "/api/agent/sessions") {
    const parsedBody = await readBoundedJson(request, CREATE_BODY_LIMIT);
    if (!parsedBody.ok) {
      return jsonResponse(
        { error: parsedBody.tooLarge ? "Request too large" : "Invalid JSON" },
        parsedBody.tooLarge ? 413 : 400,
        allowedOrigin,
      );
    }
    const body = parsedBody.value as Record<string, unknown>;
    const sessionId = agentSiteSessionId(
      url.origin,
      regionalAgentId(crypto.randomUUID(), env),
    );
    const launch =
      body.projectId === BROWSER_LAUNCH_PENDING_PROJECT &&
      body.browserLaunch === true;
    // The editor's request binds its session; a launch binds on approval.
    const binding = launch
      ? null
      : await bindAgentEdits(request, env, sessionId);
    // A launch counts against its address until approved; an editor's
    // session against its signed-in account, else its address (#2830).
    const account = launch
      ? undefined
      : (await sessionUserOf(request, env).catch(() => null))?.id;
    const response = await env.AGENT_SESSION.getByName(sessionId).fetch(
      "https://agent-session.internal/create",
      {
        method: "POST",
        headers: bindingHeaders(binding, {
          "content-type": "application/json",
          ...(await limitHeaders(request, account)),
        }),
        body: JSON.stringify({ ...body, sessionId }),
      },
    );
    const result = (await response.json().catch(() => null)) as {
      ok?: boolean;
      session?: Record<string, unknown> & { claimCode?: unknown };
    } | null;
    if (!response.ok || !result?.session) {
      return jsonResponse(
        result ?? { error: "Session creation failed" },
        response.status,
        allowedOrigin,
      );
    }
    const rawClaim = result.session.claimCode;
    const { editorSecret, ...session } = result.session;
    const createdResponse = jsonResponse(
      {
        ...result,
        session: {
          ...session,
          ...(launch ? { launchGrant: editorSecret } : { editorSecret }),
          claimCode:
            typeof rawClaim === "string"
              ? `${sessionId}.${rawClaim}`
              : rawClaim,
        },
      },
      200,
      allowedOrigin,
    );
    // Same-origin browser handoff uses relay time, not the computer's clock.
    createdResponse.headers.set("date", new Date().toUTCString());
    return createdResponse;
  }

  if (request.method === "POST" && url.pathname === "/api/agent/claims") {
    const parsedBody = await readBoundedJson(request, CLAIM_BODY_LIMIT);
    if (!parsedBody.ok) {
      return jsonResponse(
        errorBody(
          parsedBody.tooLarge ? "REQUEST_TOO_LARGE" : "CLAIM_INVALID",
          errorMessage(
            parsedBody.tooLarge ? "REQUEST_TOO_LARGE" : "CLAIM_INVALID",
          ),
        ),
        parsedBody.tooLarge ? 413 : 401,
        allowedOrigin,
      );
    }
    const parsedClaim = AgentClaimRequestSchema.safeParse(parsedBody.value);
    const claimCode = parsedClaim.success ? parsedClaim.data.claimCode : "";
    const separator = claimCode.indexOf(".");
    if (separator <= 0) {
      return jsonResponse(
        errorBody("CLAIM_INVALID", errorMessage("CLAIM_INVALID")),
        401,
        allowedOrigin,
      );
    }
    const sessionId = claimCode.slice(0, separator);
    const code = claimCode.slice(separator + 1);
    if (agentSessionFromOtherSite(sessionId, url.origin))
      return wrongSite(url.origin, allowedOrigin);
    return env.AGENT_SESSION.getByName(sessionId).fetch(
      "https://agent-session.internal/claim",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code,
          ...adapterHeaders(request, url.origin),
          ...redemptionKey(request),
        }),
      },
    );
  }

  if (
    request.method === "POST" &&
    url.pathname === "/api/agent/connectors/resume"
  ) {
    const parsedBody = await readBoundedJson(request, CONNECTOR_BODY_LIMIT);
    if (!parsedBody.ok) {
      return jsonResponse(
        errorBody(
          parsedBody.tooLarge ? "REQUEST_TOO_LARGE" : "CONNECTOR_INVALID",
          errorMessage(
            parsedBody.tooLarge ? "REQUEST_TOO_LARGE" : "CONNECTOR_INVALID",
          ),
        ),
        parsedBody.tooLarge ? 413 : 401,
        allowedOrigin,
      );
    }
    const parsed = AgentConnectorResumeRequestSchema.safeParse(
      parsedBody.value,
    );
    if (!parsed.success) {
      return jsonResponse(
        errorBody("CONNECTOR_INVALID", errorMessage("CONNECTOR_INVALID")),
        401,
        allowedOrigin,
      );
    }
    if (agentSessionFromOtherSite(parsed.data.sessionId, url.origin))
      return wrongSite(url.origin, allowedOrigin);
    return env.AGENT_SESSION.getByName(parsed.data.sessionId).fetch(
      "https://agent-session.internal/resume-connector",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          connectorToken: parsed.data.connectorToken,
          ...adapterHeaders(request, url.origin),
        }),
      },
    );
  }

  const match =
    /^\/api\/agent\/sessions\/([^/]+)(?:\/(circuit|files|simulation|projects|events|editor|control|status|adapter|activity|detached-editor|artifact-status|artifacts\/[a-zA-Z0-9_-]{1,128}))?$/u.exec(
      url.pathname,
    );
  if (!match) return jsonResponse({ error: "Not found" }, 404, allowedOrigin);
  const [, sessionId, resource] = match;
  const internalPath = resource ? `/${resource}` : "/session";
  const headers = new Headers(request.headers);
  headers.delete("host");
  // Only the Worker names a session's limit keys.
  headers.delete(LIMIT_ADDRESS_HEADER);
  headers.delete(LIMIT_ACCOUNT_HEADER);
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
  };
  if (resource?.startsWith("artifacts/") && request.method === "PUT") {
    init.body = request.body;
    init.duplex = "half";
  } else if (request.method !== "GET" && request.method !== "HEAD") {
    const body = await readBoundedText(
      request,
      DEFAULT_AGENT_SESSION_LIMITS.maxRequestBytes,
    );
    if (!body.ok) {
      return jsonResponse(
        errorBody("REQUEST_TOO_LARGE", errorMessage("REQUEST_TOO_LARGE")),
        413,
        allowedOrigin,
      );
    }
    init.body = body.text;
  }
  return env.AGENT_SESSION.getByName(sessionId!).fetch(
    new Request(`https://agent-session.internal${internalPath}`, init),
  );
}

export function jsonResponse(
  body: unknown,
  status = 200,
  allowedOrigin: string | null = null,
  extraHeaders: Readonly<Record<string, string>> = {},
): Response {
  const headers = relayHeaders(allowedOrigin);
  for (const [name, value] of Object.entries(extraHeaders))
    headers.set(name, value);
  return new Response(JSON.stringify(body), { status, headers });
}

export function errorBody(
  code: AgentTransportErrorCode,
  message: string,
): RelayError {
  return AgentTransportErrorResponseSchema.parse({
    ok: false,
    error: { code, message },
  });
}

/**
 * The refusal of an adapter below the site's minimum (#2812). Adapters
 * released before it show only the message, so the message names the way out.
 */
export function adapterUpdateRequiredBody(
  adapterVersion: string,
  minimumVersion: string,
  manifestUrl: string,
): RelayError {
  return AgentTransportErrorResponseSchema.parse({
    ok: false,
    error: {
      code: "ADAPTER_UPDATE_REQUIRED",
      message: `This MCP adapter ${adapterVersion} is older than ${minimumVersion}, the oldest release this site pairs. Update it from ${manifestUrl}, then connect again from a new Agent conversation; the Claim or connector stays valid.`,
      minimumVersion,
      manifestUrl,
      nextAction: `Update the adapter from ${manifestUrl}: call connection_status({"update":true}) where it is offered, otherwise rerun the manifest's installer for this host. Then connect from a new Agent conversation with the same Claim or saved connector.`,
    },
  });
}

// Both projections come from the exhaustive transport-error table owned by
// agent-adapter; a new wire code cannot land without stating its status.
export function transportStatus(code: AgentTransportErrorCode): number {
  return agentTransportErrorStatus(code);
}

export function errorMessage(code: AgentTransportErrorCode): string {
  return agentTransportErrorMessage(code);
}

export function bearerToken(request: Request): string {
  const value = request.headers.get("authorization") ?? "";
  return value.startsWith("Bearer ") ? value.slice(7) : "";
}

export function editorSecret(request: Request): string {
  const protocols = (request.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((value) => value.trim());
  if (protocols[0] === EDITOR_PROTOCOL && protocols[1]) return protocols[1];
  return request.headers.get("x-editor-secret") ?? "";
}

export function operationScopes(
  request: AgentCircuitRequest,
): AgentSessionScope[] {
  switch (request.operation) {
    case "capabilities":
      return [];
    case "snapshot":
      return [
        "circuit.snapshot",
        ...(request.includeSourceSpans
          ? ["circuit.source-spans" as const]
          : []),
      ];
    case "render":
      return ["circuit.render"];
    case "transact":
      if (request.semanticIntent) {
        return ["editor.semantic-control"];
      }
      if (request.wireIntent) {
        return ["circuit.edit.geometry", "circuit.edit.connectivity"];
      }
      return [
        ...new Set(
          (request.edits ?? []).flatMap((edit) =>
            (agentEditPermissions(edit) ?? []).map(
              (permission): AgentSessionScope => `circuit.edit.${permission}`,
            ),
          ),
        ),
      ];
  }
}

export function fileOperationScopes(
  request: AgentFileResourceRequest,
): AgentSessionScope[] {
  switch (request.operation) {
    case "simulation-input": {
      // A Project's Testbench files are authored source, so they take the
      // Project's own grants; session workspaces, runs and artifacts are
      // hosted simulation and keep `simulation.run` (#2110).
      const input = request.input;
      if (
        (input.action === "list" || input.action === "read") &&
        input.owner?.kind === "project-folder"
      )
        return ["project.download"];
      if (input.action === "update" && input.owner.kind === "project-folder")
        return [
          "project.import",
          ...(input.circuitEdits.length
            ? ["circuit.edit.connectivity" as const]
            : []),
        ];
      return ["simulation.run"];
    }
    case "import-cell":
      return [
        "project.import",
        "circuit.edit.geometry",
        "circuit.edit.connectivity",
        "circuit.edit.presentation",
      ];
    case "download":
      return [
        request.artifact === "project" ? "project.download" : "visual.download",
      ];
    // It reads the delivered netlist back, as a Project download does.
    case "review":
      return ["project.import", "project.download"];
    case "stage":
    case "locate-local":
    case "inspect":
    case "discard":
    case "request-approval":
    case "open":
      return ["project.import"];
  }
}

/**
 * `capabilities` and static `authoring-help` are free: asking
 * what a deployment can do is not doing it, and an Agent that must hold a
 * scope merely to discover it has none is being told to guess. Running is
 * its own grant, apart from every edit scope.
 */
export function simulationOperationScopes(
  request: AgentSimulationResourceRequest,
): AgentSessionScope[] {
  switch (request.operation) {
    case "capabilities":
    case "authoring-help":
      return [];
    case "prepare":
    case "run":
    case "start":
    case "read":
    case "record":
    case "catalog":
    case "cancel":
    case "prepare-batch":
    case "start-batch":
    case "read-batch":
    case "history":
    case "history-usage":
    case "resource-usage":
    case "history-delete":
    case "cancel-batch":
    case "prepare-sweep":
    case "export":
      return ["simulation.run"];
  }
}

/** The scopes a Project operation needs. */
export function projectOperationScopes(
  request: AgentProjectResourceRequest,
): AgentSessionScope[] {
  const circuitEdits: AgentSessionScope[] = [
    "circuit.edit.geometry",
    "circuit.edit.connectivity",
    "circuit.edit.presentation",
  ];
  const importAndEdit: AgentSessionScope[] = [
    "project.import",
    ...circuitEdits,
  ];
  switch (request.operation) {
    case "components":
      return request.request.action === "list" ||
        request.request.action === "read" ||
        request.request.action === "record" ||
        request.request.action === "browse" ||
        request.request.action === "authoring-read" ||
        request.request.action === "drafts" ||
        (request.request.action === "delete-drafts" &&
          request.request.dryRun) ||
        (request.request.action === "authoring-apply" &&
          request.request.dryRun) ||
        request.request.action === "inspect"
        ? ["circuit.snapshot"]
        : [
              "insert",
              "authoring-update",
              "authoring-save",
              "delete-drafts",
              "authoring-apply",
            ].includes(request.request.action)
          ? importAndEdit
          : ["components.publish"];
    case "insert-gallery-entry":
      return importAndEdit;
    case "workspace":
      return request.request.action === "list"
        ? ["circuit.snapshot"]
        : importAndEdit;
    case "list-gallery":
    case "read-gallery-entry":
    case "read-gallery-revision":
    case "read-gallery-entries":
    case "read-gallery-feedback":
      return ["circuit.snapshot"];
    case "read-project-code":
    case "read-netlist":
      return ["project.download"];
    case "replace-project-code":
      return circuitEdits;
    case "replace-netlist":
      return ["circuit.edit.connectivity", "circuit.edit.presentation"];
    case "list-projects":
    case "list-cells":
    case "import-cell":
      return ["project.import"];
    // What the Editor account says in the Gallery, published as it says it.
    case "publish-gallery-entry":
    case "update-gallery-entry":
    case "post-gallery-feedback":
      return ["gallery.publish"];
  }
}

export function redeemClaimResponse(
  machine: AgentSessionMachine,
  code: string,
  now: number,
  redemptionKey?: string,
):
  | {
      ok: true;
      sessionId: string;
      agentToken: string;
      tokenExpiresAt: number;
      connectorToken: string;
      connectorExpiresAt: number;
      scopes: string[];
      projectId: string;
      documentIds: string[];
    }
  | RelayError {
  const result = machine.redeemClaim(code, now, redemptionKey);
  return result.ok
    ? {
        ok: true,
        sessionId: machine.sessionId,
        agentToken: result.claim.agentToken,
        tokenExpiresAt: result.claim.tokenExpiresAt,
        connectorToken: result.claim.connectorToken,
        connectorExpiresAt: result.claim.connectorExpiresAt,
        scopes: [...result.claim.scopes],
        projectId: machine.projectId,
        documentIds: machine.documentIds,
      }
    : errorBody(result.code, errorMessage(result.code));
}
