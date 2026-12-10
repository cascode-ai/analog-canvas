import {
  regionalAgentNamespace,
  regionalDeviceDirectory,
  type AgentRegionalEnv,
} from "./agent-regional-routing";
// Naming, revoking and purging trusted-device directories. Account deletion
// in AuthDO imports this, so it takes only types from the Agent relay: the
// simulation control runtime bundles AuthDO and cannot bundle the relay.

import type { AgentSessionNamespaceLike } from "./agent-session-runtime";
import { sha256Text } from "./sha256-text";

export const DEVICE_TRUST_INTERNAL = "/device-trust/";
export const DEVICE_INDEX_INTERNAL = "/device-index/";
const INTERNAL = "https://agent-session.internal";

/** A device whose trust was just removed, with the tasks it had opened. */
export type RemovedDevice = {
  deviceId: string;
  trustId: string;
  sessions: string[];
};

/** One directory per account and site. */
export async function directoryName(origin: string, userId: string) {
  return `agent-device-trust-${await sha256Text(JSON.stringify([origin, userId]))}`;
}

/** One index per installation: the accounts remembering it (#2832). */
export function deviceIndexName(deviceId: string) {
  return `agent-device-index-${deviceId}`;
}

/** The accounts an exchange considers for one device. */
export const MAX_DEVICE_ACCOUNTS = 32;

export function deviceIndex(
  namespace: AgentSessionNamespaceLike,
  name: string,
) {
  return {
    fetch: (path: string, init?: RequestInit) =>
      namespace
        .getByName(name)
        .fetch(`${INTERNAL}${DEVICE_INDEX_INTERNAL}${path}`, init),
  };
}

/** A regional name with its twin in the other region; a local name alone. */
export function bothRegions(name: string) {
  const region = /^(cn|overseas)_/u.exec(name)?.[1];
  return region
    ? [
        name,
        `${region === "cn" ? "overseas" : "cn"}_${name.slice(region.length + 1)}`,
      ]
    : [name];
}

/**
 * Forget, in both regions, that an account remembers a device. Only a hint
 * for finding accounts: an exchange still checks each directory.
 */
export async function forgetDeviceAccount(
  namespace: AgentSessionNamespaceLike,
  deviceId: string,
  account: string,
  env: AgentRegionalEnv,
) {
  await Promise.allSettled(
    bothRegions(regionalDeviceDirectory(deviceIndexName(deviceId), env)).map(
      (name) =>
        deviceIndex(namespace, name).fetch("forget", {
          method: "POST",
          body: JSON.stringify({ account }),
        }),
    ),
  );
}

export function directory(namespace: AgentSessionNamespaceLike, name: string) {
  return {
    fetch: (path: string, init: RequestInit) =>
      namespace
        .getByName(name)
        .fetch(`${INTERNAL}${DEVICE_TRUST_INTERNAL}${path}`, init),
  };
}

/** End the tasks devices opened under trust that was just removed. */
async function endTasks(
  namespace: AgentSessionNamespaceLike,
  name: string,
  devices: RemovedDevice[],
  except?: string,
) {
  await Promise.allSettled(
    devices.flatMap(({ deviceId, trustId, sessions }) =>
      sessions
        .filter((sessionId) => sessionId !== except)
        .map((sessionId) =>
          namespace
            .getByName(sessionId)
            .fetch(`${INTERNAL}/revoke-trusted-device`, {
              method: "POST",
              body: JSON.stringify({ directory: name, deviceId, trustId }),
            }),
        ),
    ),
  );
}

/**
 * Remove one device's trust and end its tasks. A task its revocation does not
 * reach ends at its next request, which finds the trust gone.
 */
export async function untrustDevice(
  namespace: AgentSessionNamespaceLike,
  name: string,
  deviceId: string,
  options: { trustId?: string; except?: string } = {},
): Promise<boolean> {
  const response = await directory(namespace, name).fetch(
    deviceId + (options.trustId ? `?trust=${options.trustId}` : ""),
    { method: "DELETE" },
  );
  if (!response.ok) return false;
  const { sessions, trustId } = (await response.json()) as {
    sessions: string[];
    trustId?: string;
  };
  if (trustId)
    await endTasks(
      namespace,
      name,
      [{ deviceId, trustId, sessions }],
      options.except,
    );
  return true;
}

/** Account deletion forgets every device the account trusted on this site. */
export async function purgeTrustedDevices(
  namespace: AgentSessionNamespaceLike | undefined,
  origin: string,
  userId: string,
  env: AgentRegionalEnv = {},
): Promise<boolean> {
  if (!namespace) return true;
  try {
    namespace = regionalAgentNamespace(namespace, env);
    const name = regionalDeviceDirectory(
      await directoryName(origin, userId),
      env,
    );
    const response = await directory(namespace, name).fetch("all", {
      method: "DELETE",
    });
    if (!response.ok) return false;
    const { devices } = (await response.json()) as {
      devices: RemovedDevice[];
    };
    await endTasks(namespace, name, devices);
    // The account's tokens go with the account; its devices forget it.
    for (const { deviceId } of devices)
      await forgetDeviceAccount(namespace, deviceId, userId, env);
    return true;
  } catch {
    return false;
  }
}
