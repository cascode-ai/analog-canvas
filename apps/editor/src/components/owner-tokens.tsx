import { useEffect, useState } from "react";
import { dateLabel } from "../date-label";
import "./owner-tokens.css";

/** One API token as the server lists it (#1769); never its secret. */
export interface OwnerTokenRow {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** When it stops working (#2831); null for a token that never expires. */
  expiresAt: string | null;
}

/** The terms a new token may have (#2831); the server's default is 90 days. */
const TOKEN_TERMS = [
  ["30d", "30 days"],
  ["90d", "90 days"],
  ["1y", "1 year"],
  ["never", "No expiry"],
] as const;
type TokenTerm = (typeof TOKEN_TERMS)[number][0];

/** A token this close to its expiry is marked as ending soon. */
const EXPIRES_SOON_MS = 7 * 24 * 60 * 60 * 1000;

/** How a listed token's expiry reads, and whether it ends soon or has. */
export function tokenExpiry(
  expiresAt: string | null,
  now = Date.now(),
): { state: "never" | "later" | "soon" | "expired"; text: string } {
  if (expiresAt === null) return { state: "never", text: "no expiry" };
  const left = Date.parse(expiresAt) - now;
  const day = dateLabel(expiresAt);
  if (left <= 0) return { state: "expired", text: `expired ${day}` };
  if (left <= EXPIRES_SOON_MS)
    return { state: "soon", text: `expires soon, ${day}` };
  return { state: "later", text: `expires ${day}` };
}

/** Lines that hand a new token to scripts as ANALOG_CANVAS_TOKEN, then check it. */
function tokenUsage(token: string, origin: string) {
  const whoami = `${origin}/api/auth/whoami`;
  return {
    powershell: `$env:ANALOG_CANVAS_TOKEN = "${token}"\nInvoke-RestMethod ${whoami} -Headers @{ Authorization = "Bearer $env:ANALOG_CANVAS_TOKEN" }`,
    bash: `export ANALOG_CANVAS_TOKEN=${token}\ncurl -H "Authorization: Bearer $ANALOG_CANVAS_TOKEN" ${whoami}`,
  };
}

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
  term: TokenTerm,
): Promise<{ id: string; token: string; expiresAt: string | null }> {
  const response = await fetch(TOKENS_URL, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label, term }),
  });
  if (!response.ok) throw new Error(`owner-tokens ${response.status}`);
  const made = (await response.json()) as {
    id: string;
    token: string;
    expiresAt?: string | null;
  };
  return { ...made, expiresAt: made.expiresAt ?? null };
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
type Shown = {
  token: string;
  expiresAt: string | null;
  copy: "idle" | "copied" | "failed";
};

/**
 * The account's API tokens (#1769), on its Settings: one click mints a token
 * for the chosen term (#2831) and shows it once to copy, with the lines that
 * hand it to a script or CI as `ANALOG_CANVAS_TOKEN`, for it to edit the
 * selection board as this account (the Owner's also uploads dataset
 * redraws); the tokens are listed by label with their expiry and each can
 * be revoked.
 */
export function OwnerTokensSection({ owner = false }: { owner?: boolean }) {
  const [tokens, setTokens] = useState<OwnerTokenRow[] | null | "failed">(null);
  const [label, setLabel] = useState(() =>
    defaultTokenLabel(
      typeof navigator === "undefined" ? "" : navigator.platform,
    ),
  );
  const [term, setTerm] = useState<TokenTerm>("90d");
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
      const { token, expiresAt } = await mintToken(name, term);
      setShown({ token, expiresAt, copy: "idle" });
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
        Lets a script or CI edit the <a href="/boards">selection board</a> as
        you: send <code>POST /api/board/changes</code> with{" "}
        <code>Authorization: Bearer &lt;token&gt;</code>.
        {owner ? (
          <> It also uploads dataset redraws from the command line.</>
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
        <select
          className="owner-token-term"
          aria-label="Expires after"
          data-testid="owner-token-term"
          value={term}
          onChange={(event) => setTerm(event.currentTarget.value as TokenTerm)}
        >
          {TOKEN_TERMS.map(([value, text]) => (
            <option key={value} value={value}>
              {text}
            </option>
          ))}
        </select>
        <button
          type="submit"
          className="account-page-primary"
          data-testid="owner-token-create"
          disabled={!label.trim() || minting === "busy"}
        >
          {minting === "busy" ? "Creating…" : "Create API token"}
        </button>
      </form>
      {term === "never" ? (
        <p className="account-page-note" data-testid="owner-token-never">
          A token with no expiry works until you revoke it; anyone who copies it
          acts as you.
        </p>
      ) : null}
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
            Copy it now; it won't be shown again. It works as you until{" "}
            {shown.expiresAt ? `${dateLabel(shown.expiresAt)}, or until ` : ""}
            you revoke it.
          </p>
          <TokenUsage token={shown.token} />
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
                    : "never used"}{" "}
                  · <TokenExpiry expiresAt={token.expiresAt} />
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

/** A listed token's expiry, marked when it ends within a week or has ended. */
function TokenExpiry({ expiresAt }: { expiresAt: string | null }) {
  const { state, text } = tokenExpiry(expiresAt);
  return (
    <span className="owner-token-expiry" data-expiry={state}>
      {text}
    </span>
  );
}

/** The new token as PowerShell and bash set it for a script or CI. */
function TokenUsage({ token }: { token: string }) {
  const usage = tokenUsage(token, window.location.origin);
  return (
    <div className="owner-token-usage">
      <span className="account-page-label">PowerShell</span>
      <pre data-testid="owner-token-powershell">{usage.powershell}</pre>
      <span className="account-page-label">bash</span>
      <pre data-testid="owner-token-bash">{usage.bash}</pre>
    </div>
  );
}
