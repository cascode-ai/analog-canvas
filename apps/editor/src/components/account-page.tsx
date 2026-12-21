import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import "../styles/gallery-entry.css";

import {
  ACCOUNT_CHANGED_EVENT,
  accountInitial,
  cacheSessionUser,
  deleteAccount,
  type AccountState,
  renameAccount,
  signOut,
  type AccountDeletionProgress,
  type DeletedAccountCounts,
  type DeleteAccountResult,
  type SessionUser,
} from "./account";
import { PortfolioSettings } from "./portfolio-settings";
import { AiAccountsContent } from "./ai-accounts";
import { AccountGalleryPresentation } from "./account-gallery-presentation";
import { StatisticsContent } from "./gallery-stats";
import { GalleryChrome } from "./gallery-chrome";
import { ModerationContent } from "./moderation";
import { OwnerDataContent } from "./owner-data";
import { AgentAccessSection } from "./agent-access";
import { MySubmissionsContent } from "./my-submissions";
import { usePageTitle } from "../app/use-page-title";
import { useProfileEpoch } from "./portfolio-visibility";

const PortfolioRoute = lazy(() => import("./portfolio-route"));

const ShelfWall = lazy(() =>
  import("./shelf-wall").then((module) => ({ default: module.ShelfWall })),
);

const DELETION_RECEIPT = "canvas-account-deletion-receipt";

function readDeletionReceipt(): string | null {
  try {
    return window.localStorage.getItem(DELETION_RECEIPT);
  } catch {
    return null;
  }
}

function saveDeletionReceipt(receipt: string | null) {
  try {
    if (receipt) window.localStorage.setItem(DELETION_RECEIPT, receipt);
    else window.localStorage.removeItem(DELETION_RECEIPT);
  } catch {
    // The current page can still poll if storage is unavailable.
  }
}

function deletionComplete(deletion: AccountDeletionProgress): boolean {
  return deletion.cn === "complete" && deletion.overseas === "complete";
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function signedInWith(user: SessionUser): string {
  if (user.seat) return `AI account ${user.seat}`;
  const provider =
    user.provider === "github"
      ? "GitHub"
      : user.provider === "google"
        ? "Google"
        : "email";
  return `Signed in with ${provider}`;
}

/**
 * Deleting an account says exactly what goes and that it cannot come back,
 * and goes ahead only once the name is typed. Afterwards it says what went.
 */
export function AccountDeleteDialog({
  user,
  onDelete,
  onClose,
  onDone,
}: {
  user: SessionUser;
  onDelete: () => Promise<DeleteAccountResult>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleted, setDeleted] = useState<DeletedAccountCounts | null>(null);
  const [typed, setTyped] = useState("");
  const input = useRef<HTMLInputElement | null>(null);
  const done = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    (deleted ? done : input).current?.focus();
  }, [deleted]);
  const confirmed = typed.trim() === user.displayName.trim();
  const confirm = async () => {
    if (!confirmed) return;
    setBusy(true);
    setError(null);
    const result = await onDelete();
    setBusy(false);
    if (!result.ok) setError(result.message);
    else if ("deleted" in result) setDeleted(result.deleted);
  };
  return createPortal(
    <div
      className="account-delete-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget && !busy && !deleted)
          onClose();
      }}
    >
      <section
        className="account-delete-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-delete-title"
        data-testid="account-delete-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || busy) return;
          event.preventDefault();
          if (deleted) onDone();
          else onClose();
        }}
      >
        {deleted ? (
          <>
            <h2 id="account-delete-title">Account deleted</h2>
            <p>
              Your account and everything kept for it are gone:{" "}
              {plural(deleted.circuits, "published circuit")},{" "}
              {plural(deleted.projects, "Cloud Project")},{" "}
              {plural(deleted.components, "shared component")} and{" "}
              {plural(deleted.likes, "like")}.
            </p>
            <div className="account-delete-actions">
              <button
                type="button"
                ref={done}
                className="account-delete-done"
                onClick={onDone}
              >
                OK
              </button>
            </div>
          </>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void confirm();
            }}
          >
            <h2 id="account-delete-title">Delete your account?</h2>
            <p>
              This permanently deletes <strong>{user.displayName}</strong>
              {user.email ? ` (${user.email})` : ""} and everything the site
              keeps for it:
            </p>
            <ul>
              <li>your Cloud Projects and their saved versions;</li>
              <li>
                the circuits you published to the Gallery, with their history;
              </li>
              <li>the components you shared;</li>
              <li>your likes, your display name and your sign-in.</li>
            </ul>
            <p className="account-delete-hint">
              It cannot be undone, so export anything you want to keep first.
              Drawings kept only in this browser stay.
            </p>
            <label className="account-delete-typed">
              <span>
                Type <strong>{user.displayName}</strong> to confirm
              </span>
              <input
                ref={input}
                autoComplete="off"
                data-testid="account-delete-typed"
                value={typed}
                onChange={(event) => setTyped(event.currentTarget.value)}
              />
            </label>
            {error ? (
              <p className="account-delete-error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="account-delete-actions">
              <button type="button" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button
                type="submit"
                className="account-delete-confirm"
                data-testid="account-delete-confirm"
                disabled={busy || !confirmed}
              >
                {busy ? "Deleting…" : "Delete account"}
              </button>
            </div>
          </form>
        )}
      </section>
    </div>,
    document.body,
  );
}

export type AccountTab =
  | "profile"
  | "statistics"
  | "projects"
  | "moderation"
  | "data"
  | "ai"
  | "settings";

const TAB_LABELS: Record<AccountTab, string> = {
  profile: "Profile",
  statistics: "Statistics",
  projects: "Cloud Projects",
  moderation: "Moderation",
  data: "Data",
  ai: "AI Accounts",
  settings: "Settings",
};

/**
 * Profile includes management of submitted circuits.
 * Admins manage moderators and AI accounts. Moderators work on each circuit.
 * Only site Owners can open Data.
 */
export function accountTabs(user: SessionUser): AccountTab[] {
  return [
    "profile",
    "statistics",
    "projects",
    ...(user.isAdmin ? (["moderation"] as const) : []),
    ...(user.isOwner ? (["data"] as const) : []),
    ...(user.isAdmin ? (["ai"] as const) : []),
    "settings",
  ];
}

/** The tab a link names (`?tab=…`), or the profile. */
export function accountTabFromSearch(search: string): AccountTab {
  const tab = new URLSearchParams(search).get("tab");
  return tab === "statistics" ||
    tab === "projects" ||
    tab === "moderation" ||
    tab === "data" ||
    tab === "ai" ||
    tab === "settings"
    ? tab
    : "profile";
}

interface AccountActions {
  deletionUnavailableReason?: string;
  /** Whether the site took the name. */
  onRename: (displayName: string) => Promise<boolean>;
  onSignOut: () => void;
  onDeleteAccount: () => Promise<DeleteAccountResult>;
  onDeleted: () => void;
}

/** Display name, signing out and, last, deleting the account. */
function AccountSettings({
  user,
  active,
  deletionUnavailableReason: limitation,
  onRename,
  onSignOut,
  onDeleteAccount,
  onDeleted,
}: AccountActions & { user: SessionUser; active: boolean }) {
  const deletionUnavailableReason = user.isOwner
    ? "Revoke Owner access before deleting this account."
    : limitation;
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState(user.displayName);
  const [nameState, setNameState] = useState<"saving" | "failed" | null>(null);
  const [deleting, setDeleting] = useState(false);
  const closeRename = () => {
    setRenaming(false);
    setNameState(null);
  };
  // The form closes once the site took the name; until then it keeps it.
  const saveName = async () => {
    const name = draftName.trim();
    if (name && name !== user.displayName) {
      setNameState("saving");
      if (!(await onRename(name))) {
        setNameState("failed");
        return;
      }
    }
    closeRename();
  };
  return (
    <div className="account-settings">
      <section
        className="account-settings-group"
        aria-labelledby="account-profile-group"
      >
        <div className="account-settings-group-heading">
          <h3 id="account-profile-group">Profile and public page</h3>
          <p>Identity, public links and the profile visitors can see.</p>
        </div>
        <section
          className="account-page-section"
          aria-labelledby="account-profile"
        >
          <h3 id="account-profile">Profile</h3>
          {renaming ? (
            <form
              className="account-page-rename"
              onSubmit={(event) => {
                event.preventDefault();
                void saveName();
              }}
            >
              <label htmlFor="account-rename-input">Display name</label>
              <input
                id="account-rename-input"
                className="account-rename-input"
                autoComplete="off"
                data-testid="account-rename-input"
                value={draftName}
                maxLength={40}
                autoFocus
                onChange={(event) => setDraftName(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") return;
                  setDraftName(user.displayName);
                  closeRename();
                }}
              />
              {nameState === "failed" ? (
                <p className="account-delete-error" role="alert">
                  Could not save your display name. Try again.
                </p>
              ) : null}
              <div className="account-page-actions">
                <button
                  type="button"
                  onClick={() => {
                    setDraftName(user.displayName);
                    closeRename();
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="account-page-primary"
                  disabled={!draftName.trim() || nameState === "saving"}
                >
                  Save
                </button>
              </div>
            </form>
          ) : (
            <div className="account-page-row">
              <div>
                <span className="account-page-label">Display name</span>
                <span className="account-page-value">{user.displayName}</span>
              </div>
              {/* An AI account's name is its model's, kept with its seat. */}
              {user.seat ? null : (
                <button
                  type="button"
                  data-testid="account-rename"
                  onClick={() => {
                    setDraftName(user.displayName);
                    setRenaming(true);
                  }}
                >
                  Change
                </button>
              )}
            </div>
          )}
          <p className="account-page-note">
            Shown on the circuits you publish.
          </p>
        </section>
        {active && (
          <PortfolioSettings
            key={user.id}
            account={user.id}
            seat={!!user.seat}
          />
        )}
      </section>

      <section
        className="account-settings-group"
        aria-labelledby="account-access-group"
      >
        <div className="account-settings-group-heading">
          <h3 id="account-access-group">Security and access</h3>
          <p>
            Trusted devices, API tokens and administrator presentation controls.
          </p>
        </div>
        {/* Only a person's own account holds API tokens, never an AI account
            a browser was switched to; both list their trusted devices. */}
        <AgentAccessSection
          key={user.id}
          withTokens={!user.seat}
          owner={user.isOwner === true}
        />
        {active && user.isAdmin ? <AccountGalleryPresentation /> : null}
      </section>

      <section
        className="account-settings-group"
        aria-labelledby="account-session-group"
      >
        <div className="account-settings-group-heading">
          <h3 id="account-session-group">Session and account lifecycle</h3>
          <p>Sign out of this browser or permanently remove the account.</p>
        </div>
        <section
          className="account-page-section"
          aria-labelledby="account-session"
        >
          <h3 id="account-session">Sign out</h3>
          <div className="account-page-row">
            <span className="account-page-note">
              Signs this browser out. Drawings kept in it stay.
            </span>
            <button
              type="button"
              data-testid="account-signout"
              onClick={onSignOut}
            >
              Sign out
            </button>
          </div>
        </section>

        {/* An AI account is the Owner's, listed in the Worker's AI_SEATS: a
            browser switched to it does not delete it. */}
        {user.seat ? null : (
          <section
            className="account-page-section account-page-danger"
            aria-labelledby="account-danger"
          >
            <h3 id="account-danger">Delete account</h3>
            <div className="account-page-row">
              <span className="account-page-note">
                {deletionUnavailableReason ??
                  "Permanently deletes this account and everything the site keeps for it. You will be asked to type your name."}
              </span>
              <button
                type="button"
                className="account-page-delete"
                data-testid="account-delete"
                aria-haspopup="dialog"
                disabled={!!deletionUnavailableReason}
                onClick={() => setDeleting(true)}
              >
                Delete account…
              </button>
            </div>
          </section>
        )}
      </section>

      {deleting && !deletionUnavailableReason ? (
        <AccountDeleteDialog
          user={user}
          onDelete={onDeleteAccount}
          onClose={() => setDeleting(false)}
          onDone={onDeleted}
        />
      ) : null}
    </div>
  );
}

/**
 * The account, laid out as a dashboard: who is signed in and the tabs at the
 * left, the open tab at the right. It opens on the account's own profile,
 * as others see it, with its management list one section away.
 */
export function AccountDashboard({
  user,
  initialTab = "profile",
  ...actions
}: AccountActions & { user: SessionUser; initialTab?: AccountTab }) {
  const tabs = accountTabs(user);
  const [tab, setTab] = useState<AccountTab>(
    tabs.includes(initialTab) ? initialTab : "profile",
  );
  const [visited, setVisited] = useState<AccountTab[]>([
    tabs.includes(initialTab) ? initialTab : "profile",
  ]);
  const select = (next: AccountTab) => {
    setVisited((current) =>
      current.includes(next) ? current : [...current, next],
    );
    setTab(next);
    // The address names the open tab, so a reload or a link returns to it.
    try {
      const url = new URL(window.location.href);
      if (next === "profile") url.searchParams.delete("tab");
      else url.searchParams.set("tab", next);
      // A profile section (`#insights`) belongs to the profile tab alone.
      if (next !== "profile") url.hash = "";
      window.history.replaceState(window.history.state, "", url);
    } catch {
      // A sandboxed frame may refuse; the tab is open either way.
    }
  };
  const role = user.isOwner
    ? { label: "Owner", testId: "account-owner" }
    : user.isAdmin
      ? { label: "Admin", testId: "account-admin" }
      : user.role === "moderator"
        ? { label: "Moderator", testId: "account-mod" }
        : null;
  return (
    <div className="account-dashboard">
      <aside className="account-dashboard-side">
        <div className="account-dashboard-identity">
          <span className="account-page-avatar" aria-hidden="true">
            {accountInitial(user.displayName)}
          </span>
          <div>
            <h1 data-testid="account-menu-name">{user.displayName}</h1>
            <p>
              {signedInWith(user)}
              {user.email ? <span> · {user.email}</span> : null}
            </p>
            {role ? (
              <span className="account-owner-badge" data-testid={role.testId}>
                {role.label}
              </span>
            ) : null}
          </div>
        </div>
        <nav
          className="account-dashboard-tabs"
          role="tablist"
          aria-label="Account"
        >
          {tabs.map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              data-testid={`account-tab-${id}`}
              onClick={() => select(id)}
            >
              {TAB_LABELS[id]}
            </button>
          ))}
        </nav>
      </aside>
      {visited
        .filter((id) => tabs.includes(id))
        .map((id) => (
          <section
            key={id}
            hidden={tab !== id}
            className="account-dashboard-main"
            role="tabpanel"
            aria-label={TAB_LABELS[id]}
            data-testid={`account-panel-${id}`}
          >
            {id === "profile" ? null : <h2>{TAB_LABELS[id]}</h2>}
            {id === "profile" ? (
              <AccountProfile onEditProfile={() => select("settings")} />
            ) : id === "statistics" ? (
              <StatisticsContent />
            ) : id === "projects" ? (
              <Suspense
                fallback={
                  <p className="gallery-status" data-testid="shelf-loading">
                    Loading your Cloud Projects…
                  </p>
                }
              >
                <ShelfWall />
              </Suspense>
            ) : id === "moderation" ? (
              <ModerationContent isAdmin={user.isAdmin} />
            ) : id === "data" ? (
              <OwnerDataContent isAdmin={user.isAdmin} />
            ) : id === "ai" ? (
              <AiAccountsContent />
            ) : (
              <AccountSettings user={user} active={tab === id} {...actions} />
            )}
          </section>
        ))}
    </div>
  );
}

/**
 * The signed-in account's public profile, with its own circuits' management
 * list as one section: the account reads its handle, which the profile
 * address uses, and a changed profile reads it again.
 */
function AccountProfile({ onEditProfile }: { onEditProfile: () => void }) {
  const epoch = useProfileEpoch();
  const [username, setUsername] = useState<string | null>();
  useEffect(() => {
    let active = true;
    void import("./portfolio-route");
    void fetch("/api/auth/portfolio", { cache: "no-store" })
      .then((response) =>
        response.ok
          ? (response.json() as Promise<{ username?: string }>)
          : null,
      )
      .then(
        (data) => active && setUsername(data?.username || null),
        // A failed reread keeps the profile shown.
        () => active && setUsername((shown) => shown ?? null),
      );
    return () => {
      active = false;
    };
  }, [epoch]);
  if (username === undefined)
    return <p className="gallery-status">Loading your profile…</p>;
  // Without a profile the account still manages what it submitted.
  if (!username) return <MySubmissionsContent />;
  return (
    <Suspense
      fallback={<p className="gallery-status">Loading your profile…</p>}
    >
      <PortfolioRoute
        username={username}
        embedded
        onEditProfile={onEditProfile}
      />
    </Suspense>
  );
}

type AccountPageState =
  | { status: "loading" }
  | { status: "signed-out" }
  | {
      status: "ready";
      user: SessionUser;
      coordinatedDeletion: boolean;
      deletionUnavailableReason?: string;
    };

/** `/account`: the signed-in account's own page. */
export function AccountPage({ initial }: { initial: Promise<AccountState> }) {
  usePageTitle("Account");
  const [state, setState] = useState<AccountPageState>({ status: "loading" });
  const [signOutFailed, setSignOutFailed] = useState(false);
  const [receipt, setReceipt] = useState(readDeletionReceipt);
  const [pollGeneration, retryPoll] = useState(0);
  const [pollPaused, setPollPaused] = useState(false);
  const [deletion, setDeletion] = useState<AccountDeletionProgress | null>(
    null,
  );
  const attempted = useRef<{ requestId: string; userId: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void initial.then(({ user, providers, providerDiscoveryFailed }) => {
      const deletionUnavailableReason = providerDiscoveryFailed
        ? "Account deletion is temporarily unavailable. Reload to try again."
        : providers.central === true && providers.accountDeletion !== true
          ? "Account deletion is unavailable in the domestic trial."
          : undefined;
      if (!cancelled)
        setState(
          user
            ? {
                status: "ready",
                user,
                coordinatedDeletion: providers.accountDeletion === true,
                ...(deletionUnavailableReason
                  ? { deletionUnavailableReason }
                  : {}),
              }
            : { status: "signed-out" },
        );
    });
    return () => {
      cancelled = true;
    };
  }, [initial]);
  useEffect(() => {
    if (!receipt) return;
    setPollPaused(false);
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let misses = 0;
    const check = async () => {
      const result = await deleteAccount(fetch, {
        requestId: receipt,
        statusOnly: true,
      });
      if (cancelled) return;
      if (result.ok && "deletion" in result) {
        setDeletion(result.deletion);
        const attempt = attempted.current;
        if (attempt?.requestId === receipt) {
          cacheSessionUser(fetch, null);
          setState((current) =>
            current.status === "ready" && current.user.id === attempt.userId
              ? { status: "signed-out" }
              : current,
          );
        }
        if (deletionComplete(result.deletion)) return;
      } else if (!result.ok && result.missing && ++misses === 4) {
        // A lost submission response can race the first status reads.
        // Keep the receipt available when the Account page is reopened.
        setPollPaused(true);
        return;
      }
      timer = setTimeout(() => {
        void check();
      }, 15_000);
    };
    void check();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [receipt, pollGeneration]);

  return (
    <main className="review-shell account-shell" data-testid="account-page">
      <GalleryChrome
        account={initial}
        subtitle="Account"
        editorHref="/editor?resume=1"
      />
      <div className="page-body account-page-body">
        {signOutFailed ? (
          <p className="gallery-status" role="alert">
            Sign-out could not be confirmed in every region. Please try Sign out
            again.
          </p>
        ) : null}
        {deletion ? (
          <p className="gallery-status" role="status">
            {deletionComplete(deletion)
              ? "Account deletion is complete in both regions. Earlier backups expire separately."
              : `Sign-in is revoked. Overseas cleanup ${deletion.overseas}. China cleanup ${deletion.cn}.`}
          </p>
        ) : receipt ? (
          <p className="gallery-status" role="status">
            {pollPaused
              ? "Deletion has not been confirmed. Reopen Account to check again."
              : "Checking account deletion status…"}
          </p>
        ) : null}
        {state.status === "loading" ? (
          <p className="gallery-status">Loading your account…</p>
        ) : state.status === "signed-out" ? (
          <p className="gallery-status" data-testid="account-signed-out">
            Sign in (top right) to see your account.
          </p>
        ) : (
          <AccountDashboard
            key={JSON.stringify([
              state.user.id,
              state.user.isAdmin,
              state.user.isOwner,
            ])}
            user={state.user}
            {...(state.deletionUnavailableReason
              ? {
                  deletionUnavailableReason: state.deletionUnavailableReason,
                }
              : {})}
            initialTab={accountTabFromSearch(window.location.search)}
            onRename={async (displayName) => {
              const user = await renameAccount(displayName);
              if (!user) return false;
              cacheSessionUser(fetch, user);
              setState({ ...state, user });
              window.dispatchEvent(new Event(ACCOUNT_CHANGED_EVENT));
              return true;
            }}
            onSignOut={() => {
              setSignOutFailed(false);
              void signOut().then((succeeded) => {
                if (!succeeded) {
                  setSignOutFailed(true);
                  return;
                }
                cacheSessionUser(fetch, null);
                window.location.assign("/");
              });
            }}
            onDeleteAccount={async () => {
              const attempt = state.coordinatedDeletion
                ? attempted.current?.userId === state.user.id
                  ? attempted.current
                  : { requestId: crypto.randomUUID(), userId: state.user.id }
                : null;
              if (attempt) {
                attempted.current = attempt;
                saveDeletionReceipt(attempt.requestId);
              }
              const result = await deleteAccount(
                fetch,
                attempt ? { requestId: attempt.requestId } : undefined,
              );
              if (attempt) {
                setReceipt(attempt.requestId);
                retryPoll((generation) => generation + 1);
              }
              if (result.ok) {
                cacheSessionUser(fetch, null);
                if ("deletion" in result) {
                  saveDeletionReceipt(result.deletion.requestId);
                  setReceipt(result.deletion.requestId);
                  setDeletion(result.deletion);
                  setState({ status: "signed-out" });
                }
              }
              return result;
            }}
            onDeleted={() => window.location.assign("/")}
          />
        )}
      </div>
    </main>
  );
}
