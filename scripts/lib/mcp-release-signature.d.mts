import type { KeyObject } from "node:crypto";

export interface ReleaseSignature {
  algorithm: "ed25519";
  keyId: string;
  value: string;
}
export const RELEASE_SIGNATURE_ALGORITHM: "ed25519";
export function releaseMessage(version: string, sha256: string): Buffer;
export function releaseKeyId(publicKey: string | KeyObject): string;
export function signRelease(
  release: { version: string; sha256: string },
  privateKeyPem: string,
): ReleaseSignature;
export function releaseSignatureProblem(
  release: { version: string; sha256: string; signature?: ReleaseSignature },
  keys: readonly { keyId: string; publicKey: string }[],
): string | undefined;
