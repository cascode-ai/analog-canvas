import { route, environment } from "./gallery.test-support";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import {
  AI_SEATS,
  ApiTokenExpired,
  AUTH_DISPLAY_NAME_MAX,
  AUTH_SESSION_TTL_SECONDS,
  AUTH_EMAIL_DAILY_LIMIT,
  AUTH_EMAIL_IP_DAILY_LIMIT,
  AUTH_LOGIN_CODE_ATTEMPTS,
  AuthDO,
  OWNER_ACCOUNT_IDS,
  ownerTokenUserOf,
  sessionUserOf,
  type AuthEnv,
  type SessionUser,
} from "./auth";
import { GALLERY_SOURCES } from "./gallery-sources";
import { REGIONAL_LEASE_MS } from "./regional-auth-contract";
import { sha256Text } from "./sha256-text";

const ORIGIN = "https://canvas.test";
const REGIONAL_ORIGIN = "https://cn.canvas.test";
const REGIONAL_SECRET = "acceptance-only-regional-client-secret";

function sqliteState() {
  const db = new DatabaseSync(":memory:");
  let transactionIndex = 0;
  return {
    storage: {
      sql: {
        exec<T>(query: string, ...bindings: unknown[]) {
          const statement = db.prepare(query);
          if (
            /^\s*(select|with|pragma)/iu.test(query) ||
            /\bRETURNING\b/iu.test(query)
          ) {
            const rows = statement.all(
              ...(bindings as (string | number | null)[]),
            ) as T[];
            return {
              toArray: () => rows,
              one: () => {
                if (rows.length !== 1) throw new Error("expected one row");
                return rows[0]!;
              },
            };
          }
          statement.run(...(bindings as (string | number | null)[]));
          return {
            toArray: () => [] as T[],
            one: () => {
              throw new Error("no rows");
            },
          };
        },
      },
      transactionSync<T>(callback: () => T): T {
        const name = `test_tx_${++transactionIndex}`;
        db.exec(`SAVEPOINT ${name}`);
        try {
          const result = callback();
          db.exec(`RELEASE ${name}`);
          return result;
        } catch (error) {
          db.exec(`ROLLBACK TO ${name}`);
          db.exec(`RELEASE ${name}`);
          throw error;
        }
      },
    },
  };
}

type FakeRoute = (url: string, init?: RequestInit) => Response | null;

function harness(
  env: Partial<AuthEnv> = {},
  routes: FakeRoute[] = [],
  state = sqliteState(),
) {
  const durable = new AuthDO(state, {
    AUTH: undefined as never,
    ...env,
  });
  const outbound: { url: string; init?: RequestInit }[] = [];
  durable.fetchLike = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    outbound.push({ url, ...(init === undefined ? {} : { init }) });
    for (const route of routes) {
      const response = route(url, init);
      if (response) return response;
    }
    throw new Error(`unmocked outbound fetch: ${url}`);
  }) as typeof fetch;
  const call = (
    path: string,
    init: RequestInit & { cookie?: string } = {},
  ): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set("Cookie", init.cookie);
    if (init.method === "POST") headers.set("Origin", ORIGIN);
    return durable.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }));
  };
  return { durable, call, outbound };
}

function cookieValue(response: Response, name: string): string | null {
  for (const header of response.headers.getSetCookie()) {
    const match = header.match(new RegExp(`^${name}=([^;]*)`, "u"));
    if (match) return match[1] ?? null;
  }
  return null;
}

function resendCapture(sent: { to: string; text: string }[]): FakeRoute {
  return (url, init) => {
    if (!url.startsWith("https://api.resend.com/")) return null;
    const body = JSON.parse(String(init?.body)) as {
      to: string[];
      text: string;
    };
    sent.push({ to: body.to[0] ?? "", text: body.text });
    return Response.json({ id: "email-1" });
  };
}

/** The six-digit code an emailed sign-in message carries. */
function sentCode(message: { text: string }): string {
  const code = /\b(\d{6})\b/u.exec(message.text)?.[1];
  if (!code) throw new Error("no sign-in code sent");
  return code;
}

async function emailSignIn(
  auth: ReturnType<typeof harness>,
  email: string,
): Promise<string> {
  const sent: { to: string; text: string }[] = [];
  auth.durable.fetchLike = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const response = resendCapture(sent)(String(input), init);
    if (!response) throw new Error(`unmocked: ${String(input)}`);
    return response;
  }) as typeof fetch;
  const start = await auth.call("/api/auth/email/start", {
    method: "POST",
    body: JSON.stringify({ email }),
  });
  expect(start.status).toBe(202);
  expect(sent[0]?.to).toBe(email);
  const verified = await auth.call("/api/auth/email/verify", {
    method: "POST",
    body: JSON.stringify({ email, code: sentCode(sent[0]!) }),
  });
  expect(verified.status).toBe(200);
  const session = cookieValue(verified, "icm_session");
  if (!session) throw new Error("no session cookie set");
  return `icm_session=${session}`;
}

async function me(
  auth: ReturnType<typeof harness>,
  cookie?: string,
): Promise<SessionUser | null> {
  const response = await auth.call(
    "/api/auth/me",
    cookie === undefined ? {} : { cookie },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { user: SessionUser | null }).user;
}

function withOwnerApproval(
  state: ReturnType<typeof sqliteState>,
  change: { actor: string; subject: string; action: string; reference: string },
  env: Partial<AuthEnv> = {},
  expiresAt = Date.now() + 60000,
) {
  return harness(
    { ...env, SITE_OWNER_APPROVAL: JSON.stringify({ ...change, expiresAt }) },
    [],
    state,
  );
}

it("requires a separate reviewed recovery and retains the grant after secret removal", async () => {
  const state = sqliteState();
  const env = { RESEND_API_KEY: "test", ADMIN_EMAILS: "operator@example.test" };
  const auth = harness(env, [], state);
  const operator = await emailSignIn(auth, "operator@example.test");
  const member = await emailSignIn(auth, "member@example.test");
  const change = {
    actor: (await me(auth, operator))!.id,
    subject: (await me(auth, member))!.id,
    action: "recover",
    reference: crypto.randomUUID(),
  };
  const apply = (instance: typeof auth, cookie: string) =>
    instance.call("/api/auth/site-owner", {
      method: "POST",
      cookie,
      body: JSON.stringify(change),
    });
  expect((await apply(auth, operator)).status).toBe(403);
  const approved = withOwnerApproval(state, change, env);
  expect((await apply(approved, member)).status).toBe(403);
  expect((await apply(approved, operator)).status).toBe(200);
  expect(await me(harness(env, [], state), member)).toMatchObject({
    isOwner: true,
    isAdmin: false,
  });
  expect((await me(approved, operator))?.isOwner).toBeUndefined();
});

function ownerDecisions(
  auth: ReturnType<typeof harness>,
  state: ReturnType<typeof sqliteState>,
) {
  return async function decide(
    cookie: string,
    target: string,
    action: string,
    reference = crypto.randomUUID(),
    expiresAt = Date.now() + 60000,
  ) {
    const change = {
      actor: (await me(auth, cookie))!.id,
      subject: target,
      action,
      reference,
    };
    const h = withOwnerApproval(state, change, {}, expiresAt);
    return h.call("/api/auth/site-owner", {
      method: "POST",
      cookie,
      body: JSON.stringify(change),
    });
  };
}

it("audits grants, rollback, and rejection without allowing removal of the acting Owner", async () => {
  const state = sqliteState();
  const env = { RESEND_API_KEY: "test" };
  const auth = harness(env, [], state);
  const operator = await emailSignIn(auth, "operator@example.test");
  const owner = await emailSignIn(auth, "owner@example.test");
  const member = await emailSignIn(auth, "member@example.test");
  const actor = (await me(auth, owner))!.id;
  const subject = (await me(auth, member))!.id;
  const decide = ownerDecisions(auth, state);
  expect((await decide(operator, actor, "recover")).status).toBe(200);
  expect((await decide(owner, actor, "revoke")).status).toBe(409);
  expect((await decide(owner, AI_SEATS[0]!.userId, "grant")).status).toBe(409);
  expect((await decide(owner, crypto.randomUUID(), "grant")).status).toBe(409);
  expect(
    (await decide(owner, subject, "grant", crypto.randomUUID(), 1)).status,
  ).toBe(403);
  expect((await decide(operator, subject, "grant")).status).toBe(409);
  const reference = crypto.randomUUID();
  expect((await decide(owner, subject, "grant", reference)).status).toBe(200);
  const audit = (cookie: string) =>
    auth.call("/api/auth/site-owner/receipt", {
      method: "POST",
      cookie,
      body: JSON.stringify({ reference }),
    });
  expect((await audit(operator)).status).toBe(403);
  expect(await (await audit(owner)).json()).toEqual({
    actor,
    subject,
    action: "grant",
    reference,
    decidedAt: expect.any(String),
    outcome: "applied",
  });
  expect(
    (
      await auth.call("/api/auth/account/delete", {
        method: "POST",
        cookie: member,
        body: JSON.stringify({ confirm: "delete-account" }),
      })
    ).status,
  ).toBe(409);
  expect((await decide(owner, subject, "revoke")).status).toBe(200);
  expect((await decide(owner, subject, "grant", reference)).status).toBe(409);
  expect((await me(auth, member))?.isOwner).toBeUndefined();
  expect((await decide(owner, subject, "grant")).status).toBe(200);
  expect((await me(auth, member))?.isOwner).toBe(true);
  expect((await me(auth, owner))?.isOwner).toBe(true);
});

describe("runtime binding", () => {
  it("never exposes the raw global fetch as the default seam", () => {
    // `this.fetchLike(...)` on the raw global rebinds `this` to the DO,
    // which the Workers runtime rejects with "Illegal invocation" (Node
    // tolerates it, so only this identity check can catch a regression).
    const durable = new AuthDO(sqliteState(), {} as AuthEnv);
    expect(durable.fetchLike).not.toBe(fetch);
    expect(durable.fetchLike).not.toBe(globalThis.fetch);
  });
});

describe("account data migrations", () => {
  it("renames the legacy tokenzhang account once without touching other users", () => {
    const state = sqliteState();
    new AuthDO(state, {} as AuthEnv);
    state.storage.sql.exec(
      `INSERT INTO users
       (id, provider, provider_id, email, display_name, role, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)`,
      "legacy-user",
      "github",
      "1",
      null,
      "Token Zhang",
      "user",
      "2026-08-01T00:00:00.000Z",
      "other-user",
      "github",
      "2",
      null,
      "Zhishuai Zhang",
      "user",
      "2026-08-01T00:00:00.000Z",
    );
    state.storage.sql.exec("DELETE FROM data_migrations");

    new AuthDO(state, {} as AuthEnv);
    expect(
      state.storage.sql
        .exec<{ id: string; display_name: string }>(
          "SELECT id, display_name FROM users WHERE provider <> 'ai' ORDER BY id",
        )
        .toArray(),
    ).toEqual([
      { id: "legacy-user", display_name: "Zhishuai Zhang" },
      { id: "other-user", display_name: "Zhishuai Zhang" },
    ]);

    state.storage.sql.exec(
      "UPDATE users SET display_name = 'Token Zhang' WHERE id = 'legacy-user'",
    );
    new AuthDO(state, {} as AuthEnv);
    expect(
      state.storage.sql
        .exec<{ display_name: string }>(
          "SELECT display_name FROM users WHERE id = 'legacy-user'",
        )
        .one().display_name,
    ).toBe("Token Zhang");
  });

  it("renames the Magic Li account once without touching another matching handle", () => {
    const state = sqliteState();
    new AuthDO(state, {} as AuthEnv);
    state.storage.sql.exec(
      `INSERT INTO users
       (id, provider, provider_id, email, display_name, role, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)`,
      "2cf8ed78-a15d-4a24-8020-74dca560a897",
      "github",
      "3187863239",
      null,
      "3187863239-netizen",
      "user",
      "2026-09-19T00:00:00.000Z",
      "other-user",
      "github",
      "same-handle",
      null,
      "3187863239-netizen",
      "user",
      "2026-09-19T00:00:00.000Z",
    );
    state.storage.sql.exec(
      "DELETE FROM data_migrations WHERE id LIKE '%magic-li%'",
    );

    new AuthDO(state, {} as AuthEnv);
    expect(
      state.storage.sql
        .exec<{ id: string; display_name: string }>(
          "SELECT id, display_name FROM users WHERE provider <> 'ai' ORDER BY id",
        )
        .toArray(),
    ).toEqual([
      {
        id: "2cf8ed78-a15d-4a24-8020-74dca560a897",
        display_name: "Magic Li",
      },
      { id: "other-user", display_name: "3187863239-netizen" },
    ]);

    state.storage.sql.exec(
      `UPDATE users SET display_name = 'Personal Choice'
       WHERE id = '2cf8ed78-a15d-4a24-8020-74dca560a897'`,
    );
    new AuthDO(state, {} as AuthEnv);
    expect(
      state.storage.sql
        .exec<{ display_name: string }>(
          `SELECT display_name FROM users
           WHERE id = '2cf8ed78-a15d-4a24-8020-74dca560a897'`,
        )
        .one().display_name,
    ).toBe("Personal Choice");
  });
});

describe("providers visibility (dark ship)", () => {
  it("reports exactly the providers whose secrets exist", async () => {
    const dark = harness();
    expect(await (await dark.call("/api/auth/providers")).json()).toEqual({
      github: false,
      google: false,
      email: false,
    });
    const lit = harness({
      GH_OAUTH_CLIENT_ID: "gid",
      GH_OAUTH_CLIENT_SECRET: "gsecret",
      RESEND_API_KEY: "rk",
    });
    expect(await (await lit.call("/api/auth/providers")).json()).toEqual({
      github: true,
      google: false,
      email: true,
    });
    const darkStart = await dark.call("/api/auth/github/start");
    expect(darkStart.status).toBe(404);
    const darkEmail = await dark.call("/api/auth/email/start", {
      method: "POST",
      body: JSON.stringify({ email: "a@b.co" }),
    });
    expect(darkEmail.status).toBe(404);
  });
});

describe("emailed sign-in code", () => {
  it("signs in end-to-end, renames, and signs out", async () => {
    const auth = harness({
      RESEND_API_KEY: "rk",
      ADMIN_EMAILS: "Boss@Example.com, other@example.com",
    });
    const cookie = await emailSignIn(auth, "boss@example.com");

    const user = await me(auth, cookie);
    expect(user).toMatchObject({
      provider: "email",
      email: "boss@example.com",
      displayName: "boss",
      isAdmin: true,
    });

    const renamed = await auth.call("/api/auth/profile", {
      method: "POST",
      cookie,
      body: JSON.stringify({ displayName: "  Token Zhang  " }),
    });
    expect(renamed.status).toBe(200);
    expect((await me(auth, cookie))?.displayName).toBe("Token Zhang");

    // Signing in again keeps the account and the chosen name.
    const secondCookie = await emailSignIn(auth, "boss@example.com");
    const again = await me(auth, secondCookie);
    expect(again?.id).toBe(user?.id);
    expect(again?.displayName).toBe("Token Zhang");

    const logout = await auth.call("/api/auth/logout", {
      method: "POST",
      cookie,
    });
    expect(logout.status).toBe(200);
    expect(await me(auth, cookie)).toBeNull();
    expect(await me(auth)).toBeNull();
  });

  it("syncs a renamed profile to Gallery by stable owner id", async () => {
    const syncs: Array<{ ownerUserId: string; displayName: string }> = [];
    const auth = harness({
      RESEND_API_KEY: "rk",
      GALLERY: {
        getByName: () => ({
          fetch: async (input, init) => {
            expect(String(input)).toBe("https://gallery/rename-owner");
            syncs.push(JSON.parse(String(init?.body)));
            return Response.json({ ok: true });
          },
        }),
      },
    });
    const cookie = await emailSignIn(auth, "maker@example.com");
    const before = await me(auth, cookie);

    const renamed = await auth.call("/api/auth/profile", {
      method: "POST",
      cookie,
      body: JSON.stringify({ displayName: "  Current Public Name  " }),
    });

    expect(renamed.status).toBe(200);
    expect(syncs).toEqual([
      {
        ownerUserId: before!.id,
        displayName: "Current Public Name",
      },
    ]);
    expect((await me(auth, cookie))?.displayName).toBe("Current Public Name");
  });

  it("keeps the profile unchanged when Gallery cannot synchronize the byline", async () => {
    const auth = harness({
      RESEND_API_KEY: "rk",
      GALLERY: {
        getByName: () => ({
          fetch: async () =>
            Response.json({ error: "unavailable" }, { status: 503 }),
        }),
      },
    });
    const cookie = await emailSignIn(auth, "maker@example.com");

    const renamed = await auth.call("/api/auth/profile", {
      method: "POST",
      cookie,
      body: JSON.stringify({ displayName: "Unsynchronized Name" }),
    });

    expect(renamed.status).toBe(503);
    expect(await renamed.json()).toEqual({
      error: "gallery-byline-sync-failed",
    });
    expect((await me(auth, cookie))?.displayName).toBe("maker");
  });

  it("deletes the signed-in account with its Gallery and component data", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const namespace = (reply: Record<string, number>) => ({
      getByName: () => ({
        fetch: async (input: Request | string, init?: RequestInit) => {
          calls.push({
            url: String(input),
            body: JSON.parse(String(init?.body)),
          });
          return Response.json(reply);
        },
      }),
    });
    const trustRequests: string[] = [];
    const auth = harness({
      RESEND_API_KEY: "rk",
      GALLERY: namespace({ entries: 2, likes: 3, projects: 1 }),
      COMPONENT_LIBRARY: namespace({ deleted: 1 }),
      AGENT_SESSION: {
        getByName: (name) => ({
          fetch: async (input, init) => {
            trustRequests.push(`${init?.method} ${name} ${String(input)}`);
            return Response.json({ devices: [] });
          },
        }),
      },
    });
    const cookie = await emailSignIn(auth, "leaving@example.com");
    const otherCookie = await emailSignIn(auth, "staying@example.com");
    const leaving = await me(auth, cookie);

    expect(
      (await auth.call("/api/auth/account/delete", { method: "POST" })).status,
    ).toBe(401);
    // Deleting needs the dialog's explicit confirmation.
    const unconfirmed = await auth.call("/api/auth/account/delete", {
      method: "POST",
      cookie,
      body: JSON.stringify({}),
    });
    expect(unconfirmed.status).toBe(400);
    expect(calls).toEqual([]);

    const deleted = await auth.call("/api/auth/account/delete", {
      method: "POST",
      cookie,
      body: JSON.stringify({ confirm: "delete-account" }),
    });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({
      deleted: { circuits: 2, likes: 3, projects: 1, components: 1 },
    });
    expect(deleted.headers.get("set-cookie")).toMatch(
      /^icm_session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0/u,
    );
    expect(calls).toEqual([
      {
        url: "https://gallery/delete-account",
        body: { userId: leaving!.id },
      },
      {
        url: "https://components/delete-author",
        body: { userId: leaving!.id },
      },
      // Then the community store, each dataset's and the components' forget it.
      ...Array.from({ length: GALLERY_SOURCES.length + 2 }, () => ({
        url: "https://resources/retire-account",
        body: { userId: leaving!.id },
      })),
    ]);
    // The devices it trusted for Agent tasks on this site are forgotten too.
    expect(trustRequests).toEqual([
      `DELETE agent-device-trust-${await sha256Text(JSON.stringify([ORIGIN, leaving!.id]))} https://agent-session.internal/device-trust/all`,
    ]);
    expect(await me(auth, cookie)).toBeNull();
    expect((await me(auth, otherCookie))?.email).toBe("staying@example.com");
    // Signing in again starts a new, empty account.
    const returning = await me(
      auth,
      await emailSignIn(auth, "leaving@example.com"),
    );
    expect(returning?.id).not.toBe(leaving!.id);
  });

  it("keeps the account when the Gallery cannot delete its data", async () => {
    const auth = harness({
      RESEND_API_KEY: "rk",
      GALLERY: {
        getByName: () => ({
          fetch: async () =>
            Response.json({ error: "unavailable" }, { status: 503 }),
        }),
      },
    });
    const cookie = await emailSignIn(auth, "leaving@example.com");
    const failed = await auth.call("/api/auth/account/delete", {
      method: "POST",
      cookie,
      body: JSON.stringify({ confirm: "delete-account" }),
    });
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ error: "gallery-delete-failed" });
    // Still signed in, so trying again works once the Gallery is back.
    expect((await me(auth, cookie))?.email).toBe("leaving@example.com");
  });

  it("keeps the account when its trusted Agent devices cannot be forgotten", async () => {
    const auth = harness({
      RESEND_API_KEY: "rk",
      AGENT_SESSION: {
        getByName: () => ({
          fetch: async () => new Response(null, { status: 503 }),
        }),
      },
    });
    const cookie = await emailSignIn(auth, "leaving@example.com");
    const failed = await auth.call("/api/auth/account/delete", {
      method: "POST",
      cookie,
      body: JSON.stringify({ confirm: "delete-account" }),
    });
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ error: "devices-delete-failed" });
    expect((await me(auth, cookie))?.email).toBe("leaving@example.com");
  });

  it("unions the primary and additive administrator email secrets", async () => {
    const auth = harness({
      RESEND_API_KEY: "rk",
      ADMIN_EMAILS: "owner@example.com",
      ADMIN_EMAILS_EXTRA: " Added.Admin@Example.com ",
    });

    const ownerCookie = await emailSignIn(auth, "owner@example.com");
    const addedCookie = await emailSignIn(auth, "added.admin@example.com");
    const ordinaryCookie = await emailSignIn(auth, "user@example.com");

    expect((await me(auth, ownerCookie))?.isAdmin).toBe(true);
    expect((await me(auth, addedCookie))?.isAdmin).toBe(true);
    expect((await me(auth, ordinaryCookie))?.isAdmin).toBe(false);
  });

  it("codes are single-use, expire, bound guessing, and are rate-limited", async () => {
    const auth = harness({ RESEND_API_KEY: "rk" });
    const sent: { to: string; text: string }[] = [];
    auth.durable.fetchLike = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => resendCapture(sent)(String(input), init)!) as typeof fetch;
    const ask = (email = "user@example.com") =>
      auth.call("/api/auth/email/start", {
        method: "POST",
        body: JSON.stringify({ email }),
      });
    const verify = (code: string, email = "user@example.com") =>
      auth.call("/api/auth/email/verify", {
        method: "POST",
        body: JSON.stringify({ email, code }),
      });
    const codeIn = (index: number) => sentCode(sent[index]!);

    expect((await ask()).status).toBe(202);
    // The email carries a code, never a link.
    expect(sent[0]!.text).not.toMatch(/https?:\/\//u);
    const first = await verify(codeIn(0));
    expect(first.status).toBe(200);
    expect(cookieValue(first, "icm_session")).toBeTruthy();
    const reused = await verify(codeIn(0));
    expect(reused.status).toBe(400);
    expect(await reused.json()).toEqual({ error: "expired-code" });

    // Asking again replaces the code before; a code typed with a space still
    // works, once.
    await ask();
    await ask();
    expect((await verify(codeIn(1))).status).toBe(400);
    const spaced = `${codeIn(2).slice(0, 3)} ${codeIn(2).slice(3)}`;
    expect((await verify(spaced)).status).toBe(200);

    // A code that has expired by the time it is typed fails.
    await ask();
    auth.durable.now = () => new Date(Date.now() + 11 * 60 * 1000);
    const expired = await verify(codeIn(3));
    expect(await expired.json()).toEqual({ error: "expired-code" });
    auth.durable.now = () => new Date();

    // Wrong guesses count down, and the fifth ends the code, right or not.
    await ask();
    const right = codeIn(4);
    const wrong = right === "000000" ? "000001" : "000000";
    for (let left = AUTH_LOGIN_CODE_ATTEMPTS - 1; left > 0; left -= 1) {
      const guess = await verify(wrong);
      expect(await guess.json()).toEqual({
        error: "invalid-code",
        attemptsLeft: left,
      });
    }
    expect((await verify(wrong)).status).toBe(429);
    expect(await (await verify(right)).json()).toEqual({
      error: "expired-code",
    });
    // A code for one address never signs in another.
    expect((await verify(right, "other@example.com")).status).toBe(400);
    expect((await verify("12345")).status).toBe(400);

    const invalid = await auth.call("/api/auth/email/start", {
      method: "POST",
      body: JSON.stringify({ email: "not-an-email" }),
    });
    expect(invalid.status).toBe(400);

    for (let index = sent.length; index < AUTH_EMAIL_DAILY_LIMIT; index += 1) {
      const ok = await auth.call("/api/auth/email/start", {
        method: "POST",
        body: JSON.stringify({ email: "user@example.com" }),
      });
      expect(ok.status).toBe(202);
    }
    const overflow = await auth.call("/api/auth/email/start", {
      method: "POST",
      body: JSON.stringify({ email: "user@example.com" }),
    });
    expect(overflow.status).toBe(429);
    const other = await auth.call("/api/auth/email/start", {
      method: "POST",
      body: JSON.stringify({ email: "someone-else@example.com" }),
    });
    expect(other.status).toBe(202);
  });

  it("rate-limits email sign-in starts per client IP across distinct addresses", async () => {
    const sent: { to: string; text: string }[] = [];
    const auth = harness({ RESEND_API_KEY: "rk" }, [resendCapture(sent)]);
    const ip = "203.0.113.42";
    for (let index = 0; index < AUTH_EMAIL_IP_DAILY_LIMIT; index += 1) {
      const ok = await auth.call("/api/auth/email/start", {
        method: "POST",
        headers: { "cf-connecting-ip": ip },
        body: JSON.stringify({ email: `victim-${index}@example.com` }),
      });
      expect(ok.status).toBe(202);
    }
    const blocked = await auth.call("/api/auth/email/start", {
      method: "POST",
      headers: { "cf-connecting-ip": ip },
      body: JSON.stringify({ email: "another-victim@example.com" }),
    });
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ error: "rate-limited" });

    // Another client IP is unaffected.
    const otherIp = await auth.call("/api/auth/email/start", {
      method: "POST",
      headers: { "cf-connecting-ip": "198.51.100.7" },
      body: JSON.stringify({ email: "another-victim@example.com" }),
    });
    expect(otherIp.status).toBe(202);

    // An IPv6 subscriber's whole /64 is one client.
    const ipv6 = [];
    for (let index = 0; index <= AUTH_EMAIL_IP_DAILY_LIMIT; index += 1)
      ipv6.push(
        (
          await auth.call("/api/auth/email/start", {
            method: "POST",
            headers: { "cf-connecting-ip": `2001:db8:1:2::${index + 1}` },
            body: JSON.stringify({ email: `v6-${index}@example.com` }),
          })
        ).status,
      );
    expect(ipv6).toEqual([
      ...Array<number>(AUTH_EMAIL_IP_DAILY_LIMIT).fill(202),
      429,
    ]);
  });

  it("rejects a rename that is empty, oversized, or anonymous", async () => {
    const auth = harness({ RESEND_API_KEY: "rk" });
    const cookie = await emailSignIn(auth, "user@example.com");
    const anonymous = await auth.call("/api/auth/profile", {
      method: "POST",
      body: JSON.stringify({ displayName: "X" }),
    });
    expect(anonymous.status).toBe(401);
    const empty = await auth.call("/api/auth/profile", {
      method: "POST",
      cookie,
      body: JSON.stringify({ displayName: "   " }),
    });
    expect(empty.status).toBe(400);
    const oversized = await auth.call("/api/auth/profile", {
      method: "POST",
      cookie,
      body: JSON.stringify({
        displayName: "x".repeat(AUTH_DISPLAY_NAME_MAX + 1),
      }),
    });
    expect(oversized.status).toBe(400);
  });

  it("expires sessions after their TTL", async () => {
    const auth = harness({ RESEND_API_KEY: "rk" });
    const cookie = await emailSignIn(auth, "user@example.com");
    expect(await me(auth, cookie)).not.toBeNull();
    auth.durable.now = () => new Date(Date.now() + 31 * 24 * 60 * 60 * 1000);
    expect(await me(auth, cookie)).toBeNull();
  });
});

describe("GitHub OAuth", () => {
  function githubRoutes(): FakeRoute[] {
    return [
      (url) =>
        url.startsWith("https://github.com/login/oauth/access_token")
          ? Response.json({ access_token: "gh-token" })
          : null,
      (url) =>
        url === "https://api.github.com/user"
          ? Response.json({ id: 4242, login: "tz", name: "Token Zhang" })
          : null,
      (url) =>
        url === "https://api.github.com/user/emails"
          ? Response.json([
              { email: "old@example.com", primary: false, verified: true },
              { email: "boss@example.com", primary: true, verified: true },
              { email: "spoof@example.com", primary: false, verified: false },
            ])
          : null,
    ];
  }

  it("round-trips authorize, callback, and admin detection", async () => {
    const auth = harness(
      {
        GH_OAUTH_CLIENT_ID: "gid",
        GH_OAUTH_CLIENT_SECRET: "gsecret",
        ADMIN_EMAILS: "boss@example.com",
      },
      githubRoutes(),
    );
    const start = await auth.call("/api/auth/github/start");
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get("location") ?? "");
    expect(authorize.origin + authorize.pathname).toBe(
      "https://github.com/login/oauth/authorize",
    );
    expect(authorize.searchParams.get("redirect_uri")).toBe(
      `${ORIGIN}/api/auth/github/callback`,
    );
    const state = authorize.searchParams.get("state");
    const stateCookie = cookieValue(start, "icm_oauth_state");
    expect(state).toBe(stateCookie);

    const callback = await auth.call(
      `/api/auth/github/callback?code=abc&state=${state}`,
      { cookie: `icm_oauth_state=${state}` },
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe(`${ORIGIN}/`);
    const session = cookieValue(callback, "icm_session");
    const user = await me(auth, `icm_session=${session}`);
    expect(user).toMatchObject({
      provider: "github",
      displayName: "Token Zhang",
      email: "boss@example.com",
      isAdmin: true,
    });
  });

  it("refuses a state mismatch without touching the provider", async () => {
    const auth = harness(
      { GH_OAUTH_CLIENT_ID: "gid", GH_OAUTH_CLIENT_SECRET: "gsecret" },
      githubRoutes(),
    );
    const mismatch = await auth.call(
      "/api/auth/github/callback?code=abc&state=forged",
      { cookie: "icm_oauth_state=real" },
    );
    expect(mismatch.headers.get("location")).toContain("auth=failed");
    expect(auth.outbound).toHaveLength(0);
  });
});

describe("Google OAuth", () => {
  it("uses only a verified email and defaults the display name", async () => {
    const auth = harness(
      { GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "csecret" },
      [
        (url) =>
          url.startsWith("https://oauth2.googleapis.com/token")
            ? Response.json({ access_token: "g-token" })
            : null,
        (url) =>
          url.startsWith("https://openidconnect.googleapis.com/")
            ? Response.json({
                sub: "sub-1",
                email: "person@example.com",
                email_verified: true,
                name: "",
              })
            : null,
      ],
    );
    const start = await auth.call("/api/auth/google/start");
    const state = new URL(start.headers.get("location") ?? "").searchParams.get(
      "state",
    );
    const callback = await auth.call(
      `/api/auth/google/callback?code=abc&state=${state}`,
      { cookie: `icm_oauth_state=${state}` },
    );
    const session = cookieValue(callback, "icm_session");
    const user = await me(auth, `icm_session=${session}`);
    expect(user).toMatchObject({
      provider: "google",
      email: "person@example.com",
      displayName: "person",
      isAdmin: false,
    });
  });
});

describe("moderator appointment", () => {
  it("lets only the admin set a role, applied across the email's accounts", async () => {
    const auth = harness({
      RESEND_API_KEY: "rk",
      ADMIN_EMAILS: "owner@example.com",
    });
    const adminCookie = await emailSignIn(auth, "owner@example.com");
    const reviewerCookie = await emailSignIn(auth, "reviewer@example.com");
    expect((await me(auth, reviewerCookie))?.role).toBe("user");

    const denied = await auth.call("/api/auth/users/role", {
      method: "POST",
      cookie: reviewerCookie,
      body: JSON.stringify({
        email: "reviewer@example.com",
        role: "moderator",
      }),
    });
    expect(denied.status).toBe(401);

    const appointed = await auth.call("/api/auth/users/role", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        email: "Reviewer@Example.com",
        role: "moderator",
      }),
    });
    expect(appointed.status).toBe(200);
    expect((await me(auth, reviewerCookie))?.role).toBe("moderator");

    const unknown = await auth.call("/api/auth/users/role", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({ email: "ghost@example.com", role: "moderator" }),
    });
    expect(unknown.status).toBe(404);

    const revoked = await auth.call("/api/auth/users/role", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({ email: "reviewer@example.com", role: "user" }),
    });
    expect(revoked.status).toBe(200);
    expect((await me(auth, reviewerCookie))?.role).toBe("user");
  });

  it("lists appointed moderators grouped by verified email for the admin alone", async () => {
    const auth = harness(
      {
        RESEND_API_KEY: "rk",
        ADMIN_EMAILS: "owner@example.com",
        GOOGLE_CLIENT_ID: "gcid",
        GOOGLE_CLIENT_SECRET: "gsec",
      },
      [
        (url) =>
          url.startsWith("https://oauth2.googleapis.com/token")
            ? Response.json({ access_token: "g-tok" })
            : null,
        (url) =>
          url.startsWith("https://openidconnect.googleapis.com/")
            ? Response.json({
                sub: "g-sub-1",
                email: "Reviewer@Example.com",
                email_verified: true,
                name: "Tom Cajot",
              })
            : null,
      ],
    );
    // First sign in via Google, then also via email with the same verified email.
    const start = await auth.call("/api/auth/google/start");
    const state = new URL(start.headers.get("location") ?? "").searchParams.get(
      "state",
    )!;
    const googleCb = await auth.call(
      `/api/auth/google/callback?code=g1&state=${state}`,
      { cookie: `icm_oauth_state=${state}` },
    );
    expect(cookieValue(googleCb, "icm_session")).toBeTruthy();

    const adminCookie = await emailSignIn(auth, "owner@example.com");
    const reviewerCookie = await emailSignIn(auth, "reviewer@example.com");
    await auth.call("/api/auth/profile", {
      method: "POST",
      cookie: reviewerCookie,
      body: JSON.stringify({ displayName: "Tom Cajot" }),
    });

    // Anonymous and non-admin callers are refused.
    expect((await auth.call("/api/auth/users/moderators")).status).toBe(401);
    expect(
      (
        await auth.call("/api/auth/users/moderators", {
          cookie: reviewerCookie,
        })
      ).status,
    ).toBe(401);

    const empty = await auth.call("/api/auth/users/moderators", {
      cookie: adminCookie,
    });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ moderators: [] });

    await auth.call("/api/auth/users/role", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        email: "reviewer@example.com",
        role: "moderator",
      }),
    });

    // Appointed moderators still cannot read the admin list.
    expect(
      (
        await auth.call("/api/auth/users/moderators", {
          cookie: reviewerCookie,
        })
      ).status,
    ).toBe(401);

    const listed = await auth.call("/api/auth/users/moderators", {
      cookie: adminCookie,
    });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({
      moderators: [
        {
          email: "reviewer@example.com",
          displayName: "Tom Cajot",
          providers: ["email", "google"],
        },
      ],
    });

    await auth.call("/api/auth/users/role", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({ email: "reviewer@example.com", role: "user" }),
    });
    const afterRevoke = await auth.call("/api/auth/users/moderators", {
      cookie: adminCookie,
    });
    expect(afterRevoke.status).toBe(200);
    expect(await afterRevoke.json()).toEqual({ moderators: [] });
  });
});

describe("AI accounts", () => {
  async function owner(state = sqliteState()) {
    const auth = harness(
      { RESEND_API_KEY: "rk", ADMIN_EMAILS: "owner@example.com" },
      [],
      state,
    );
    return { auth, adminCookie: await emailSignIn(auth, "owner@example.com") };
  }
  const post = (
    auth: ReturnType<typeof harness>,
    path: string,
    body: unknown,
    cookie?: string,
  ) =>
    auth.call(path, {
      method: "POST",
      ...(cookie === undefined ? {} : { cookie }),
      body: JSON.stringify(body),
    });
  /** The cookies a response set over those kept, as a Cookie header. */
  function cookiesOf(response: Response, kept: string[] = []): string {
    const jar = new Map(
      kept.map((pair) => pair.split("=") as [string, string]),
    );
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(";");
      const [name, value] = pair!.split("=") as [string, string];
      if (value) jar.set(name, value);
      else jar.delete(name);
    }
    return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
  }
  const seat = AI_SEATS[0]!;
  const switchTo = async (
    auth: ReturnType<typeof harness>,
    adminCookie: string,
  ) => {
    const switched = await post(
      auth,
      "/api/auth/ai-accounts/switch",
      { userId: seat.userId },
      adminCookie,
    );
    expect(switched.status).toBe(200);
    return { switched, browser: cookiesOf(switched, [adminCookie]) };
  };

  it("makes each seat, converting an Agent's account in place", async () => {
    const state = sqliteState();
    new AuthDO(state, {} as AuthEnv);
    const sql = state.storage.sql;
    sql.exec("DELETE FROM users");
    // The first seat's account signed in through a person's Google identity
    // and was once made a moderator.
    sql.exec(
      `INSERT INTO users
       (id, provider, provider_id, email, display_name, role, created_at)
       VALUES (?, 'google', 'google-sub', 'person@example.com', ?,
         'moderator', '2026-09-20T00:00:00.000Z')`,
      seat.userId,
      seat.formerName,
    );
    new AuthDO(state, {} as AuthEnv);
    const rows = () =>
      sql
        .exec<{
          id: string;
          provider: string;
          provider_id: string;
          email: string | null;
          display_name: string;
          role: string;
        }>(
          "SELECT id, provider, provider_id, email, display_name, role FROM users",
        )
        .toArray();
    expect(rows()).toEqual(
      expect.arrayContaining(
        AI_SEATS.map(({ seat: name, userId, displayName }) => ({
          id: userId,
          provider: "ai",
          provider_id: name,
          email: null,
          display_name: displayName,
          role: "user",
        })),
      ),
    );
    expect(rows()).toHaveLength(AI_SEATS.length);
    // The listed name is the model's: starting again restores it.
    sql.exec(
      "UPDATE users SET display_name = 'Renamed' WHERE id = ?",
      seat.userId,
    );
    new AuthDO(state, {} as AuthEnv);
    expect(rows().find(({ id }) => id === seat.userId)?.display_name).toBe(
      seat.displayName,
    );
    // A person's account under a listed id, by another name, is left alone.
    const second = AI_SEATS[1]!;
    sql.exec("DELETE FROM users WHERE id = ?", second.userId);
    sql.exec(
      `INSERT INTO users
       (id, provider, provider_id, email, display_name, role, created_at)
       VALUES (?, 'email', 'someone@example.com', 'someone@example.com',
         'Someone', 'user', '2026-09-20T00:00:00.000Z')`,
      second.userId,
    );
    new AuthDO(state, {} as AuthEnv);
    expect(rows().find(({ id }) => id === second.userId)).toMatchObject({
      provider: "email",
      display_name: "Someone",
    });
    // The released email signs in to a new account of its own.
    const auth = harness({ RESEND_API_KEY: "rk" }, [], state);
    const person = await me(
      auth,
      await emailSignIn(auth, "person@example.com"),
    );
    expect(person?.id).not.toBe(seat.userId);
  });

  it("lists the seats to the super-admin alone", async () => {
    const { auth, adminCookie } = await owner();
    const memberCookie = await emailSignIn(auth, "member@example.com");
    for (const cookie of [undefined, memberCookie])
      expect(
        (
          await auth.call(
            "/api/auth/ai-accounts",
            cookie === undefined ? {} : { cookie },
          )
        ).status,
      ).toBe(401);
    const listed = await auth.call("/api/auth/ai-accounts", {
      cookie: adminCookie,
    });
    expect(listed.headers.get("cache-control")).toBe("no-store");
    expect(await listed.json()).toEqual({
      accounts: AI_SEATS.map(({ seat: name, userId, displayName }) => ({
        id: userId,
        seat: name,
        displayName,
      })),
    });
  });

  it("switches a browser to a seat and back in one click, for the super-admin alone", async () => {
    const { auth, adminCookie } = await owner();
    const memberCookie = await emailSignIn(auth, "member@example.com");
    expect(
      (
        await post(
          auth,
          "/api/auth/ai-accounts/switch",
          { userId: seat.userId },
          memberCookie,
        )
      ).status,
    ).toBe(401);
    // A request from another site cannot switch the owner's browser.
    const crossSite = await auth.durable.fetch(
      new Request(`${ORIGIN}/api/auth/ai-accounts/switch`, {
        method: "POST",
        headers: { Origin: "https://elsewhere.test", Cookie: adminCookie },
        body: JSON.stringify({ userId: seat.userId }),
      }),
    );
    expect(crossSite.status).toBe(403);

    const { switched, browser } = await switchTo(auth, adminCookie);
    expect(
      switched.headers
        .getSetCookie()
        .find((header) => header.startsWith("icm_owner_session=")),
    ).toContain("Path=/api/auth; HttpOnly");
    expect(await me(auth, browser)).toMatchObject({
      id: seat.userId,
      displayName: seat.displayName,
      provider: "ai",
      seat: seat.seat,
      email: null,
      isAdmin: false,
      switchedFrom: { displayName: "owner" },
    });
    // As the seat, the browser holds no owner's power, and cannot delete
    // the seat.
    expect(
      (await auth.call("/api/auth/ai-accounts", { cookie: browser })).status,
    ).toBe(401);
    expect(
      (
        await post(
          auth,
          "/api/auth/account/delete",
          { confirm: "delete-account" },
          browser,
        )
      ).status,
    ).toBe(409);
    // Its name is the model's, kept in AI_SEATS.
    expect(
      (await post(auth, "/api/auth/profile", { displayName: "Other" }, browser))
        .status,
    ).toBe(409);

    const returned = await post(
      auth,
      "/api/auth/ai-accounts/return",
      {},
      browser,
    );
    expect(returned.status).toBe(200);
    const back = cookiesOf(returned, browser.split("; "));
    expect(back).not.toContain("icm_owner_session");
    expect((await me(auth, back))?.isAdmin).toBe(true);
    // The seat's session in this browser ended with the return.
    expect(await me(auth, browser.split("; ")[0])).toBeNull();
    // A second tab's ↩, after the first switched back, keeps the owner in.
    const again = await post(auth, "/api/auth/ai-accounts/return", {}, back);
    expect(again.status).toBe(200);
    expect((await me(auth, back))?.isAdmin).toBe(true);
  });

  it("keeps the way back as long as the seat's session, and signs a stranded browser out", async () => {
    const { auth, adminCookie } = await owner();
    const start = Date.now();
    // Switched on the 29th day of the owner's session ...
    auth.durable.now = () =>
      new Date(start + (AUTH_SESSION_TTL_SECONDS - 86_400) * 1000);
    const { browser } = await switchTo(auth, adminCookie);
    // ... the way back still works two days later.
    auth.durable.now = () =>
      new Date(start + (AUTH_SESSION_TTL_SECONDS + 86_400) * 1000);
    expect((await me(auth, browser))?.switchedFrom).toEqual({
      displayName: "owner",
    });

    // Without a live owner's session there is nothing to return to, and
    // the browser is signed out rather than left as the seat.
    const seatOnly = browser.split("; ")[0]!;
    const refused = await post(
      auth,
      "/api/auth/ai-accounts/return",
      {},
      seatOnly,
    );
    expect(refused.status).toBe(401);
    expect(cookiesOf(refused, [seatOnly])).toBe("");
    expect(await me(auth, seatOnly)).toBeNull();
  });

  it("signs a switched browser out of both accounts", async () => {
    const { auth, adminCookie } = await owner();
    const { browser } = await switchTo(auth, adminCookie);
    const signedOut = await post(auth, "/api/auth/logout", {}, browser);
    expect(cookiesOf(signedOut, browser.split("; "))).toBe("");
    for (const pair of browser.split("; "))
      expect(
        await me(auth, pair.replace("icm_owner_session=", "icm_session=")),
      ).toBeNull();
  });
});

describe("administrator account statistics", () => {
  it("counts stored accounts without exposing the count to other visitors", async () => {
    const auth = harness({
      RESEND_API_KEY: "rk",
      ADMIN_EMAILS: "owner@example.com",
    });
    const adminCookie = await emailSignIn(auth, "owner@example.com");
    const memberCookie = await emailSignIn(auth, "member@example.com");

    for (const cookie of [undefined, memberCookie]) {
      const denied = await auth.call(
        "/api/auth/admin/stats",
        cookie ? { cookie } : {},
      );
      expect(denied.status).toBe(401);
      expect(denied.headers.get("cache-control")).toBe("no-store");
    }

    const result = await auth.call("/api/auth/admin/stats", {
      cookie: adminCookie,
    });
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toEqual({ registeredAccounts: 2 });
  });
});

describe("sessionUserOf (module seam for the gallery)", () => {
  it("resolves the signed-in user through the binding and null otherwise", async () => {
    const auth = harness({ RESEND_API_KEY: "rk", ADMIN_EMAILS: "b@e.co" });
    const cookie = await emailSignIn(auth, "b@e.co");
    let bindingFetches = 0;
    const env = {
      AUTH: {
        getByName: () => ({
          fetch: (input: Request | string, init?: RequestInit) => {
            bindingFetches += 1;
            return auth.durable.fetch(
              typeof input === "string" ? new Request(input, init) : input,
            );
          },
        }),
      },
    };
    const signedIn = await sessionUserOf(
      new Request(`${ORIGIN}/api/gallery/submissions`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(signedIn?.isAdmin).toBe(true);
    expect(bindingFetches).toBe(1);
    const anonymous = await sessionUserOf(
      new Request(`${ORIGIN}/api/gallery/submissions`),
      env,
    );
    expect(anonymous).toBeNull();
    expect(bindingFetches).toBe(1);
    const emptySession = await sessionUserOf(
      new Request(`${ORIGIN}/api/gallery/submissions`, {
        headers: { Cookie: "icm_visitor=visitor; icm_session=" },
      }),
      env,
    );
    expect(emptySession).toBeNull();
    expect(bindingFetches).toBe(1);
    const unbound = await sessionUserOf(
      new Request(`${ORIGIN}/api/gallery/submissions`),
      {},
    );
    expect(unbound).toBeNull();
  });
});

describe("Owner tokens (#1769)", () => {
  async function ownerHarness() {
    const state = sqliteState();
    const auth = harness(
      { RESEND_API_KEY: "rk", ADMIN_EMAILS: "admin@example.com" },
      [],
      state,
    );
    const sql = state.storage.sql;
    const owner = await emailSignIn(auth, "owner@example.com");
    const [row] = sql
      .exec<{
        id: string;
      }>("SELECT id FROM users WHERE email = ?", "owner@example.com")
      .toArray();
    const ownerId = OWNER_ACCOUNT_IDS[0]!;
    sql.exec("UPDATE users SET id = ? WHERE id = ?", ownerId, row!.id);
    sql.exec(
      "UPDATE sessions SET user_id = ? WHERE user_id = ?",
      ownerId,
      row!.id,
    );
    const admin = await emailSignIn(auth, "admin@example.com");
    const member = await emailSignIn(auth, "member@example.com");
    const tokens = (cookie?: string, init: RequestInit = {}, path = "") =>
      auth.call(`/api/auth/owner-tokens${path}`, {
        ...init,
        ...(cookie ? { cookie } : {}),
      });
    const mint = async (label: string) =>
      (await (
        await tokens(owner, { method: "POST", body: JSON.stringify({ label }) })
      ).json()) as { id: string; token: string };
    const lookup = async (token: string) =>
      (
        (await (
          await auth.durable.fetch(
            new Request("https://auth/internal/owner-token-user", {
              headers: { Authorization: `Bearer ${token}` },
            }),
          )
        ).json()) as { user: SessionUser | null }
      ).user;
    return { auth, state, sql, owner, admin, member, tokens, mint, lookup };
  }

  it("lets any signed-in account mint, list and revoke its own tokens", async () => {
    const { auth, owner, admin, member, tokens, lookup } = await ownerHarness();
    const mint = (cookie?: string) =>
      tokens(cookie, {
        method: "POST",
        body: JSON.stringify({ label: "laptop" }),
      });
    expect((await mint()).status).toBe(401);
    expect((await mint(admin)).status).toBe(201);
    const memberMade = await mint(member);
    expect(memberMade.status).toBe(201);
    const memberToken = (await memberMade.json()) as {
      id: string;
      token: string;
    };
    // A member's token names the member, never the Owner.
    expect((await lookup(memberToken.token))?.isOwner).toBeUndefined();
    expect(
      (
        (await (await tokens(member)).json()) as { tokens: { id: string }[] }
      ).tokens.map((token) => token.id),
    ).toEqual([memberToken.id]);
    await tokens(member, { method: "DELETE" }, `/${memberToken.id}`);
    await Promise.all(
      (
        (await (await tokens(admin)).json()) as { tokens: { id: string }[] }
      ).tokens.map((token) =>
        tokens(admin, { method: "DELETE" }, `/${token.id}`),
      ),
    );
    expect(
      (await tokens(owner, { method: "POST", body: JSON.stringify({}) }))
        .status,
    ).toBe(400);
    // Another site's page cannot mint with the Owner's cookie.
    expect(
      (
        await auth.durable.fetch(
          new Request(`${ORIGIN}/api/auth/owner-tokens`, {
            method: "POST",
            headers: { Cookie: owner, Origin: "https://evil.test" },
            body: JSON.stringify({ label: "laptop" }),
          }),
        )
      ).status,
    ).toBe(403);

    auth.durable.now = () => new Date("2026-10-21T00:00:00.000Z");
    const minted = await mint(owner);
    expect(minted.status).toBe(201);
    const made = (await minted.json()) as {
      id: string;
      label: string;
      token: string;
      createdAt: string;
    };
    expect(made).toMatchObject({
      label: "laptop",
      createdAt: "2026-10-21T00:00:00.000Z",
    });
    expect(made.token).toMatch(/^acot_[A-Za-z0-9_-]{43}$/u);

    auth.durable.now = () => new Date("2026-10-22T00:00:00.000Z");
    expect((await lookup(made.token))?.isOwner).toBe(true);
    expect(await lookup(`${made.token}x`)).toBeNull();
    expect(await lookup("not-an-owner-token")).toBeNull();
    expect(await (await tokens(owner)).json()).toEqual({
      tokens: [
        {
          id: made.id,
          label: "laptop",
          createdAt: "2026-10-21T00:00:00.000Z",
          lastUsedAt: "2026-10-22T00:00:00.000Z",
          expiresAt: "2027-01-19T00:00:00.000Z",
        },
      ],
    });
    // The token itself opens none of this, nor a session.
    const bearer = { headers: { Authorization: `Bearer ${made.token}` } };
    expect((await tokens(undefined, bearer)).status).toBe(401);
    expect(
      (await tokens(undefined, { ...bearer, method: "DELETE" }, `/${made.id}`))
        .status,
    ).toBe(401);
    expect(await (await auth.call("/api/auth/me", bearer)).json()).toEqual({
      user: null,
    });

    // Nobody revokes or sees another account's token.
    expect(
      (await tokens(member, { method: "DELETE" }, `/${made.id}`)).status,
    ).toBe(404);
    expect(await (await tokens(member)).json()).toEqual({ tokens: [] });
    expect(
      (await tokens(owner, { method: "DELETE" }, "/no-such-token")).status,
    ).toBe(404);
    const revoked = await tokens(owner, { method: "DELETE" }, `/${made.id}`);
    expect(await revoked.json()).toEqual({ revoked: made.id });
    expect(await lookup(made.token)).toBeNull();
    expect(await (await tokens(owner)).json()).toEqual({ tokens: [] });
  });

  it("resolves a token whose account is no longer the Owner without isOwner", async () => {
    const { sql, mint, lookup } = await ownerHarness();
    const { token } = await mint("desktop");
    sql.exec(
      "UPDATE users SET id = 'former-owner' WHERE id = ?",
      OWNER_ACCOUNT_IDS[0],
    );
    sql.exec(
      "UPDATE owner_tokens SET user_id = 'former-owner' WHERE user_id = ?",
      OWNER_ACCOUNT_IDS[0],
    );
    const user = await lookup(token);
    expect(user?.id).toBe("former-owner");
    expect(user?.isOwner).toBeUndefined();
  });

  it("ownerTokenUserOf reads the bearer through the binding", async () => {
    const { auth, owner, mint } = await ownerHarness();
    const { token } = await mint("ci");
    let bindingFetches = 0;
    const env = {
      AUTH: {
        getByName: () => ({
          fetch: (input: Request | string, init?: RequestInit) => {
            bindingFetches += 1;
            return auth.durable.fetch(
              typeof input === "string" ? new Request(input, init) : input,
            );
          },
        }),
      },
    };
    const request = (headers: HeadersInit = {}) =>
      new Request(`${ORIGIN}/api/gallery/sources/analoggenie/entries`, {
        headers,
      });
    const bearer = { Authorization: `Bearer ${token}` };
    expect((await ownerTokenUserOf(request(bearer), env))?.isOwner).toBe(true);
    expect(bindingFetches).toBe(1);
    // Anything but an Owner token's prefix never wakes the AuthDO.
    expect(await ownerTokenUserOf(request(), env)).toBeNull();
    expect(await ownerTokenUserOf(request({ Cookie: owner }), env)).toBeNull();
    expect(
      await ownerTokenUserOf(
        request({ Authorization: "Bearer gallery-reader" }),
        env,
      ),
    ).toBeNull();
    expect(bindingFetches).toBe(1);
    expect(await ownerTokenUserOf(request(bearer), {})).toBeNull();
  });

  it("removes an account's tokens with the account", async () => {
    const { auth, state, sql, owner, member, mint, lookup } =
      await ownerHarness();
    const { token } = await mint("old laptop");
    const decide = ownerDecisions(auth, state);
    expect(
      (
        await auth.call("/api/auth/account/delete", {
          method: "POST",
          cookie: owner,
          body: JSON.stringify({ confirm: "delete-account" }),
        })
      ).status,
    ).toBe(409);
    expect((await lookup(token))?.isOwner).toBe(true);
    expect(
      (await decide(owner, (await me(auth, member))!.id, "grant")).status,
    ).toBe(200);
    expect(
      (await decide(member, (await me(auth, owner))!.id, "revoke")).status,
    ).toBe(200);
    expect((await lookup(token))?.isOwner).toBeUndefined();
    const deleted = await auth.call("/api/auth/account/delete", {
      method: "POST",
      cookie: owner,
      body: JSON.stringify({ confirm: "delete-account" }),
    });
    expect(deleted.status).toBe(200);
    expect(await lookup(token)).toBeNull();
    expect(
      sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM owner_tokens")
        .one().count,
    ).toBe(0);
  });

  it("mints each term, 90 days unless chosen, and refuses any other (#2831)", async () => {
    const { auth, owner, tokens } = await ownerHarness();
    auth.durable.now = () => new Date("2026-12-10T00:00:00.000Z");
    const made = async (term?: unknown) => {
      const response = await tokens(owner, {
        method: "POST",
        body: JSON.stringify({
          label: "ci",
          ...(term === undefined ? {} : { term }),
        }),
      });
      return {
        status: response.status,
        body: (await response.json()) as { expiresAt?: string | null },
      };
    };
    expect((await made("30d")).body.expiresAt).toBe("2027-01-09T00:00:00.000Z");
    expect((await made("90d")).body.expiresAt).toBe("2027-03-10T00:00:00.000Z");
    expect((await made("1y")).body.expiresAt).toBe("2027-12-10T00:00:00.000Z");
    expect((await made("never")).body.expiresAt).toBeNull();
    expect((await made()).body.expiresAt).toBe("2027-03-10T00:00:00.000Z");
    for (const term of ["7d", "", 30, null, "forever"])
      expect((await made(term)).status, String(term)).toBe(400);
    const listed = (await (await tokens(owner)).json()) as {
      tokens: { expiresAt: string | null }[];
    };
    // Minted in the same instant, they list in id order.
    expect(
      listed.tokens.map((token) => String(token.expiresAt)).sort(),
    ).toEqual([
      "2027-01-09T00:00:00.000Z",
      "2027-03-10T00:00:00.000Z",
      "2027-03-10T00:00:00.000Z",
      "2027-12-10T00:00:00.000Z",
      "null",
    ]);
  });

  it("answers token-expired once a token's term ends; a token from before terms never expires", async () => {
    const { auth, sql, tokens, owner, lookup } = await ownerHarness();
    auth.durable.now = () => new Date("2026-12-10T00:00:00.000Z");
    const minted = (await (
      await tokens(owner, {
        method: "POST",
        body: JSON.stringify({ label: "ci", term: "30d" }),
      })
    ).json()) as { id: string; token: string };
    const legacy = (await (
      await tokens(owner, {
        method: "POST",
        body: JSON.stringify({ label: "old laptop", term: "30d" }),
      })
    ).json()) as { id: string; token: string };
    sql.exec(
      "UPDATE owner_tokens SET expires_at = NULL WHERE id = ?",
      legacy.id,
    );
    const internal = (token: string) =>
      auth.durable.fetch(
        new Request("https://auth/internal/owner-token-user", {
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
    const env = {
      AUTH: {
        getByName: () => ({
          fetch: (input: Request | string, init?: RequestInit) =>
            auth.durable.fetch(
              typeof input === "string" ? new Request(input, init) : input,
            ),
        }),
      },
    };
    const routed = (token: string) =>
      ownerTokenUserOf(
        new Request(`${ORIGIN}/api/board/changes`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
        env,
      );

    auth.durable.now = () => new Date("2027-01-08T23:59:59.000Z");
    expect((await lookup(minted.token))?.isOwner).toBe(true);
    auth.durable.now = () => new Date("2027-01-09T00:00:00.000Z");
    const expired = await internal(minted.token);
    expect(await expired.json()).toEqual({
      user: null,
      error: "token-expired",
    });
    await expect(routed(minted.token)).rejects.toBeInstanceOf(ApiTokenExpired);
    // Revoked or unknown stays plain: no user, no reason.
    expect(await routed(`${minted.token}x`)).toBeNull();
    // Still listed, with the expiry that ended it, until revoked.
    const listed = (await (await tokens(owner)).json()) as {
      tokens: { id: string; expiresAt: string | null }[];
    };
    expect(listed.tokens).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: minted.id,
          expiresAt: "2027-01-09T00:00:00.000Z",
        }),
        expect.objectContaining({ id: legacy.id, expiresAt: null }),
      ]),
    );

    auth.durable.now = () => new Date("2036-01-01T00:00:00.000Z");
    expect((await routed(legacy.token))?.isOwner).toBe(true);
  });

  it("gives a token table from before terms no expiry when it upgrades", async () => {
    const state = sqliteState();
    state.storage.sql.exec(`
      CREATE TABLE owner_tokens (
        token_hash TEXT PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT
      ) WITHOUT ROWID
    `);
    state.storage.sql.exec(
      "INSERT INTO owner_tokens VALUES ('hash', 'legacy', 'user', 'old', '2026-01-01T00:00:00.000Z', NULL)",
    );
    new AuthDO(state, {} as AuthEnv);
    new AuthDO(state, {} as AuthEnv);
    expect(
      state.storage.sql
        .exec<{ expires_at: string | null; source: string }>(
          "SELECT expires_at, source FROM owner_tokens",
        )
        .toArray(),
    ).toEqual([{ expires_at: null, source: "api" }]);
  });

  it("writes a token's last use at most once an hour (#2689)", async () => {
    const { auth, owner, tokens, lookup } = await ownerHarness();
    const start = Date.parse("2026-12-10T00:00:00.000Z");
    auth.durable.now = () => new Date(start);
    const { token } = (await (
      await tokens(owner, {
        method: "POST",
        body: JSON.stringify({ label: "busy script" }),
      })
    ).json()) as { token: string };
    const lastUsed = async () =>
      (
        (await (await tokens(owner)).json()) as {
          tokens: { lastUsedAt: string | null }[];
        }
      ).tokens[0]!.lastUsedAt;
    for (let use = 0; use < 100; use += 1) {
      auth.durable.now = () => new Date(start + use * 30_000);
      expect((await lookup(token))?.isOwner).toBe(true);
    }
    expect(await lastUsed()).toBe("2026-12-10T00:00:00.000Z");
    auth.durable.now = () => new Date(start + 60 * 60_000);
    await lookup(token);
    expect(await lastUsed()).toBe("2026-12-10T01:00:00.000Z");
  });

  it("answers whoami for a bearer or a same-origin session, never with the credential (#2831)", async () => {
    const { auth, sql, owner, member, tokens } = await ownerHarness();
    auth.durable.now = () => new Date("2026-12-10T00:00:00.000Z");
    const minted = (await (
      await tokens(owner, {
        method: "POST",
        body: JSON.stringify({ label: "ci", term: "30d" }),
      })
    ).json()) as { token: string };
    const whoami = (headers: HeadersInit = {}) =>
      auth.durable.fetch(new Request(`${ORIGIN}/api/auth/whoami`, { headers }));
    const answer = async (response: Response) => {
      const text = await response.text();
      return { status: response.status, text, body: JSON.parse(text) };
    };

    const byToken = await answer(
      await whoami({ Authorization: `Bearer ${minted.token}` }),
    );
    expect(byToken.status).toBe(200);
    expect(byToken.text).not.toContain(minted.token);
    expect(byToken.body).toEqual({
      account: {
        id: OWNER_ACCOUNT_IDS[0],
        displayName: expect.any(String),
        isOwner: true,
      },
      origin: ORIGIN,
      kind: "api",
      label: "ci",
      expiresAt: "2027-01-09T00:00:00.000Z",
    });

    const memberRow = sql
      .exec<{ user_id: string; expires_at: string }>(
        "SELECT user_id, expires_at FROM sessions WHERE token_hash = ?",
        await sha256Text(member.slice("icm_session=".length)),
      )
      .one();
    const bySession = await answer(await whoami({ Cookie: member }));
    expect(bySession.status).toBe(200);
    expect(bySession.text).not.toContain(member.slice("icm_session=".length));
    expect(bySession.body).toEqual({
      account: {
        id: memberRow.user_id,
        displayName: expect.any(String),
        isOwner: false,
      },
      origin: ORIGIN,
      kind: "session",
      label: null,
      expiresAt: memberRow.expires_at,
    });

    expect(
      (await whoami({ Cookie: member, Origin: "https://evil.test" })).status,
    ).toBe(403);
    expect(await answer(await whoami())).toMatchObject({
      status: 401,
      body: { error: "unauthorized" },
    });
    expect(
      await answer(await whoami({ Authorization: `Bearer ${minted.token}x` })),
    ).toMatchObject({ status: 401, body: { error: "bad-token" } });
    auth.durable.now = () => new Date("2027-01-09T00:00:00.000Z");
    expect(
      await answer(await whoami({ Authorization: `Bearer ${minted.token}` })),
    ).toMatchObject({ status: 401, body: { error: "token-expired" } });
  });

  describe("device tokens (#2832)", () => {
    const deviceId = "d".repeat(64);
    async function deviceHarness() {
      const owned = await ownerHarness();
      const { auth, sql } = owned;
      auth.durable.now = () => new Date("2026-12-10T00:00:00.000Z");
      const account = (email: string) =>
        sql
          .exec<{
            id: string;
            display_name: string;
          }>("SELECT id, display_name FROM users WHERE email = ?", email)
          .one();
      const deviceToken = (method: "POST" | "DELETE", body: object) =>
        auth.durable.fetch(
          new Request("https://auth/internal/device-token", {
            method,
            body: JSON.stringify(body),
          }),
        );
      const issue = (accounts: string[], extra: object = {}) =>
        deviceToken("POST", {
          deviceId,
          labels: Object.fromEntries(
            accounts.map((id) => [id, "Work laptop (Windows)"]),
          ),
          accounts,
          issue: true,
          ...extra,
        });
      return {
        ...owned,
        ownerId: OWNER_ACCOUNT_IDS[0]!,
        member: account("member@example.com"),
        admin: account("admin@example.com"),
        deviceToken,
        issue,
      };
    }

    it("issues an hour's token to the one account remembering the device; whoami calls it device and Settings lists none", async () => {
      const { auth, owner, tokens, lookup, ownerId, issue } =
        await deviceHarness();
      const issued = await issue([ownerId]);
      expect(issued.status).toBe(201);
      const body = (await issued.json()) as {
        token: string;
        expiresAt: string;
        account: { id: string; displayName: string; isOwner: boolean };
      };
      expect(body).toEqual({
        token: expect.stringMatching(/^acot_/u),
        expiresAt: "2026-12-10T01:00:00.000Z",
        account: {
          id: ownerId,
          displayName: expect.any(String),
          isOwner: true,
        },
      });
      expect((await lookup(body.token))?.isOwner).toBe(true);
      const whoami = await auth.durable.fetch(
        new Request(`${ORIGIN}/api/auth/whoami`, {
          headers: { Authorization: `Bearer ${body.token}` },
        }),
      );
      expect(await whoami.json()).toEqual({
        account: body.account,
        origin: ORIGIN,
        kind: "device",
        label: "Work laptop (Windows)",
        expiresAt: "2026-12-10T01:00:00.000Z",
      });
      expect(await (await tokens(owner)).json()).toEqual({ tokens: [] });

      auth.durable.now = () => new Date("2026-12-10T01:00:00.000Z");
      const expired = await auth.durable.fetch(
        new Request("https://auth/internal/owner-token-user", {
          headers: { Authorization: `Bearer ${body.token}` },
        }),
      );
      expect(expired.status).toBe(401);
      expect(await expired.json()).toEqual({
        user: null,
        error: "token-expired",
      });
    });

    it("revokes the tokens a device issued for one account, or for every account when none is named", async () => {
      const { lookup, ownerId, member, issue, deviceToken } =
        await deviceHarness();
      const token = async (account: string) =>
        ((await (await issue([account])).json()) as { token: string }).token;
      const owners = await token(ownerId);
      const members = await token(member.id);
      const revoked = await deviceToken("DELETE", {
        deviceId,
        userId: ownerId,
      });
      expect(revoked.status).toBe(200);
      expect(await revoked.json()).toEqual({ revoked: 1 });
      expect(await lookup(owners)).toBeNull();
      expect((await lookup(members))?.id).toBe(member.id);

      const again = await token(ownerId);
      expect(await (await deviceToken("DELETE", { deviceId })).json()).toEqual({
        revoked: 2,
      });
      expect(await lookup(again)).toBeNull();
      expect(await lookup(members)).toBeNull();
      expect(
        (await deviceToken("DELETE", { deviceId: "not-a-device" })).status,
      ).toBe(400);
    });

    it("asks which account when several remember the device, and picks one by id or display name", async () => {
      const { ownerId, member, admin, issue, sql } = await deviceHarness();
      const both = [ownerId, member.id];
      const required = await issue(both);
      expect(required.status).toBe(409);
      expect(await required.json()).toEqual({
        error: "account-required",
        accounts: [
          { id: ownerId, displayName: expect.any(String), isOwner: true },
          { id: member.id, displayName: member.display_name, isOwner: false },
        ],
      });
      // The token takes the name the chosen account's directory gave the device.
      const byId = await issue(both, {
        account: member.id,
        labels: { [ownerId]: "Owner's laptop", [member.id]: "Shared laptop" },
      });
      expect(byId.status).toBe(201);
      expect(
        ((await byId.json()) as { account: { id: string } }).account.id,
      ).toBe(member.id);
      expect(
        sql
          .exec<{ label: string }>(
            "SELECT label FROM owner_tokens WHERE user_id = ? AND source = 'device'",
            member.id,
          )
          .one().label,
      ).toBe("Shared laptop");
      const byName = await issue(both, { account: member.display_name });
      expect(
        ((await byName.json()) as { account: { id: string } }).account.id,
      ).toBe(member.id);

      // An account the device's accounts do not include is never chosen.
      const other = await issue(both, { account: admin.id });
      expect(other.status).toBe(404);
      expect(await other.json()).toMatchObject({
        error: "account-not-found",
        accounts: [{ id: ownerId }, { id: member.id }],
      });

      const before = sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM owner_tokens")
        .one().count;
      const listed = await issue(both, { issue: false });
      expect(listed.status).toBe(200);
      expect(await listed.json()).toEqual({
        accounts: [
          { id: ownerId, displayName: expect.any(String), isOwner: true },
          { id: member.id, displayName: member.display_name, isOwner: false },
        ],
      });
      expect(
        sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM owner_tokens")
          .one().count,
      ).toBe(before);
    });

    it("answers not-remembered for no account, an unknown one or a deleted one", async () => {
      const { issue, sql, member } = await deviceHarness();
      for (const accounts of [[], ["nobody"]])
        expect(await (await issue(accounts)).json()).toEqual({
          error: "not-remembered",
        });
      sql.exec(
        "INSERT INTO account_deletions (user_id, receipt_hash) VALUES (?, ?)",
        member.id,
        "receipt",
      );
      const deleted = await issue([member.id]);
      expect(deleted.status).toBe(404);
      expect(await deleted.json()).toEqual({ error: "not-remembered" });
      expect((await issue([member.id], { deviceId: "short" })).status).toBe(
        400,
      );
    });
  });
});

describe("regional identity handoff", () => {
  it("hands off on one browser origin while exchanging through a fixed authority transport", async () => {
    const { RegionalSessionDO } = await import("./regional-session");
    const transport = "https://canvas-origin.test";
    const config = JSON.stringify({
      origin: ORIGIN,
      clientOrigin: ORIGIN,
      transportOrigin: transport,
      secret: REGIONAL_SECRET,
    });
    const auth = harness({
      RESEND_API_KEY: "test",
      AUTH_REGIONAL_AUTHORITY: config,
      GOOGLE_CLIENT_ID: "google-test",
      GOOGLE_CLIENT_SECRET: "secret",
    });
    const source = await emailSignIn(auth, "same-origin@example.test");
    const state = sqliteState();
    const region = new RegionalSessionDO(
      { storage: { ...state.storage, setAlarm: async () => {} } },
      { AUTH_REGIONAL_CLIENT: config },
    );
    const exchanges: string[] = [];
    region.fetchLike = (input, init) => {
      exchanges.push(String(input));
      expect(init?.redirect).toBe("manual");
      return auth.durable.fetch(new Request(input, init));
    };
    const start = await region.fetch(
      new Request(ORIGIN + "/api/auth/regional/start"),
    );
    expect(start.status).toBe(302);
    const authorizeUrl = new URL(start.headers.get("location")!);
    expect(authorizeUrl.origin).toBe(ORIGIN);
    const authorized = await auth.durable.fetch(
      new Request(transport + authorizeUrl.pathname + authorizeUrl.search, {
        headers: { cookie: source },
      }),
    );
    const callback = await region.fetch(
      new Request(authorized.headers.get("location")!, {
        headers: {
          cookie:
            "icm_regional_login=" +
            cookieValue(start, "icm_regional_login") +
            "; " +
            source,
        },
      }),
    );
    expect(callback.status).toBe(302);
    expect(exchanges).toEqual([transport + "/api/auth/regional/exchange"]);
    const localCookie =
      "icm_regional_session=" + cookieValue(callback, "icm_regional_session");
    const identity = await (
      await region.fetch(
        new Request(ORIGIN + "/api/auth/me", {
          headers: { cookie: localCookie + "; " + source },
        }),
      )
    ).json();
    expect(identity.user).toEqual(await me(auth, source));
    const google = await auth.durable.fetch(
      new Request(transport + "/api/auth/google/start"),
    );
    expect(
      new URL(google.headers.get("location")!).searchParams.get("redirect_uri"),
    ).toBe(ORIGIN + "/api/auth/google/callback");
    const rejectedOrigin = await auth.durable.fetch(
      new Request(transport + "/api/auth/email/start", {
        method: "POST",
        headers: {
          origin: "https://attacker.test",
          "x-forwarded-host": new URL(ORIGIN).host,
        },
        body: JSON.stringify({ email: "victim@example.test" }),
      }),
    );
    expect(rejectedOrigin.status).toBe(403);
    for (const path of [
      "/api/auth/me",
      "/api/auth/logout",
      "/api/auth/regional/start",
      "/api/auth/regional/callback",
      "/api/auth/google/start/",
    ])
      expect(
        (await auth.durable.fetch(new Request(transport + path))).status,
      ).toBe(404);
    expect(
      (
        await auth.durable.fetch(
          new Request(transport + "/api/auth/regional/authorize", {
            method: "POST",
          }),
        )
      ).status,
    ).toBe(404);
    const untrusted = new URL(authorizeUrl);
    untrusted.hostname = "attacker.test";
    expect(
      (
        await auth.durable.fetch(
          new Request(untrusted, {
            headers: {
              cookie: source,
              "x-forwarded-host": new URL(ORIGIN).host,
            },
          }),
        )
      ).status,
    ).toBe(421);
    expect(await me(auth, source)).toEqual(identity.user);
  });

  it.each([
    undefined,
    ORIGIN,
    "https://canvas-origin.test/path",
    "http://canvas-origin.test",
  ])("refuses an unsafe same-origin transport %s", async (transportOrigin) => {
    const { RegionalSessionDO } = await import("./regional-session");
    const config = JSON.stringify({
      origin: ORIGIN,
      clientOrigin: ORIGIN,
      secret: REGIONAL_SECRET,
      transportOrigin,
    });
    const state = sqliteState();
    const region = new RegionalSessionDO(
      { storage: { ...state.storage, setAlarm: async () => {} } },
      { AUTH_REGIONAL_CLIENT: config },
    );
    expect(
      (await region.fetch(new Request(ORIGIN + "/api/auth/regional/start")))
        .status,
    ).toBe(404);
  });

  it("does not follow a fixed authority transport redirect or accept its identity payload", async () => {
    const { RegionalSessionDO } = await import("./regional-session");
    const config = JSON.stringify({
      origin: ORIGIN,
      clientOrigin: ORIGIN,
      transportOrigin: "https://canvas-origin.test",
      secret: REGIONAL_SECRET,
    });
    const state = sqliteState();
    const region = new RegionalSessionDO(
      { storage: { ...state.storage, setAlarm: async () => {} } },
      { AUTH_REGIONAL_CLIENT: config },
    );
    const start = await region.fetch(
      new Request(ORIGIN + "/api/auth/regional/start"),
    );
    const nonce = new URL(start.headers.get("location")!).searchParams.get(
      "state",
    )!;
    region.fetchLike = async (_input, init) => {
      expect(init?.redirect).toBe("manual");
      return Response.json(
        {
          grant: "x".repeat(43),
          expiresAt: Date.now() + 60_000,
          user: {
            id: "untrusted",
            provider: "email",
            email: null,
            displayName: "Untrusted",
            role: "user",
            isAdmin: false,
          },
        },
        {
          status: 302,
          headers: { location: "https://attacker.test/exchange" },
        },
      );
    };
    const callback = await region.fetch(
      new Request(
        ORIGIN +
          "/api/auth/regional/callback?" +
          new URLSearchParams({ state: nonce, code: "c".repeat(43) }),
        {
          headers: {
            cookie:
              "icm_regional_login=" + cookieValue(start, "icm_regional_login"),
          },
        },
      ),
    );
    expect(callback.status).toBe(503);
    expect(callback.headers.getSetCookie()).toEqual([]);
    expect(
      await (await region.fetch(new Request(ORIGIN + "/api/auth/me"))).json(),
    ).toEqual({ user: null, authorization: "anonymous" });
  });

  const authorityConfig = JSON.stringify({
    origin: ORIGIN,
    clientOrigin: REGIONAL_ORIGIN,
    secret: REGIONAL_SECRET,
  });
  it("rechecks site Owner rights across regions on live sessions and tokens", async () => {
    const { RegionalSessionDO } = await import("./regional-session");
    const state = sqliteState();
    const env = {
      RESEND_API_KEY: "test",
      AUTH_REGIONAL_AUTHORITY: authorityConfig,
    };
    let auth = harness(env, [], state);
    const operator = await emailSignIn(auth, "operator@example.test");
    const owner = await emailSignIn(auth, "owner@example.test");
    const member = await emailSignIn(auth, "member@example.test");
    const region = new RegionalSessionDO(
      { storage: { ...sqliteState().storage, setAlarm: async () => {} } },
      { AUTH_REGIONAL_CLIENT: authorityConfig },
    );
    region.fetchLike = (input, init) =>
      auth.durable.fetch(new Request(input, init));
    async function connect(cookie: string) {
      const start = await region.fetch(
        new Request(REGIONAL_ORIGIN + "/api/auth/regional/start"),
      );
      const consent = await auth.durable.fetch(
        new Request(start.headers.get("location")!, { headers: { cookie } }),
      );
      const callback = await region.fetch(
        new Request(consent.headers.get("location")!, {
          headers: {
            cookie:
              "icm_regional_login=" + cookieValue(start, "icm_regional_login"),
          },
        }),
      );
      return (
        "icm_regional_session=" + cookieValue(callback, "icm_regional_session")
      );
    }
    const local = await connect(member);
    const dataSession = await connect(member);
    const creditSession = await connect(member);
    const actor = await connect(owner);
    async function change(
      from: string,
      to: string,
      action: string,
      cookie?: string,
    ) {
      const body = {
        actor: (await me(auth, from))!.id,
        subject: (await me(auth, to))!.id,
        action,
        reference: crypto.randomUUID(),
      };
      auth = withOwnerApproval(state, body, env);
      const url = (cookie ? REGIONAL_ORIGIN : ORIGIN) + "/api/auth/site-owner";
      const result = await (cookie ? region : auth.durable).fetch(
        new Request(url, {
          method: "POST",
          headers: { origin: new URL(url).origin, cookie: cookie ?? from },
          body: JSON.stringify(body),
        }),
      );
      expect(result.status).toBe(200);
    }
    const gallery = environment();
    const token = (
      await (
        await auth.call("/api/auth/owner-tokens", {
          method: "POST",
          cookie: member,
          body: JSON.stringify({ label: "isolated" }),
        })
      ).json()
    ).token;
    async function check(granted: boolean) {
      for (const [origin, cookie, store] of [
        [ORIGIN, member, auth.durable],
        [REGIONAL_ORIGIN, local, region],
      ] as const) {
        const resources = {
          ...gallery,
          AUTH: {
            getByName: () => ({
              fetch: (url: string | Request, init?: RequestInit) =>
                store.fetch(new Request(url, init)),
            }),
          },
        };
        const credit = origin + "/api/gallery/maintenance/creator-credit";
        // Each regional session must lose access before any other request refreshes it.
        for (const [path, session] of [
          [origin + "/api/gallery/owner-data", dataSession],
          [credit, creditSession],
        ] as const) {
          const headers = { cookie: store === region ? session : cookie };
          expect(
            (await route(resources, new Request(path, { headers }))).status,
          ).toBe(granted ? 200 : 403);
        }
        const account = await (
          await store.fetch(
            new Request(origin + "/api/auth/me", {
              headers: { cookie, "x-canvas-account": "refresh" },
            }),
          )
        ).json();
        expect(account.user.isOwner === true).toBe(granted);
        const identity = await (
          await store.fetch(
            new Request(origin + "/api/auth/me", { headers: { cookie } }),
          )
        ).json();
        expect(identity.user.isOwner === true).toBe(granted);
        const authorization = "Bearer " + token;
        expect(
          (
            await route(
              resources,
              new Request(credit, { headers: { authorization } }),
            )
          ).status,
        ).toBe(granted ? 200 : 403);
        for (const headers of [
          { origin, authorization, cookie },
          { origin: "https://other.test", cookie },
        ]) {
          expect(
            (
              await route(
                resources,
                new Request(credit, { method: "POST", headers }),
              )
            ).status,
          ).toBe(403);
        }
      }
    }
    await check(false);
    await change(operator, owner, "recover");
    await change(owner, member, "grant", actor);
    await check(true);
    await change(owner, member, "revoke");
    await check(false);
  });

  async function codeFor(
    auth: ReturnType<typeof harness>,
    cookie: string,
    verifier: string,
  ) {
    const { digest } = await import("./regional-auth-contract");
    const response = await auth.call(
      REGIONAL_PREFIX_FOR_TEST +
        "authorize?state=" +
        "s".repeat(43) +
        "&challenge=" +
        (await digest(verifier)),
      { cookie },
    );
    return new URL(response.headers.get("location")!).searchParams.get("code")!;
  }
  const REGIONAL_PREFIX_FOR_TEST = "/api/auth/regional/";
  it("lets an authenticated importer resolve existing owners before any regional login", async () => {
    const auth = harness({
      RESEND_API_KEY: "test",
      AUTH_REGIONAL_AUTHORITY: authorityConfig,
    });
    const sourceCookie = await emailSignIn(auth, "import-owner@example.test");
    const user = (await me(auth, sourceCookie))!;
    const path = REGIONAL_PREFIX_FOR_TEST + "identities";
    const body = JSON.stringify({ userIds: [user.id, "unknown-owner"] });
    expect((await auth.call(path, { method: "POST", body })).status).toBe(401);
    const found = await auth.call(path, {
      method: "POST",
      body,
      headers: { authorization: "Bearer " + REGIONAL_SECRET },
    });
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual({
      identities: [
        { id: user.id, status: "found", user },
        { id: "unknown-owner", status: "missing" },
      ],
    });
    expect(
      (
        await auth.call(path, {
          method: "POST",
          headers: { authorization: "Bearer " + REGIONAL_SECRET },
          body: JSON.stringify({ userIds: Array(101).fill(user.id) }),
        })
      ).status,
    ).toBe(400);
  });
  it("refuses unauthenticated redemption, wrong proof, expired codes and untrusted destinations", async () => {
    const auth = harness({
      RESEND_API_KEY: "test",
      AUTH_REGIONAL_AUTHORITY: authorityConfig,
    });
    let time = Date.now();
    auth.durable.now = () => new Date(time);
    const source = await emailSignIn(auth, "boundary@example.test");
    const verifier = "v".repeat(43);
    const code = await codeFor(auth, source, verifier);
    const exchange = (
      proof: string,
      authorization = "Bearer " + REGIONAL_SECRET,
    ) =>
      auth.call(REGIONAL_PREFIX_FOR_TEST + "exchange", {
        method: "POST",
        headers: { authorization },
        body: JSON.stringify({ code, verifier: proof }),
      });
    expect((await exchange(verifier, "Bearer wrong-secret")).status).toBe(401);
    expect((await exchange("x".repeat(43))).status).toBe(401);
    expect((await exchange(verifier)).status).toBe(200);
    const expired = await codeFor(auth, source, verifier);
    time += 60_001;
    expect(
      (
        await auth.call(REGIONAL_PREFIX_FOR_TEST + "exchange", {
          method: "POST",
          headers: { authorization: "Bearer " + REGIONAL_SECRET },
          body: JSON.stringify({ code: expired, verifier }),
        })
      ).status,
    ).toBe(401);
    const hostile = await auth.durable.fetch(
      new Request(
        "https://attacker.test" +
          REGIONAL_PREFIX_FOR_TEST +
          "authorize?state=" +
          "s".repeat(43) +
          "&challenge=" +
          "c".repeat(43),
        { headers: { cookie: source } },
      ),
    );
    expect(hostile.status).toBe(421);
    const pinned = await auth.call(
      REGIONAL_PREFIX_FOR_TEST +
        "authorize?state=" +
        "s".repeat(43) +
        "&challenge=" +
        "c".repeat(43) +
        "&return=https://attacker.test",
      { cookie: source },
    );
    expect(new URL(pinned.headers.get("location")!).origin).toBe(
      REGIONAL_ORIGIN,
    );
    const plain = harness();
    expect(
      (await plain.call(REGIONAL_PREFIX_FOR_TEST + "authorize")).status,
    ).toBe(404);
  });

  it.each([
    ["/editor?project=draft#cell", "/editor?project=draft#cell"],
    ["https://attacker.test/", "/"],
    ["//attacker.test/", "/"],
    ["/\\attacker.test/", "/"],
    ["/api/auth/logout", "/"],
    ["/" + "x".repeat(2048), "/"],
  ])(
    "binds the regional continuation %s across a restart",
    async (requested, expected) => {
      const { RegionalSessionDO } = await import("./regional-session");
      const auth = harness({
        RESEND_API_KEY: "test",
        AUTH_REGIONAL_AUTHORITY: authorityConfig,
      });
      const source = await emailSignIn(auth, "continuation@example.test");
      const state = sqliteState();
      const restart = () => {
        const region = new RegionalSessionDO(
          { storage: { ...state.storage, setAlarm: async () => {} } },
          { AUTH_REGIONAL_CLIENT: authorityConfig },
        );
        region.fetchLike = (input, init) =>
          auth.durable.fetch(new Request(input, init));
        return region;
      };
      const start = await restart().fetch(
        new Request(
          REGIONAL_ORIGIN +
            REGIONAL_PREFIX_FOR_TEST +
            "start?" +
            new URLSearchParams({ return: requested! }),
        ),
      );
      const authorized = await auth.durable.fetch(
        new Request(start.headers.get("location")!, {
          headers: { cookie: source },
        }),
      );
      const callbackUrl = new URL(authorized.headers.get("location")!);
      callbackUrl.searchParams.set("return", "https://attacker.test/override");
      const callback = await restart().fetch(
        new Request(callbackUrl, {
          headers: {
            cookie:
              "icm_regional_login=" + cookieValue(start, "icm_regional_login"),
          },
        }),
      );
      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toBe(REGIONAL_ORIGIN + expected);
    },
  );

  it("refreshes authority roles by alarm, bounds offline access and invalidates revoked sessions", async () => {
    const { RegionalSessionDO } = await import("./regional-session");
    let time = Date.now();
    const auth = harness({
      RESEND_API_KEY: "test",
      AUTH_REGIONAL_AUTHORITY: authorityConfig,
      ADMIN_EMAILS: "manager@example.test",
    });
    auth.durable.now = () => new Date(time);
    const manager = await emailSignIn(auth, "manager@example.test");
    const source = await emailSignIn(auth, "lease@example.test");
    const user = (await me(auth, source))!;
    const state = sqliteState();
    let nextAlarm = 0;
    const regional = new RegionalSessionDO(
      {
        storage: {
          ...state.storage,
          setAlarm: async (at: number) => {
            nextAlarm = at;
          },
        },
      },
      { AUTH_REGIONAL_CLIENT: authorityConfig },
    );
    regional.now = () => time;
    let network = true;
    regional.fetchLike = (async (input, init) => {
      if (!network) throw new Error("offline");
      return auth.durable.fetch(new Request(input, init));
    }) as typeof fetch;
    const begin = await regional.fetch(
      new Request(
        REGIONAL_ORIGIN +
          REGIONAL_PREFIX_FOR_TEST +
          "start?return=%2Feditor%3Fproject%3Ddraft%23cell",
      ),
    );
    const authorized = await auth.durable.fetch(
      new Request(begin.headers.get("location")!, {
        headers: { cookie: source },
      }),
    );
    const callbackUrl = authorized.headers.get("location")!;
    // A foreign browser cannot consume the pending login or the authority code.
    expect((await regional.fetch(new Request(callbackUrl))).status).toBe(400);
    const pendingCookie =
      "icm_regional_login=" + cookieValue(begin, "icm_regional_login");
    const callback = await regional.fetch(
      new Request(callbackUrl, { headers: { cookie: pendingCookie } }),
    );
    expect(callback.headers.get("location")).toBe(
      REGIONAL_ORIGIN + "/editor?project=draft#cell",
    );
    const localCookie =
      "icm_regional_session=" + cookieValue(callback, "icm_regional_session");
    expect(
      (
        await regional.fetch(
          new Request(callbackUrl, { headers: { cookie: pendingCookie } }),
        )
      ).status,
    ).toBe(400);
    const localMe = async () =>
      (
        await regional.fetch(
          new Request(REGIONAL_ORIGIN + "/api/auth/me", {
            headers: { cookie: localCookie },
          }),
        )
      ).json() as Promise<{ user: SessionUser | null; authorization: string }>;
    expect((await localMe()).user?.id).toBe(user.id);
    expect(nextAlarm).toBe(time + 30_000);
    await auth.call("/api/auth/users/role", {
      method: "POST",
      cookie: manager,
      body: JSON.stringify({ email: user.email, role: "moderator" }),
    });
    expect((await localMe()).user?.role).toBe("user");
    time += 30_000;
    await regional.alarm();
    expect((await localMe()).user?.role).toBe("moderator");
    network = false;
    time += 30_000;
    await regional.alarm();
    expect((await localMe()).authorization).toBe("active");
    time += REGIONAL_LEASE_MS - 29_999;
    expect(await localMe()).toEqual({ user: null, authorization: "expired" });
    network = true;
    await regional.alarm();
    expect((await localMe()).user?.id).toBe(user.id);
    await auth.call("/api/auth/logout", { method: "POST", cookie: source });
    time += 30_000;
    await regional.alarm();
    expect((await localMe()).user).toBeNull();
  });

  it("offers existing provider login and preserves the regional continuation", async () => {
    const auth = harness({
      RESEND_API_KEY: "test",
      GOOGLE_CLIENT_ID: "google-test",
      GOOGLE_CLIENT_SECRET: "secret",
      AUTH_REGIONAL_AUTHORITY: authorityConfig,
    });
    const continuation =
      REGIONAL_PREFIX_FOR_TEST +
      "authorize?state=" +
      "s".repeat(43) +
      "&challenge=" +
      "c".repeat(43);
    const page = await auth.call(continuation);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Google");
    const begin = await auth.call(
      "/api/auth/google/start?return=" + encodeURIComponent(continuation),
    );
    const state = new URL(begin.headers.get("location")!).searchParams.get(
      "state",
    )!;
    expect(decodeURIComponent(state.slice(state.indexOf(".") + 1))).toBe(
      continuation,
    );
    auth.durable.fetchLike = (async (input) =>
      String(input).includes("/token")
        ? Response.json({ access_token: "test-token" })
        : Response.json({
            sub: "google-user",
            email: "google@example.test",
            email_verified: true,
          })) as typeof fetch;
    const callback = await auth.call(
      "/api/auth/google/callback?" +
        new URLSearchParams({ code: "test-code", state }),
      { cookie: "icm_oauth_state=" + state },
    );
    expect(callback.headers.get("location")).toBe(ORIGIN + continuation);
    const plain = harness({
      GOOGLE_CLIENT_ID: "google-test",
      GOOGLE_CLIENT_SECRET: "secret",
    });
    const oldBegin = await plain.call(
      "/api/auth/google/start?return=" + encodeURIComponent(continuation),
    );
    expect(
      new URL(oldBegin.headers.get("location")!).searchParams.get("state"),
    ).not.toContain(".");
  });
  it.each(["exchange", "alarm"])(
    "keeps local identity and cancels a callback held at %s when logging out",
    async (pauseAt) => {
      const { RegionalSessionDO } = await import("./regional-session");
      const auth = harness({
        RESEND_API_KEY: "test",
        AUTH_REGIONAL_AUTHORITY: authorityConfig,
      });
      const authorityCookie = await emailSignIn(
        auth,
        "regional-local@example.test",
      );
      const authorityUser = await me(auth, authorityCookie);
      const state = sqliteState();
      let alarmBarrier: (() => Promise<void>) | undefined;
      const regional = new RegionalSessionDO(
        {
          storage: {
            ...state.storage,
            setAlarm: async () => {
              await alarmBarrier?.();
            },
          },
        },
        { AUTH_REGIONAL_CLIENT: authorityConfig },
      );
      let network = true;
      regional.fetchLike = (async (input, init) => {
        if (!network) throw new Error("offline");
        return auth.durable.fetch(new Request(input, init));
      }) as typeof fetch;
      const begin = await regional.fetch(
        new Request(REGIONAL_ORIGIN + REGIONAL_PREFIX_FOR_TEST + "start"),
      );
      expect(begin.status).toBe(302);
      const authorized = await auth.durable.fetch(
        new Request(begin.headers.get("location")!, {
          headers: { cookie: authorityCookie },
        }),
      );
      const callback = await regional.fetch(
        new Request(authorized.headers.get("location")!, {
          headers: {
            cookie:
              "icm_regional_login=" + cookieValue(begin, "icm_regional_login"),
          },
        }),
      );
      expect(callback.status).toBe(302);
      expect(
        callback.headers
          .getSetCookie()
          .some((value) => value.startsWith("icm_session=")),
      ).toBe(false);
      const localCookie =
        "icm_regional_session=" + cookieValue(callback, "icm_regional_session");
      const env = {
        AUTH: {
          getByName: () => ({
            fetch: (input: Request | string, init?: RequestInit) =>
              regional.fetch(new Request(input, init)),
          }),
        },
      };
      network = false;
      const { loadAccountState } =
        await import("../apps/editor/src/components/account");
      const account = await loadAccountState((input, init) =>
        regional.fetch(
          new Request(new URL(String(input), REGIONAL_ORIGIN), {
            ...init,
            headers: { cookie: localCookie + "; " + authorityCookie },
          }),
        ),
      );
      expect(account.user).toEqual(authorityUser);
      expect(account.providers).toMatchObject({
        central: true,
        loginUrl: "/api/auth/regional/start",
      });
      expect(
        await sessionUserOf(
          new Request(REGIONAL_ORIGIN, { headers: { cookie: localCookie } }),
          env,
        ),
      ).toEqual(authorityUser);
      network = true;
      await regional.alarm();
      const another = await regional.fetch(
        new Request(REGIONAL_ORIGIN + REGIONAL_PREFIX_FOR_TEST + "start"),
      );
      const pending =
        "icm_regional_login=" + cookieValue(another, "icm_regional_login");
      const late = await auth.durable.fetch(
        new Request(another.headers.get("location")!, {
          headers: { cookie: authorityCookie },
        }),
      );
      let releaseExchange!: () => void;
      let exchangeStarted!: () => void;
      const heldExchange = new Promise<void>((resolve) => {
        releaseExchange = resolve;
      });
      const started = new Promise<void>((resolve) => {
        exchangeStarted = resolve;
      });
      const pause = async () => {
        exchangeStarted();
        await heldExchange;
      };
      if (pauseAt === "alarm")
        alarmBarrier = async () => {
          // Hold this callback's scheduling, not logout's independent retry alarm.
          alarmBarrier = undefined;
          await pause();
        };
      regional.fetchLike = (async (input, init) => {
        if (
          pauseAt === "exchange" &&
          new URL(String(input)).pathname.endsWith("/exchange")
        )
          await pause();
        return auth.durable.fetch(new Request(input, init));
      }) as typeof fetch;
      const inFlight = regional.fetch(
        new Request(late.headers.get("location")!, {
          headers: { cookie: pending },
        }),
      );
      await started;
      const logout = await regional.fetch(
        new Request(REGIONAL_ORIGIN + "/api/auth/logout", {
          method: "POST",
          headers: {
            cookie: localCookie + "; " + pending,
            origin: REGIONAL_ORIGIN,
          },
        }),
      );
      expect(logout.status).toBe(200);
      expect(
        logout.headers
          .getSetCookie()
          .some((value) => value.startsWith("icm_session=")),
      ).toBe(false);
      releaseExchange();
      expect((await inFlight).status).toBe(400);
      expect(
        (
          await regional.fetch(
            new Request(late.headers.get("location")!, {
              headers: { cookie: pending },
            }),
          )
        ).status,
      ).toBe(400);
      expect(
        await sessionUserOf(
          new Request(REGIONAL_ORIGIN, { headers: { cookie: localCookie } }),
          env,
        ),
      ).toBeNull();
      expect(await me(auth, authorityCookie)).toEqual(authorityUser);
    },
  );
  it("redeems once for the same identity and renews only while the source session lives", async () => {
    const auth = harness({
      RESEND_API_KEY: "test",
      AUTH_REGIONAL_AUTHORITY: authorityConfig,
    });
    const cookie = await emailSignIn(auth, "existing@example.test");
    const user = await me(auth, cookie);
    const verifier = "v".repeat(43);
    const code = await codeFor(auth, cookie, verifier);
    const exchange = () =>
      auth.call(REGIONAL_PREFIX_FOR_TEST + "exchange", {
        method: "POST",
        headers: { authorization: "Bearer " + REGIONAL_SECRET },
        body: JSON.stringify({ code, verifier }),
      });
    const result = await exchange();
    expect(result.status).toBe(200);
    const grant = (await result.json()) as {
      user: SessionUser;
      grant: string;
      expiresAt: number;
    };
    expect(grant.user).toEqual(user);
    expect((await exchange()).status).toBe(401);
    const renew = () =>
      auth.call(REGIONAL_PREFIX_FOR_TEST + "renew", {
        method: "POST",
        headers: { authorization: "Bearer " + REGIONAL_SECRET },
        body: JSON.stringify({ grant: grant.grant }),
      });
    expect((await renew()).status).toBe(200);
    await auth.call("/api/auth/logout", { method: "POST", cookie });
    expect((await renew()).status).toBe(401);
  });
  it("hands an existing authority login to the configured regional callback", async () => {
    const auth = harness({
      RESEND_API_KEY: "test",
      AUTH_REGIONAL_AUTHORITY: JSON.stringify({
        origin: ORIGIN,
        clientOrigin: REGIONAL_ORIGIN,
        secret: REGIONAL_SECRET,
      }),
    });
    const cookie = await emailSignIn(auth, "regional@example.test");
    const result = await auth.call(
      "/api/auth/regional/authorize?state=" +
        "s".repeat(43) +
        "&challenge=" +
        "c".repeat(43),
      { cookie },
    );
    expect(result.status).toBe(302);
    const target = new URL(result.headers.get("location")!);
    expect(target.origin + target.pathname).toBe(
      REGIONAL_ORIGIN + "/api/auth/regional/callback",
    );
    expect(target.searchParams.get("state")).toBe("s".repeat(43));
    expect(target.searchParams.get("code")).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  });
});
