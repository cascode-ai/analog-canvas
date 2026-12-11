// Agent session limits (#2830): pending launches per address, active
// sessions per account or address, counted per region, and uploads only from
// an approved or paired session.
import { generateKeyPairSync, sign } from "node:crypto";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BROWSER_LAUNCH_PATH,
  BROWSER_LAUNCH_PENDING_PROJECT,
  browserLaunchProofText,
} from "@icm/agent-adapter/browser-launch";
import { AgentSessionDO } from "./agent-session-do";
import { SESSION_LEASE_CHECK, addressNetwork } from "./agent-session-limits";
import {
  routeAgentSessionRequest,
  type AgentSessionNamespaceLike,
  type AgentSessionRouterEnv,
} from "./agent-session";
import { MemoryStorage } from "./agent-session.test-support";
import { AUTH_SESSION_COOKIE } from "./auth-do";

const ORIGIN = "https://editor.example";

/** What goes wrong in a relay: its counts throw, or its sessions go quiet. */
type Faults = { brokenCounts?: boolean; quietHolders?: boolean };

/** One region's relay: every Durable Object in memory, signed in by cookie. */
function relay(regional: Partial<AgentSessionRouterEnv> = {}) {
  const objects = new Map<string, AgentSessionDO>();
  const faults: Faults = {};
  const namespace: AgentSessionNamespaceLike = {
    getByName(name) {
      let object = objects.get(name);
      if (!object) {
        object = new AgentSessionDO(
          { storage: new MemoryStorage(), getWebSockets: () => [] },
          {
            ...regional,
            AGENT_ALLOWED_ORIGIN: ORIGIN,
            AGENT_SESSION: namespace,
          },
        );
        objects.set(name, object);
      }
      return {
        fetch: (input, init) => {
          const request = new Request(input, init);
          if (faults.brokenCounts && name.startsWith("agent-session-limit-"))
            return Promise.reject(new Error("lease object unavailable"));
          if (
            faults.quietHolders &&
            new URL(request.url).pathname === SESSION_LEASE_CHECK
          )
            return new Promise<Response>(() => {});
          return object!.fetch(request);
        },
      };
    },
  };
  const env: AgentSessionRouterEnv = {
    ...regional,
    AGENT_SESSION: namespace,
    AGENT_ALLOWED_ORIGIN: ORIGIN,
    AUTH: {
      getByName: () => ({
        fetch: async (_input: string | Request, init?: RequestInit) => {
          const cookie = new Headers(init?.headers).get("cookie") ?? "";
          const id = /^icm_session=(.+)$/u.exec(cookie)?.[1];
          return Response.json({ user: id ? { id } : null });
        },
      }),
    } as unknown as NonNullable<AgentSessionRouterEnv["AUTH"]>,
  };
  return { env, faults };
}

type Client = { address?: string; account?: string };

function clientHeaders({ address, account }: Client): Record<string, string> {
  return {
    ...(address ? { "cf-connecting-ip": address } : {}),
    ...(account ? { cookie: `${AUTH_SESSION_COOKIE}=${account}` } : {}),
  };
}

async function create(
  env: AgentSessionRouterEnv,
  launch: boolean,
  client: Client,
) {
  const response = await routeAgentSessionRequest(
    new Request(ORIGIN + "/api/agent/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", ...clientHeaders(client) },
      body: JSON.stringify(
        launch
          ? {
              browserLaunch: true,
              projectId: BROWSER_LAUNCH_PENDING_PROJECT,
              projectSessionId: crypto.randomUUID(),
              documentIds: [],
              scopes: ["circuit.snapshot"],
            }
          : {
              projectId: "project",
              projectSessionId: crypto.randomUUID(),
              documentIds: ["main"],
              scopes: ["circuit.snapshot"],
            },
      ),
    }),
    env,
  );
  const body = (await response!.json()) as {
    session?: {
      sessionId: string;
      claimCode: string;
      launchGrant?: string;
      editorSecret?: string;
    };
    error?: { code: string; message: string };
  };
  return { status: response!.status, ...body };
}

async function createMany(
  env: AgentSessionRouterEnv,
  launch: boolean,
  client: Client,
  count: number,
) {
  const sessions = [];
  for (let n = 0; n < count; n += 1) {
    const created = await create(env, launch, client);
    expect(created.status).toBe(200);
    sessions.push(created.session!);
  }
  return sessions;
}

const claim = (env: AgentSessionRouterEnv, claimCode: string) =>
  routeAgentSessionRequest(
    new Request(ORIGIN + "/api/agent/claims", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ claimCode }),
    }),
    env,
  ).then((response) => response!);

/** The launch page's own approval request, as its browser sends it. */
const approve = (
  env: AgentSessionRouterEnv,
  launch: { sessionId: string; launchGrant?: string },
  client: Client = {},
  form: string = new URLSearchParams({
    sessionId: launch.sessionId,
    grant: launch.launchGrant!,
  }).toString(),
) =>
  routeAgentSessionRequest(
    new Request(ORIGIN + BROWSER_LAUNCH_PATH, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "same-origin",
        "content-type": "application/x-www-form-urlencoded",
        ...clientHeaders(client),
      },
      body: form,
    }),
    env,
  ).then((response) => response!);

const end = (
  env: AgentSessionRouterEnv,
  session: { sessionId: string; editorSecret?: string },
) =>
  routeAgentSessionRequest(
    new Request(`${ORIGIN}/api/agent/sessions/${session.sessionId}`, {
      method: "DELETE",
      headers: { "x-editor-secret": session.editorSecret! },
    }),
    env,
  ).then((response) => response!);

const upload = (
  env: AgentSessionRouterEnv,
  sessionId: string,
  secret: string,
) =>
  routeAgentSessionRequest(
    new Request(`${ORIGIN}/api/agent/sessions/${sessionId}/artifacts/file-1`, {
      method: "PUT",
      headers: {
        "x-editor-secret": secret,
        "x-artifact-ref": encodeURIComponent(
          JSON.stringify({ id: "file-1", mediaType: "text/plain" }),
        ),
      },
      body: "data",
    }),
    env,
  ).then((response) => response!);

const HOME = { address: "203.0.113.7" };

afterEach(() => {
  vi.useRealTimers();
});

describe("Agent session limits (#2830)", () => {
  it("refuses an address's 11th unapproved launch, naming the limit and how to free it", async () => {
    const { env } = relay();
    await createMany(env, true, HOME, 10);
    const refused = await create(env, true, HOME);
    expect(refused.status).toBe(429);
    expect(refused.error?.code).toBe("AGENT_SESSION_LIMIT");
    expect(refused.error?.message).toMatch(
      /10 Canvas tasks waiting for approval[\s\S]*Approve one[\s\S]*close one/u,
    );
    // Another address has its own ten.
    expect((await create(env, true, { address: "198.51.100.2" })).status).toBe(
      200,
    );
  });

  it("counts an IPv6 client by its /64", async () => {
    const { env } = relay();
    for (let n = 1; n <= 10; n += 1)
      expect(
        (await create(env, true, { address: `2001:db8:1:2::${n}` })).status,
      ).toBe(200);
    expect(
      (await create(env, true, { address: "2001:db8:1:2:ffff:ffff:ffff:ffff" }))
        .status,
    ).toBe(429);
    expect(
      (await create(env, true, { address: "2001:db8:1:3::1" })).status,
    ).toBe(200);
    expect(addressNetwork("2001:DB8:0001:0002:0:0:0:9")).toBe(
      "2001:db8:1:2::/64",
    );
    expect(addressNetwork("::1")).toBe("0:0:0:0::/64");
    expect(addressNetwork("64:ff9b::198.51.100.1")).toBe("64:ff9b:0:0::/64");
    expect(addressNetwork("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(addressNetwork("203.0.113.7")).toBe("203.0.113.7");
  });

  it("frees a launch's slot once it is approved", async () => {
    const { env } = relay();
    const [first] = await createMany(env, true, HOME, 10);
    expect((await claim(env, first!.claimCode)).status).toBe(200);
    expect((await approve(env, first!, HOME)).status).toBe(200);
    expect((await create(env, true, HOME)).status).toBe(200);
  });

  it("frees a launch's slot once it lapses (30 minutes at most)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { env } = relay();
    await createMany(env, true, HOME, 10);
    expect((await create(env, true, HOME)).status).toBe(429);
    vi.setSystemTime(Date.now() + 30 * 60_000 + 1);
    expect((await create(env, true, HOME)).status).toBe(200);
  });

  it("frees a launch's slot once its page stops renewing it (3 minutes)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { env } = relay();
    await createMany(env, true, HOME, 10);
    expect((await create(env, true, HOME)).status).toBe(429);
    vi.setSystemTime(Date.now() + 3 * 60_000 + 1);
    expect((await create(env, true, HOME)).status).toBe(200);
  });

  it("holds an address without a signed-in account to 32 active sessions, freed as one ends", async () => {
    const { env, faults } = relay();
    const sessions = await createMany(env, false, HOME, 32);
    const refused = await create(env, false, HOME);
    expect(refused.status).toBe(429);
    expect(refused.error?.code).toBe("AGENT_SESSION_LIMIT");
    expect(refused.error?.message).toMatch(
      /32 Agent sessions open without a signed-in account[\s\S]*Sign in[\s\S]*Disconnect/u,
    );
    expect((await end(env, sessions[0]!)).status).toBe(204);
    // Ending frees the slot itself; nothing waits on the other holders.
    faults.quietHolders = true;
    expect((await create(env, false, HOME)).status).toBe(200);
  });

  it("holds a signed-in account to 64 active sessions whatever its address", async () => {
    const { env } = relay();
    // One address: the address limit is not a signed-in account's.
    await createMany(env, false, { ...HOME, account: "acct-1" }, 40);
    await createMany(
      env,
      false,
      { address: "198.51.100.9", account: "acct-1" },
      24,
    );
    const refused = await create(env, false, {
      address: "192.0.2.1",
      account: "acct-1",
    });
    expect(refused.status).toBe(429);
    expect(refused.error?.message).toMatch(
      /This account already has 64 Agent sessions[\s\S]*Disconnect/u,
    );
    expect(
      (await create(env, false, { ...HOME, account: "acct-2" })).status,
    ).toBe(200);
  });

  it("counts an approved launch as its approver's session and refuses it past the account's limit", async () => {
    const { env } = relay();
    const signedIn = { ...HOME, account: "acct-1" };
    await createMany(env, false, signedIn, 64);
    const [launch] = await createMany(env, true, HOME, 1);
    expect((await claim(env, launch!.claimCode)).status).toBe(200);
    const refused = await approve(env, launch!, signedIn);
    expect(refused.status).toBe(429);
    expect(
      ((await refused.json()) as { error: { code: string } }).error.code,
    ).toBe("AGENT_SESSION_LIMIT");
    // Signed out, the same launch counts against its address instead.
    expect((await approve(env, launch!, HOME)).status).toBe(200);
  });

  it("frees an expired session's slot without anything ending it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { env } = relay();
    await createMany(env, false, HOME, 32);
    expect((await create(env, false, HOME)).status).toBe(429);
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    expect((await create(env, false, HOME)).status).toBe(200);
  });

  it("finds a regional relay's holders by their region-coded session ids", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { env } = relay({ RESOURCE_REGION: "cn" });
    const [first] = await createMany(env, true, HOME, 10);
    expect(first!.sessionId).toMatch(/caca0001-/u);
    // Every holder answers that it still holds its slot...
    expect((await create(env, true, HOME)).status).toBe(429);
    // ...until its launch lapses.
    vi.setSystemTime(Date.now() + 3 * 60_000 + 1);
    expect((await create(env, true, HOME)).status).toBe(200);
  });

  it("never refuses a session because its count cannot answer", async () => {
    const { env, faults } = relay();
    faults.brokenCounts = true;
    await createMany(env, true, HOME, 11);
    await createMany(env, false, HOME, 33);
  });

  it("keeps a quiet holder's slot rather than stall the next session", async () => {
    const { env, faults } = relay();
    await createMany(env, true, HOME, 10);
    faults.quietHolders = true;
    expect((await create(env, true, HOME)).status).toBe(429);
  }, 15_000);

  it("lets the deploy smoke check create and delete a session as often as it runs", async () => {
    const { env } = relay();
    for (let run = 0; run < 40; run += 1) {
      const created = await create(env, false, HOME);
      expect(created.status).toBe(200);
      expect((await end(env, created.session!)).status).toBe(204);
    }
  });

  it("takes uploads only from an approved or paired session", async () => {
    const { env } = relay();
    const [editor] = await createMany(env, false, HOME, 1);
    const unpaired = await upload(
      env,
      editor!.sessionId,
      editor!.editorSecret!,
    );
    expect(unpaired.status).toBe(403);
    expect(await unpaired.json()).toMatchObject({
      error: expect.stringMatching(/approved or paired/u),
    });
    expect((await claim(env, editor!.claimCode)).status).toBe(200);
    // Paired, it passes the session's check and stops at the missing bucket.
    const paired = await upload(env, editor!.sessionId, editor!.editorSecret!);
    expect(paired.status).toBe(503);
    // A launch's grant never uploads, before or after its Claim.
    const [launch] = await createMany(env, true, HOME, 1);
    expect((await claim(env, launch!.claimCode)).status).toBe(200);
    expect(
      (await upload(env, launch!.sessionId, launch!.launchGrant!)).status,
    ).toBe(401);
  });

  it("shows the refusal on the launch page when a trusted device approves by itself", async () => {
    const { env } = relay();
    const signedIn = { ...HOME, account: "acct-1" };
    const key = generateKeyPairSync("ed25519");
    const device = (launch: { sessionId: string; launchGrant?: string }) => ({
      sessionId: launch.sessionId,
      grant: launch.launchGrant!,
      deviceKey: key.publicKey.export({ format: "jwk" }).x!,
      deviceProof: sign(
        null,
        Buffer.from(
          browserLaunchProofText(ORIGIN, launch.sessionId, launch.launchGrant!),
        ),
        key.privateKey,
      ).toString("base64url"),
      deviceName: "Work laptop",
    });
    // The account trusts this device on one launch, then fills its sessions.
    const [first] = await createMany(env, true, HOME, 1);
    expect((await claim(env, first!.claimCode)).status).toBe(200);
    const trusted = await approve(
      env,
      first!,
      signedIn,
      new URLSearchParams({ ...device(first!), approval: "trust" }).toString(),
    );
    expect(trusted.status).toBe(200);
    await createMany(env, false, signedIn, 63);
    const [launch] = await createMany(env, true, HOME, 1);
    expect((await claim(env, launch!.claimCode)).status).toBe(200);
    const page = await routeAgentSessionRequest(
      new Request(ORIGIN + BROWSER_LAUNCH_PATH, {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1:4100",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(device(launch!)),
      }),
      env,
    );
    expect(page!.status).toBe(200);
    const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
      JSDOM: new (
        html: string,
        options: object,
      ) => { window: Window & typeof globalThis };
    };
    // The page approves by itself through the relay, signed in as the account.
    const { window } = new JSDOM(await page!.text(), {
      url: ORIGIN + BROWSER_LAUNCH_PATH,
      runScripts: "dangerously",
      pretendToBeVisual: true,
      beforeParse(target: Window) {
        target.fetch = async (path, init) =>
          path === BROWSER_LAUNCH_PATH
            ? approve(env, launch!, signedIn, String(init?.body))
            : path === "/api/auth/me"
              ? Response.json({ user: { id: "acct-1" } })
              : path === "/api/auth/providers"
                ? Response.json({ github: true, google: true, email: true })
                : Response.json({ ok: true });
      },
    });
    await vi.waitFor(() =>
      expect(window.document.getElementById("status")!.textContent).toMatch(
        /^This account already has 64 Agent sessions open here\./u,
      ),
    );
    window.close();
  });
});
