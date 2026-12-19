import { useEffect, useState } from "react";
import "../styles/gallery-entry.css";
import "./portfolio.css";
import { useProfileEpoch } from "./portfolio-visibility";
import { GalleryChrome } from "./gallery-chrome";
import { Masonry } from "./masonry";
import { GalleryWallTile } from "./gallery-feed-tile";
import { readSessionUser } from "./account";
import { requestSignIn } from "./sign-in-request";
import { galleryLikeRequest } from "../gallery-like-request";
import {
  announceGalleryChange,
  loadGalleryEntry,
  type GalleryFeedEntry,
} from "../gallery-client";
import { usePageTitle } from "../app/use-page-title";
import { dateTimeLabel } from "../date-label";
import {
  creditLabel,
  creditMetrics as categories,
  type CreditMetric,
} from "../gallery-contributors";
import { PortfolioInsights } from "./portfolio-insights";

function Pin() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m15 3 6 6-2 1-4 5-1 4-9-9 4-1 5-4Z" />
      <path d="m9.5 14.5-6 6" />
    </svg>
  );
}
type Work = { id: string; name: string; author: string; at: string };
type Change = Work & { recordId: string };
type Portfolio = {
  displayName: string;
  username: string;
  bio?: string;
  website?: string;
  github?: string;
  affiliation?: string;
  pins: string[];
  mine: boolean;
  insights?: boolean;
  counts?: Record<CreditMetric, number>;
  circuits?: string[];
  entries: (GalleryFeedEntry & { canPin: boolean })[];
  reuses?: (Work & {
    sourceId: string;
    sourceName: string;
    revision: string;
  })[];
  fixes?: (Change & {
    fromRevision: string;
    toRevision: string;
    devices: number;
    wires: number;
    labels: number;
  })[];
  reviews?: (Change & { kind: string; revision: string; note: string })[];
};
type Category = CreditMetric | "insights";
function category(): Category {
  if (location.hash === "#insights") return "insights";
  return categories.find((key) => "#" + key === location.hash) ?? "circuits";
}
function count(profile: Portfolio, key: CreditMetric) {
  return profile.counts?.[key] ?? profile[key]?.length ?? 0;
}
function needsRecords(key: Category) {
  return key === "fixes" || key === "reviews" || key === "reuses";
}
function Credits({ profile, view }: { profile: Portfolio; view: Category }) {
  return (
    <section className="portfolio-records">
      {view === "reuses" &&
        profile.reuses?.map((row) => (
          <article key={row.sourceId + ":" + row.id}>
            <a href={"/g/" + row.sourceId + "/r/" + row.revision}>
              {row.sourceName}
            </a>{" "}
            → <a href={"/g/" + row.id}>{row.name}</a>
            <small>
              Direct reuse · rev {row.revision?.slice(0, 8)} · Credited to{" "}
              {row.author}
              {row.at && " · Published " + dateTimeLabel(row.at)}
            </small>
          </article>
        ))}
      {view === "fixes" &&
        profile.fixes?.map((row) => (
          <article key={row.recordId}>
            <a href={"/g/" + row.id}>{row.name}</a> by {row.author} ·{" "}
            <a href={"/review?id=" + row.id}>Drawing history</a>
            <small>
              {dateTimeLabel(row.at)} · Correction by @{profile.username} ·{" "}
              {row.fromRevision.slice(0, 8)} → {row.toRevision.slice(0, 8)} ·
              Changes to {row.devices} devices, {row.wires} wires, {row.labels}{" "}
              labels
            </small>
          </article>
        ))}
      {view === "reviews" &&
        profile.reviews?.map((row) => (
          <article key={row.id}>
            <a href={"/g/" + row.id}>{row.name}</a> by {row.author} ·{" "}
            <a
              href={
                "/review?id=" +
                row.id +
                (row.kind === "issue" ? "&message=" + row.recordId : "")
              }
            >
              Review
            </a>
            <small>
              {dateTimeLabel(row.at)} · @{profile.username} ·{" "}
              {row.kind === "pass" ? "Technical pass" : "Issue report"} · rev{" "}
              {row.revision.slice(0, 8)}
            </small>
            {row.note && <p>{row.note}</p>}
          </article>
        ))}
    </section>
  );
}

export default function PortfolioPage({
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
  const view =
    selected === "insights" && !profile?.insights ? "circuits" : selected;
  const [notice, report] = useState("");
  const [page, go] = useState(0);
  const [refresh, reload] = useState(0);
  const [viewer, identify] = useState<string | null>(null);
  usePageTitle(profile?.displayName ?? "Portfolio");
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
    const controller = new AbortController();
    const { signal } = controller;
    void readSessionUser(fetch).then((user) => {
      if (!signal.aborted && user.available) identify(user.user?.id ?? null);
    });
    void fetch(
      "/api/gallery/portfolio/" +
        username +
        "?offset=" +
        page * 30 +
        (records ? "" : "&overview=1"),
      {
        signal,
      },
    )
      .then(async (response) => {
        if (!response.ok) throw Error("unavailable");
        const data = (await response.json()) as Portfolio;
        if (signal.aborted) return;
        if (location.pathname !== "/@" + data.username)
          history.replaceState(
            history.state,
            "",
            "/@" + data.username + location.search + location.hash,
          );
        set(data);
      })
      .catch(() => {
        if (!signal.aborted) set(null);
      });
    return () => controller.abort();
  }, [page, refresh, username, epoch, records]);
  function show(key: Category) {
    location.hash = key;
    select(key);
    if (needsRecords(key)) requestRecords(true);
  }
  async function pin(id: string, pinned: boolean) {
    report("");
    try {
      const result = await fetch("/api/auth/portfolio", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, pinned }),
      });
      if (result.status === 409) {
        report("Unpin a circuit first. Your portfolio can show six pins.");
        return;
      }
      if (!result.ok) throw Error();
      go(0);
      reload((n) => n + 1);
    } catch {
      report("Could not update pins. Check ownership and try again.");
    }
  }
  async function filterAuthor(
    id: string,
    name: string | null,
    owner?: string | null,
  ) {
    // Resolve the wall's public owner filter only on demand.
    const work = owner ? null : await loadGalleryEntry(fetch, id);
    const key = owner ?? (work && "id" in work ? work.ownerUserId : null);
    if (!key) return report("Author filter unavailable.");
    location.assign(
      "/?" + new URLSearchParams({ author: name ?? "", owner: key }).toString(),
    );
  }
  async function like(id: string, take = false) {
    try {
      const result = await galleryLikeRequest(id, take);
      if (result.status === 401) return requestSignIn();
      if (!result.ok) throw Error();
      announceGalleryChange({ entryId: id });
      reload((n) => n + 1);
    } catch {
      report("Could not confirm the like. Try again.");
    }
  }
  return (
    <div className="gallery-shell">
      <GalleryChrome visitStats={visitStats} />
      <main className="portfolio">
        {!profile ? (
          <p role="status">
            {profile === null ? "Portfolio unavailable." : "Loading portfolio…"}
          </p>
        ) : (
          <>
            <section className="portfolio-person">
              <div className="portfolio-avatar" aria-hidden="true">
                {Array.from(profile.displayName)[0]?.toUpperCase()}
              </div>
              <div>
                <h1>{profile.displayName}</h1>
                <span className="portfolio-handle">@{profile.username}</span>
                {profile.affiliation && <span> · {profile.affiliation}</span>}
                {profile.bio && <p>{profile.bio}</p>}
                <div className="portfolio-links">
                  {profile.website && (
                    <a href={profile.website} rel="noreferrer">
                      Website ↗
                    </a>
                  )}
                  {profile.github && (
                    <a href={profile.github} rel="noreferrer">
                      GitHub ↗
                    </a>
                  )}
                  {profile.mine && (
                    <a href="/account?tab=settings">Edit profile</a>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      void navigator.clipboard
                        .writeText(location.origin + "/@" + profile.username)
                        .then(
                          () => report("Portfolio link copied."),
                          () => report("Copy the link from the address bar."),
                        )
                    }
                  >
                    Copy link
                  </button>
                </div>
              </div>
            </section>
            <div className="portfolio-counts">
              {categories.map((key) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={view === key}
                  onClick={() => show(key)}
                >
                  <strong>{count(profile, key)}</strong>{" "}
                  {creditLabel(key, count(profile, key))}
                </button>
              ))}
            </div>
            <nav aria-label="Portfolio sections">
              <button
                type="button"
                aria-pressed={view === "circuits"}
                onClick={() => show("circuits")}
              >
                Circuits
              </button>
              <button
                type="button"
                aria-pressed={view === "reuses" || view === "fixes"}
                onClick={() =>
                  show(count(profile, "reuses") ? "reuses" : "fixes")
                }
              >
                Contributions
              </button>
              <button
                type="button"
                aria-pressed={view === "reviews"}
                onClick={() => show("reviews")}
              >
                Reviews
              </button>
              {profile.insights && (
                <button
                  type="button"
                  aria-pressed={view === "insights"}
                  onClick={() => show("insights")}
                >
                  Insights
                </button>
              )}
            </nav>
            {notice && <p role="status">{notice}</p>}
            {view === "fixes" || view === "reuses" ? (
              <div className="portfolio-switch">
                <button
                  type="button"
                  aria-pressed={view === "reuses"}
                  onClick={() => show("reuses")}
                >
                  Reuses
                </button>
                <button
                  type="button"
                  aria-pressed={view === "fixes"}
                  onClick={() => show("fixes")}
                >
                  Fixes
                </button>
              </div>
            ) : null}
            {view !== "insights" && !count(profile, view) ? (
              <p>No public {view} yet.</p>
            ) : null}
            {view === "circuits" ? (
              <>
                <Masonry
                  aria-label="Published circuits"
                  items={profile.entries.map((entry) => {
                    const pinned = profile.pins.includes(entry.id);
                    return {
                      key: entry.id,
                      node: (
                        <div className="portfolio-work">
                          {(pinned || entry.canPin) && (
                            <div className="portfolio-pin">
                              {!entry.canPin && (
                                <span title="Pinned" aria-label="Pinned">
                                  <Pin />
                                </span>
                              )}
                              {entry.canPin && (
                                <button
                                  type="button"
                                  title={pinned ? "Unpin" : "Pin to portfolio"}
                                  aria-label={
                                    pinned ? "Unpin" : "Pin to portfolio"
                                  }
                                  aria-pressed={pinned}
                                  onClick={() => void pin(entry.id, !pinned)}
                                >
                                  <Pin />
                                </button>
                              )}
                            </div>
                          )}
                          <GalleryWallTile
                            entry={entry}
                            viewerId={viewer}
                            isOwner={false}
                            linkedId={null}
                            duplicates={new Map()}
                            datasetWall={null}
                            ownerBusy={null}
                            selectedTags={[]}
                            toggleLike={like}
                            selectAuthor={(name, owner) =>
                              void filterAuthor(entry.id, name, owner)
                            }
                            toggleTag={(tag) =>
                              location.assign(
                                "/?tags=" + encodeURIComponent(tag),
                              )
                            }
                          />
                        </div>
                      ),
                    };
                  })}
                />
                <div className="portfolio-pages">
                  {page > 0 && (
                    <button type="button" onClick={() => go(page - 1)}>
                      Previous
                    </button>
                  )}
                  {(page + 1) * 30 < count(profile, "circuits") && (
                    <button type="button" onClick={() => go(page + 1)}>
                      Next
                    </button>
                  )}
                </div>
              </>
            ) : view === "insights" ? (
              <PortfolioInsights username={profile.username} />
            ) : !profile[view] ? (
              <p role="status">Loading records…</p>
            ) : (
              <Credits profile={profile} view={view} />
            )}
          </>
        )}
      </main>
    </div>
  );
}
