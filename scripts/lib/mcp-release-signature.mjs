// Ed25519 signatures over an MCP release identity (#2811, Spec #2810). Node
// built-ins only: Publish MCP runs the signer with the private key in its
// environment, before or without any installed dependency.
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  KeyObject,
  sign,
  verify,
} from "node:crypto";

export const RELEASE_SIGNATURE_ALGORITHM = "ed25519";

/** The UTF-8 text a release signature covers. */
export function releaseMessage(version, sha256) {
  return Buffer.from(
    `analog-canvas-mcp-release-v1\n${version}\n${sha256}\n`,
    "utf8",
  );
}

/** A public key's ID: the first 16 hex digits of its SPKI DER's SHA-256. */
export function releaseKeyId(publicKey) {
  const key =
    publicKey instanceof KeyObject ? publicKey : createPublicKey(publicKey);
  const der = key.export({
    type: "spki",
    format: "der",
  });
  return createHash("sha256").update(der).digest("hex").slice(0, 16);
}

/** Signs `{version, sha256}` with a PEM Ed25519 private key. */
export function signRelease({ version, sha256 }, privateKeyPem) {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== RELEASE_SIGNATURE_ALGORITHM)
    throw new Error("The MCP release signing key must be an Ed25519 key");
  return {
    algorithm: RELEASE_SIGNATURE_ALGORITHM,
    keyId: releaseKeyId(createPublicKey(key)),
    value: sign(null, releaseMessage(version, sha256), key).toString("base64"),
  };
}

/**
 * Why `release.signature` fails against `keys` (`[{keyId, publicKey}]`), or
 * undefined when it verifies.
 */
export function releaseSignatureProblem({ version, sha256, signature }, keys) {
  if (!signature)
    return "release.signature is missing: stamp from a Publish MCP package_only artifact";
  if (signature.algorithm !== RELEASE_SIGNATURE_ALGORITHM)
    return `release.signature.algorithm must be ${RELEASE_SIGNATURE_ALGORITHM}`;
  const key = keys.find((candidate) => candidate.keyId === signature.keyId);
  if (!key)
    return `release.signature names key ${signature.keyId}, which config/mcp-release-keys.json does not list`;
  let verified = false;
  try {
    verified = verify(
      null,
      releaseMessage(version, sha256),
      key.publicKey,
      Buffer.from(String(signature.value), "base64"),
    );
  } catch {
    verified = false;
  }
  return verified
    ? undefined
    : `release.signature does not verify for ${version} and its SHA-256 with key ${key.keyId}`;
}
