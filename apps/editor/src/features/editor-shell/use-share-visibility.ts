import { useEffect, useState } from "react";
import { profileChanged } from "../../components/portfolio-visibility";

type Preference = { visible: boolean; version: number; firstShare: boolean };
const path = "/api/auth/portfolio";

// An edited choice is saved only on the explicit Publish action. Save it
// before the drawing appears and never write back an untouched default.
export function useShareVisibility(account?: string) {
  const [loaded, set] = useState<{
    account: string;
    pref: Preference | null;
  }>();
  const [attempt, retry] = useState(0);
  const [choice, choose] = useState<boolean>();
  useEffect(() => {
    set(undefined);
    choose(undefined);
    if (!account) return;
    const controller = new AbortController();
    void fetch(path, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      cache: "no-store",
    })
      .then(async (response) => {
        const pref = response.ok
          ? ((await response.json()) as Preference)
          : null;
        if (!controller.signal.aborted) set({ account, pref });
      })
      .catch(() => {
        if (!controller.signal.aborted) set({ account, pref: null });
      });
    return () => controller.abort();
  }, [account, attempt]);
  const current = account && loaded?.account === account ? loaded.pref : null;
  const first = current?.firstShare === true;
  async function save(fields: object) {
    const response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account, ...fields }),
    });
    if (!response.ok) throw Error("preference-unavailable");
    const pref = (await response.json()) as Preference;
    if (account) set({ account, pref });
  }
  return {
    loading: !!account && loaded?.account !== account,
    first,
    failed:
      !!account &&
      loaded?.account === account &&
      typeof current?.firstShare !== "boolean",
    reload: () => retry((n) => n + 1),
    choose,
    visible: choice ?? current?.visible ?? true,
    async prepare() {
      if (!first || choice === undefined || choice === current.visible)
        return true;
      try {
        await save({
          share: "prepare",
          visible: choice,
          version: current.version,
        });
        profileChanged();
        return true;
      } catch {
        return false;
      }
    },
    async complete() {
      if (first)
        await save({ share: "complete" }).catch(() => {
          /* A retry can offer the saved choice again. */
        });
    },
  };
}
