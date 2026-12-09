import type { AgentMcpReleaseSignature } from "@icm/agent-adapter";
import {
  AGENT_MCP_RELEASE_KEYS,
  verifyAgentMcpRelease,
  type AgentMcpReleaseKey,
} from "@icm/agent-adapter/release-signature";

/** The most stdin `--verify-release` reads; a manifest is a few kilobytes. */
export const VERIFY_RELEASE_INPUT_LIMIT = 1_000_000;

export type VerifyReleaseResult =
  | { ok: true; version: string; keyId: string }
  | { ok: false; code: "SIGNATURE_INVALID"; message: string };

/**
 * `--verify-release` (#2811): checks the signature of the MCP manifest on
 * stdin with the keys compiled into this bundle, so a release is accepted
 * by the same code later updates run.
 */
export function verifyReleaseCommand(
  input: string,
  keys: readonly AgentMcpReleaseKey[] = AGENT_MCP_RELEASE_KEYS,
): { exitCode: number; result: VerifyReleaseResult } {
  const refused = (message: string) => ({
    exitCode: 1,
    result: { ok: false, code: "SIGNATURE_INVALID", message } as const,
  });
  if (input.length > VERIFY_RELEASE_INPUT_LIMIT)
    return refused("stdin is larger than an MCP manifest.");
  let manifest: {
    version?: unknown;
    distribution?: { sha256?: unknown };
    signature?: AgentMcpReleaseSignature;
  };
  try {
    manifest = JSON.parse(input);
  } catch {
    return refused("stdin is not an MCP manifest.");
  }
  const { version } = manifest;
  const sha256 = manifest.distribution?.sha256;
  if (typeof version !== "string" || typeof sha256 !== "string")
    return refused("The manifest names no version or SHA-256.");
  const verification = verifyAgentMcpRelease(
    { version, sha256, signature: manifest.signature },
    keys,
  );
  return verification.ok
    ? {
        exitCode: 0,
        result: { ok: true, version, keyId: verification.keyId },
      }
    : refused(verification.reason);
}
