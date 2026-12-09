import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  releaseKeyId,
  releaseMessage,
  releaseSignatureProblem,
  signRelease,
} from "./mcp-release-signature.mjs";

/** A throwaway Ed25519 key pair; no real signing key ever reaches a test. */
function testKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicPem = publicKey.export({ type: "spki", format: "pem" });
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }),
    key: { keyId: releaseKeyId(publicPem), publicKey: publicPem },
  };
}

const release = { version: "0.17.142", sha256: "a".repeat(64) };

describe("MCP release signatures (#2811)", () => {
  it("signs the release identity text the Spec names", () => {
    expect(releaseMessage("0.17.142", "a".repeat(64)).toString("utf8")).toBe(
      `analog-canvas-mcp-release-v1\n0.17.142\n${"a".repeat(64)}\n`,
    );
  });

  it("verifies a signature from a listed key", () => {
    const { privatePem, key } = testKey();
    const signature = signRelease(release, privatePem);
    expect(signature).toMatchObject({ algorithm: "ed25519", keyId: key.keyId });
    expect(releaseSignatureProblem({ ...release, signature }, [key])).toBe(
      undefined,
    );
  });

  it("fails when the version, the SHA-256 or the signature changes", () => {
    const { privatePem, key } = testKey();
    const signature = signRelease(release, privatePem);
    const flipped = Buffer.from(signature.value, "base64");
    flipped[0] ^= 1;
    for (const changed of [
      { ...release, version: "0.17.143", signature },
      { ...release, sha256: "b".repeat(64), signature },
      {
        ...release,
        signature: { ...signature, value: flipped.toString("base64") },
      },
    ])
      expect(releaseSignatureProblem(changed, [key])).toMatch(
        /does not verify/u,
      );
  });

  it("fails without a signature, or with one from an unlisted key", () => {
    const { key } = testKey();
    const other = testKey();
    expect(releaseSignatureProblem(release, [key])).toMatch(/missing/u);
    expect(
      releaseSignatureProblem(
        { ...release, signature: signRelease(release, other.privatePem) },
        [key],
      ),
    ).toMatch(new RegExp(`key ${other.key.keyId}`, "u"));
  });

  it("refuses a signing key that is not Ed25519", () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    expect(() =>
      signRelease(release, privateKey.export({ type: "pkcs8", format: "pem" })),
    ).toThrow(/Ed25519/u);
  });
});
