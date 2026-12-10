/** The loopback connector hands off a fresh tab through this same-site route. */
export const BROWSER_LAUNCH_PATH = "/api/agent/editor-launch";
/** The open approval page keeps its launch grant alive through this route. */
export const BROWSER_LAUNCH_RENEWAL_PATH = "/api/agent/editor-launch/renewal";
export const BROWSER_LAUNCH_PENDING_PROJECT = "agent-launch-pending";
export const BROWSER_LAUNCH_GRANT_PREFIX = "launch-";
export const DEVICE_TRUST_PATH = "/api/agent/trusted-devices";
/** A remembered installation trades a signed challenge here for a token (#2832). */
export const DEVICE_TOKEN_PATH = "/api/agent/device-token";
export const DEVICE_TOKEN_CHALLENGE_PATH = "/api/agent/device-token/challenge";

/**
 * A launch grant's lifetime (#2828): each renewal keeps it `renewalMs` past
 * now, never past `maxMs` after the launch was created; the open approval
 * page renews every `renewIntervalMs`, which a background tab's throttled
 * timer (once a minute) still meets.
 */
export interface BrowserLaunchClock {
  renewalMs: number;
  renewIntervalMs: number;
  maxMs: number;
}

/**
 * The launch clock, which a local test relay may run faster by a factor in
 * (0, 1); any other value keeps real time.
 */
export function browserLaunchClock(scale?: string): BrowserLaunchClock {
  const factor = Number(scale);
  const by = factor > 0 && factor < 1 ? factor : 1;
  return {
    renewalMs: 3 * 60_000 * by,
    renewIntervalMs: 30_000 * by,
    maxMs: 30 * 60_000 * by,
  };
}

export interface BrowserLaunchDeviceProof {
  publicKey: string;
  signature: string;
  /** How the approval page and Settings name the installation; unsigned. */
  name?: string;
}

export function browserLaunchProofText(
  origin: string,
  sessionId: string,
  grant: string,
) {
  return JSON.stringify([
    "analog-canvas-device-launch-v1",
    origin,
    sessionId,
    grant,
  ]);
}

/** What an installation signs to trade a one-use challenge for a token. */
export function deviceTokenProofText(origin: string, challenge: string) {
  return JSON.stringify(["analog-canvas-device-token-v1", origin, challenge]);
}
