import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { readSessionUser } from "./account";
import type {
  Category,
  ContributionKind,
  Portfolio,
  Records,
} from "./portfolio";
import { useProfileEpoch, readCredit } from "./portfolio-visibility";

const PortfolioPage = lazy(() => import("./portfolio"));

const kinds: ContributionKind[] = ["fixes", "reviews", "reuses"];

/** The section and contribution kind an address names (`#fixes` and so on). */
function fromHash(): { view: Category; kind: ContributionKind | "all" } {
  const key = location.hash.slice(1);
  const kind = kinds.find((k) => k === key);
  if (kind) return { view: "contributions", kind };
  if (key === "contributions" || key === "insights" || key === "manage")
    return { view: key, kind: "all" };
  return { view: "circuits", kind: "all" };
}

// Start the authorized read alongside the page download. The route owns
// the request through navigation, visibility changes and explicit refreshes;
// a refresh keeps what is shown until its answer arrives.
export default function PortfolioRoute({
  username,
  visitStats,
  embedded = false,
  manage,
  onEditProfile,
}: {
  username: string;
  visitStats?: { pv: number; uv: number } | null | undefined;
  /** Inside the account page: no Gallery header of its own. */
  embedded?: boolean;
  /** The owner's own list of every submission, public or not. */
  manage?: ReactNode;
  onEditProfile?: () => void;
}) {
  const epoch = useProfileEpoch();
  const [profile, set] = useState<Portfolio | null>();
  const [records, setRecords] = useState<Records | null>();
  const [{ view, kind }, select] = useState(fromHash);
  const [page, go] = useState(0);
  const [refresh, reload] = useState(0);
  const [viewer, identify] = useState<string | null>(null);
  useEffect(() => {
    const changed = () => select(fromHash());
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  useEffect(() => {
    let active = true;
    void readSessionUser(fetch).then((user) => {
      if (active && user.available) identify(user.user?.id ?? null);
    });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    set(undefined);
    setRecords(undefined);
  }, [username]);
  useEffect(
    () =>
      readCredit<Portfolio>(
        "portfolio/" + username + "?offset=" + page * 30 + "&overview=1",
        (data) => {
          if (data && !embedded && location.pathname !== "/@" + data.username)
            history.replaceState(
              history.state,
              "",
              "/@" + data.username + location.search + location.hash,
            );
          set(data);
        },
      ),
    [page, refresh, username, epoch, embedded],
  );
  const wantsRecords = view === "contributions";
  useEffect(() => {
    if (!wantsRecords) return;
    return readCredit<Records>(
      "portfolio/" + username + "?records=1",
      setRecords,
    );
  }, [wantsRecords, username, epoch]);
  function show(next: Category, nextKind: ContributionKind | "all" = "all") {
    const hash =
      next === "contributions" && nextKind !== "all" ? nextKind : next;
    history.replaceState(
      history.state,
      "",
      location.pathname +
        location.search +
        (hash === "circuits" ? "" : "#" + hash),
    );
    select({ view: next, kind: nextKind });
  }
  return (
    <Suspense fallback={<p role="status">Loading profile…</p>}>
      <PortfolioPage
        visitStats={visitStats}
        profile={profile}
        records={records}
        viewer={viewer}
        page={page}
        go={go}
        view={view}
        kind={kind}
        show={show}
        reload={() => reload((n) => n + 1)}
        embedded={embedded}
        manage={manage}
        onEditProfile={onEditProfile}
      />
    </Suspense>
  );
}
