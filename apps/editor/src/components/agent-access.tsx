import { useEffect, useRef, useState, type ReactNode } from "react";
import { DEVICE_TRUST_PATH } from "@icm/agent-adapter/browser-launch";
import { dateLabel } from "../date-label";
import {
  ApiTokenForm,
  listTokens,
  revokeToken,
  TokenExpiry,
  type OwnerTokenRow,
} from "./owner-tokens";

/** A trusted Canvas installation as the relay lists it. */
type Device = {
  id: string;
  /** What the installation calls itself, when it said. */
  name?: string;
  trustedAt: number;
  /** When it last opened a task or traded its key for a token. */
  lastUsedAt?: number;
};

async function listDevices(): Promise<Device[] | null> {
  try {
    const response = await fetch(DEVICE_TRUST_PATH, {
      redirect: "error",
      cache: "no-store",
    });
    if (!response.ok) return null;
    return ((await response.json()) as { devices: Device[] }).devices;
  } catch {
    return null;
  }
}

async function revokeDevice(id: string): Promise<boolean> {
  try {
    const response = await fetch(
      `${DEVICE_TRUST_PATH}/${encodeURIComponent(id)}`,
      { method: "DELETE", redirect: "error" },
    );
    return response.ok;
  } catch {
    return false;
  }
}

type Listed = { devices: Device[]; tokens: OwnerTokenRow[] };

/** One listed device or token, as its row shows it. */
type Access = {
  key: string;
  kind: "device" | "api-token";
  name: string;
  details: ReactNode;
  revoke: () => Promise<boolean>;
};

const lastUse = (at: string | number | null | undefined) =>
  at ? `last used ${dateLabel(at)}` : "never used";

function accessRows({ devices, tokens }: Listed): Access[] {
  return [
    ...devices.map((device): Access => ({
      key: `device-${device.id}`,
      kind: "device",
      name: device.name ?? `Device ${device.id.slice(0, 8)}`,
      details: `Device · trusted ${dateLabel(device.trustedAt)} · ${lastUse(device.lastUsedAt)}`,
      revoke: () => revokeDevice(device.id),
    })),
    ...tokens.map((token): Access => ({
      key: `token-${token.id}`,
      kind: "api-token",
      name: token.label,
      details: (
        <>
          API token · made {dateLabel(token.createdAt)} ·{" "}
          {lastUse(token.lastUsedAt)} ·{" "}
          <TokenExpiry expiresAt={token.expiresAt} />
        </>
      ),
      revoke: () => revokeToken(token.id),
    })),
  ];
}

/**
 * Everything that acts as this account from outside the browser (#2833):
 * its trusted Canvas installations and, for a person's own account, its API
 * tokens, read as Settings opens. A list that could not be read whole offers
 * a retry, never part of it; the form to make a token sits below.
 */
export function AgentAccessSection({
  withTokens,
  owner = false,
}: {
  /** False for an AI account, which has no API tokens. */
  withTokens: boolean;
  owner?: boolean;
}) {
  const [listed, setListed] = useState<Listed | "loading" | "failed">(
    "loading",
  );
  const [revoking, setRevoking] = useState<string | null>(null);
  const [revokeFailed, setRevokeFailed] = useState(false);
  // Only the latest read shows, so a slower earlier one cannot bring back a
  // row revoked since.
  const latestRead = useRef(0);
  const reload = async () => {
    const read = ++latestRead.current;
    const [devices, tokens] = await Promise.all([
      listDevices(),
      withTokens ? listTokens() : Promise.resolve([]),
    ]);
    if (read === latestRead.current)
      setListed(devices && tokens ? { devices, tokens } : "failed");
  };
  useEffect(() => {
    void reload();
    return () => void ++latestRead.current;
  }, [withTokens]);
  const revoke = ({ key, revoke: action }: Access) => {
    setRevoking(key);
    setRevokeFailed(false);
    void action().then(async (ok) => {
      setRevokeFailed(!ok);
      // Revoke stays off until the list shows what the revocation left.
      await reload();
      setRevoking(null);
    });
  };
  return (
    <section
      className="account-page-section"
      aria-labelledby="agent-access"
      data-testid="agent-access"
    >
      <h3 id="agent-access">Agent access</h3>
      <p className="account-page-note">
        Devices and tokens that act as you outside this browser. Revoking a
        device also ends its trusted tasks and the tokens it was given.
      </p>
      {listed === "loading" ? (
        <p className="account-page-note">Loading…</p>
      ) : listed === "failed" ? (
        <div
          className="account-page-row"
          role="status"
          data-testid="agent-access-failed"
        >
          <span className="account-page-note">
            Could not read Agent access.
          </span>
          <button
            type="button"
            onClick={() => {
              setListed("loading");
              void reload();
            }}
          >
            Try again
          </button>
        </div>
      ) : listed.devices.length + listed.tokens.length === 0 ? (
        <p className="account-page-note">
          {withTokens
            ? "No trusted devices or API tokens."
            : "No trusted devices."}
        </p>
      ) : (
        <ul className="owner-token-list" data-testid="agent-access-list">
          {accessRows(listed).map((access) => (
            <li
              key={access.key}
              className="account-page-row"
              data-access-kind={access.kind}
            >
              <div>
                <span className="account-page-value">{access.name}</span>
                <span className="account-page-label">{access.details}</span>
              </div>
              <button
                type="button"
                data-testid="agent-access-revoke"
                disabled={revoking !== null}
                onClick={() => revoke(access)}
              >
                {revoking === access.key ? "Revoking…" : "Revoke"}
              </button>
            </li>
          ))}
        </ul>
      )}
      {revokeFailed ? (
        <p className="account-page-note owner-token-error" role="alert">
          Could not revoke it. Try again.
        </p>
      ) : null}
      {withTokens ? (
        <ApiTokenForm owner={owner} onCreated={() => void reload()} />
      ) : null}
    </section>
  );
}
