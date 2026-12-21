import { lazy, Suspense, useEffect, useState } from "react";
import type { Category, ContributionKind, Portfolio } from "./portfolio";
import { useProfileEpoch, readCredit, settle } from "./portfolio-visibility";

const PortfolioPage = lazy(() => import("./portfolio"));

/** The section an address names. Legacy record hashes open Contributions. */
export function portfolioViewFromHash(hash: string): {
  view: Category;
  kind: ContributionKind | "all";
} {
  const key = hash.replace(/^#/, "");
  if (key === "fixes" || key === "reviews" || key === "reuses")
    return { view: "contributions", kind: key };
  if (
    key === "overview" ||
    key === "circuits" ||
    key === "contributions" ||
    key === "insights" ||
    key === "manage"
  )
    return { view: key, kind: "all" };
  return { view: "overview", kind: "all" };
}

// Start the authorized read alongside the page download. The route owns
// the request through navigation, visibility changes and explicit refreshes;
// a refresh keeps what is shown until its answer arrives.
export default function PortfolioRoute({
  username,
  visitStats,
  embedded = false,
  onEditProfile,
}: {
  username: string;
  visitStats?: { pv: number; uv: number } | null | undefined;
  /** Inside the account page: no Gallery header of its own. */
  embedded?: boolean;
  onEditProfile?: () => void;
}) {
  const epoch = useProfileEpoch();
  // The profile and the page of circuits it came with: the page asked for
  // changes before its answer arrives.
  const [answer, set] = useState<{ profile: Portfolio; page: number } | null>();
  const [{ view, kind }, select] = useState(() =>
    portfolioViewFromHash(location.hash),
  );
  const [page, go] = useState(0);
  const [refresh, reload] = useState(0);
  useEffect(() => {
    const changed = () => select(portfolioViewFromHash(location.hash));
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  useEffect(() => {
    set(undefined);
    go(0);
  }, [username]);
  // Overview and Contributions describe the profile from its first page.
  useEffect(() => {
    if (view === "overview" || view === "contributions") go(0);
  }, [view]);
  useEffect(
    () =>
      readCredit<Portfolio>(
        "portfolio/" + username + "?offset=" + page * 30 + "&overview=1",
        (data, status) => {
          if (data && !embedded && location.pathname !== "/@" + data.username)
            history.replaceState(
              history.state,
              "",
              "/@" + data.username + location.search + location.hash,
            );
          set(settle(data && { profile: data, page }, status));
        },
      ),
    [page, refresh, username, epoch, embedded],
  );
  function show(next: Category, nextKind: ContributionKind | "all" = "all") {
    // Old contribution filters are intentionally collapsed into one Circuit
    // view. Keeping the argument makes this route compatible with older
    // callers while the public UI stays small.
    const hash = next;
    history.replaceState(
      history.state,
      "",
      location.pathname +
        location.search +
        (hash === "overview" ? "" : "#" + hash),
    );
    select({ view: next, kind: nextKind });
  }
  return (
    <Suspense fallback={<p role="status">Loading profile…</p>}>
      <PortfolioPage
        visitStats={visitStats}
        profile={answer && answer.profile}
        page={page}
        loadedPage={answer?.page ?? page}
        go={go}
        view={view}
        kind={kind}
        show={show}
        reload={() => reload((n) => n + 1)}
        embedded={embedded}
        onEditProfile={onEditProfile}
      />
    </Suspense>
  );
}
