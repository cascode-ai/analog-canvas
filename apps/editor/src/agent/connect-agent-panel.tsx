import {
  renderAgentConnectionInstructions,
  renderAgentUpdateInstructions,
} from "./connection-guidance.generated.js";
import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

import {
  agentAdapterUpdate,
  AGENT_MCP_VERSION,
  agentMcpMinimum,
  type AgentAdapterInstallation,
  type AgentAdapterRefusal,
  type AgentAdapterUpdate,
  type AgentSessionScope,
} from "@icm/agent-adapter";
import type { ConnectionOperationKind } from "./connection-operation";
import { claimNow } from "./claim-clock";

/** Browser authorization hand-off and compact Properties status controls. */

export type AgentConnectionStatus =
  | "idle"
  | "creating"
  | "waiting-for-agent"
  | "connected"
  | "working"
  | "paused"
  | "reconnecting"
  | "offline"
  | "revoked"
  | "expired";

export interface ConnectAgentPanelProps {
  pendingOperation?: ConnectionOperationKind | null;
  open: boolean;
  status: AgentConnectionStatus;
  claimCode: string | null;
  claimExpiresAt: number | null;
  scopes: readonly AgentSessionScope[];
  expiresAt: number | null;
  error: string | null;
  /** Agent requests were answered with this tab in the background. */
  backgroundRequests?: boolean;
  /** The release the paired adapter named, when it named one. */
  adapterVersion?: string | null;
  /** The release that adapter downloaded for its next launch (#2814). */
  adapterStaged?: string | null;
  adapterInstallation?: AgentAdapterInstallation | null;
  /** The relay refused this adapter release below its minimum (#2812). */
  adapterRefusal?: AgentAdapterRefusal | null;
  /** A trusted device opened this task, which reviews local copies only. */
  trustedDevice?: boolean;
  now: number;
  onPause: () => void;
  onResume: () => void;
  onReconnect: () => void;
  onNewConnection: () => void;
  onRevoke: () => void;
  onUntrustDevice?: () => void;
  onClose: () => void;
}

export interface AgentPropertiesSectionProps extends Omit<
  ConnectAgentPanelProps,
  "open" | "now" | "onClose"
> {
  expanded: boolean;
  onToggleDetails: () => void;
  onDismiss: () => void;
}

function editorOrigin(): string {
  return typeof window === "undefined"
    ? "http://localhost"
    : window.location.origin;
}

/**
 * Copy a message; when the browser blocks it, select the text so the person
 * can copy it by hand.
 */
function useCopyMessage(textRef: RefObject<HTMLTextAreaElement | null>) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      setCopied(false);
      setCopyFailed(true);
      textRef.current?.focus();
      textRef.current?.select();
    }
  }
  function reset(): void {
    setCopied(false);
    setCopyFailed(false);
  }
  return { copied, copyFailed, copy, reset };
}

const COPY_BLOCKED =
  "Copy was blocked. The message is selected; press Ctrl+C or ⌘C to copy it.";

export function agentConnectionInstructions(
  origin: string,
  claimCode: string,
): string {
  return renderAgentConnectionInstructions(origin, claimCode);
}

const STATUS_LABEL: Record<AgentConnectionStatus, string> = {
  idle: "Not connected",
  creating: "Creating connection…",
  "waiting-for-agent": "Waiting for Agent",
  connected: "Connected",
  working: "Working",
  paused: "Paused",
  reconnecting: "Reconnecting",
  offline: "Relay offline",
  revoked: "Disconnected",
  expired: "Session expired",
};

function statusLabel(
  status: AgentConnectionStatus,
  trustedDevice: boolean | undefined,
): string {
  return trustedDevice &&
    !["idle", "creating", "revoked", "expired"].includes(status)
    ? `${STATUS_LABEL[status]} · Trusted device`
    : STATUS_LABEL[status];
}

function formatRemaining(expiresAt: number | null, now: number): string {
  if (expiresAt === null) return "—";
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1_000));
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const remainder = seconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}:${remainder.toString().padStart(2, "0")}`;
}

function useClock(active: boolean, initial: number): number {
  const [clock, setClock] = useState(initial);
  useEffect(() => {
    if (!active) return;
    setClock(claimNow());
    const timer = window.setInterval(() => setClock(claimNow()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return clock;
}

function ConnectionControls(
  props: Pick<
    ConnectAgentPanelProps,
    | "status"
    | "pendingOperation"
    | "onPause"
    | "onResume"
    | "onReconnect"
    | "onNewConnection"
    | "onRevoke"
    | "trustedDevice"
    | "onUntrustDevice"
  >,
): ReactNode {
  if (props.pendingOperation === "creating" || props.status === "creating")
    return (
      <div className="agent-controls">
        <span role="status">Preparing connection…</span>
        <button
          type="button"
          data-testid="agent-revoke"
          onClick={props.onRevoke}
        >
          Cancel connection
        </button>
      </div>
    );
  const progress = props.pendingOperation ? (
    <span role="status">
      {props.pendingOperation === "disconnecting"
        ? "Disconnected locally; confirming with server…"
        : props.pendingOperation === "pausing"
          ? "Pausing…"
          : props.pendingOperation === "untrusting"
            ? "Stopping device trust…"
            : "Resuming…"}
    </span>
  ) : null;
  const terminal = props.status === "revoked" || props.status === "expired";
  if (terminal) {
    return (
      <div className="agent-controls">
        {progress}
        <button
          type="button"
          data-testid="agent-new-connection"
          onClick={props.onNewConnection}
        >
          New connection
        </button>
      </div>
    );
  }
  if (props.status === "idle") {
    return (
      <div className="agent-controls">
        <button
          type="button"
          data-testid="agent-connect"
          onClick={props.onNewConnection}
        >
          Connect Agent
        </button>
      </div>
    );
  }
  return (
    <div className="agent-controls">
      {progress}
      {props.status === "connected" ||
      props.status === "waiting-for-agent" ||
      props.status === "working" ? (
        <button
          type="button"
          data-testid="agent-pause"
          onClick={props.onPause}
          disabled={Boolean(props.pendingOperation)}
        >
          Pause
        </button>
      ) : null}
      {props.status === "paused" ? (
        <button
          type="button"
          data-testid="agent-resume"
          onClick={props.onResume}
          disabled={Boolean(props.pendingOperation)}
        >
          Resume
        </button>
      ) : null}
      {props.status === "offline" || props.status === "reconnecting" ? (
        <button
          type="button"
          data-testid="agent-reconnect"
          onClick={props.onReconnect}
        >
          Retry relay
        </button>
      ) : null}
      <button
        type="button"
        data-testid="agent-new-connection"
        onClick={props.onNewConnection}
      >
        New connection
      </button>
      <button type="button" data-testid="agent-revoke" onClick={props.onRevoke}>
        Disconnect
      </button>
      {props.trustedDevice && props.onUntrustDevice ? (
        <button
          type="button"
          data-testid="agent-untrust-device"
          onClick={props.onUntrustDevice}
          disabled={Boolean(props.pendingOperation)}
        >
          Stop trusting this device
        </button>
      ) : null}
    </div>
  );
}

function ClaimHandOff({
  claimCode,
  claimExpiresAt,
  now,
  status,
  controls,
}: Pick<ConnectAgentPanelProps, "claimCode" | "claimExpiresAt" | "status"> & {
  now: number;
  controls: ReactNode;
}): ReactNode {
  const textRef = useRef<HTMLTextAreaElement>(null);
  const { copied, copyFailed, copy, reset } = useCopyMessage(textRef);
  useEffect(reset, [claimCode]);
  const claimExpired = claimExpiresAt !== null && now >= claimExpiresAt;
  const instructions =
    claimCode !== null && !claimExpired
      ? agentConnectionInstructions(editorOrigin(), claimCode)
      : null;

  return (
    <div className="agent-connection-content">
      <div className="agent-connection-toolbar">
        {instructions !== null ? (
          <button
            type="button"
            className="agent-copy-button"
            data-testid="agent-copy-instructions"
            aria-label={
              copied ? "Connection setup copied" : "Copy connection setup"
            }
            onClick={() => void copy(instructions)}
          >
            <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
              {copied ? (
                <path d="m4 10 4 4 8-8" />
              ) : (
                <>
                  <rect x="6.5" y="3.5" width="10" height="11" rx="2" />
                  <path d="M13.5 14.5v.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7.5a2 2 0 0 1 2-2h1.5" />
                </>
              )}
            </svg>
            <span aria-live="polite">{copied ? "Copied" : "Copy message"}</span>
          </button>
        ) : null}
        {controls}
      </div>
      {instructions !== null ? (
        <div className="agent-claim" data-testid="agent-claim">
          <p className="agent-connection-hint">
            Paste this message into your Agent chat to connect. Before pairing,
            this allows MCP first, then the verified CLI or no-install HTTP.
          </p>
          <textarea
            ref={textRef}
            className="agent-message"
            data-testid="agent-copy-text"
            aria-label="Agent connection message"
            readOnly
            value={instructions}
            onFocus={(event) => event.currentTarget.select()}
          />
          {copyFailed ? (
            <p className="agent-panel-error" role="alert">
              {COPY_BLOCKED}
            </p>
          ) : null}
          <div className="agent-message-footer">
            <span>
              Connection code expires in {formatRemaining(claimExpiresAt, now)}
            </span>
            <span>Keep this editor open.</span>
          </div>
        </div>
      ) : claimExpired &&
        ["waiting-for-agent", "reconnecting", "offline"].includes(status) ? (
        <p className="agent-connection-hint" data-testid="agent-claim-expired">
          Connection message expired. Choose New connection to try again.
        </p>
      ) : null}
    </div>
  );
}

/**
 * The paired adapter's release against this deployment's, or the release the
 * relay refused, with a message that asks the Agent to update (#2812).
 */
function AdapterRelease({
  installation,
  version,
  update,
}: {
  version: string;
  installation?: AgentAdapterInstallation | null | undefined;
  update: AgentAdapterUpdate;
}): ReactNode {
  const textRef = useRef<HTMLTextAreaElement>(null);
  const { copied, copyFailed, copy } = useCopyMessage(textRef);
  useEffect(() => {
    if (!copyFailed) return;
    textRef.current?.focus();
    textRef.current?.select();
  }, [copyFailed]);
  const damaged =
    installation?.installed && installation.installed !== installation.next;
  const message =
    !damaged && (update.kind === "current" || update.kind === "downloaded")
      ? null
      : renderAgentUpdateInstructions(editorOrigin());
  return (
    <div className="agent-adapter-release">
      <p className="agent-connection-hint" data-testid="agent-adapter-version">
        {update.kind === "current"
          ? `Agent adapter ${version}`
          : update.kind === "available"
            ? `Agent adapter ${version}. Version ${update.version} is available.`
            : update.kind === "downloaded"
              ? `Agent adapter ${version}. Version ${update.version} is downloaded; new Agent conversations start it.`
              : `Agent adapter ${version} must be updated to ${update.version} or later.`}
      </p>
      {damaged ? (
        <p className="agent-panel-error">
          Reinstall the verified package or use a higher patch. Keep this
          conversation open.
        </p>
      ) : null}
      {installation ? (
        <details
          className="agent-connection-hint"
          data-testid="agent-adapter-installation"
        >
          <summary>
            Next launch {installation.next ?? "unverified"}. Automatic updates{" "}
            {installation.auto}.
          </summary>
          <p>
            Last report from process <code>{installation.processId}</code> at{" "}
            {editorOrigin()}.
          </p>
          <p>
            Installed {installation.installed ?? "unknown"}. Offered{" "}
            {AGENT_MCP_VERSION}. Minimum{" "}
            {agentMcpMinimum().minimumVersion ?? "unspecified"}.
            {installation.failed ? " Failed " + installation.failed + "." : ""}
          </p>
        </details>
      ) : null}
      {message !== null ? (
        <button
          type="button"
          data-testid="agent-copy-update"
          onClick={() => void copy(message)}
        >
          <span aria-live="polite">
            {copied ? "Copied" : "Copy update message"}
          </span>
        </button>
      ) : null}
      {message !== null && copyFailed ? (
        <>
          <textarea
            ref={textRef}
            className="agent-message"
            aria-label="Agent update message"
            readOnly
            value={message}
            onFocus={(event) => event.currentTarget.select()}
          />
          <p className="agent-panel-error" role="alert">
            {COPY_BLOCKED}
          </p>
        </>
      ) : null}
    </div>
  );
}

export function ConnectAgentPanel(props: ConnectAgentPanelProps): ReactNode {
  const clock = useClock(props.open, props.now);
  if (!props.open) return null;
  // A connection exists and has not ended.
  const live = !["idle", "creating", "revoked", "expired"].includes(
    props.status,
  );

  return (
    <div
      className="agent-panel"
      data-testid="connect-agent-panel"
      data-status={props.status}
    >
      <section
        className="agent-dialog agent-connect-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Connect Agent"
      >
        <div className="agent-panel-header">
          <div className="agent-panel-heading">
            <h2>Connect Agent</h2>
            <p className="agent-panel-status" data-testid="agent-status">
              {statusLabel(props.status, props.trustedDevice)}
            </p>
          </div>
          <button
            type="button"
            onClick={props.onClose}
            className="agent-panel-close"
            aria-label="Close Agent dialog"
          >
            <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
              <path d="m5 5 10 10M15 5 5 15" />
            </svg>
          </button>
        </div>
        {props.error ? (
          <p className="agent-panel-error" role="alert">
            {props.error}
          </p>
        ) : null}
        {props.backgroundRequests ? (
          <p
            className="agent-panel-notice"
            data-testid="agent-background-notice"
          >
            Agent requests waited while this tab was in the background. Keep it
            in front while an Agent works.
          </p>
        ) : null}

        <ClaimHandOff
          {...props}
          now={clock}
          controls={<ConnectionControls {...props} />}
        />
        {live ? (
          <p className="agent-connection-hint" data-testid="agent-idle-policy">
            Expires after 30 minutes without Agent operations or manual edits.
            Activity keeps the connection alive.
          </p>
        ) : null}
        {live && props.adapterRefusal ? (
          <AdapterRelease
            installation={props.adapterInstallation}
            version={props.adapterRefusal.version}
            update={{
              kind: "required",
              version: props.adapterRefusal.required,
            }}
          />
        ) : live &&
          props.status !== "waiting-for-agent" &&
          props.adapterVersion ? (
          <AdapterRelease
            installation={props.adapterInstallation}
            version={props.adapterVersion}
            update={agentAdapterUpdate(
              props.adapterVersion,
              props.adapterStaged,
            )}
          />
        ) : null}
      </section>
    </div>
  );
}

export function AgentPropertiesSection(
  props: AgentPropertiesSectionProps,
): ReactNode {
  const clock = useClock(true, claimNow());
  if (props.status === "idle" && !props.error && !props.pendingOperation)
    return null;
  const terminal = props.status === "revoked" || props.status === "expired";
  return (
    <section
      className="agent-properties"
      aria-label="Agent connection"
      data-testid="agent-properties"
    >
      <div className="agent-properties-summary">
        <div>
          <h2>Agent</h2>
          <p>
            <span
              className={`agent-status-dot ${terminal ? "terminal" : ""}`}
              aria-hidden="true"
            />
            {statusLabel(props.status, props.trustedDevice)}
          </p>
        </div>
        <div className="agent-properties-actions">
          {!props.expanded &&
          (props.pendingOperation || props.status === "idle") ? (
            <ConnectionControls {...props} />
          ) : null}
          {!props.expanded &&
          !props.pendingOperation &&
          (props.status === "connected" ||
            props.status === "waiting-for-agent" ||
            props.status === "working") ? (
            <button
              type="button"
              data-testid="agent-pause"
              onClick={props.onPause}
            >
              Pause
            </button>
          ) : null}
          {!props.expanded &&
          !props.pendingOperation &&
          props.status === "paused" ? (
            <button
              type="button"
              data-testid="agent-resume"
              onClick={props.onResume}
            >
              Resume
            </button>
          ) : null}
          {!props.expanded &&
          !props.pendingOperation &&
          (props.status === "offline" || props.status === "reconnecting") ? (
            <button
              type="button"
              data-testid="agent-reconnect"
              onClick={props.onReconnect}
            >
              Retry relay
            </button>
          ) : null}
          {!props.expanded && !props.pendingOperation && terminal ? (
            <button
              type="button"
              data-testid="agent-new-connection"
              onClick={props.onNewConnection}
            >
              New connection
            </button>
          ) : null}
          <button
            type="button"
            onClick={props.onToggleDetails}
            aria-expanded={props.expanded}
          >
            {props.expanded ? "Hide" : "Manage"}
          </button>
        </div>
      </div>
      {props.expanded ? (
        <div className="agent-properties-details">
          <ClaimHandOff
            {...props}
            now={clock}
            controls={
              <>
                <ConnectionControls {...props} />
                {terminal ? (
                  <button
                    type="button"
                    className="agent-dismiss"
                    onClick={props.onDismiss}
                  >
                    Dismiss
                  </button>
                ) : null}
              </>
            }
          />
        </div>
      ) : null}
      {props.error ? (
        <p className="agent-panel-error" role="alert">
          {props.error}
        </p>
      ) : null}
    </section>
  );
}
