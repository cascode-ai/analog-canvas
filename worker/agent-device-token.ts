import {
  DEVICE_TOKEN_CHALLENGE_PATH,
  deviceTokenProofText,
} from "@icm/agent-adapter/browser-launch";
import { regionalDeviceDirectory } from "./agent-regional-routing";
import {
  bothRegions,
  DEVICE_INDEX_INTERNAL,
  deviceIndex,
  deviceIndexName,
  directory,
  directoryName,
  forgetDeviceAccount,
  MAX_DEVICE_ACCOUNTS,
} from "./agent-device-directory";
import {
  revokeDeviceTokens,
  trustedDeviceEntry,
  verifyDeviceSignature,
} from "./agent-device-trust";
import type {
  AgentSessionRouterEnv,
  DurableStorageLike,
} from "./agent-session-runtime";
import { sha256Text } from "./sha256-text";

// A remembered installation's token for local scripts (#2832): the launcher
// asks for a one-use challenge, signs it with the device key and trades it
// for an hour's API token of the account that remembers the device.

const ACCOUNTS_KEY = "agent-device-index-accounts";
const CHALLENGES_KEY = "agent-device-index-challenges";
const CHALLENGE_MS = 60_000;
const MAX_CHALLENGES = 8;
const PUBLIC_KEY = /^[A-Za-z0-9_-]{43}$/u;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/u;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/u;

type Challenge = { value: string; expiresAt: number };

const isAccount = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;

/**
 * One installation's index, in an object of its own: the accounts that
 * remember it, and the challenges it was issued. A challenge stays in the
 * region that issued it.
 */
export class AgentDeviceIndex {
  private queue = Promise.resolve();

  constructor(private readonly storage: DurableStorageLike) {}

  handle(request: Request): Promise<Response> {
    const next = this.queue.then(() => this.handleSerial(request));
    this.queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private async handleSerial(request: Request) {
    const path = new URL(request.url).pathname.slice(
      DEVICE_INDEX_INTERNAL.length,
    );
    const now = Date.now();
    const accounts = (await this.storage.get<string[]>(ACCOUNTS_KEY)) ?? [];
    if (request.method === "GET" && path === "accounts")
      return Response.json({ accounts });
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const challenges = (
      (await this.storage.get<Challenge[]>(CHALLENGES_KEY)) ?? []
    ).filter(({ expiresAt }) => expiresAt > now);
    if (path === "challenge") {
      const value = base64Url(crypto.getRandomValues(new Uint8Array(32)));
      const expiresAt = now + CHALLENGE_MS;
      await this.storage.put(CHALLENGES_KEY, [
        ...challenges.slice(1 - MAX_CHALLENGES),
        { value, expiresAt },
      ]);
      return Response.json({ challenge: value, expiresAt });
    }
    const input = (await request.json().catch(() => null)) as {
      challenge?: unknown;
      account?: unknown;
    } | null;
    if (path === "redeem") {
      const found = challenges.find(({ value }) => value === input?.challenge);
      await this.storage.put(
        CHALLENGES_KEY,
        challenges.filter((challenge) => challenge !== found),
      );
      return new Response(null, { status: found ? 204 : 409 });
    }
    const account = input?.account;
    if (!isAccount(account)) return new Response(null, { status: 400 });
    if (path !== "remember" && path !== "forget")
      return new Response(null, { status: 404 });
    const kept = accounts.filter((candidate) => candidate !== account);
    await this.storage.put(
      ACCOUNTS_KEY,
      path === "remember"
        ? [...kept, account].slice(-MAX_DEVICE_ACCOUNTS)
        : kept,
    );
    return new Response(null, { status: 204 });
  }
}

function base64Url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

const headers = { "cache-control": "no-store" };

function refuse(
  error: string,
  message: string,
  status: number,
  extra: object = {},
) {
  return Response.json({ error, message, ...extra }, { status, headers });
}

function unavailable() {
  return refuse(
    "unavailable",
    "Canvas could not check this device right now. Try again.",
    503,
  );
}

/** `POST /api/agent/device-token[/challenge]`, its JSON body already read. */
export async function routeDeviceToken(
  request: Request,
  body: unknown,
  env: AgentSessionRouterEnv,
): Promise<Response> {
  const url = new URL(request.url);
  const input = (body && typeof body === "object" ? body : {}) as Record<
    string,
    unknown
  >;
  const { publicKey, challenge, signature, account, issue } = input;
  if (typeof publicKey !== "string" || !PUBLIC_KEY.test(publicKey))
    return refuse("invalid-request", "Send the device's public key.", 400);
  const deviceId = await sha256Text(publicKey);
  const indexName = regionalDeviceDirectory(deviceIndexName(deviceId), env);
  const index = (name: string, path: string, init?: RequestInit) =>
    deviceIndex(env.AGENT_SESSION, name).fetch(path, init);
  if (url.pathname === DEVICE_TOKEN_CHALLENGE_PATH) {
    const issued = await index(indexName, "challenge", {
      method: "POST",
    }).catch(() => null);
    return issued?.ok
      ? Response.json(await issued.json(), { headers })
      : unavailable();
  }
  if (
    typeof challenge !== "string" ||
    !CHALLENGE.test(challenge) ||
    typeof signature !== "string" ||
    !SIGNATURE.test(signature) ||
    (account !== undefined && !isAccount(account)) ||
    (issue !== undefined && typeof issue !== "boolean")
  )
    return refuse(
      "invalid-request",
      "Send the public key, the challenge and its signature.",
      400,
    );
  if (
    !(await verifyDeviceSignature(
      publicKey,
      signature,
      deviceTokenProofText(url.origin, challenge),
    ))
  )
    return refuse(
      "proof-invalid",
      "The signature does not match this device's key and challenge.",
      401,
    );
  const redeemed = await index(indexName, "redeem", {
    method: "POST",
    body: JSON.stringify({ challenge }),
  }).catch(() => null);
  if (redeemed?.status === 409)
    return refuse(
      "challenge-invalid",
      "The challenge expired or was already used. Ask for a new one.",
      401,
    );
  if (!redeemed?.ok) return unavailable();

  // The index names candidates; each account's directory decides.
  const trusted: { account: string; directory: string; name?: string }[] = [];
  try {
    const listed = await Promise.all(
      bothRegions(indexName).map(async (name) => {
        const response = await index(name, "accounts");
        if (!response.ok) throw Error("Device index unavailable");
        return ((await response.json()) as { accounts: string[] }).accounts;
      }),
    );
    const candidates = [...new Set(listed.flat())];
    for (const candidate of candidates.slice(-MAX_DEVICE_ACCOUNTS)) {
      const entry = await trustedDeviceEntry(
        regionalDeviceDirectory(
          await directoryName(url.origin, candidate),
          env,
        ),
        deviceId,
        env.AGENT_SESSION,
      );
      if (entry) trusted.push({ account: candidate, ...entry });
      else
        await forgetDeviceAccount(env.AGENT_SESSION, deviceId, candidate, env);
    }
  } catch {
    return unavailable();
  }
  const notRemembered = () =>
    refuse(
      "not-remembered",
      `No Canvas account on ${url.origin} remembers this device. Let the Agent open a Canvas task (open_canvas) while you are signed in; if Canvas asks, choose "Allow and remember this device". Then run this again.`,
      403,
    );
  if (!trusted.length) return notRemembered();

  const auth = env.AUTH?.getByName("auth");
  const answered = await auth
    ?.fetch("https://auth/internal/device-token", {
      method: "POST",
      body: JSON.stringify({
        deviceId,
        labels: Object.fromEntries(
          trusted.flatMap(({ account, name }) =>
            name ? [[account, name]] : [],
          ),
        ),
        accounts: trusted.map(({ account }) => account),
        ...(account === undefined ? {} : { account }),
        issue: issue !== false,
      }),
    })
    .catch(() => null);
  const result = (await answered?.json().catch(() => null)) as {
    token?: string;
    expiresAt?: string;
    account?: { id: string };
    accounts?: unknown[];
    error?: string;
  } | null;
  if (!answered || !result) return unavailable();
  if (answered.status === 409)
    return refuse(
      "account-required",
      `Several accounts on ${url.origin} remember this device. Run again with --account <display name or id>.`,
      409,
      { accounts: result.accounts },
    );
  if (answered.status === 404 && result.error === "account-not-found")
    return refuse(
      "account-not-found",
      "None of the accounts remembering this device has that display name or id.",
      404,
      { accounts: result.accounts },
    );
  if (answered.status === 404) return notRemembered();
  if (issue === false && answered.ok)
    return Response.json(
      { origin: url.origin, accounts: result.accounts },
      { headers },
    );
  if (answered.status !== 201 || !result.token || !result.account)
    return unavailable();
  // Settings shows the exchange as the device's last use, never the token.
  // Trust stopped since the check above ends the token just issued: that
  // stop's revocation may have run before the token existed.
  const used = trusted.find(({ account }) => account === result.account?.id);
  const touched = used
    ? await directory(env.AGENT_SESSION, used.directory)
        .fetch("grant", {
          method: "POST",
          body: JSON.stringify({ action: "touch", deviceId }),
        })
        .then((response) =>
          response.ok
            ? (response.json() as Promise<{ trusted?: boolean }>)
            : null,
        )
        .catch(() => null)
    : null;
  if (touched?.trusted !== true) {
    await revokeDeviceTokens(env.AUTH, deviceId, result.account.id);
    return touched ? notRemembered() : unavailable();
  }
  return Response.json(
    {
      token: result.token,
      expiresAt: result.expiresAt,
      account: result.account,
      origin: url.origin,
    },
    { headers },
  );
}
