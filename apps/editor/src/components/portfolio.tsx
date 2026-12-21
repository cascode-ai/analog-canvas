import {
  lazy,
  Suspense,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import "../styles/gallery-entry.css";
import "./portfolio.css";
import { GalleryChrome } from "./gallery-chrome";
import { Masonry } from "./masonry";
import { GalleryWallTile } from "./gallery-feed-tile";
import { requestSignIn } from "./sign-in-request";
import { galleryLikeRequest } from "../gallery-like-request";
import {
  announceGalleryChange,
  loadGalleryEntry,
  type GalleryFeedEntry,
} from "../gallery-client";
import { usePageTitle } from "../app/use-page-title";
import { dateLabel } from "../date-label";
import {
  creditLabel,
  profileRecordsShown,
  type CreditMetric,
} from "../gallery-contributors";
import { PortfolioInsights } from "./portfolio-insights";

const MyCircuitStatistics = lazy(() =>
  import("./gallery-stats").then((m) => ({ default: m.MyCircuitStatistics })),
);
// The owner's list of every submission, public or not.
const MySubmissionsContent = lazy(() =>
  import("./my-submissions").then((m) => ({
    default: m.MySubmissionsContent,
  })),
);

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
function LinkIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" />
      <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
    </svg>
  );
}
type Work = { id: string; name: string; author: string; at: string };
export type Records = {
  reuses: (Work & { sourceId: string; sourceName: string; revision: string })[];
  fixes: (Work & { recordId: string })[];
  reviews: (Work & { recordId: string; kind: string; note: string })[];
};
export type Portfolio = {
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
  entries: (GalleryFeedEntry & { canPin: boolean })[];
};
export type Category = "circuits" | "contributions" | "insights" | "manage";
export type ContributionKind = "fixes" | "reviews" | "reuses";
const kinds: ContributionKind[] = ["fixes", "reviews", "reuses"];
// A handle the site allocated, not one its owner chose.
const PLACEHOLDER_HANDLE = /^maker-[0-9a-f]{8}$/;

function count(profile: Portfolio, key: CreditMetric) {
  return profile.counts?.[key] ?? 0;
}

type Row = {
  key: string;
  at: string;
  action: ReactNode;
  work: Work;
  note?: string;
  /** Fixes of one day, shown as one expandable row. */
  group?: Records["fixes"];
};
// Fixes made the same day collapse into one row, so a bulk pass of many
// fixes reads as one line instead of a page of them. Days are the reader's,
// as the row's date label is.
function fixRows(fixes: Records["fixes"]): Row[] {
  const days = new Map<string, Records["fixes"]>();
  for (const fix of fixes) {
    const key = new Date(fix.at).toDateString();
    const day = days.get(key);
    if (day) day.push(fix);
    else days.set(key, [fix]);
  }
  const rows: Row[] = [];
  for (const day of days.values()) {
    const [first] = day;
    if (!first) continue;
    rows.push({
      key: "f" + first.recordId,
      at: first.at,
      action:
        day.length > 1 ? (
          <span className="record-action">Fixed</span>
        ) : (
          <a className="record-action" href={"/review?id=" + first.id}>
            Fixed
          </a>
        ),
      work: first,
      ...(day.length > 1 ? { group: day } : {}),
    });
  }
  return rows;
}
function rowsOf(records: Records, kind: ContributionKind | "all"): Row[] {
  const rows: Row[] = [];
  if (kind === "all" || kind === "fixes") rows.push(...fixRows(records.fixes));
  if (kind === "all" || kind === "reviews")
    for (const row of records.reviews)
      rows.push({
        key: "r" + row.recordId,
        at: row.at,
        action:
          row.kind === "issue" ? (
            <a
              className="record-action"
              href={"/review?id=" + row.id + "&message=" + row.recordId}
            >
              Reported an issue in
            </a>
          ) : (
            <a className="record-action" href={"/review?id=" + row.id}>
              Reviewed
            </a>
          ),
        work: row,
        note: row.note,
      });
  if (kind === "all" || kind === "reuses")
    for (const row of records.reuses)
      rows.push({
        key: "u" + row.sourceId + ":" + row.id,
        at: row.at,
        action: (
          <>
            <a href={"/g/" + row.sourceId + "/r/" + row.revision}>
              {row.sourceName}
            </a>{" "}
            <span className="record-action">reused in</span>
          </>
        ),
        work: row,
      });
  return rows.sort((a, b) => b.at.localeCompare(a.at));
}

// A byline adds nothing when it is the profile's own name, or a dataset
// whose name already starts the circuit's ("AnalogRetriever #5050 · …").
function Byline({ work, profile }: { work: Work; profile: Portfolio }) {
  const source = work.author.replace(/\s*\(.*\)$/, "");
  const repeated = source.length > 2 && work.name.startsWith(source + " ");
  return work.author === profile.displayName || repeated ? null : (
    <small> by {work.author}</small>
  );
}
// A review note shows two lines until its reader opens the rest.
function Note({ text }: { text: string }) {
  const note = useRef<HTMLParagraphElement>(null);
  const [long, measure] = useState(false);
  const [open, toggle] = useState(false);
  useLayoutEffect(() => {
    const node = note.current;
    if (node) measure(node.scrollHeight > node.clientHeight + 1);
  }, [text]);
  return (
    <div className="record-note">
      <p ref={note} className={open ? undefined : "clamped"}>
        {text}
      </p>
      {(long || open) && (
        <button type="button" onClick={() => toggle(!open)}>
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

function Contributions({
  profile,
  records,
  kind,
  show,
}: {
  profile: Portfolio;
  records: Records | null | undefined;
  kind: ContributionKind | "all";
  show: (view: Category, kind?: ContributionKind | "all") => void;
}) {
  // A kind an address names stays offered even when it has nothing, so
  // there is always a way back to All.
  const present = kinds.filter((k) => count(profile, k) > 0 || k === kind);
  const capped = kinds.filter(
    (k) =>
      (kind === "all" || kind === k) &&
      records?.[k].length === profileRecordsShown &&
      count(profile, k) > profileRecordsShown,
  );
  return (
    <section className="portfolio-records" aria-label="Contributions">
      {present.length > 1 && (
        <div className="portfolio-kinds">
          {(["all", ...present] as const).map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={kind === k}
              onClick={() => show("contributions", k)}
            >
              {k === "all"
                ? "All"
                : creditLabel(k, 2) + " " + count(profile, k).toLocaleString()}
            </button>
          ))}
        </div>
      )}
      {!records ? (
        <p role="status">
          {records === null ? "Contributions unavailable." : "Loading…"}
        </p>
      ) : (
        <>
          <ol>
            {rowsOf(records, kind).map((row) => (
              <li key={row.key}>
                {row.group ? (
                  <details className="record-group">
                    <summary>
                      {row.action} {row.group.length.toLocaleString()} circuits
                    </summary>
                    <ol>
                      {row.group.map((work) => (
                        <li key={work.recordId}>
                          <a href={"/g/" + work.id}>{work.name}</a>
                          <Byline work={work} profile={profile} />
                        </li>
                      ))}
                    </ol>
                  </details>
                ) : (
                  <span>
                    {row.action}{" "}
                    <a href={"/g/" + row.work.id}>{row.work.name}</a>
                    <Byline work={row.work} profile={profile} />
                  </span>
                )}
                <time dateTime={row.at}>{dateLabel(row.at)}</time>
                {row.note && <Note text={row.note} />}
              </li>
            ))}
          </ol>
          {capped.map((k) => (
            <p key={k} className="portfolio-note">
              Showing the latest {profileRecordsShown} of{" "}
              {count(profile, k).toLocaleString()}{" "}
              {creditLabel(k, 2).toLowerCase()}.
            </p>
          ))}
        </>
      )}
    </section>
  );
}

export default function PortfolioPage({
  visitStats,
  profile,
  records,
  viewer,
  page,
  go,
  view: selected,
  kind,
  show,
  reload,
  embedded,
  onEditProfile,
}: {
  visitStats: { pv: number; uv: number } | null | undefined;
  profile: Portfolio | null | undefined;
  records: Records | null | undefined;
  viewer: string | null;
  page: number;
  go: (page: number) => void;
  view: Category;
  kind: ContributionKind | "all";
  show: (view: Category, kind?: ContributionKind | "all") => void;
  reload: () => void;
  embedded: boolean;
  onEditProfile?: (() => void) | undefined;
}) {
  const [notice, report] = useState("");
  usePageTitle(profile?.displayName ?? "Profile", !embedded);
  const contributions = profile
    ? kinds.reduce((sum, k) => sum + count(profile, k), 0)
    : 0;
  const owner = !!profile?.mine;
  // Inside the account page, whose own heading names the account.
  const Name = embedded ? "h2" : "h1";
  const tabs: { key: Category; label: string; count?: number }[] = profile
    ? [
        {
          key: "circuits",
          label: "Circuits",
          count: count(profile, "circuits"),
        },
        ...(contributions || selected === "contributions"
          ? [
              {
                key: "contributions" as const,
                label: "Contributions",
                count: contributions,
              },
            ]
          : []),
        ...(profile.insights
          ? [{ key: "insights" as const, label: "Insights" }]
          : []),
        ...(owner ? [{ key: "manage" as const, label: "Manage" }] : []),
      ]
    : [];
  const view = tabs.some((tab) => tab.key === selected) ? selected : "circuits";
  async function pin(id: string, pinned: boolean) {
    report("");
    try {
      const result = await fetch("/api/auth/portfolio", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, pinned }),
      });
      if (result.status === 409) {
        report("Unpin a circuit first. Your profile can show six pins.");
        return;
      }
      if (!result.ok) throw Error();
      go(0);
      reload();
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
      reload();
    } catch {
      report("Could not confirm the like. Try again.");
    }
  }
  const body = !profile ? (
    <p role="status">
      {profile === null ? "Profile unavailable." : "Loading profile…"}
    </p>
  ) : (
    <>
      <section className="portfolio-person">
        <div className="portfolio-avatar" aria-hidden="true">
          {Array.from(profile.displayName)[0]?.toUpperCase()}
        </div>
        <div>
          <Name>{profile.displayName}</Name>
          {/* A handle the site allocated means nothing to visitors. */}
          {(owner || !PLACEHOLDER_HANDLE.test(profile.username)) && (
            <span className="portfolio-handle">
              @{profile.username}
              <button
                type="button"
                className="portfolio-copy"
                title="Copy profile link"
                aria-label="Copy profile link"
                onClick={() =>
                  void navigator.clipboard
                    .writeText(location.origin + "/@" + profile.username)
                    .then(
                      () => report("Profile link copied."),
                      () => report("Copy the link from the address bar."),
                    )
                }
              >
                <LinkIcon />
              </button>
            </span>
          )}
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
          </div>
        </div>
        {(owner || embedded) && (
          <div className="portfolio-actions">
            {owner &&
              (onEditProfile ? (
                <button type="button" onClick={onEditProfile}>
                  Edit profile
                </button>
              ) : (
                <a href="/account?tab=settings">Edit profile</a>
              ))}
            {embedded && <a href={"/@" + profile.username}>Public view ↗</a>}
          </div>
        )}
      </section>
      {owner && PLACEHOLDER_HANDLE.test(profile.username) && (
        <p className="portfolio-hint">
          @{profile.username} was given to you by the site.{" "}
          {onEditProfile ? (
            <button type="button" onClick={onEditProfile}>
              Choose your own handle
            </button>
          ) : (
            <a href="/account?tab=settings">Choose your own handle</a>
          )}{" "}
          so your profile link is easy to share.
        </p>
      )}
      <nav aria-label="Profile sections">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            aria-pressed={view === tab.key}
            onClick={() => show(tab.key)}
          >
            {tab.label}
            {tab.count ? (
              <>
                {" "}
                <span>{tab.count.toLocaleString()}</span>
              </>
            ) : null}
          </button>
        ))}
      </nav>
      {notice && <p role="status">{notice}</p>}
      {view === "circuits" ? (
        !count(profile, "circuits") ? (
          <p className="portfolio-note">No public circuits yet.</p>
        ) : (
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
                              title={pinned ? "Unpin" : "Pin to profile"}
                              aria-label={pinned ? "Unpin" : "Pin to profile"}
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
                        bylineHidden={entry.author === profile.displayName}
                        toggleLike={like}
                        selectAuthor={(name, owner) =>
                          void filterAuthor(entry.id, name, owner)
                        }
                        toggleTag={(tag) =>
                          location.assign("/?tags=" + encodeURIComponent(tag))
                        }
                        chooseConcept={({ filter, id }) =>
                          location.assign(
                            `/?${filter}=${encodeURIComponent(id)}`,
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
        )
      ) : view === "contributions" ? (
        <Contributions
          profile={profile}
          records={records}
          kind={kind}
          show={show}
        />
      ) : view === "insights" ? (
        <>
          <PortfolioInsights username={profile.username} />
          {owner && (
            <Suspense fallback={null}>
              <MyCircuitStatistics />
            </Suspense>
          )}
        </>
      ) : (
        <Suspense fallback={<p role="status">Loading…</p>}>
          <MySubmissionsContent />
        </Suspense>
      )}
    </>
  );
  if (embedded) return <div className="portfolio embedded">{body}</div>;
  return (
    <div className="gallery-shell">
      <GalleryChrome visitStats={visitStats} />
      <main className="portfolio">{body}</main>
    </div>
  );
}
