// Node-only subpath (`@icm/agent-adapter/release-signature`, #2811): it uses
// node:crypto, so the browser-safe entry does not export it.
import { verify } from "node:crypto";
import releaseKeys from "../../../config/mcp-release-keys.json" with { type: "json" };
import type { AgentMcpReleaseSignature } from "./mcp-distribution.js";

/** A public key whose release signatures this adapter accepts (#2811). */
export interface AgentMcpReleaseKey {
  keyId: string;
  /** PEM SPKI Ed25519 public key. */
  publicKey: string;
}

/**
 * The keys compiled into this adapter. A rotation first ships a release
 * signed by the old key that adds the new one.
 */
export const AGENT_MCP_RELEASE_KEYS: readonly AgentMcpReleaseKey[] =
  releaseKeys.keys;

export type AgentMcpReleaseVerification =
  { ok: true; keyId: string } | { ok: false; reason: string };

/**
 * The UTF-8 text a release signature covers; `releaseMessage` in
 * `scripts/lib/mcp-release-signature.mjs` signs the same text.
 */
function releaseMessage(version: string, sha256: string): Buffer {
  return Buffer.from(
    `analog-canvas-mcp-release-v1\n${version}\n${sha256}\n`,
    "utf8",
  );
}

/** Checks a release identity's signature against `keys`. */
export function verifyAgentMcpRelease(
  release: {
    version: string;
    sha256: string;
    signature?: AgentMcpReleaseSignature | undefined;
  },
  keys: readonly AgentMcpReleaseKey[] = AGENT_MCP_RELEASE_KEYS,
): AgentMcpReleaseVerification {
  const { signature } = release;
  if (!signature) return { ok: false, reason: "The release is unsigned." };
  if (signature.algorithm !== "ed25519")
    return {
      ok: false,
      reason: `Unsupported algorithm ${signature.algorithm}.`,
    };
  const key = keys.find((candidate) => candidate.keyId === signature.keyId);
  if (!key)
    return {
      ok: false,
      reason: `Key ${signature.keyId} is not one this adapter accepts.`,
    };
  let verified = false;
  try {
    verified = verify(
      null,
      releaseMessage(release.version, release.sha256),
      key.publicKey,
      Buffer.from(signature.value, "base64"),
    );
  } catch {
    verified = false;
  }
  return verified
    ? { ok: true, keyId: key.keyId }
    : {
        ok: false,
        reason: `The signature does not verify for ${release.version} and its SHA-256.`,
      };
}
