// The startup recovery peek runs on every editor load; the scope subpath
// keeps the Agent adapter off that load (#1673).
import {
  isAgentSessionScope,
  type AgentSessionScope,
} from "@icm/agent-adapter/session-scope";
import {
  AGENT_SESSION_RECOVERY_STORAGE_KEY,
  type BrowserStorageLike,
} from "./session-recovery-presence";

export interface AgentSessionRecoveryRecord {
  readonly version: 1;
  readonly sessionId: string;
  readonly editorSecret: string;
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly scopes: readonly AgentSessionScope[];
  /**
   * A trusted device opened the task: the relay's approval names the account
   * that trusts it, the only account the task acts as.
   */
  readonly trustedAccount?: string;
  readonly expiresAt: number;
}

export interface RecoveryTarget {
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly now: number;
}

function parseRecord(value: unknown): AgentSessionRecoveryRecord | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (
    record.version !== 1 ||
    typeof record.sessionId !== "string" ||
    record.sessionId.length === 0 ||
    typeof record.editorSecret !== "string" ||
    record.editorSecret.length === 0 ||
    typeof record.projectId !== "string" ||
    record.projectId.length === 0 ||
    typeof record.projectSessionId !== "string" ||
    record.projectSessionId.length === 0 ||
    !Array.isArray(record.scopes) ||
    !record.scopes.every(isAgentSessionScope) ||
    typeof record.expiresAt !== "number" ||
    !Number.isFinite(record.expiresAt)
  ) {
    return null;
  }
  return {
    version: 1,
    sessionId: record.sessionId,
    editorSecret: record.editorSecret,
    projectId: record.projectId,
    projectSessionId: record.projectSessionId,
    scopes: [...record.scopes],
    ...(typeof record.trustedAccount === "string" && record.trustedAccount
      ? { trustedAccount: record.trustedAccount }
      : {}),
    expiresAt: record.expiresAt,
  };
}

export function writeAgentSessionRecovery(
  storage: BrowserStorageLike,
  record: AgentSessionRecoveryRecord,
): void {
  storage.setItem(AGENT_SESSION_RECOVERY_STORAGE_KEY, JSON.stringify(record));
}

export function clearAgentSessionRecovery(storage: BrowserStorageLike): void {
  storage.removeItem(AGENT_SESSION_RECOVERY_STORAGE_KEY);
}

/** Local recovery evidence, not an observation of relay availability. */
export function peekAgentSessionRecovery(
  storage: BrowserStorageLike,
): AgentSessionRecoveryRecord | null {
  try {
    return parseRecord(
      JSON.parse(storage.getItem(AGENT_SESSION_RECOVERY_STORAGE_KEY) ?? "null"),
    );
  } catch {
    return null;
  }
}

/**
 * Reads the same-tab reconnect proof. Project fields are historical metadata,
 * not authorization boundaries; the current host publishes its context separately.
 * Malformed records are removed before they can reach the relay.
 */
export function readAgentSessionRecovery(
  storage: BrowserStorageLike,
  _target: RecoveryTarget,
): AgentSessionRecoveryRecord | null {
  const raw = storage.getItem(AGENT_SESSION_RECOVERY_STORAGE_KEY);
  if (raw === null) return null;
  let candidate: unknown;
  try {
    candidate = JSON.parse(raw) as unknown;
  } catch {
    clearAgentSessionRecovery(storage);
    return null;
  }
  const record = parseRecord(candidate);
  if (record === null) {
    clearAgentSessionRecovery(storage);
    return null;
  }
  return record;
}
