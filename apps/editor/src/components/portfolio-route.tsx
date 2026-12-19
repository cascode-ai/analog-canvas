import { lazy, Suspense, useEffect, useState } from "react";
import { creditMetrics as categories } from "../gallery-contributors";
import { readSessionUser } from "./account";
import type { Category, Portfolio } from "./portfolio";
import { useProfileEpoch, readCredit } from "./portfolio-visibility";

const PortfolioPage = lazy(() => import("./portfolio"));

function category(): Category {
  if (location.hash === "#insights") return "insights";
  return categories.find((key) => "#" + key === location.hash) ?? "circuits";
}
function needsRecords(key: Category) {
  return key === "fixes" || key === "reviews" || key === "reuses";
}

// Start the authorized read alongside the page download. The route owns
// the request through navigation, visibility changes and explicit refreshes.
export default function PortfolioRoute({
  username,
  visitStats,
}: {
  username: string;
  visitStats?: { pv: number; uv: number } | null | undefined;
}) {
  const epoch = useProfileEpoch();
  const [profile, set] = useState<Portfolio | null>();
  const [selected, select] = useState<Category>(category);
  const [records, requestRecords] = useState(() => needsRecords(category()));
  const [page, go] = useState(0);
  const [refresh, reload] = useState(0);
  const [viewer, identify] = useState<string | null>(null);
  useEffect(() => {
    const changed = () => {
      const key = category();
      select(key);
      if (needsRecords(key)) requestRecords(true);
    };
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  useEffect(() => {
    set(undefined);
  }, [epoch, username]);
  useEffect(() => {
    let active = true;
    void readSessionUser(fetch).then((user) => {
      if (active && user.available) identify(user.user?.id ?? null);
    });
    const cancel = readCredit<Portfolio>(
      "portfolio/" +
        username +
        "?offset=" +
        page * 30 +
        (records ? "" : "&overview=1"),
      (data) => {
        if (data && location.pathname !== "/@" + data.username)
          history.replaceState(
            history.state,
            "",
            "/@" + data.username + location.search + location.hash,
          );
        set(data);
      },
    );
    return () => {
      active = false;
      cancel();
    };
  }, [page, refresh, username, epoch, records]);
  function show(key: Category) {
    location.hash = key;
    select(key);
    if (needsRecords(key)) requestRecords(true);
  }
  return (
    <Suspense fallback={<div>Loading portfolio…</div>}>
      <PortfolioPage
        visitStats={visitStats}
        profile={profile}
        viewer={viewer}
        page={page}
        go={go}
        selected={selected}
        show={show}
        reload={() => reload((n) => n + 1)}
      />
    </Suspense>
  );
}
