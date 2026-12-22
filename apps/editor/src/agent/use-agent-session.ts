import { useCallback, useEffect, useRef, useState } from "react";

import {
  AGENT_API_VERSION,
  DEFAULT_AGENT_SESSION_LIMITS,
  TRANSACTION_RECEIPT_ENCODING,
  encodeTransactionReceipt,
  type AgentCircuitResponse,
  AGENT_HEARTBEAT_INTERVAL_MS,
  AGENT_HEARTBEAT_TIMEOUT_MS,
  AGENT_SESSION_PROTOCOL_VERSION,
  AgentSessionEventSchema,
  AgentSessionMessageSchema,
  AgentSessionScopeSchema,
  isReadOnlyCircuitRequest,
  isReadOnlyFileRequest,
  isReadOnlySimulationRequest,
  isReadOnlyProjectRequest,
  parseAgentFileResourceRequest,
  parseAgentSimulationResourceRequest,
  parseAgentProjectResourceRequest,
  createAgentCircuitService,
  parseAgentCircuitRequest,
  type AgentAdapterRefusal,
  type AgentAdapterInstallation,
  type AgentOperationHost,
  type AgentFileResourceRequest,
  type AgentFileResourceResponse,
  type AgentSessionScope,
  type AgentSimulationResourceRequest,
  type AgentSimulationResourceResponse,
  type AgentProjectResourceRequest,
  type AgentProjectResourceResponse,
  agentDocumentRoster,
} from "@icm/agent-adapter";
import { sha256Hex } from "@icm/derived";
import type { CircuitProject } from "@icm/model";
import { ArtifactDownloadError } from "@icm/simulation-service/files";

import { ACCOUNT_CHANGED_EVENT } from "../components/account";
import type { AgentConnectionStatus } from "./connect-agent-panel";
import { claimDeadline, claimNow } from "./claim-clock";
import type { AgentPairing } from "./headless-pairing";
import { transitionAgentSession } from "./agent-session-state-machine";
import { agentCircuitServiceOptions } from "./agent-service-options";
import {
  agentEditReport,
  type AgentAnsweredRequest,
  type AgentEditReport,
} from "./agent-edit-report";
import {
  ConnectionOperation,
  type ConnectionOperationKind,
} from "./connection-operation";
import {
  clearAgentSessionRecovery,
  readAgentSessionRecovery,
  writeAgentSessionRecovery,
  type AgentSessionRecoveryRecord,
} from "./session-recovery";
import { createHeartbeat, isHeartbeatAck } from "./transport-liveness";
import type {
  SessionTransport,
  TransportDiagnostic,
} from "./session-transport";

interface CreatedSessionResponse {
  ok: true;
  session: {
    sessionId: string;
    editorSecret: string;
    claimCode: string;
    claimExpiresAt: number;
    expiresAt: number;
  };
}

function isCreatedSessionResponse(
  value: unknown,
): value is CreatedSessionResponse {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { ok?: unknown; session?: unknown };
  if (
    candidate.ok !== true ||
    typeof candidate.session !== "object" ||
    candidate.session === null
  ) {
    return false;
  }
  const session = candidate.session as Record<string, unknown>;
  return (
    typeof session.sessionId === "string" &&
    typeof session.editorSecret === "string" &&
    typeof session.claimCode === "string" &&
    typeof session.claimExpiresAt === "number" &&
    typeof session.expiresAt === "number"
  );
}

type LiveSession = {
  /** The last request was answered with this tab in the background. */
  answeredHidden?: boolean;
  contextRevision: () => string;
  projectId: string;
  documentIds: () => string[];
  sessionId: string;
  editorSecret: string;
  claimCode: string | null;
  /** Page-clock deadline, not the relay's wall timestamp; never persisted. */
  claimExpiresAt: number | null;
  expiresAt: number;
  scopes: AgentSessionScope[];
  /** The account that trusts the device that opened this task, if one did. */
  trustedAccount: string | null;
  /**
   * End the task when the browser has left `trustedAccount`, resolving
   * whether it did; an unreadable account leaves the task running.
   */
  endIfAccountLeft: () => Promise<boolean>;
  socket: WebSocket | null;
  claimed: boolean;
  paused: boolean;
  allowReconnect: boolean;
  transport?: SessionTransport;
  acknowledgedContext?: string | undefined;
  publishArtifact?: import("@icm/simulation-service/files").ArtifactPublisher;
  requestCache: Map<
    string,
    { payloadHash: string; response: unknown; byteLength: number }
  >;
  requestCacheBytes: number;
  requestHashes: Map<string, string>;
  /** Each write's edit report, sent again with a same-ID retry's reply. */
  requestEdits: Map<string, AgentEditReport>;
  pendingRequests: number;
  attachedFileHosts: WeakSet<object>;
};

const BROWSER_CACHE_MAX_ENTRIES = 32;
const BROWSER_CACHE_MAX_BYTES = 16_000_000;
function sendHeartbeat(
  live: LiveSession,
  socket: WebSocket,
  nonce: string = crypto.randomUUID(),
): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  let documentIds: string[];
  try {
    documentIds = live.documentIds();
  } catch {
    return;
  } // A host may be between teardown and registration; the next heartbeat retries.
  socket.send(
    JSON.stringify({
      ...createHeartbeat(live.sessionId, nonce),
      projectId: live.projectId,
      contextRevision: live.contextRevision(),
      documentIds,
    }),
  );
}

function stopReconnect(live: LiveSession): void {
  live.allowReconnect = false;
  live.transport?.stop();
}

export interface AgentSessionViewModel {
  pendingOperation: ConnectionOperationKind | null;
  status: AgentConnectionStatus;
  claimCode: string | null;
  /** Page-clock deadline shared by the dialog, Properties and headless handoff. */
  claimExpiresAt: number | null;
  scopes: readonly AgentSessionScope[];
  expiresAt: number | null;
  /** The session's final minute: "Keep connected" renews it. */
  expiringSoon: boolean;
  error: string | null;
  /**
   * An Agent request was answered while this tab was in the background,
   * where a browser may slow it down (#1227); cleared by one answered in
   * front.
   */
  backgroundRequests: boolean;
  /** The release the paired adapter named, when it named one (#1844). */
  adapterVersion: string | null;
  /** The release that adapter downloaded for its next launch (#2814). */
  adapterStaged: string | null;
  adapterInstallation: AgentAdapterInstallation | null;
  /** The release the relay refused below its minimum, until one pairs (#2812). */
  adapterRefusal: AgentAdapterRefusal | null;
  /** A trusted device opened this task, which acts as the account trusting it. */
  trustedDevice: boolean;
}

/** How often a present person renews the session: well inside its window. */
const PRESENCE_INTERVAL_MS = 5 * 60_000;
/** Human input this recent, or a visible tab, counts as someone present. */
const PRESENCE_WINDOW_MS = 30 * 60_000;

export interface UseAgentSessionOptions {
  contextRevision: string;
  contextReady?: boolean;
  /**
   * Disables all browser-side Agent lifecycle work.  This is deliberately a
   * UI/host switch, not an API gate: MCP and loopback deployments remain
   * independently available.
   */
  enabled: boolean;
  recover?: boolean;
  /**
   * Automation's pairing, asked for with `?agent=pair` (#1523): once the
   * editor is bound and no connection was recovered, the page connects as
   * Connect Agent does, once, and the pairing hands over the claim code.
   */
  pairOnLoad?: AgentPairing;
  beforeConnect?: () => Promise<void>;
  project: CircuitProject;
  /** The Cell on the canvas: an Agent's default Cell. */
  openDocumentId?: string;
  projectSessionId: string;
  host: AgentOperationHost;
  /**
   * The account this browser is signed in to, read afresh: its id, null when
   * signed out, undefined when it cannot be read. A trusted task acts only as
   * the account that trusts its device (#2827).
   */
  signedInAccount?: () => Promise<string | null | undefined>;
  /** Resolve an open working copy without selecting its browser tab. */
  resolveWorkspace?: (
    workspaceId: string,
  ) => Pick<
    UseAgentSessionOptions,
    "host" | "fileHost" | "simulationHost" | "projectHost"
  > | null;
  /** The Project open as a working copy, for reporting what an Agent copied into it. */
  workspaceProjectId?: (workspaceId: string) => string | null;
  fileHost?: {
    readonly workspaceId?: string | undefined;
    setArtifactPublisher?: (
      publisher: import("@icm/simulation-service/files").ArtifactPublisher,
      options?: { leasedDownloads?: boolean },
    ) => void;
    handle: (
      request: AgentFileResourceRequest,
    ) => Promise<AgentFileResourceResponse>;
    clear?: () => void;
  };
  /** Session-owned prepared inputs and run receipts; revoked with the session. */
  simulationHost?: {
    clear?: () => Promise<void>;
    handle: (
      request: AgentSimulationResourceRequest,
    ) => Promise<AgentSimulationResourceResponse>;
  };
  projectHost?: {
    handle: (
      request: AgentProjectResourceRequest,
    ) => Promise<AgentProjectResourceResponse>;
  };
}

export interface UseAgentSessionResult extends AgentSessionViewModel {
  /** Bounded local diagnostics; no credentials, payloads or Project contents. */
  transportDiagnostics: readonly TransportDiagnostic[];
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  /** Renew a session about to end, as an explicit human choice. */
  keepConnected: () => void;
  reconnect: () => void;
  newConnection: () => Promise<void>;
  revoke: () => Promise<void>;
  /** End this trusted task and stop trusting the device that opened it. */
  untrustDevice: () => Promise<void>;
}

function attachArtifactPublisher(
  live: LiveSession,
  fileHost: UseAgentSessionOptions["fileHost"],
): void {
  if (
    !fileHost?.setArtifactPublisher ||
    !live.publishArtifact ||
    live.attachedFileHosts.has(fileHost)
  )
    return;
  fileHost.setArtifactPublisher(live.publishArtifact, {
    leasedDownloads: true,
  });
  live.attachedFileHosts.add(fileHost);
}

function socketUrl(sessionId: string): string {
  const url = new URL(
    `/api/agent/sessions/${sessionId}/editor`,
    window.location.href,
  );
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/**
 * Why a host operation threw, briefly, for the Agent's error message: a bare
 * "failed" leaves an Agent nothing to report or work around.
 */
function hostFailureReason(error: unknown): string {
  const reason = (error instanceof Error ? error.message : String(error))
    .replace(/\s+/gu, " ")
    .trim();
  if (!reason) return "no reason given";
  return reason.length > 240 ? `${reason.slice(0, 239)}…` : reason;
}

export function useAgentSession(
  input: UseAgentSessionOptions,
): UseAgentSessionResult {
  const latest = useRef(input);
  latest.current = input;
  const [options] = useState(
    () =>
      new Proxy({} as UseAgentSessionOptions, {
        get: (_target, key) => Reflect.get(latest.current, key),
      }),
  );
  const liveRef = useRef<LiveSession | null>(null);
  const operationRef = useRef<ConnectionOperation | null>(null);
  const recoveryAttemptedForProjectRef = useRef<string | null>(null);
  const projectSessionRef = useRef<string | null>(
    options.enabled ? options.projectSessionId : null,
  );
  const revisionRef = useRef(
    new Map(
      options.project.documents.map((document) => [
        document.id,
        document.revision,
      ]),
    ),
  );
  const agentRevisionRef = useRef(new Map<string, number>());
  const [view, setView] = useState<AgentSessionViewModel>(() => {
    const recovery =
      !options.enabled ||
      options.recover === false ||
      typeof window === "undefined"
        ? null
        : readAgentSessionRecovery(window.sessionStorage);
    return {
      pendingOperation: null,
      // Recovery itself starts in an effect, but the toolbar can be clicked
      // before that effect runs. Publish the pending state synchronously so
      // an immediate click opens the existing session instead of creating a
      // duplicate one.
      status: recovery ? "reconnecting" : "idle",
      claimCode: null,
      claimExpiresAt: null,
      scopes: recovery?.scopes ?? [],
      expiresAt: recovery?.expiresAt ?? null,
      expiringSoon: false,
      error: null,
      backgroundRequests: false,
      adapterVersion: null,
      adapterStaged: null,
      adapterInstallation: null,
      adapterRefusal: null,
      trustedDevice: recovery?.trustedAccount !== undefined,
    };
  });

  const update = useCallback((next: Partial<AgentSessionViewModel>) => {
    setView((previous) => ({
      ...previous,
      ...next,
      status:
        next.status === undefined
          ? previous.status
          : transitionAgentSession(previous.status, next.status),
    }));
  }, []);

  const beginOperation = useCallback(
    (kind: ConnectionOperationKind) => {
      operationRef.current?.cancel();
      const operation = new ConnectionOperation(kind);
      operationRef.current = operation;
      update({ pendingOperation: kind, error: null });
      return operation;
    },
    [update],
  );

  const finishOperation = useCallback(
    (operation: ConnectionOperation) => {
      operation.finish();
      if (operationRef.current === operation)
        update({ pendingOperation: null });
    },
    [update],
  );

  const control = useCallback(
    async (
      live: LiveSession,
      action:
        | "pause"
        | "resume"
        | "revoke"
        | "presence"
        | "keep-alive"
        | "untrust-device"
        | "account-changed",
      signal: AbortSignal,
    ) => {
      const response = await fetch(
        `/api/agent/sessions/${live.sessionId}/control`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-editor-secret": live.editorSecret,
          },
          body: JSON.stringify({ action }),
          signal,
        },
      );
      if (!response.ok)
        throw new Error(`Session control failed (${response.status})`);
    },
    [],
  );

  const detach = useCallback(() => {
    const live = liveRef.current;
    liveRef.current = null;
    if (live) stopReconnect(live);
    clearAgentSessionRecovery(window.sessionStorage);
    options.fileHost?.clear?.();
    void options.simulationHost?.clear?.().catch(() => undefined);
    return live;
  }, [options.fileHost, options.simulationHost]);

  const retire = useCallback(
    async (
      live: LiveSession | null,
      operation: ConnectionOperation,
      action: "revoke" | "account-changed" = "revoke",
    ) => {
      if (!live) return;
      try {
        // Revocation targets the captured OLD session and survives a new operation.
        await control(live, action, AbortSignal.timeout(10_000));
      } catch {
        if (operationRef.current === operation)
          setView((previous) => ({
            ...previous,
            error:
              previous.error ??
              "Disconnected locally. Server revocation could not be confirmed; the previous connection may remain authorized until it expires.",
          }));
      }
    },
    [control],
  );

  const revoke = useCallback(async () => {
    if (!options.enabled) return;
    const operation = beginOperation("disconnecting");
    const live = detach();
    update({
      status: "revoked",
      claimCode: null,
      claimExpiresAt: null,
      error: null,
    });
    try {
      await retire(live, operation);
    } finally {
      finishOperation(operation);
    }
  }, [
    beginOperation,
    detach,
    finishOperation,
    options.enabled,
    retire,
    update,
  ]);

  /**
   * End a trusted task whose browser left the account that trusts its
   * device; the relay tells its Agent that the device is still trusted.
   */
  const endForAccountChange = useCallback(
    async (live: LiveSession) => {
      if (liveRef.current !== live) return;
      const operation = beginOperation("disconnecting");
      detach();
      update({
        status: "revoked",
        claimCode: null,
        claimExpiresAt: null,
        error:
          "The Agent task ended because this browser signed out or switched Canvas accounts. This device is still trusted for the account that trusted it.",
      });
      try {
        await retire(live, operation, "account-changed");
      } finally {
        finishOperation(operation);
      }
    },
    [beginOperation, detach, finishOperation, retire, update],
  );

  // Signing in or out, here or in another tab, shows when the page is back
  // in front.
  useEffect(() => {
    if (!options.enabled) return;
    const check = () => {
      if (document.visibilityState !== "hidden")
        void liveRef.current?.endIfAccountLeft();
    };
    window.addEventListener(ACCOUNT_CHANGED_EVENT, check);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.removeEventListener(ACCOUNT_CHANGED_EVENT, check);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [options.enabled]);

  const grant = useCallback(
    async (
      scopes: readonly AgentSessionScope[],
      operation: ConnectionOperation,
      recovery?: AgentSessionRecoveryRecord,
    ) => {
      if (!options.enabled) return;
      operation.signal.throwIfAborted();
      update({
        status: recovery ? "reconnecting" : "creating",
        error: null,
        claimCode: null,
        claimExpiresAt: null,
        scopes,
        trustedDevice: recovery?.trustedAccount !== undefined,
      });
      try {
        // Transport is only needed after an explicit connection or recovery.
        const { SessionTransport } = await import("./session-transport");
        operation.signal.throwIfAborted();
        let created: CreatedSessionResponse | null = null;
        let claimExpiresAt: number | null = null;
        if (!recovery) {
          const requestStartedAt = claimNow();
          const response = await fetch("/api/agent/sessions", {
            signal: operation.signal,
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              projectSessionId: options.projectSessionId,
              projectId: options.project.id,
              documentIds: agentDocumentRoster(
                options.project,
                options.openDocumentId,
              ),
              scopes,
            }),
          });
          if (!response.ok) {
            const failure = await response.json().catch(() => null);
            const detail = failure?.error?.message;
            throw new Error(
              typeof detail === "string"
                ? `${detail} (${response.status})`
                : response.status === 404
                  ? "Agent connection service was not found (404). For local use, restart pnpm dev and retry."
                  : `Could not create an Agent connection (${response.status}). Please retry.`,
            );
          }
          const payload: unknown = await response.json();
          if (!isCreatedSessionResponse(payload)) {
            throw new Error("Session creation returned an invalid response");
          }
          created = payload;
          claimExpiresAt = claimDeadline(
            payload.session.claimExpiresAt,
            response.headers.get("date"),
            requestStartedAt,
          );
        }
        operation.signal.throwIfAborted();
        if (operationRef.current !== operation) return;
        const live: LiveSession = {
          contextRevision: () => options.contextRevision,
          projectId: options.project.id,
          documentIds: () =>
            options.contextReady === false
              ? []
              : agentDocumentRoster(
                  options.host.getProject?.() ?? options.project,
                  options.openDocumentId,
                ),
          sessionId: recovery?.sessionId ?? created!.session.sessionId,
          editorSecret: recovery?.editorSecret ?? created!.session.editorSecret,
          claimCode: recovery ? null : created!.session.claimCode,
          claimExpiresAt,
          expiresAt: recovery?.expiresAt ?? created!.session.expiresAt,
          scopes: [...scopes],
          trustedAccount: recovery?.trustedAccount ?? null,
          endIfAccountLeft: async () => {
            const signedIn = options.signedInAccount;
            if (live.trustedAccount === null || !signedIn) return false;
            const account = await signedIn().catch(() => undefined);
            if (account === undefined || account === live.trustedAccount)
              return false;
            void endForAccountChange(live);
            return true;
          },
          socket: null,
          claimed: recovery !== undefined,
          paused: false,
          allowReconnect: true,
          requestCache: new Map(),
          requestCacheBytes: 0,
          requestHashes: new Map(),
          requestEdits: new Map(),
          pendingRequests: 0,
          attachedFileHosts: new WeakSet(),
        };
        liveRef.current = live;
        // A reload may follow a sign-in or sign-out in this tab.
        void live.endIfAccountLeft();
        // Creation already produced the handoff. Transport readiness remains a
        // separate status; a slow socket must not hide a successfully issued code.
        update({
          claimCode: live.claimCode,
          claimExpiresAt: live.claimExpiresAt,
        });
        live.publishArtifact = async (ref, text, transfer) => {
          if (liveRef.current !== live) throw new Error("Session changed");
          const path = `/api/agent/sessions/${encodeURIComponent(live.sessionId)}/artifacts/${encodeURIComponent(ref.fileId ?? ref.id)}`;
          const response = await fetch(path, {
            method: "PUT",
            headers: {
              "x-editor-secret": live.editorSecret,
              "x-artifact-ref": encodeURIComponent(JSON.stringify(ref)),
              ...(transfer ? { "x-artifact-protocol": "2" } : {}),
            },
            body: new Blob([text], { type: ref.mediaType }),
            signal: AbortSignal.timeout(120_000),
          });
          if (!response.ok) {
            const body = (await response.json().catch(() => null)) as {
              error?: { code?: string };
            } | null;
            throw new ArtifactDownloadError(
              typeof body?.error?.code === "string"
                ? body.error.code
                : "ARTIFACT_UPLOAD_FAILED",
              response.status === 401
                ? "reauthorize"
                : body?.error?.code === "ARTIFACT_QUOTA_EXCEEDED"
                  ? "retry-after"
                  : response.status === 413 || response.status === 409
                    ? "not-retryable"
                    : "retry-after",
              `Artifact transfer rejected (HTTP ${response.status}); original browser evidence is unchanged`,
            );
          }
          if (liveRef.current !== live)
            throw new ArtifactDownloadError(
              "SESSION_CHANGED",
              "reauthorize",
              "The download session changed",
            );
          if (!transfer) return path;
          const descriptor = (await response.json()) as {
            leaseId?: unknown;
            expiresAt?: unknown;
          };
          if (
            typeof descriptor.leaseId !== "string" ||
            typeof descriptor.expiresAt !== "number"
          )
            throw new ArtifactDownloadError(
              "ARTIFACT_PROTOCOL_UNAVAILABLE",
              "retry-after",
              "Worker has not enabled leased downloads",
            );
          return {
            path,
            leaseId: descriptor.leaseId,
            expiresAt: descriptor.expiresAt,
          };
        };
        attachArtifactPublisher(live, options.fileHost);

        const syncDeadline = (expiresAt: number) => {
          live.expiresAt = expiresAt;
          update({ expiresAt });
          if (live.claimed) {
            writeAgentSessionRecovery(window.sessionStorage, {
              version: 1,
              sessionId: live.sessionId,
              editorSecret: live.editorSecret,
              projectId: options.project.id,
              projectSessionId: options.projectSessionId,
              scopes: live.scopes,
              ...(live.trustedAccount !== null
                ? { trustedAccount: live.trustedAccount }
                : {}),
              expiresAt,
            });
          }
        };
        // Pairing survives Project tab changes, but derived Snapshot evidence
        // and the operation host belong to one active browser binding.
        let serviceBinding: {
          contextRevision: string;
          host: AgentOperationHost;
          instance: ReturnType<typeof createAgentCircuitService>;
        } | null = null;
        const service = (selectedHost: AgentOperationHost) => {
          const contextRevision = options.contextRevision;
          const host = selectedHost;
          if (
            serviceBinding?.contextRevision === contextRevision &&
            serviceBinding.host === host
          )
            return serviceBinding.instance;
          const instance = createAgentCircuitService(
            agentCircuitServiceOptions({
              sessionId: live.sessionId,
              host,
              scopes,
              files: Boolean(options.fileHost),
              simulation: Boolean(options.simulationHost),
              projects: Boolean(options.projectHost),
            }),
          );
          serviceBinding = { contextRevision, host, instance };
          return instance;
        };
        const bind = (socket: WebSocket) => {
          const startWork = () => {
            live.pendingRequests += 1;
            update({ status: "working" });
          };
          const finishWork = () => {
            live.pendingRequests = Math.max(0, live.pendingRequests - 1);
            if (liveRef.current === live)
              update({
                status:
                  live.pendingRequests > 0
                    ? "working"
                    : live.paused
                      ? "paused"
                      : "connected",
              });
          };
          live.socket = socket;
          socket.addEventListener("message", (event) => {
            if (
              liveRef.current !== live ||
              live.socket !== socket ||
              !live.allowReconnect
            )
              return;
            let raw: unknown;
            try {
              raw = JSON.parse(String(event.data));
            } catch {
              return;
            }
            if (isHeartbeatAck(raw, live.sessionId)) {
              transport.received((raw as { nonce: string }).nonce);
              live.acknowledgedContext = (
                raw as { contextRevision?: string }
              ).contextRevision;
              if (live.acknowledgedContext === options.contextRevision)
                update({
                  status: live.paused
                    ? "paused"
                    : live.claimed
                      ? "connected"
                      : "waiting-for-agent",
                });
              return;
            }
            const parsed = AgentSessionMessageSchema.safeParse(raw);
            if (!parsed.success || parsed.data.sessionId !== live.sessionId)
              return;
            transport.received();
            // Reported with the reply, so the Agent sees where its time went
            // and whether this tab was behind another (#1227).
            const receivedAt = performance.now();
            const hidden = globalThis.document?.visibilityState === "hidden";
            if (hidden !== live.answeredHidden) {
              live.answeredHidden = hidden;
              update({ backgroundRequests: hidden });
            }
            const responseTiming = () => ({
              workMs: Math.round(performance.now() - receivedAt),
              visibility:
                globalThis.document?.visibilityState === "hidden"
                  ? ("hidden" as const)
                  : ("visible" as const),
            });
            const target = parsed.data.workspaceId
              ? (options.resolveWorkspace?.(parsed.data.workspaceId) ?? null)
              : {
                  host: options.host,
                  fileHost: options.fileHost,
                  simulationHost: options.simulationHost,
                  projectHost: options.projectHost,
                };
            /**
             * Keep the report of a request that changed its Project, for this
             * reply and any same-ID retry's (#2793). A background request
             * names its own working copy, which the relay cannot know; a
             * `null` Project is one that is no longer open, and goes unreported.
             */
            const reportEdit = (
              answered: AgentAnsweredRequest,
              projectId: string | null = target?.host.getProject?.().id ??
                options.project.id,
            ) => {
              const edit =
                projectId === null
                  ? undefined
                  : agentEditReport(answered, projectId);
              if (edit) live.requestEdits.set(parsed.data.requestId, edit);
            };
            /** This request's answer, while this tab may still give one. */
            const reply = (
              kind: `${"circuit" | "file" | "simulation" | "project"}-response`,
              payload: unknown,
              onDispatch?: () => void,
              exceedsFrame = false,
            ) => {
              if (socket.readyState !== WebSocket.OPEN) return;
              const edit = live.requestEdits.get(parsed.data.requestId);
              const envelope = {
                protocolVersion: AGENT_SESSION_PROTOCOL_VERSION,
                sessionId: live.sessionId,
                messageId: crypto.randomUUID(),
                requestId: parsed.data.requestId,
                sentAt: new Date().toISOString(),
                timing: responseTiming(),
                ...(kind === "circuit-response" &&
                (payload as AgentCircuitResponse).operation === "snapshot"
                  ? { workspaceId: target?.fileHost?.workspaceId }
                  : {}),
                ...(edit ? { edit } : {}),
                kind,
                payload,
              };
              const text = exceedsFrame ? "" : JSON.stringify(envelope);
              const result = payload as AgentCircuitResponse;
              if (
                kind === "circuit-response" &&
                result.ok &&
                result.operation === "transact" &&
                (exceedsFrame ||
                  (text.length * 3 >
                    DEFAULT_AGENT_SESSION_LIMITS.maxMessageBytes &&
                    new Blob([text]).size >
                      DEFAULT_AGENT_SESSION_LIMITS.maxMessageBytes))
              ) {
                // Publish revisions in commit order while a large receipt encodes.
                onDispatch?.();
                void encodeTransactionReceipt(result)
                  .then(
                    (data) => ({
                      encoding: TRANSACTION_RECEIPT_ENCODING,
                      data,
                    }),
                    (error: unknown) => ({
                      encoding: TRANSACTION_RECEIPT_ENCODING,
                      ...(error instanceof Error &&
                      error.message === "MESSAGE_TOO_LARGE"
                        ? {
                            completed: {
                              apiVersion: result.apiVersion,
                              requestId: result.requestId,
                              operation: result.operation,
                              ok: result.ok,
                              applied: result.applied,
                              revision: result.revision,
                            },
                          }
                        : {}),
                    }),
                  )
                  .then((packed) => {
                    if (
                      liveRef.current === live &&
                      live.socket === socket &&
                      socket.readyState === WebSocket.OPEN
                    ) {
                      socket.send(
                        JSON.stringify({ ...envelope, payload: packed }),
                      );
                    }
                  });
                return;
              }
              socket.send(text);
              onDispatch?.();
            };
            if (parsed.data.kind === "event") {
              const sessionEvent = AgentSessionEventSchema.safeParse(
                parsed.data.payload,
              );
              if (
                sessionEvent.success &&
                sessionEvent.data.type === "session.ready"
              ) {
                live.claimed = true;
                live.paused = false;
                // A redeemed Claim connects no other adapter: stop showing it.
                live.claimCode = null;
                syncDeadline(
                  sessionEvent.data.expiresAt
                    ? Date.parse(sessionEvent.data.expiresAt)
                    : live.expiresAt,
                );
                update({
                  status:
                    live.acknowledgedContext === options.contextRevision
                      ? "connected"
                      : "reconnecting",
                  claimCode: null,
                  claimExpiresAt: null,
                });
              } else if (
                sessionEvent.success &&
                (sessionEvent.data.type === "session.renewed" ||
                  sessionEvent.data.type === "session.expiring")
              ) {
                syncDeadline(Date.parse(sessionEvent.data.expiresAt));
                update({
                  expiringSoon: sessionEvent.data.type === "session.expiring",
                });
              } else if (
                sessionEvent.success &&
                (sessionEvent.data.type === "session.revoked" ||
                  sessionEvent.data.type === "session.expired")
              ) {
                stopReconnect(live);
                clearAgentSessionRecovery(window.sessionStorage);
                options.fileHost?.clear?.();
                void options.simulationHost?.clear?.().catch(() => undefined);
                socket.close(1000, "session revoked");
                if (liveRef.current === live) liveRef.current = null;
                update({
                  status:
                    sessionEvent.data.type === "session.expired"
                      ? "expired"
                      : "revoked",
                  claimCode: null,
                  claimExpiresAt: null,
                  expiringSoon: false,
                });
              } else if (
                sessionEvent.success &&
                sessionEvent.data.type === "session.paused"
              ) {
                live.paused = true;
                update({ status: "paused" });
              } else if (
                sessionEvent.success &&
                sessionEvent.data.type === "agent.adapter"
              ) {
                const { version, required, staged, installation } =
                  sessionEvent.data;
                update(
                  version && required
                    ? {
                        adapterRefusal: { version, required },
                        adapterInstallation: installation ?? null,
                        adapterStaged: staged ?? null,
                      }
                    : {
                        adapterVersion: version ?? null,
                        adapterStaged: staged ?? null,
                        adapterInstallation: installation ?? null,
                        adapterRefusal: null,
                      },
                );
              }
              return;
            }
            if (
              parsed.data.kind.endsWith("-request") &&
              (target === null ||
                (!parsed.data.workspaceId &&
                  parsed.data.contextRevision !== options.contextRevision) ||
                (options.contextReady === false && !parsed.data.workspaceId) ||
                !options.enabled)
            ) {
              const candidate = parsed.data.payload as { operation?: string };
              const family = parsed.data.kind.slice(0, -"-request".length) as
                "circuit" | "file" | "simulation" | "project";
              reply(`${family}-response`, {
                apiVersion: AGENT_API_VERSION,
                requestId: parsed.data.requestId,
                operation: candidate.operation ?? "error",
                ok: false,
                error: {
                  code:
                    target === null
                      ? "WORKSPACE_NOT_FOUND"
                      : options.contextReady === false
                        ? "NO_ACTIVE_PROJECT"
                        : "PROJECT_CONTEXT_STALE",
                  message:
                    target === null
                      ? "The requested working copy is no longer open"
                      : "Read the current browser context before operating on a Project",
                  ...(family === "project" ? { recovery: "refresh" } : {}),
                  ...(family === "simulation"
                    ? { stage: "input", recovery: "fix-input" }
                    : {}),
                },
                ...(family === "circuit" ? { diagnostics: [] } : {}),
              });
              return;
            }
            if (parsed.data.kind === "file-request") {
              const fileRequest = parseAgentFileResourceRequest(
                parsed.data.payload,
              );
              const payloadHash = sha256Hex(
                JSON.stringify([
                  parsed.data.workspaceId ?? parsed.data.contextRevision,
                  parsed.data.payload,
                ]),
              );
              const knownHash = live.requestHashes.get(parsed.data.requestId);
              const sendFileResponse = (payload: unknown) =>
                reply("file-response", payload);
              if (!fileRequest.success || !target?.fileHost) {
                sendFileResponse({
                  apiVersion: AGENT_API_VERSION,
                  requestId: parsed.data.requestId,
                  operation: "error",
                  ok: false,
                  error: {
                    code: fileRequest.success
                      ? "FILE_HOST_UNAVAILABLE"
                      : "FILE_REQUEST_INVALID",
                    message: fileRequest.success
                      ? "The File host is not available; retry after reconnecting"
                      : "The File request does not match the current contract; read capabilities and correct the request",
                  },
                });
                return;
              }
              if (knownHash) {
                sendFileResponse({
                  apiVersion: AGENT_API_VERSION,
                  requestId: parsed.data.requestId,
                  operation: fileRequest.data.operation,
                  ok: false,
                  error: {
                    code:
                      knownHash === payloadHash
                        ? "REQUEST_RESULT_UNAVAILABLE"
                        : "REQUEST_ID_REUSED",
                    message:
                      knownHash === payloadHash
                        ? "The request was already executed without a browser-side replay cache"
                        : "requestId was reused with a different payload",
                  },
                });
                return;
              }
              live.requestHashes.set(parsed.data.requestId, payloadHash);
              startWork();
              attachArtifactPublisher(live, target.fileHost);
              void target.fileHost
                .handle(fileRequest.data)
                .then((response) => {
                  reportEdit({ family: "file", response });
                  sendFileResponse(response);
                })
                .catch((error: unknown) => {
                  console.error("Agent File request failed", error);
                  sendFileResponse({
                    apiVersion: AGENT_API_VERSION,
                    requestId: parsed.data.requestId,
                    operation: fileRequest.data.operation,
                    ok: false,
                    error: {
                      code: "FILE_HOST_ERROR",
                      message: `The File operation failed without revoking the session (${hostFailureReason(error)}); inspect current state before retrying`,
                    },
                  });
                })
                .finally(() => {
                  if (isReadOnlyFileRequest(fileRequest.data))
                    live.requestHashes.delete(parsed.data.requestId);
                  finishWork();
                });
              return;
            }
            if (parsed.data.kind === "simulation-request") {
              const simulationRequest = parseAgentSimulationResourceRequest(
                parsed.data.payload,
              );
              const payloadHash = sha256Hex(
                JSON.stringify([
                  parsed.data.workspaceId ?? parsed.data.contextRevision,
                  parsed.data.payload,
                ]),
              );
              const knownHash = live.requestHashes.get(parsed.data.requestId);
              const sendSimulationResponse = (payload: unknown) =>
                reply("simulation-response", payload);
              if (!simulationRequest.success || !target?.simulationHost) {
                sendSimulationResponse({
                  apiVersion: AGENT_API_VERSION,
                  requestId: parsed.data.requestId,
                  operation: "error",
                  ok: false,
                  error: {
                    code: simulationRequest.success
                      ? "SIMULATION_HOST_UNAVAILABLE"
                      : "SIMULATION_REQUEST_INVALID",
                    message: simulationRequest.success
                      ? "The simulation host is not available; retry after reconnecting"
                      : "The simulation request does not match the current contract; read capabilities and correct the request",
                    stage: "input",
                    recovery: simulationRequest.success
                      ? "retry-after"
                      : "fix-input",
                  },
                });
                return;
              }
              if (knownHash && knownHash !== payloadHash) {
                sendSimulationResponse({
                  apiVersion: AGENT_API_VERSION,
                  requestId: parsed.data.requestId,
                  operation: simulationRequest.data.operation,
                  ok: false,
                  error: {
                    code: "REQUEST_ID_REUSED",
                    message: "Use the same payload for a retry",
                    stage: "input",
                    recovery: "fix-input",
                  },
                });
                return;
              }
              live.requestHashes.set(parsed.data.requestId, payloadHash);
              startWork();
              void target.simulationHost
                .handle(simulationRequest.data)
                .then(sendSimulationResponse)
                .catch((error: unknown) => {
                  console.error("Agent Simulation request failed", error);
                  sendSimulationResponse({
                    apiVersion: AGENT_API_VERSION,
                    requestId: parsed.data.requestId,
                    operation: simulationRequest.data.operation,
                    ok: false,
                    error: {
                      code: "SIMULATION_HOST_ERROR",
                      message: `The operation failed without revoking the session (${hostFailureReason(error)})`,
                      stage: "read",
                      recovery: "retry-after",
                    },
                  });
                })
                .finally(() => {
                  if (isReadOnlySimulationRequest(simulationRequest.data))
                    live.requestHashes.delete(parsed.data.requestId);
                  finishWork();
                });
              return;
            }
            if (parsed.data.kind === "project-request") {
              const projectRequest = parseAgentProjectResourceRequest(
                parsed.data.payload,
              );
              const sendProjectResponse = (payload: unknown) =>
                reply("project-response", payload);
              if (!projectRequest.success || !target?.projectHost) {
                sendProjectResponse({
                  apiVersion: AGENT_API_VERSION,
                  requestId: parsed.data.requestId,
                  operation: projectRequest.success
                    ? projectRequest.data.operation
                    : "error",
                  ok: false,
                  error: projectRequest.success
                    ? {
                        code: "PROJECT_HOST_UNAVAILABLE",
                        message:
                          "The Project host is not available; retry after reconnecting",
                        recovery: "retry",
                      }
                    : {
                        code: "PROJECT_REQUEST_INVALID",
                        message:
                          "The Project request does not match the current contract",
                        recovery: "fix-input",
                      },
                });
                return;
              }
              const payloadHash = sha256Hex(
                JSON.stringify([
                  parsed.data.workspaceId ?? parsed.data.contextRevision,
                  parsed.data.payload,
                ]),
              );
              const knownHash = live.requestHashes.get(parsed.data.requestId);
              if (knownHash) {
                sendProjectResponse({
                  apiVersion: AGENT_API_VERSION,
                  requestId: parsed.data.requestId,
                  operation: projectRequest.data.operation,
                  ok: false,
                  error: {
                    code:
                      knownHash === payloadHash
                        ? "REQUEST_RESULT_UNAVAILABLE"
                        : "REQUEST_ID_REUSED",
                    message:
                      knownHash === payloadHash
                        ? "The request already completed without a browser replay cache"
                        : "requestId was reused with a different payload",
                    recovery:
                      knownHash === payloadHash ? "refresh" : "fix-input",
                  },
                });
                return;
              }
              live.requestHashes.set(parsed.data.requestId, payloadHash);
              startWork();
              const { data: request } = projectRequest;
              // A copy writes into another open working copy, named before it runs.
              const copiedInto =
                request.operation === "workspace" &&
                request.request.action === "copy"
                  ? (options.workspaceProjectId?.(
                      request.request.targetWorkspaceId,
                    ) ?? null)
                  : undefined;
              const { projectHost } = target;
              // A trusted task reaches the account only while the browser
              // stays signed in to the one that trusts its device. One that
              // left it ends without running this; the relay answers it.
              void live
                .endIfAccountLeft()
                .then((left) =>
                  left ? undefined : projectHost.handle(request),
                )
                .then((response) => {
                  if (!response) return;
                  reportEdit({ family: "project", response }, copiedInto);
                  sendProjectResponse(response);
                })
                .catch((error: unknown) => {
                  console.error("Agent Project request failed", error);
                  sendProjectResponse({
                    apiVersion: AGENT_API_VERSION,
                    requestId: parsed.data.requestId,
                    operation: projectRequest.data.operation,
                    ok: false,
                    error: {
                      code: "PROJECT_HOST_ERROR",
                      message: `The operation failed without revoking the Agent session (${hostFailureReason(error)})`,
                      recovery: "retry",
                    },
                  });
                })
                .finally(() => {
                  if (isReadOnlyProjectRequest(projectRequest.data))
                    live.requestHashes.delete(parsed.data.requestId);
                  finishWork();
                });
              return;
            }
            if (parsed.data.kind !== "circuit-request") return;
            const circuitRequest = parseAgentCircuitRequest(
              parsed.data.payload,
            );
            const payloadKey = JSON.stringify([
              parsed.data.workspaceId ?? parsed.data.contextRevision,
              parsed.data.payload,
            ]);
            const payloadHash = sha256Hex(payloadKey);
            const cached = live.requestCache.get(parsed.data.requestId);
            const sendResponse = (
              payload: unknown,
              onDispatch?: () => void,
              exceedsFrame = false,
            ) => reply("circuit-response", payload, onDispatch, exceedsFrame);
            const sendRequestError = (
              code: "REQUEST_ID_REUSED" | "REQUEST_RESULT_UNAVAILABLE",
              message: string,
            ) => {
              const candidate = parsed.data.payload as {
                apiVersion?: unknown;
                operation?: unknown;
              };
              sendResponse({
                apiVersion: AGENT_API_VERSION,
                requestId: parsed.data.requestId,
                operation:
                  typeof candidate.operation === "string" &&
                  ["snapshot", "transact", "render"].includes(
                    candidate.operation,
                  )
                    ? candidate.operation
                    : "error",
                ok: false,
                error: { code, message },
                diagnostics: [],
              });
            };
            if (cached) {
              if (cached.payloadHash === payloadHash) {
                sendResponse(cached.response);
              } else {
                sendRequestError(
                  "REQUEST_ID_REUSED",
                  "requestId was reused with a different payload",
                );
              }
              return;
            }
            const knownHash = live.requestHashes.get(parsed.data.requestId);
            if (knownHash) {
              sendRequestError(
                knownHash === payloadHash
                  ? "REQUEST_RESULT_UNAVAILABLE"
                  : "REQUEST_ID_REUSED",
                knownHash === payloadHash
                  ? "The request was already executed but its cached result was evicted"
                  : "requestId was reused with a different payload",
              );
              return;
            }
            live.requestHashes.set(parsed.data.requestId, payloadHash);
            startWork();
            // The relay already rejects malformed public payloads, but the
            // browser host repeats that same strict parse before it can touch
            // the live Project.
            let result: ReturnType<
              ReturnType<typeof createAgentCircuitService>["handle"]
            >;
            try {
              result = service(target!.host).handle(parsed.data.payload);
            } catch (error) {
              console.error("Agent circuit request failed", error);
              sendResponse({
                apiVersion: AGENT_API_VERSION,
                requestId: parsed.data.requestId,
                operation:
                  circuitRequest.success &&
                  ["snapshot", "transact", "render"].includes(
                    circuitRequest.data.operation,
                  )
                    ? circuitRequest.data.operation
                    : "error",
                ok: false,
                error: {
                  code: "CIRCUIT_HOST_ERROR",
                  message:
                    "The Circuit operation failed; inspect the Project before retrying",
                },
                diagnostics: [],
              });
              if (
                circuitRequest.success &&
                isReadOnlyCircuitRequest(circuitRequest.data)
              )
                live.requestHashes.delete(parsed.data.requestId);
              finishWork();
              return;
            }
            reportEdit({ family: "circuit", response: result });
            const serialized = JSON.stringify(result);
            const exceedsFrame =
              result.ok &&
              result.operation === "transact" &&
              serialized.length > DEFAULT_AGENT_SESSION_LIMITS.maxMessageBytes;
            // UTF-8 occupies at least one byte per UTF-16 code unit. Large
            // results are never cached, so only count exact bytes near the cap.
            const responseBytes =
              serialized.length > BROWSER_CACHE_MAX_BYTES
                ? serialized.length
                : new TextEncoder().encode(serialized).byteLength;
            if (responseBytes <= BROWSER_CACHE_MAX_BYTES) {
              live.requestCache.set(parsed.data.requestId, {
                payloadHash,
                response: result,
                byteLength: responseBytes,
              });
              live.requestCacheBytes += responseBytes;
            }
            while (
              live.requestCache.size > BROWSER_CACHE_MAX_ENTRIES ||
              live.requestCacheBytes > BROWSER_CACHE_MAX_BYTES
            ) {
              const oldest = live.requestCache.keys().next().value;
              if (oldest === undefined) break;
              const entry = live.requestCache.get(oldest);
              live.requestCache.delete(oldest);
              live.requestCacheBytes -= entry?.byteLength ?? 0;
            }
            if (
              result.ok &&
              result.operation === "transact" &&
              result.applied &&
              result.projectStructure
            )
              sendHeartbeat(live, socket);
            if (
              circuitRequest.success &&
              isReadOnlyCircuitRequest(circuitRequest.data)
            )
              live.requestHashes.delete(parsed.data.requestId);
            let onDispatch: (() => void) | undefined;
            if (
              result.ok &&
              result.operation === "transact" &&
              result.applied &&
              circuitRequest.success &&
              circuitRequest.data.operation === "transact"
            ) {
              agentRevisionRef.current.set(
                circuitRequest.data.documentId,
                result.revision,
              );
              const documentId = circuitRequest.data.documentId;
              onDispatch = () => {
                socket.send(
                  JSON.stringify({
                    protocolVersion: AGENT_SESSION_PROTOCOL_VERSION,
                    sessionId: live.sessionId,
                    messageId: crypto.randomUUID(),
                    requestId: parsed.data.requestId,
                    sentAt: new Date().toISOString(),
                    kind: "event",
                    payload: {
                      type: "document.revision-changed",
                      sessionId: live.sessionId,
                      documentId,
                      revision: result.revision,
                      actorKind: "agent",
                      requestId: parsed.data.requestId,
                      changedObjectIds: [...result.diff.changedObjectIds],
                    },
                  }),
                );
              };
            }
            sendResponse(result, onDispatch, exceedsFrame);
            finishWork();
          });
        };
        let opened!: () => void;
        const ready = new Promise<void>((resolve) => {
          opened = resolve;
        });
        const transport = new SessionTransport({
          heartbeatIntervalMs: AGENT_HEARTBEAT_INTERVAL_MS,
          heartbeatTimeoutMs: AGENT_HEARTBEAT_TIMEOUT_MS,
          visibility: () => document.visibilityState,
          createSocket: () =>
            new WebSocket(socketUrl(live.sessionId), [
              "icm-agent-session",
              live.editorSecret,
            ]),
          sendHeartbeat: (socket, nonce) => sendHeartbeat(live, socket, nonce),
          needsAuthorizationCheck: () => Date.now() >= live.expiresAt,
          checkAuthorization: async () => {
            const response = await fetch(
              `/api/agent/sessions/${encodeURIComponent(live.sessionId)}/status`,
              {
                headers: { "x-editor-secret": live.editorSecret },
                signal: AbortSignal.timeout(5_000),
              },
            );
            const result = await response.json();
            if (liveRef.current !== live || !live.allowReconnect) return false;
            if (response.ok && result.ok && Number.isFinite(result.expiresAt)) {
              live.paused = result.authorization === "paused";
              syncDeadline(result.expiresAt);
              return true;
            }
            if (
              [
                "SESSION_EXPIRED",
                "SESSION_REVOKED",
                "SESSION_NOT_FOUND",
                "PROJECT_REPLACED",
                "TOKEN_INVALID",
              ].includes(result.error?.code)
            ) {
              stopReconnect(live);
              clearAgentSessionRecovery(window.sessionStorage);
              options.fileHost?.clear?.();
              void options.simulationHost?.clear?.().catch(() => undefined);
              liveRef.current = null;
              update({
                status:
                  result.error.code === "SESSION_EXPIRED"
                    ? "expired"
                    : "revoked",
                claimCode: null,
                claimExpiresAt: null,
              });
            }
            return false;
          },
          reconnecting: () => update({ status: "reconnecting" }),
          opened: () => {
            opened();
            update({
              status: "reconnecting",
              scopes,
              expiresAt: live.expiresAt,
              error: null,
            });
          },
          bind,
        });
        live.transport = transport;
        void transport.connect();
        await operation.wait(ready);
      } catch (error) {
        if (operationRef.current !== operation) return;
        const failed = liveRef.current;
        if (failed) {
          stopReconnect(failed);
          if (!recovery) void retire(failed, operation);
        }
        liveRef.current = null;
        // Setup/network failures are not proof of revocation. Authoritative
        // expired/revoked events clear the same-tab recovery credential.
        update({
          status: "idle",
          claimCode: null,
          claimExpiresAt: null,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [
      options.fileHost,
      options.simulationHost,
      options.enabled,
      options.host,
      options.project,
      options.projectSessionId,
      endForAccountChange,
      retire,
      update,
    ],
  );

  useEffect(() => {
    if (options.recover === false) return;
    if (!options.enabled) return;
    if (liveRef.current) return;
    if (recoveryAttemptedForProjectRef.current === options.projectSessionId) {
      return;
    }
    // Wait for effect setup to survive StrictMode's setup/cleanup replay.
    // Otherwise cleanup closes the recovering socket before the second setup.
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      recoveryAttemptedForProjectRef.current = options.projectSessionId;
      const recovery = readAgentSessionRecovery(window.sessionStorage);
      if (recovery && !operationRef.current) {
        const operation = beginOperation("creating");
        void operation
          .wait(grant(recovery.scopes, operation, recovery))
          .catch((error) => {
            if (operationRef.current === operation)
              update({ status: "idle", error: String(error) });
          })
          .finally(() => finishOperation(operation));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    grant,
    beginOperation,
    finishOperation,
    update,
    options.enabled,
    options.recover,
    options.project.id,
    options.projectSessionId,
  ]);

  const pause = useCallback(async () => {
    if (!options.enabled) return;
    const live = liveRef.current;
    if (!live) return;
    const operation = beginOperation("pausing");
    try {
      await operation.wait(control(live, "pause", operation.signal));
      if (operationRef.current !== operation || liveRef.current !== live)
        return;
      live.paused = true;
      update({ status: "paused", error: null });
    } catch (error) {
      if (operationRef.current !== operation || liveRef.current !== live)
        return;
      update({
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      finishOperation(operation);
    }
  }, [beginOperation, control, finishOperation, options.enabled, update]);

  const resume = useCallback(async () => {
    if (!options.enabled) return;
    const live = liveRef.current;
    if (!live) return;
    const operation = beginOperation("resuming");
    try {
      await operation.wait(control(live, "resume", operation.signal));
      if (operationRef.current !== operation || liveRef.current !== live)
        return;
      live.paused = false;
      update({
        status: liveRef.current?.claimed ? "connected" : "waiting-for-agent",
        error: null,
      });
    } catch (error) {
      if (operationRef.current !== operation || liveRef.current !== live)
        return;
      update({
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      finishOperation(operation);
    }
  }, [beginOperation, control, finishOperation, options.enabled, update]);

  const untrustDevice = useCallback(async () => {
    if (!options.enabled) return;
    const live = liveRef.current;
    if (!live || live.trustedAccount === null) return;
    const operation = beginOperation("untrusting");
    try {
      // The relay ends every task the device opened, this one included.
      await operation.wait(control(live, "untrust-device", operation.signal));
      if (operationRef.current !== operation) return;
      if (liveRef.current === live) detach();
      update({
        status: "revoked",
        claimCode: null,
        claimExpiresAt: null,
        expiringSoon: false,
        error: null,
      });
    } catch {
      if (operationRef.current !== operation || liveRef.current !== live)
        return;
      update({
        error:
          "Could not stop trusting this device. Try again, or revoke it in Account › Settings › Agent access.",
      });
    } finally {
      finishOperation(operation);
    }
  }, [
    beginOperation,
    control,
    detach,
    finishOperation,
    options.enabled,
    update,
  ]);

  const reconnect = useCallback(() => {
    if (!options.enabled) return;
    const live = liveRef.current;
    if (!live || !live.allowReconnect) return;
    live.transport?.wake();
  }, [options.enabled, update]);

  useEffect(() => {
    if (!options.enabled) return;
    const wakeTransport = () => {
      const live = liveRef.current;
      if (live?.allowReconnect) live.transport?.wake();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") wakeTransport();
    };
    // Closing the tab need not unmount React. Close the transport while this
    // page can still send the frame, retaining the same-tab recovery proof.
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) liveRef.current?.socket?.close(1000, "tab left");
    };
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", wakeTransport);
    window.addEventListener("online", wakeTransport);
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("resume", wakeTransport);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", wakeTransport);
      window.removeEventListener("online", wakeTransport);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener("resume", wakeTransport);
    };
  }, [options.enabled, update]);

  const newConnection = useCallback(async () => {
    if (
      !options.enabled ||
      (operationRef.current?.pending &&
        operationRef.current.kind === "creating")
    )
      return;
    const operation = beginOperation("creating");
    const old = detach();
    update({
      status: "creating",
      claimCode: null,
      claimExpiresAt: null,
      adapterVersion: null,
      adapterStaged: null,
      adapterInstallation: null,
      adapterRefusal: null,
    });
    void retire(old, operation);
    try {
      await operation.wait(
        Promise.resolve().then(() => options.beforeConnect?.()),
      );
      // Connecting grants the complete editor capability set. Recovery above
      // resumes the original session; a new connection always gets full edit.
      await operation.wait(grant(AgentSessionScopeSchema.options, operation));
    } catch (error) {
      if (operationRef.current === operation)
        update({
          status: "idle",
          error: error instanceof Error ? error.message : String(error),
        });
    } finally {
      finishOperation(operation);
    }
  }, [
    beginOperation,
    detach,
    finishOperation,
    grant,
    options.enabled,
    options.beforeConnect,
    retire,
    update,
  ]);

  const pairOnLoad = options.enabled ? options.pairOnLoad : undefined;
  const pairOnLoadDecidedRef = useRef(false);
  useEffect(() => {
    pairOnLoad?.observe({
      status: view.status,
      claimCode: view.claimCode,
      claimExpiresAt: view.claimExpiresAt,
      error: view.error,
    });
  }, [
    pairOnLoad,
    view.status,
    view.claimCode,
    view.claimExpiresAt,
    view.error,
  ]);
  useEffect(() => {
    if (!pairOnLoad || pairOnLoadDecidedRef.current || view.pendingOperation)
      return;
    if (!["idle", "revoked", "expired"].includes(view.status)) {
      // A recovered or hand-made connection is in place: nothing to pair.
      if (view.status !== "reconnecting" && view.status !== "creating")
        pairOnLoadDecidedRef.current = true;
      return;
    }
    let cancelled = false;
    // Queued after the recovery effect's own check, so a recovered
    // connection wins; once decided, a later failure never connects again.
    queueMicrotask(() => {
      if (
        cancelled ||
        pairOnLoadDecidedRef.current ||
        liveRef.current ||
        operationRef.current?.pending
      )
        return;
      pairOnLoadDecidedRef.current = true;
      pairOnLoad.start();
      void newConnection();
    });
    return () => {
      cancelled = true;
    };
  }, [newConnection, pairOnLoad, view.pendingOperation, view.status]);

  useEffect(() => {
    if (!options.enabled) return;
    if (projectSessionRef.current !== options.projectSessionId) return;
    const live = liveRef.current;
    const ids = new Set(
      options.project.documents.map((document) => document.id),
    );
    const rosterChanged =
      ids.size !== revisionRef.current.size ||
      [...ids].some((id) => !revisionRef.current.has(id));
    if (rosterChanged && live?.socket?.readyState === WebSocket.OPEN)
      sendHeartbeat(live, live.socket);
    for (const id of revisionRef.current.keys())
      if (!ids.has(id)) revisionRef.current.delete(id);
    for (const document of options.project.documents) {
      const previousRevision = revisionRef.current.get(document.id);
      revisionRef.current.set(document.id, document.revision);
      if (
        previousRevision === undefined ||
        previousRevision === document.revision ||
        !live?.socket ||
        live.socket.readyState !== WebSocket.OPEN
      ) {
        continue;
      }
      if (agentRevisionRef.current.get(document.id) === document.revision) {
        agentRevisionRef.current.delete(document.id);
        continue;
      }
      live.socket.send(
        JSON.stringify({
          protocolVersion: AGENT_SESSION_PROTOCOL_VERSION,
          sessionId: live.sessionId,
          messageId: crypto.randomUUID(),
          requestId: `human-revision-${document.id}-${document.revision}`,
          sentAt: new Date().toISOString(),
          kind: "event",
          payload: {
            type: "document.revision-changed",
            sessionId: live.sessionId,
            documentId: document.id,
            revision: document.revision,
            actorKind: "human",
            changedObjectIds: [],
          },
        }),
      );
    }
  }, [options.enabled, options.project, options.projectSessionId]);

  // The next Agent to connect starts in the Cell now open.
  useEffect(() => {
    const live = liveRef.current;
    if (live?.socket) sendHeartbeat(live, live.socket);
  }, [options.openDocumentId]);

  useEffect(() => {
    if (!options.enabled) return;
    if (projectSessionRef.current === options.projectSessionId) return;
    const firstBinding = projectSessionRef.current === null;
    projectSessionRef.current = options.projectSessionId;
    revisionRef.current = new Map(
      options.project.documents.map((document) => [
        document.id,
        document.revision,
      ]),
    );
    agentRevisionRef.current.clear();
    // Bootstrap activation is not a user Project replacement. Validate recovery
    // against the restored identity in the recovery effect, without revoking it.
    if (firstBinding) return;
    recoveryAttemptedForProjectRef.current = options.projectSessionId;
    const live = liveRef.current;
    if (!live) return;
    live.projectId = options.project.id;
    attachArtifactPublisher(live, options.fileHost);
    update({ status: live.paused ? "paused" : "reconnecting" });
    if (live.socket) sendHeartbeat(live, live.socket);
  }, [
    control,
    options.enabled,
    options.fileHost,
    options.project,
    options.projectSessionId,
    update,
  ]);

  useEffect(() => {
    const live = liveRef.current;
    if (live) attachArtifactPublisher(live, options.fileHost);
  }, [options.fileHost]);

  useEffect(() => {
    if (!options.enabled) return;
    const timer = window.setInterval(() => {
      const live = liveRef.current;
      if (
        live &&
        live.claimCode !== null &&
        live.claimExpiresAt !== null &&
        claimNow() >= live.claimExpiresAt
      ) {
        const claimExpiresAt = live.claimExpiresAt;
        live.claimCode = null;
        // Keep the deadline as the explanation for an absent code, independent
        // of later socket recovery. Only replacement/termination clears it.
        update({ claimCode: null, claimExpiresAt });
      }
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [options.enabled, options.fileHost, update]);

  useEffect(
    () => () => {
      operationRef.current?.cancel();
      operationRef.current = null;
      if (!options.enabled) return;
      const live = liveRef.current;
      options.fileHost?.clear?.();
      void options.simulationHost?.clear?.().catch(() => undefined);
      if (live) {
        stopReconnect(live);
        if (!live.claimed) {
          clearAgentSessionRecovery(window.sessionStorage);
          void fetch(`/api/agent/sessions/${live.sessionId}`, {
            method: "DELETE",
            headers: { "x-editor-secret": live.editorSecret },
            keepalive: true,
          });
        }
        live.socket?.close(1000, "tab closed");
      }
    },
    [],
  );

  // Someone reading or reviewing in the paired editor keeps the session: a
  // visible tab or recent input renews it every few minutes. Heartbeats
  // alone never do, and the server stops renewing on presence 8 hours after
  // the last Agent operation or edit.
  useEffect(() => {
    if (!options.enabled) return;
    let inputAt = Date.now();
    const noteInput = () => {
      inputAt = Date.now();
    };
    const inputs = ["pointerdown", "keydown", "wheel", "scroll"] as const;
    for (const type of inputs)
      window.addEventListener(type, noteInput, {
        capture: true,
        passive: true,
      });
    const timer = window.setInterval(() => {
      const live = liveRef.current;
      if (!live || live.socket?.readyState !== WebSocket.OPEN) return;
      if (
        document.visibilityState !== "visible" &&
        Date.now() - inputAt >= PRESENCE_WINDOW_MS
      )
        return;
      void control(live, "presence", AbortSignal.timeout(15_000)).catch(
        () => undefined,
      );
    }, PRESENCE_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
      for (const type of inputs)
        window.removeEventListener(type, noteInput, { capture: true });
    };
  }, [control, options.enabled]);

  const keepConnected = useCallback(() => {
    const live = liveRef.current;
    if (!live) return;
    update({ expiringSoon: false });
    void control(live, "keep-alive", AbortSignal.timeout(15_000)).catch(() =>
      update({ expiringSoon: true }),
    );
  }, [control, update]);

  return {
    ...view,
    transportDiagnostics: liveRef.current?.transport?.diagnostics ?? [],
    pause,
    resume,
    keepConnected,
    reconnect,
    newConnection,
    revoke,
    untrustDevice,
  };
}
