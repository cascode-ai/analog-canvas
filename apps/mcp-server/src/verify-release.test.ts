import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  releaseKeyId,
  signRelease,
} from "../../../scripts/lib/mcp-release-signature.mjs";
import { verifyReleaseCommand } from "./verify-release.js";

/** A throwaway Ed25519 key; no real signing key ever reaches a test. */
function testKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicPem = publicKey.export({ type: "spki", format: "pem" }) as string;
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    key: { keyId: releaseKeyId(publicPem), publicKey: publicPem },
  };
}

/** A served manifest's release identity, signed as Publish MCP signs it. */
function manifest(privatePem: string, version = "0.17.142") {
  const sha256 = "a".repeat(64);
  return {
    format: "analog-canvas-mcp-bootstrap-v1",
    version,
    distribution: { sha256 },
    signature: signRelease({ version, sha256 }, privatePem),
  };
}

describe("--verify-release (#2811)", () => {
  it("verifies a manifest Publish MCP signed with a bundled key", () => {
    const { privatePem, key } = testKey();
    expect(
      verifyReleaseCommand(JSON.stringify(manifest(privatePem)), [key]),
    ).toEqual({
      exitCode: 0,
      result: { ok: true, version: "0.17.142", keyId: key.keyId },
    });
  });

  it("refuses a changed identity, an unbundled key, a missing signature or unreadable input", () => {
    const { privatePem, key } = testKey();
    const signed = manifest(privatePem);
    const flipped = Buffer.from(signed.signature.value, "base64");
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    for (const input of [
      { ...signed, version: "0.17.143" },
      { ...signed, distribution: { sha256: "b".repeat(64) } },
      {
        ...signed,
        signature: { ...signed.signature, value: flipped.toString("base64") },
      },
      manifest(testKey().privatePem),
      { ...signed, signature: undefined },
    ])
      expect(verifyReleaseCommand(JSON.stringify(input), [key])).toMatchObject({
        exitCode: 1,
        result: { ok: false, code: "SIGNATURE_INVALID" },
      });
    expect(verifyReleaseCommand("not json", [key])).toMatchObject({
      exitCode: 1,
      result: { ok: false, code: "SIGNATURE_INVALID" },
    });
  });
});
