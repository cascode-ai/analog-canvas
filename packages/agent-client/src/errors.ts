import {
  agentTransportErrorCategory,
  type AgentTransportErrorCode,
  type AgentTransportFailureCategory,
} from "@icm/agent-adapter";

/**
 * Failure categories the session client maps transport outcomes to. The
 * wire-code projections come from the exhaustive table in agent-adapter;
 * `network` is the only client-local addition, for failures with no server
 * answer at all.
 */
export type AgentFailureCategory =
  | AgentTransportFailureCategory
  /** Local transport could not reach the API at all. */
  | "network";

/** Safe to show a caller even when the request contained files or credentials. */
interface Dispatch {
  state: "not-dispatched" | "unknown" | "in-progress" | "result-unavailable";
  origin: string;
  sessionId: string;
  projectId: string | null;
  exactRetry?: true;
  workspaceId: string | null;
  contextRevision: string | null;
  resource: string;
  operation: string;
  requestId: string;
  documentId?: string;
  expectedRevision?: number;
  expectedStructureRevision?: number;
}

export class AgentSessionError extends Error {
  readonly code: string;
  readonly category: AgentFailureCategory;
  readonly httpStatus: number | undefined;
  /** The server's way out, such as ADAPTER_UPDATE_REQUIRED's update step. */
  readonly nextAction: string | undefined;

  constructor(
    code: string,
    message: string,
    category: AgentFailureCategory,
    httpStatus?: number,
    nextAction?: string,
    readonly dispatch?: Dispatch,
  ) {
    super(message);
    this.name = "AgentSessionError";
    this.code = code;
    this.category = category;
    this.httpStatus = httpStatus;
    this.nextAction = nextAction;
  }

  withDispatch(
    target: Omit<Dispatch, "state">,
    lostReply: boolean,
    exactRetry = false,
  ): AgentSessionError {
    let state: Dispatch["state"];
    let action: string;
    if (this.code === "REQUEST_RESULT_UNAVAILABLE") {
      state = "result-unavailable";
      action = "Completion is recorded. Success is unconfirmed. Do not replay.";
    } else if (this.code === "REQUEST_IN_PROGRESS") {
      state = "in-progress";
      action = "Wait for the original request. Do not resubmit.";
    } else if (
      lostReply ||
      [
        "EDITOR_DISCONNECTED",
        "REQUEST_TIMEOUT",
        "NETWORK_FAILURE",
        "INVALID_RESPONSE",
      ].includes(this.code) ||
      (this.code === "HTTP_ERROR" &&
        ((this.httpStatus ?? 0) >= 500 || this.httpStatus === 408))
    ) {
      state = "unknown";
      action = exactRetry
        ? "The request may have taken effect. Only the original payload, request ID and target may be retried after reconciliation."
        : "The request may have taken effect. Do not repeat it.";
    } else if (this.code === "EDITOR_OFFLINE") {
      return new AgentSessionError(
        this.code,
        this.message,
        this.category,
        this.httpStatus,
        "No dispatch. Wait for this editor to reconnect and confirm its target before retrying. If the person closed the page, it does not come back: ask for a new connection message (Agent > New connection), or for a Canvas task retry open_canvas with its taskRef.",
        { ...target, state: "not-dispatched" },
      );
    } else return this;
    return new AgentSessionError(
      this.code,
      this.message,
      this.category,
      this.httpStatus,
      action +
        " Check activity by requestId, the original working copy, revision and expected effects. Report any uncertainty.",
      {
        ...target,
        state,
        ...(exactRetry ? { exactRetry: true as const } : {}),
      },
    );
  }

  toJSON(): {
    code: string;
    message: string;
    category: AgentFailureCategory;
    nextAction?: string;
    dispatch?: Dispatch;
  } {
    return {
      code: this.code,
      message: this.message,
      category: this.category,
      ...(this.dispatch ? { dispatch: this.dispatch } : {}),
      ...(this.nextAction ? { nextAction: this.nextAction } : {}),
    };
  }
}

/**
 * Normalize a transport-level failure identified by its wire error code (see
 * `AgentTransportErrorCodeSchema`) plus HTTP status into the local failure
 * taxonomy. Categories come from the exhaustive agent-adapter table; codes
 * outside the enum are treated as rejected requests so the caller sees the
 * server's message instead of a crash.
 */
export function transportFailure(
  code: AgentTransportErrorCode | string,
  message: string,
  httpStatus?: number,
  nextAction?: string,
): AgentSessionError {
  return new AgentSessionError(
    code,
    message,
    agentTransportErrorCategory(code),
    httpStatus,
    nextAction,
  );
}

export function networkFailure(detail: string): AgentSessionError {
  return new AgentSessionError("NETWORK_FAILURE", detail, "network");
}

export function invalidResponseFailure(detail: string): AgentSessionError {
  return new AgentSessionError("INVALID_RESPONSE", detail, "request-rejected");
}
