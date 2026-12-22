import { WATCHDOG_STALE_MS } from "./regional-projects";

type Store = {
  getByName(name: string): {
    fetch(url: string, init?: RequestInit): Promise<Response>;
  };
};
export type RegionalWatchdogEnv = {
  PROJECT_REGION?: string;
  PROJECT_SYNC_TOKEN?: string;
  GALLERY?: Store;
  PROJECTS?: Store;
  PROJECTS_STORE_NAME?: string;
  RESEND_API_KEY?: string;
  AUTH_EMAIL_FROM?: string;
  ADMIN_EMAILS?: string;
};

/** What the source needs to ask its own store and to mail the Owner. */
function ownerMail(env: RegionalWatchdogEnv, fetchLike: typeof fetch) {
  if (env.PROJECT_REGION !== "overseas" || !env.PROJECT_SYNC_TOKEN) return null;
  const store = (env.PROJECTS ?? env.GALLERY)?.getByName(
    env.PROJECTS ? (env.PROJECTS_STORE_NAME ?? "projects") : "gallery",
  );
  const to = env.ADMIN_EMAILS?.split(",")[0]?.trim();
  const { RESEND_API_KEY: key, AUTH_EMAIL_FROM: from } = env;
  if (!store || !to || !key || !from) return null;
  return {
    ask: async <T>(operation: string, body: object) =>
      (await (
        await store.fetch("https://projects/" + operation, {
          method: "POST",
          body: JSON.stringify(body),
        })
      ).json()) as T,
    send: async (id: string, subject: string, text: string) => {
      const sent = await fetchLike("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "Idempotency-Key": id,
        },
        body: JSON.stringify({ from, to, subject, text }),
      }).catch(() => null);
      return sent?.ok === true;
    },
  };
}

/**
 * The source watches the private region from outside the border link: the
 * region pulls every few seconds, so a silent region (host down, link cut,
 * credentials broken) reaches the Owner even when the region cannot send mail.
 */
export async function watchRegionalPulls(
  env: RegionalWatchdogEnv,
  now = Date.now(),
  fetchLike: typeof fetch = fetch,
): Promise<"alert" | "recover" | null> {
  const mail = ownerMail(env, fetchLike);
  if (!mail) return null;
  const step = (body: object) =>
    mail.ask<{
      action: "alert" | "recover" | null;
      lastPullAt: number | null;
    }>("sync-watchdog", body);
  const { action, lastPullAt } = await step({ now });
  if (!action || lastPullAt === null) return null;
  const minutes = Math.round((now - lastPullAt) / 60_000);
  const sent = await mail.send(
    `regional-watchdog-${action}-${lastPullAt}-${Math.floor(now / 3_600_000)}`,
    action === "alert"
      ? `Analog Canvas China region silent for ${minutes} min`
      : "Analog Canvas China region pulling again",
    action === "alert"
      ? `The China region last pulled Project changes ${new Date(lastPullAt).toISOString()} (over ${WATCHDOG_STALE_MS / 60_000} min ago). Check the regional host, its border link and canvas-cn-project-sync. This repeats hourly until it recovers.`
      : `The China region pulled again at ${new Date(lastPullAt).toISOString()}.`,
  );
  if (!sent) {
    await step({ now, unsent: action });
    return null;
  }
  return action;
}

/** Mail the Owner while the source's Project journal still has room to act. */
export async function watchProjectJournal(
  env: RegionalWatchdogEnv,
  now = Date.now(),
  fetchLike: typeof fetch = fetch,
): Promise<boolean> {
  const mail = ownerMail(env, fetchLike);
  if (!mail) return false;
  const full = await mail.ask<{ bytes?: number; limit?: number } | null>(
    "sync-journal-alert",
    { now },
  );
  // A store still on the release before this one answers something else.
  if (!full?.bytes || !full.limit) return false;
  const share = Math.floor((full.bytes / full.limit) * 100);
  const sent = await mail.send(
    `project-journal-${Math.floor(now / 3_600_000)}`,
    `Analog Canvas Project journal ${share}% full`,
    `The overseas Project journal holds ${full.bytes} of ${full.limit} bytes. At 100% every Cloud Project save is refused. Check that the regional checkpoint still compacts it (containers/canvas-cn/formal/README.md). This repeats daily until it has room.`,
  );
  if (!sent) await mail.ask("sync-journal-alert", { now, unsent: true });
  return sent;
}
