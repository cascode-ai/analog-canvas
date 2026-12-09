import { useEffect, useState } from "react";
import { dateLabel } from "../date-label";

/** One API token as the server lists it (#1769); never its secret. */
export interface OwnerTokenRow {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** Where the dataset import (`pnpm gallery:import-batches --post`) reads it. */
const OWNER_TOKEN_FILE = "~/.config/analog-canvas/owner-token";

const day = (iso: string) => iso.slice(0, 10);

/** The label a new token takes: this computer's kind and today, `Mac 2026-11-06`. */
export function defaultTokenLabel(
  platform: string,
  today = new Date().toISOString(),
): string {
  const kind = /mac/iu.test(platform)
    ? "Mac"
    : /win/iu.test(platform)
      ? "Windows"
      : /linux/iu.test(platform)
        ? "Linux"
        : "Computer";
  return `${kind} ${day(today)}`;
}

const TOKENS_URL = "/api/auth/owner-tokens";

async function listTokens(): Promise<OwnerTokenRow[] | null> {
  try {
    const response = await fetch(TOKENS_URL, {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!response.ok) return null;
    return (
      ((await response.json()) as { tokens?: OwnerTokenRow[] }).tokens ?? []
    );
  } catch {
    return null;
  }
}

async function mintToken(
  label: string,
): Promise<{ id: string; token: string }> {
  const response = await fetch(TOKENS_URL, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label }),
  });
  if (!response.ok) throw new Error(`owner-tokens ${response.status}`);
  return (await response.json()) as { id: string; token: string };
}

async function revokeToken(id: string): Promise<boolean> {
  try {
    const response = await fetch(`${TOKENS_URL}/${encodeURIComponent(id)}`, {
      method: "DELETE",
      credentials: "same-origin",
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** A new token, shown until Settings closes, it is dismissed or another is made. */
type Shown = { token: string; copy: "idle" | "copied" | "failed" };

/**
 * The account's API tokens (#1769), on its Settings: one click mints a token
 * for this computer and shows it once to copy, for an agent or script to
 * edit the selection board as this account (the Owner's also uploads dataset
 * redraws); the tokens are listed by label and each can be revoked.
 */
export function OwnerTokensSection({ owner = false }: { owner?: boolean }) {
  const [tokens, setTokens] = useState<OwnerTokenRow[] | null | "failed">(null);
  const [label, setLabel] = useState(() =>
    defaultTokenLabel(
      typeof navigator === "undefined" ? "" : navigator.platform,
    ),
  );
  const [shown, setShown] = useState<Shown | null>(null);
  const [minting, setMinting] = useState<"idle" | "busy" | "failed">("idle");
  const [revoking, setRevoking] = useState<string | null>(null);
  const reload = () =>
    void listTokens().then((read) => setTokens(read ?? "failed"));
  useEffect(reload, []);
  const createToken = async () => {
    const name = label.trim();
    if (!name || minting === "busy") return;
    setMinting("busy");
    try {
      const { token } = await mintToken(name);
      setShown({ token, copy: "idle" });
      setMinting("idle");
    } catch {
      // A token already shown stays: no other one was made.
      setMinting("failed");
    }
    reload();
  };
  const copyToken = async (token: string) => {
    let copy: "copied" | "failed" = "copied";
    try {
      await navigator.clipboard.writeText(token);
    } catch {
      // The token stays in its field to be selected by hand.
      copy = "failed";
    }
    setShown((current) =>
      current?.token === token ? { ...current, copy } : current,
    );
  };
  return (
    <section
      className="account-page-section"
      aria-labelledby="account-owner-tokens"
      data-testid="owner-tokens"
    >
      <h3 id="account-owner-tokens">API token</h3>
      <p className="account-page-note">
        Lets an agent or script on this computer edit the{" "}
        <a href="/boards">selection board</a> as you: send{" "}
        <code>POST /api/board/changes</code> with{" "}
        <code>Authorization: Bearer &lt;token&gt;</code>.
        {owner ? (
          <>
            {" "}
            It also uploads dataset redraws from the command line once saved as{" "}
            <code>{OWNER_TOKEN_FILE}</code>.
          </>
        ) : null}
      </p>
      <form
        className="account-page-row owner-token-form"
        onSubmit={(event) => {
          event.preventDefault();
          void createToken();
        }}
      >
        <input
          className="owner-token-label"
          aria-label="Token label"
          data-testid="owner-token-label"
          maxLength={80}
          value={label}
          onChange={(event) => setLabel(event.currentTarget.value)}
        />
        <button
          type="submit"
          className="account-page-primary"
          data-testid="owner-token-create"
          disabled={!label.trim() || minting === "busy"}
        >
          {minting === "busy" ? "Creating…" : "Create API token"}
        </button>
      </form>
      {shown ? (
        <div data-testid="owner-token-created">
          <div className="account-page-row">
            <input
              className="owner-token-label owner-token-value"
              aria-label="New API token"
              data-testid="owner-token-value"
              readOnly
              value={shown.token}
              onFocus={(event) => event.currentTarget.select()}
            />
            <button
              type="button"
              data-testid="owner-token-copy"
              onClick={() => void copyToken(shown.token)}
            >
              {shown.copy === "copied" ? "Copied" : "Copy"}
            </button>
            <button
              type="button"
              data-testid="owner-token-dismiss"
              onClick={() => setShown(null)}
            >
              Done
            </button>
          </div>
          <p className="account-page-note owner-token-done" role="status">
            Copy it now; it won't be shown again. It edits as you until you
            revoke it.
            {owner ? (
              <>
                {" "}
                Save it as <code>{OWNER_TOKEN_FILE}</code> to upload from the
                command line.
              </>
            ) : null}
          </p>
        </div>
      ) : null}
      {minting === "failed" || shown?.copy === "failed" ? (
        <p
          className="account-page-note owner-token-error"
          role="alert"
          data-testid="owner-token-failed"
        >
          {minting === "failed"
            ? "Could not make a token — try again."
            : "Could not copy to the clipboard — select the token and copy it yourself."}
        </p>
      ) : null}
      {tokens === "failed" ? (
        <p className="account-page-note">Could not list the tokens.</p>
      ) : tokens && tokens.length > 0 ? (
        <ul className="owner-token-list" data-testid="owner-token-list">
          {tokens.map((token) => (
            <li key={token.id} className="account-page-row">
              <div>
                <span className="account-page-value">{token.label}</span>
                <span className="account-page-label">
                  Made {dateLabel(token.createdAt)} ·{" "}
                  {token.lastUsedAt
                    ? `last used ${dateLabel(token.lastUsedAt)}`
                    : "never used"}
                </span>
              </div>
              <button
                type="button"
                data-testid="owner-token-revoke"
                disabled={revoking === token.id}
                onClick={() => {
                  setRevoking(token.id);
                  void revokeToken(token.id).then(() => {
                    setRevoking(null);
                    reload();
                  });
                }}
              >
                {revoking === token.id ? "Revoking…" : "Revoke"}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
