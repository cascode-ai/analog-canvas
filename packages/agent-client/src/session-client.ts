/**
 * The session client: pairing (claim, resume, disconnect) over its layers,
 * session-transactions.ts, session-resources.ts and session-transport.ts.
 */
import { AgentSessionError } from "./errors.js";
import type { ClaimSuccess } from "./http-client.js";
import { bootstrapSummary, type BootstrapSummary } from "./snapshot-cache.js";
import { AgentSessionTransactions } from "./session-transactions.js";

export interface ConnectReport {
  previousHolderPid?: number;
  mode: "claimed" | "resumed";
  projectId: string;
  documentIds: string[];
  tokenExpiresAt: number;
  /** The scopes this session's claim or resume granted. */
  scopes: string[];
  /** The Circuit resource's capabilities, not the whole session's. */
  capabilities: {
    operations: string[];
    editKinds: string[];
    permissions: Record<string, unknown>;
    limits: Record<string, number>;
  };
  context:
    | (BootstrapSummary & {
        workspaceId: string | null;
        contextRevision: string | null;
      })
    | null;
  contextUnavailable?: string;
  timing: {
    credentialMs: number;
    capabilitiesMs: number;
    bootstrapSnapshotMs: number;
    totalMs: number;
  };
}

/**
 * Unified Agent-side Helper (Agent rationale). Owns claim/resume, token and session
 * state, capabilities/revision caches, exact-payload request-ID retry, the
 * Snapshot cache, and sending high-level actions for the editor to plan.
 * Bearer tokens remain process-local and are sent only in Authorization
 * headers. A revocable connector credential may be persisted by M4 so a new
 * MCP process can resume without another claim-code hand-off.
 */
export class AgentSessionClient extends AgentSessionTransactions {
  /** Last confirmed grants. A scope does not imply resource readiness. */
  get grantedScopes(): readonly string[] {
    return [...(this.session?.scopes ?? [])];
  }

  /**
   * Pair or re-check the current session. With a claim code, redeem it and
   * replace prior local state. Without one, reuse the in-memory bearer or
   * resume the persisted connector, taking the saved connector over from
   * another live MCP process that holds it.
   */
  async connect(claimCode?: string): Promise<ConnectReport> {
    const startedAt = this.now();
    if (claimCode === undefined || claimCode.trim() === "") {
      this.assertPairingKnown();
      // A bearer the other process's resume rotated then fails the status
      // check, which resumes again from the file this process now holds.
      const previousHolderPid = await this.connectorStore?.takeOver();
      const resumed = await this.tryResume(startedAt);
      if (resumed === null) {
        throw new AgentSessionError(
          "CLAIM_REQUIRED",
          "no valid saved connector; pass a claim code from the editor's connect panel",
          "unrecoverable-credential",
        );
      }
      return previousHolderPid ? { ...resumed, previousHolderPid } : resumed;
    }
    await this.redeem(claimCode);
    return this.establishContext(
      "claimed",
      startedAt,
      this.elapsedSince(startedAt),
    );
  }

  /** Pair the Agent side before the user attaches a launched browser tab. */
  async redeem(claimCode: string): Promise<void> {
    this.connection.apply("claim-started");
    let claim: ClaimSuccess;
    try {
      claim = await this.http.claim(claimCode.trim());
    } catch (error) {
      if (
        error instanceof AgentSessionError &&
        (error.category === "network" ||
          error.code === "CLAIM_UNCERTAIN" ||
          error.code === "INVALID_RESPONSE" ||
          (error.httpStatus ?? 0) >= 500)
      ) {
        // An earlier connector may still be on disk. Never resume it for
        // this Claim or let in-memory reads fall back to the old target.
        this.resetSession();
        this.claimUncertain = true;
        this.connection.apply("reset");
        if (error.code === "CLAIM_UNCERTAIN") throw error;
        throw new AgentSessionError(
          error.code,
          error.message,
          error.category,
          error.httpStatus,
          "Keep the same client and origin. Retry with the original redeemer within two minutes or resume only a matching saved connector. If both are lost, request a new Claim.",
        );
      }
      if (!this.session) this.connection.apply("reset");
      throw error;
    }
    this.claimUncertain = false;
    this.resetSession();
    try {
      await this.workspaceBindingStore?.clear();
      this.session = this.activeSession(claim);
      await this.persistConnector(claim);
    } catch (error) {
      if (!this.session) this.connection.apply("reset");
      throw error;
    }
  }

  private async tryResume(startedAt: number): Promise<ConnectReport | null> {
    let stored = this.session;
    if (!stored || !this.tokenValid(stored)) {
      stored = await this.resumeConnector();
    }
    if (!stored) return null;
    this.connection.apply("resume-started");
    try {
      await this.status({ refresh: true });
      // Connecting again starts in the Cell now open, not the one before it.
      if (
        !this.boundWorkspace &&
        this.session &&
        this.observation?.sessionId === this.session.sessionId
      )
        this.session.documentIds = [...this.observation.documentIds];
      return await this.establishContext(
        "resumed",
        startedAt,
        this.elapsedSince(startedAt),
      );
    } catch (error) {
      if (
        error instanceof AgentSessionError &&
        error.category === "unrecoverable-credential"
      ) {
        await this.discardCredential(error.code);
      }
      throw error;
    }
  }

  private async establishContext(
    mode: "claimed" | "resumed",
    startedAt: number,
    credentialMs: number,
  ): Promise<ConnectReport> {
    const documentId = this.session?.documentIds[0];
    let capabilitiesMs = 0;
    let bootstrapSnapshotMs = 0;
    const capabilitiesTask = (async () => {
      const stageStartedAt = this.now();
      try {
        // A same-process resume can reuse the version-bound capability result.
        return await this.capabilities();
      } finally {
        capabilitiesMs = this.elapsedSince(stageStartedAt);
      }
    })();
    const contextTask = (async (): Promise<{
      context: BootstrapSummary | null;
      editorOffline: boolean;
      code?: string;
    }> => {
      if (!documentId) return { context: null, editorOffline: false };
      const stageStartedAt = this.now();
      try {
        return {
          context: bootstrapSummary(await this.bootstrapSnapshot(documentId)),
          editorOffline: false,
        };
      } catch (error) {
        // An offline editor still leaves a paired, resumable session; the
        // host will see editor-offline through connection_status.
        if (
          error instanceof AgentSessionError &&
          (error.category === "editor-offline" || error.category === "network")
        ) {
          return { context: null, editorOffline: true, code: error.code };
        }
        throw error;
      } finally {
        bootstrapSnapshotMs = this.elapsedSince(stageStartedAt);
      }
    })();
    const [capabilities, contextResult] = await Promise.all([
      capabilitiesTask,
      contextTask,
    ]);
    const { context, editorOffline } = contextResult;
    if (!editorOffline) {
      this.connection.apply("request-succeeded");
    }
    return {
      mode,
      projectId: this.session?.projectId ?? "",
      documentIds: [...(this.session?.documentIds ?? [])],
      tokenExpiresAt: this.session?.tokenExpiresAt ?? 0,
      scopes: [...(this.session?.scopes ?? [])],
      capabilities: {
        operations: [...capabilities.capabilities.operations],
        editKinds: [...capabilities.capabilities.editKinds],
        permissions: capabilities.capabilities.permissions as unknown as Record<
          string,
          unknown
        >,
        limits: capabilities.capabilities.limits as unknown as Record<
          string,
          number
        >,
      },
      context: context ? { ...context, ...this.readTarget } : null,
      ...(context
        ? {}
        : { contextUnavailable: contextResult.code ?? "NO_ACTIVE_PROJECT" }),
      timing: {
        credentialMs,
        capabilitiesMs,
        bootstrapSnapshotMs,
        totalMs: this.elapsedSince(startedAt),
      },
    };
  }

  private elapsedSince(startedAt: number): number {
    return Math.max(0, this.now() - startedAt);
  }

  /** Revoke the server session and forget the durable connector locally. */
  async disconnect(): Promise<void> {
    this.assertPairingKnown();
    try {
      const session = await this.ensureSession();
      await this.http.disconnect(session.sessionId, session.agentToken);
    } finally {
      await this.discardCredential("DISCONNECTED");
      await this.workspaceBindingStore?.clear();
    }
  }

  /** A recovery may retire only the same active, still detached session. */
  async retireDetached(): Promise<boolean> {
    const retired = await this.withAuthorization((session) =>
      this.http.retireDetached(session.sessionId, session.agentToken),
    );
    if (retired) {
      await this.discardCredential("DISCONNECTED");
      await this.workspaceBindingStore?.clear();
    }
    return retired;
  }
}
