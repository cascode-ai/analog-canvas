import { createContext, lazy, Suspense, useEffect, useState } from "react";

import { isDailyAllowanceRefusal } from "../request-failure";
import { OPEN_SIGN_IN_EVENT } from "./sign-in-request";

const AccountMenuView = /* @__PURE__ */ lazy(
  () => import("./account-menu-view"),
);

/**
 * Gallery accounts (roadmap phase G2), dark-shipped: the worker reports
 * which sign-in providers are enabled; until any secret exists the whole
 * account area renders nothing. Sessions ride an HttpOnly cookie, so the
 * client only ever sees the public profile from `/api/auth/me`.
 */

export interface SessionUser {
  id: string;
  displayName: string;
  email: string | null;
  provider: string;
  /** "user" or "moderator" (appointed by the super-admin). */
  role: string;
  isAdmin: boolean;
  /** An AI account's seat, such as ai-designer-1. */
  seat?: string;
  /** Site Owner access opens the Data tab. */
  isOwner?: boolean;
  /** The Admin who switched this browser to the AI account, and can switch back. */
  switchedFrom?: { displayName: string };
}

export interface AuthProviders {
  github: boolean;
  google: boolean;
  email: boolean;
  central?: boolean;
  loginUrl?: string;
  accountDeletion?: boolean;
}

/** The server can enable only the local, browser-bound regional handoff. */
export function centralLoginUrl(providers: AuthProviders): string | null {
  return providers.central === true &&
    providers.loginUrl === "/api/auth/regional/start"
    ? providers.loginUrl
    : null;
}

export function hasSignIn(providers: AuthProviders): boolean {
  return Boolean(
    centralLoginUrl(providers) ||
    providers.github ||
    providers.google ||
    providers.email,
  );
}

export interface AccountState {
  providers: AuthProviders;
  user: SessionUser | null;
  /** The session remains authoritative when sign-in discovery is unavailable. */
  providerDiscoveryFailed?: true;
}

/** The page's initial read, consumed by the persistent editor chrome. */
export const AccountStatePreload =
  /* @__PURE__ */ createContext<Promise<AccountState> | null>(null);

const NO_PROVIDERS: AuthProviders = {
  github: false,
  google: false,
  email: false,
};

const SESSION_CACHE_MS = 30_000;
type SessionUserResult =
  { available: true; user: SessionUser | null } | { available: false };
const sessionRequests = /* @__PURE__ */ new WeakMap<
  typeof fetch,
  { expiresAt: number; request: Promise<SessionUserResult> }
>();

export function cacheSessionUser(
  fetchLike: typeof fetch,
  user: SessionUser | null,
): void {
  sessionRequests.set(fetchLike, {
    expiresAt: Date.now() + SESSION_CACHE_MS,
    request: Promise.resolve({ available: true, user }),
  });
}

/** The signed-in user, or null (also on any failure). */
export async function fetchSessionUser(
  fetchLike: typeof fetch = fetch,
): Promise<SessionUser | null> {
  const result = await readSessionUser(fetchLike);
  return result.available ? result.user : null;
}

/** A failed revalidation does not establish that an existing user signed out. */
export async function readSessionUser(
  fetchLike: typeof fetch = fetch,
  fresh: boolean | "authority" = false,
): Promise<SessionUserResult> {
  const cached = sessionRequests.get(fetchLike);
  if (!fresh && cached && cached.expiresAt > Date.now()) return cached.request;
  const request = (async (): Promise<SessionUserResult> => {
    try {
      const response = await fetchLike("/api/auth/me", {
        ...(fresh === "authority"
          ? { headers: { "X-Canvas-Account": "refresh" } }
          : {}),
        credentials: "same-origin",
      });
      if (!response.ok) return { available: false };
      const payload = (await response.json()) as { user?: SessionUser | null };
      return { available: true, user: payload.user ?? null };
    } catch {
      return { available: false };
    }
  })();
  sessionRequests.set(fetchLike, {
    expiresAt: Date.now() + SESSION_CACHE_MS,
    request,
  });
  return request;
}

/**
 * The signed-in account's id read afresh: null when signed out, undefined
 * when the session cannot be read.
 */
export async function readSignedInAccount(
  fetchLike: typeof fetch = fetch,
): Promise<string | null | undefined> {
  const session = await readSessionUser(fetchLike, true);
  return session.available ? (session.user?.id ?? null) : undefined;
}

/**
 * The page's session is another now: signed in here, or signed out or into
 * another account from another tab. Reads it again for the whole page;
 * false when it could not be read.
 */
export async function rereadSession(
  fetchLike: typeof fetch = fetch,
): Promise<boolean> {
  const session = await readSessionUser(fetchLike, true);
  if (session.available && typeof window !== "undefined")
    window.dispatchEvent(new Event(ACCOUNT_CHANGED_EVENT));
  return session.available;
}

async function readAuthProviders(
  fetchLike: typeof fetch,
): Promise<AuthProviders | null> {
  try {
    const response = await fetchLike("/api/auth/providers", {
      credentials: "same-origin",
    });
    if (!response.ok) return null;
    const providers = (await response.json()) as Partial<AuthProviders> | null;
    if (
      !providers ||
      typeof providers !== "object" ||
      typeof providers.github !== "boolean" ||
      typeof providers.google !== "boolean" ||
      typeof providers.email !== "boolean" ||
      (providers.central !== undefined &&
        typeof providers.central !== "boolean") ||
      (providers.accountDeletion !== undefined &&
        typeof providers.accountDeletion !== "boolean") ||
      (providers.central === true &&
        !centralLoginUrl(providers as AuthProviders))
    )
      return null;
    return providers as AuthProviders;
  } catch {
    return null;
  }
}

/** Sign-in discovery cannot invalidate a separately confirmed session. */
export async function loadAccountState(
  fetchLike: typeof fetch = fetch,
  fresh = false,
): Promise<AccountState> {
  const providersRequest = readAuthProviders(fetchLike);
  const userRequest = readSessionUser(
    fetchLike,
    fresh ? "authority" : false,
  ).then((session) => (session.available ? session.user : null));
  const [providers, user] = await Promise.all([providersRequest, userRequest]);
  return providers
    ? { providers, user }
    : { providers: NO_PROVIDERS, user, providerDiscoveryFailed: true };
}

/** What asking for, or typing, an emailed sign-in code came to. */
export type EmailCodeResult = { ok: true } | { ok: false; message: string };

/** Emails a six-digit sign-in code to `email`. */
export async function requestEmailCode(
  email: string,
  fetchLike: typeof fetch = fetch,
): Promise<EmailCodeResult> {
  try {
    const response = await fetchLike("/api/auth/email/start", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
    });
    if (response.status === 202) return { ok: true };
    if (await isDailyAllowanceRefusal(response))
      return { ok: false, message: "Daily limit reached — try tomorrow." };
    if (response.status === 400)
      return { ok: false, message: "That email address looks invalid." };
    return { ok: false, message: "Could not send the code — try again later." };
  } catch {
    return { ok: false, message: "Could not send the code — try again later." };
  }
}

/**
 * Signs this browser in with the code emailed to `email`; the session
 * cookie comes back with the answer.
 */
export async function verifyEmailCode(
  email: string,
  code: string,
  fetchLike: typeof fetch = fetch,
): Promise<EmailCodeResult> {
  try {
    const response = await fetchLike("/api/auth/email/verify", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, code }),
    });
    if (response.ok) return { ok: true };
    const payload = (await response.json().catch(() => ({}))) as {
      error?: string;
      attemptsLeft?: number;
    };
    if (payload.error === "too-many-attempts")
      return {
        ok: false,
        message: "Too many wrong codes — send a new one.",
      };
    if (payload.error === "expired-code")
      return {
        ok: false,
        message: "That code has expired or was used — send a new one.",
      };
    if (payload.error === "invalid-code")
      return {
        ok: false,
        message:
          payload.attemptsLeft === undefined
            ? "Enter the 6-digit code from the email."
            : `That code is not right — ${payload.attemptsLeft} ${payload.attemptsLeft === 1 ? "try" : "tries"} left.`,
      };
    return { ok: false, message: "Could not sign in — try again." };
  } catch {
    return { ok: false, message: "Could not sign in — try again." };
  }
}

export async function renameAccount(
  displayName: string,
  fetchLike: typeof fetch = fetch,
): Promise<SessionUser | null> {
  try {
    const response = await fetchLike("/api/auth/profile", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName }),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { user?: SessionUser };
    return payload.user ?? null;
  } catch {
    return null;
  }
}

export type DeletedAccountCounts = {
  circuits: number;
  likes: number;
  projects: number;
  components: number;
};
export type AccountDeletionProgress = {
  requestId: string;
  overseas: "pending" | "complete";
  cn: "pending" | "complete";
};
export type DeleteAccountResult =
  | { ok: true; deleted: DeletedAccountCounts }
  | { ok: true; deletion: AccountDeletionProgress }
  | { ok: false; message: string; missing?: true };

/** Deletes the signed-in account and everything the site keeps for it. */
export async function deleteAccount(
  fetchLike: typeof fetch = fetch,
  receipt?: { requestId: string; statusOnly?: true },
): Promise<DeleteAccountResult> {
  try {
    const response = await fetchLike("/api/auth/account/delete", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        receipt?.statusOnly
          ? receipt
          : { confirm: "delete-account", ...receipt },
      ),
    });
    if (response.ok) {
      const payload = (await response.json()) as {
        deleted?: DeletedAccountCounts;
        deletion?: AccountDeletionProgress;
      };
      const deletion = payload.deletion;
      if (
        deletion &&
        typeof deletion.requestId === "string" &&
        (!receipt || deletion.requestId === receipt.requestId) &&
        [deletion.overseas, deletion.cn].every(
          (status) => status === "pending" || status === "complete",
        )
      )
        return { ok: true, deletion };
      if (payload.deleted) return { ok: true, deleted: payload.deleted };
    }
    if (receipt?.statusOnly && response.status === 404)
      return {
        ok: false,
        missing: true,
        message: "No deletion request was recorded.",
      };
    if (response.status === 401)
      return { ok: false, message: "You are signed out. Sign in again." };
    return {
      ok: false,
      message: receipt
        ? "Could not confirm the deletion status. Try again in a moment."
        : "Could not delete the account. You are still signed in; try again in a moment.",
    };
  } catch {
    return {
      ok: false,
      message: receipt
        ? "Could not reach the site to confirm the deletion status."
        : "Could not reach the site. You are still signed in; try again in a moment.",
    };
  }
}

/** Switches this browser back from an AI account to the Owner's own. */
async function returnToOwner(
  fetchLike: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await fetchLike("/api/auth/ai-accounts/return", {
      method: "POST",
      credentials: "same-origin",
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function signOut(
  fetchLike: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await fetchLike("/api/auth/logout", {
      method: "POST",
      credentials: "same-origin",
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** Fired on the page after the account changes, so the header reads it again. */
export const ACCOUNT_CHANGED_EVENT = "icm-account-changed";

/** The first letter a name starts with, for the round mark beside it. */
export function accountInitial(name: string): string {
  return [...name.trim()][0]?.toUpperCase() ?? "?";
}

export interface AccountMenuViewProps {
  state: AccountState;
  notice: string | null;
  /** Where a drawing is open, the account opens in a new tab beside it. */
  inEditor?: boolean;
  /** The editor can resume an already-open workspace instead of replaying its entry link. */
  signInReturnTo?: string | undefined;
  /** Emails a sign-in code. */
  onEmailStart: (email: string) => Promise<EmailCodeResult>;
  /** Signs in with the emailed code. */
  onEmailVerify: (email: string, code: string) => Promise<EmailCodeResult>;
  /** Switches a browser the Owner switched to an AI account back. */
  onReturnToOwner: () => void;
}

/** Self-loading account area shared by Gallery and Editor chrome. */
export function AccountMenu({
  inEditor = false,
  signInReturnTo,
  alwaysVisible = false,
  preload = null,
}: {
  /** Where a drawing is open, the account opens in a new tab beside it. */
  inEditor?: boolean;
  signInReturnTo?: string | undefined;
  /** Keep the account affordance mounted while identity data is loading. */
  alwaysVisible?: boolean;
  /** Reuse the page's initial request only in its persistent account menu. */
  preload?: Promise<AccountState> | null;
}) {
  const [state, setState] = useState<AccountState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (new URLSearchParams(window.location.search).get("auth") === "failed") {
      setNotice("Sign-in failed — try again.");
      window.history.replaceState(null, "", window.location.pathname);
    }
    const show = (request: Promise<AccountState>) =>
      void request.then((next) => {
        if (!cancelled) setState(next);
      });
    const load = () => show(loadAccountState());
    const revalidate = () =>
      void readSessionUser(fetch, true).then((session) => {
        if (!cancelled && session.available)
          setState((previous) =>
            previous ? { ...previous, user: session.user } : previous,
          );
      });
    show(preload ?? loadAccountState());
    window.addEventListener(ACCOUNT_CHANGED_EVENT, load);
    window.addEventListener(OPEN_SIGN_IN_EVENT, revalidate);
    return () => {
      cancelled = true;
      window.removeEventListener(ACCOUNT_CHANGED_EVENT, load);
      window.removeEventListener(OPEN_SIGN_IN_EVENT, revalidate);
    };
  }, [preload]);

  if (!state) return alwaysVisible ? <AccountMenuFallback /> : null;
  if (alwaysVisible && !state.user && !hasSignIn(state.providers)) {
    return <AccountMenuFallback />;
  }
  return (
    <Suspense fallback={null}>
      <AccountMenuView
        state={state}
        notice={notice}
        inEditor={inEditor}
        signInReturnTo={signInReturnTo}
        onEmailStart={(email) => requestEmailCode(email)}
        onEmailVerify={async (email, code) => {
          const result = await verifyEmailCode(email, code);
          // Signed in: the page starts over with the session, as a GitHub or
          // Google sign-in returns to a freshly loaded page. An open drawing
          // stays as it is, and the browser asks nothing about leaving (#3171).
          if (result.ok && !(inEditor && (await rereadSession())))
            window.location.reload();
          return result;
        }}
        onReturnToOwner={() => {
          // Back, or signed out when the way back had gone: either way the
          // page starts over with what the browser now is.
          void returnToOwner().then(() => window.location.reload());
        }}
      />
    </Suspense>
  );
}

function AccountMenuFallback() {
  return (
    <details className="account-signin account-menu-fallback">
      <summary aria-label="Account menu">
        <span aria-hidden="true">⋯</span>
      </summary>
      <div className="account-popover">
        <div className="account-menu-identity">
          <strong>Account</strong>
          <span>Sign in to manage your account.</span>
        </div>
      </div>
    </details>
  );
}
