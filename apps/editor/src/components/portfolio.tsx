import { useMemo, useState } from "react";
import "../styles/gallery-entry.css";
import "./portfolio.css";
import { GalleryChrome } from "./gallery-chrome";
import { HeartIcon } from "./gallery-feed-tile";
import { galleryPart } from "./gallery-part";
import { TilePreview } from "./tile-preview";
import { requestSignIn } from "./sign-in-request";
import { galleryLikeRequest } from "../gallery-like-request";
import {
  announceGalleryChange,
  galleryPreviewUrl,
  type GalleryFeedEntry,
} from "../gallery-client";
import { usePageTitle } from "../app/use-page-title";
import { dateLabel } from "../date-label";
import type { CreditMetric } from "../gallery-contributors";
import { PortfolioInsights } from "./portfolio-insights";

const MyCircuitStatistics = galleryPart(() =>
  import("./gallery-stats").then((m) => ({ default: m.MyCircuitStatistics })),
);
const MySubmissionsContent = galleryPart(() =>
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

/** Kept for the records endpoint so old API responses remain readable. */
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

export type Category =
  "overview" | "circuits" | "contributions" | "insights" | "manage";

/** Legacy values are accepted for old hashes, but never rendered as tabs. */
export type ContributionKind = "fixes" | "reviews" | "reuses";
const PLACEHOLDER_HANDLE = /^maker-[0-9a-f]{8}$/;

function count(profile: Portfolio, key: CreditMetric) {
  return profile.counts?.[key] ?? 0;
}

function groupOf(entry: GalleryFeedEntry) {
  return entry.classification?.group?.trim() || "Uncategorized";
}

function metric(value: number | undefined) {
  return (value ?? 0).toLocaleString();
}

function circuitStatus(entry: GalleryFeedEntry) {
  if (entry.simVerified) return "Verified";
  if (entry.publicSimulation || entry.hasSimulationMaterials)
    return "Simulation";
  return "Published";
}

function preview(entry: GalleryFeedEntry) {
  return (
    <TilePreview
      src={galleryPreviewUrl(entry.id, entry.previewRevision)}
      alt={`Preview of ${entry.name}`}
      {...(entry.previewWidth !== undefined && entry.previewHeight !== undefined
        ? { width: entry.previewWidth, height: entry.previewHeight }
        : {})}
    />
  );
}

function PortfolioCircuitCard({
  entry,
  pinned,
  onPin,
  onLike,
}: {
  entry: GalleryFeedEntry & { canPin: boolean };
  pinned: boolean;
  onPin: (entry: GalleryFeedEntry & { canPin: boolean }) => void;
  onLike: (id: string, take: boolean) => void;
}) {
  const tags = entry.tags?.slice(0, 3) ?? [];
  const group = groupOf(entry);
  return (
    <article
      className="portfolio-circuit-card portfolio-work"
      data-testid={`portfolio-circuit-${entry.id}`}
    >
      <div className="portfolio-circuit-preview">
        <a href={`/g/${encodeURIComponent(entry.id)}`} aria-label={entry.name}>
          {preview(entry)}
        </a>
        {pinned && !entry.canPin ? (
          <span
            className="portfolio-pin-button is-pinned"
            role="img"
            title="Pinned"
            aria-label="Pinned"
          >
            <Pin />
          </span>
        ) : entry.canPin ? (
          <button
            type="button"
            className={
              pinned ? "portfolio-pin-button is-pinned" : "portfolio-pin-button"
            }
            title={pinned ? "Unpin circuit" : "Pin circuit to profile"}
            aria-label={pinned ? "Unpin circuit" : "Pin circuit to profile"}
            aria-pressed={pinned}
            onClick={() => onPin(entry)}
          >
            <Pin />
          </button>
        ) : null}
      </div>
      <div className="portfolio-circuit-body">
        <div className="portfolio-circuit-title-row">
          <div className="portfolio-circuit-title-wrap">
            {pinned && <span className="portfolio-chip pinned">Pinned</span>}
            <a
              className="portfolio-circuit-title"
              href={`/g/${encodeURIComponent(entry.id)}`}
            >
              {entry.name}
            </a>
          </div>
          <span className="portfolio-circuit-state">
            {circuitStatus(entry)}
          </span>
        </div>
        <div className="portfolio-chip-row">
          <span className="portfolio-chip">{group}</span>
          {entry.netlistable && (
            <span className="portfolio-chip green">Netlist</span>
          )}
          {entry.hasReference && (
            <span className="portfolio-chip blue">Reference</span>
          )}
          {entry.publicSimulation && (
            <span className="portfolio-chip violet">Simulation</span>
          )}
          {tags
            .filter((tag) => tag !== group)
            .map((tag) => (
              <span className="portfolio-chip" key={tag}>
                {tag}
              </span>
            ))}
        </div>
        {entry.description && (
          <p className="portfolio-circuit-description">{entry.description}</p>
        )}
        <div className="portfolio-circuit-details">
          <span>
            <b>{entry.componentCount ?? "—"}</b>
            <small>components</small>
          </span>
          <span>
            <b>{entry.netlistable ? "Ready" : "—"}</b>
            <small>netlist</small>
          </span>
          <span>
            <b>{circuitStatus(entry)}</b>
            <small>state</small>
          </span>
        </div>
        <div className="portfolio-circuit-meta">
          <time dateTime={entry.createdAt}>{dateLabel(entry.createdAt)}</time>
          <button
            type="button"
            className="portfolio-like-button"
            aria-label={entry.likedByViewer ? "Unlike circuit" : "Like circuit"}
            aria-pressed={entry.likedByViewer ?? false}
            onClick={() => onLike(entry.id, !entry.likedByViewer)}
          >
            <HeartIcon filled={entry.likedByViewer === true} />
            {metric(entry.likes)}
          </button>
          {entry.views !== undefined && <span>◉ {metric(entry.views)}</span>}
          {entry.reuseCount ? (
            <button
              type="button"
              className="portfolio-reuse-button"
              aria-label={`${entry.reuseCount} public reuse${
                entry.reuseCount === 1 ? "" : "s"
              } of ${entry.name}`}
              onClick={() =>
                window.location.assign(
                  `/g/${encodeURIComponent(entry.id)}#tree`,
                )
              }
            >
              ↗ {metric(entry.reuseCount)}
            </button>
          ) : null}
        </div>
      </div>
    </article>
  );
}

function PortfolioRecentRow({ entry }: { entry: GalleryFeedEntry }) {
  return (
    <div className="portfolio-recent-row portfolio-work">
      <a
        className="portfolio-recent-preview"
        href={`/g/${encodeURIComponent(entry.id)}`}
        aria-label={entry.name}
      >
        {preview(entry)}
      </a>
      <div className="portfolio-recent-copy">
        <a
          className="portfolio-recent-title"
          href={`/g/${encodeURIComponent(entry.id)}`}
        >
          {entry.name}
        </a>
        <span>
          {groupOf(entry)} · {dateLabel(entry.createdAt)} ·{" "}
          {circuitStatus(entry)}
        </span>
      </div>
      <a
        className="portfolio-section-link"
        href={`/g/${encodeURIComponent(entry.id)}`}
      >
        Open
      </a>
    </div>
  );
}

/**
 * When the newest circuit was published, or null when the loaded page cannot
 * say: pins lead the first page, then the others, newest first.
 */
function latestPublished(profile: Portfolio, loadedPage: number) {
  const { entries, pins } = profile;
  const known =
    loadedPage === 0 &&
    (entries.length >= count(profile, "circuits") ||
      entries.some((entry) => !pins.includes(entry.id)));
  return known
    ? entries.reduce<string | null>(
        (newest, { createdAt }) =>
          newest && newest >= createdAt ? newest : createdAt,
        null,
      )
    : null;
}

function PortfolioOverview({
  profile,
  loadedPage,
  onPin,
  onLike,
  show,
}: {
  profile: Portfolio;
  loadedPage: number;
  onPin: (entry: GalleryFeedEntry & { canPin: boolean }) => void;
  onLike: (id: string, take: boolean) => void;
  show: (view: Category) => void;
}) {
  const latest = latestPublished(profile, loadedPage);
  const pinned = profile.entries.filter((entry) =>
    profile.pins.includes(entry.id),
  );
  const recent = profile.entries
    .filter((entry) => !profile.pins.includes(entry.id))
    .slice(0, 4);
  const groups = [
    ...new Set(
      profile.entries.map(groupOf).filter((group) => group !== "Uncategorized"),
    ),
  ].slice(0, 4);
  return (
    <section className="portfolio-overview" aria-label="Profile overview">
      <div className="portfolio-overview-layout">
        <div>
          <div className="portfolio-section-head">
            <div>
              <h2>Pinned circuits</h2>
              <p>The work this profile wants visitors to see first.</p>
            </div>
            {profile.mine ? (
              <button
                type="button"
                className="portfolio-section-link"
                onClick={() => show("circuits")}
              >
                Customize pins
              </button>
            ) : null}
          </div>
          {pinned.length ? (
            <div className="portfolio-circuit-grid overview-grid">
              {pinned.map((entry) => (
                <PortfolioCircuitCard
                  key={entry.id}
                  entry={entry}
                  pinned
                  onPin={onPin}
                  onLike={onLike}
                />
              ))}
            </div>
          ) : profile.pins.length ? null : (
            <div className="portfolio-empty">
              {profile.mine
                ? "No pinned circuits yet. Pin up to six circuits from the Circuits tab."
                : "No pinned circuits."}
            </div>
          )}

          <div className="portfolio-recent-section">
            <div className="portfolio-section-head">
              <div>
                <h2>Recent circuits</h2>
                <p>The latest additions to this public profile.</p>
              </div>
              <button
                type="button"
                className="portfolio-section-link"
                onClick={() => show("circuits")}
              >
                View all circuits
              </button>
            </div>
            {recent.length ? (
              <div className="portfolio-recent-list">
                {recent.map((entry) => (
                  <PortfolioRecentRow key={entry.id} entry={entry} />
                ))}
              </div>
            ) : (
              <div className="portfolio-empty">No recent circuits to show.</div>
            )}
          </div>
        </div>

        <aside className="portfolio-snapshot" aria-label="Profile snapshot">
          <h3>Profile snapshot</h3>
          <div className="portfolio-snapshot-row">
            <span>Public circuits</span>
            <strong>{metric(count(profile, "circuits"))}</strong>
          </div>
          <div className="portfolio-snapshot-row">
            <span>Pinned circuits</span>
            <strong>{metric(profile.pins.length)}</strong>
          </div>
          <div className="portfolio-snapshot-row">
            <span>Top groups</span>
            <span className="portfolio-snapshot-groups">
              {groups.length
                ? groups.map((group) => (
                    <span className="portfolio-chip" key={group}>
                      {group}
                    </span>
                  ))
                : "Not grouped yet"}
            </span>
          </div>
          {latest && (
            <div className="portfolio-snapshot-row">
              <span>Latest published</span>
              <strong>{dateLabel(latest)}</strong>
            </div>
          )}
          <div className="portfolio-snapshot-row">
            <span>Profile URL</span>
            <button
              type="button"
              className="portfolio-snapshot-link"
              onClick={() =>
                void navigator.clipboard
                  .writeText(location.origin + "/@" + profile.username)
                  .catch(() => undefined)
              }
            >
              /@{profile.username}
            </button>
          </div>
        </aside>
      </div>
    </section>
  );
}

function PortfolioCircuits({
  profile,
  page,
  go,
  onPin,
  onLike,
}: {
  profile: Portfolio;
  page: number;
  go: (page: number) => void;
  onPin: (entry: GalleryFeedEntry & { canPin: boolean }) => void;
  onLike: (id: string, take: boolean) => void;
}) {
  const [query, setQuery] = useState("");
  const [chosenGroup, setGroup] = useState("all");
  const [sort, setSort] = useState<"newest" | "views" | "likes" | "reuses">(
    "newest",
  );
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [layout, setLayout] = useState<"grid" | "list">("grid");
  const groups = useMemo(
    () =>
      [...new Set(profile.entries.map(groupOf))].sort((a, b) =>
        a.localeCompare(b),
      ),
    [profile.entries],
  );
  // The filters cover the loaded page: a group it has none of filters nothing.
  const group = groups.includes(chosenGroup) ? chosenGroup : "all";
  const entries = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const filtered = profile.entries.filter((entry) => {
      const haystack = [
        entry.name,
        entry.description,
        groupOf(entry),
        ...(entry.tags ?? []),
        ...(entry.card?.conditions ?? []),
      ]
        .join(" ")
        .toLocaleLowerCase();
      return (
        (!needle || haystack.includes(needle)) &&
        (group === "all" || groupOf(entry) === group) &&
        (!pinnedOnly || profile.pins.includes(entry.id))
      );
    });
    return filtered.sort((a, b) => {
      if (sort === "views") return (b.views ?? 0) - (a.views ?? 0);
      if (sort === "likes") return (b.likes ?? 0) - (a.likes ?? 0);
      if (sort === "reuses") return (b.reuseCount ?? 0) - (a.reuseCount ?? 0);
      return b.createdAt.localeCompare(a.createdAt);
    });
  }, [group, pinnedOnly, profile.entries, profile.pins, query, sort]);
  const shown = entries.length;
  const total = count(profile, "circuits");
  return (
    <section className="portfolio-circuits" aria-label="Circuits">
      <div className="portfolio-section-head">
        <div>
          <h2>Circuits</h2>
          <p>Search and filter the circuits on this page.</p>
        </div>
        <span className="portfolio-section-count">
          {shown.toLocaleString()} shown · {total.toLocaleString()} total
        </span>
      </div>
      <div className="portfolio-toolbar-shell">
        <div className="portfolio-toolbar">
          <input
            type="search"
            value={query}
            aria-label="Search circuits"
            placeholder="Search this page by title, group or tag"
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          <select
            aria-label="Filter by group"
            value={group}
            onChange={(event) => setGroup(event.currentTarget.value)}
          >
            <option value="all">All groups</option>
            {groups.map((item) => (
              <option value={item} key={item}>
                {item}
              </option>
            ))}
          </select>
          <select
            aria-label="Sort circuits"
            value={sort}
            onChange={(event) =>
              setSort(
                event.currentTarget.value as
                  "newest" | "views" | "likes" | "reuses",
              )
            }
          >
            <option value="newest">Newest first</option>
            <option value="views">Most viewed</option>
            <option value="likes">Most liked</option>
            <option value="reuses">Most reused</option>
          </select>
          <div className="portfolio-layout-switch" aria-label="Circuit layout">
            <button
              type="button"
              className={layout === "grid" ? "active" : undefined}
              aria-label="Grid view"
              aria-pressed={layout === "grid"}
              onClick={() => setLayout("grid")}
            >
              ▦
            </button>
            <button
              type="button"
              className={layout === "list" ? "active" : undefined}
              aria-label="List view"
              aria-pressed={layout === "list"}
              onClick={() => setLayout("list")}
            >
              ☷
            </button>
          </div>
        </div>
        <div className="portfolio-toolbar-meta">
          <label>
            <input
              type="checkbox"
              checked={pinnedOnly}
              onChange={(event) => setPinnedOnly(event.currentTarget.checked)}
            />
            Pinned only
          </label>
          <span>
            {page > 0 ? `Page ${page + 1} · ` : ""}
            {shown.toLocaleString()} circuits on this page
          </span>
        </div>
      </div>
      {entries.length ? (
        <div className={`portfolio-circuit-grid ${layout}`}>
          {entries.map((entry) => (
            <PortfolioCircuitCard
              key={entry.id}
              entry={entry}
              pinned={profile.pins.includes(entry.id)}
              onPin={onPin}
              onLike={onLike}
            />
          ))}
        </div>
      ) : (
        <div className="portfolio-empty">No circuits match these filters.</div>
      )}
      <div className="portfolio-pages">
        {page > 0 ? (
          <button type="button" onClick={() => go(page - 1)}>
            Previous
          </button>
        ) : (
          <span />
        )}
        {(page + 1) * 30 < total && (
          <button type="button" onClick={() => go(page + 1)}>
            Next
          </button>
        )}
      </div>
    </section>
  );
}

function PortfolioContributions({
  profile,
  show,
}: {
  profile: Portfolio;
  show: (view: Category) => void;
}) {
  const months = useMemo(() => {
    const now = new Date();
    const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1);
    return Array.from({ length: 12 }, (_, index) => {
      const date = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11 + index, 1),
      );
      const key = `${date.getUTCFullYear()}-${String(
        date.getUTCMonth() + 1,
      ).padStart(2, "0")}`;
      const additions = profile.entries.filter((entry) => {
        const created = Date.parse(entry.createdAt);
        return (
          Number.isFinite(created) &&
          created >= start &&
          new Date(created).toISOString().slice(0, 7) === key
        );
      }).length;
      return {
        key,
        label: date.toLocaleDateString("en-US", {
          timeZone: "UTC",
          month: "short",
        }),
        additions,
      };
    });
  }, [profile.entries]);
  const max = Math.max(1, ...months.map((month) => month.additions));
  const recent = profile.entries.slice(0, 5);
  return (
    <section className="portfolio-contributions" aria-label="Contributions">
      <div className="portfolio-section-head">
        <div>
          <h2>Contributions</h2>
          <p>Circuits published to this profile.</p>
        </div>
      </div>
      <div className="portfolio-contribution-card">
        <span className="portfolio-contribution-icon">C</span>
        <div>
          <h3>Circuit</h3>
          <p>New circuits published to the public profile</p>
        </div>
        <div className="portfolio-contribution-total">
          <strong>{metric(count(profile, "circuits"))}</strong>
          <span>total circuits</span>
        </div>
      </div>
      <div className="portfolio-contribution-layout">
        <div className="portfolio-chart-panel">
          <div className="portfolio-chart-head">
            <strong>Recent Circuit additions</strong>
            <span>Latest profile page</span>
          </div>
          <div
            className="portfolio-bars"
            aria-label="Circuit additions by month"
          >
            {months.map((month) => (
              <i
                key={month.key}
                title={`${month.label}: ${month.additions}`}
                style={{ height: `${(month.additions / max) * 100}%` }}
              />
            ))}
          </div>
          <div className="portfolio-chart-labels">
            {[0, 3, 6, 9, 11].map((index) => (
              <span key={index} style={{ gridColumn: index + 1 }}>
                {months[index]!.label}
              </span>
            ))}
          </div>
        </div>
        <aside className="portfolio-contribution-note">
          <h3>Contribution rule</h3>
          <p>
            A published Circuit counts once. Editing a circuit updates that
            record and does not create another contribution type.
          </p>
          <button
            type="button"
            className="portfolio-section-link"
            onClick={() => show("circuits")}
          >
            Browse circuits
          </button>
        </aside>
      </div>
      {recent.length ? (
        <div className="portfolio-recent-list contribution-list">
          {recent.map((entry) => (
            <PortfolioRecentRow key={entry.id} entry={entry} />
          ))}
        </div>
      ) : (
        <div className="portfolio-empty">No Circuit contributions yet.</div>
      )}
    </section>
  );
}

export default function PortfolioPage({
  visitStats,
  profile,
  page,
  loadedPage,
  go,
  view: selected,
  show,
  reload,
  embedded,
  onEditProfile,
}: {
  visitStats: { pv: number; uv: number } | null | undefined;
  /** Retained as an optional compatibility prop for older route callers. */
  records?: Records | null | undefined;
  profile: Portfolio | null | undefined;
  page: number;
  /** The page `profile.entries` came with, until the page asked for arrives. */
  loadedPage: number;
  go: (page: number) => void;
  view: Category;
  kind?: ContributionKind | "all";
  show: (view: Category, kind?: ContributionKind | "all") => void;
  reload: () => void;
  embedded: boolean;
  onEditProfile?: (() => void) | undefined;
}) {
  const [notice, report] = useState("");
  usePageTitle(profile?.displayName ?? "Profile", !embedded);
  const owner = !!profile?.mine;
  const contributions = profile ? count(profile, "circuits") : 0;
  const Name = embedded ? "h2" : "h1";
  const tabs: { key: Category; label: string; count?: number }[] = profile
    ? [
        ...(embedded ? [] : [{ key: "overview" as const, label: "Overview" }]),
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
              },
            ]
          : []),
        ...(profile.insights
          ? [{ key: "insights" as const, label: "Insights" }]
          : []),
        ...(owner ? [{ key: "manage" as const, label: "Manage" }] : []),
      ]
    : [];
  const view = tabs.some((tab) => tab.key === selected)
    ? selected
    : embedded
      ? "circuits"
      : "overview";

  async function pin(entry: GalleryFeedEntry & { canPin: boolean }) {
    const pinned = profile?.pins.includes(entry.id) ?? false;
    report("");
    try {
      const result = await fetch("/api/auth/portfolio", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: entry.id, pinned: !pinned }),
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
      <section className="portfolio-hero">
        <div className="portfolio-person">
          <div className="portfolio-avatar" aria-hidden="true">
            {Array.from(profile.displayName)[0]?.toUpperCase()}
          </div>
          <div className="portfolio-identity">
            <span className="portfolio-eyebrow">Analog Canvas profile</span>
            <Name>{profile.displayName}</Name>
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
            {profile.affiliation && (
              <span className="portfolio-affiliation">
                {profile.affiliation}
              </span>
            )}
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
              {embedded && <a href={`/@${profile.username}`}>Public view ↗</a>}
            </div>
          )}
        </div>
        <div className="portfolio-stat-grid" aria-label="Profile totals">
          <div>
            <strong>{metric(count(profile, "circuits"))}</strong>
            <span>Circuits</span>
          </div>
          <div>
            <strong>{metric(profile.pins.length)}</strong>
            <span>Pinned</span>
          </div>
          {/* Totals only: one page of many would read as one (#3177). */}
          {profile.entries.length === count(profile, "circuits") ? (
            <>
              <div>
                <strong>
                  {metric(
                    profile.entries.filter((entry) => entry.netlistable).length,
                  )}
                </strong>
                <span>With netlist</span>
              </div>
              <div>
                <strong>
                  {metric(
                    profile.entries.reduce(
                      (sum, entry) => sum + (entry.views ?? 0),
                      0,
                    ),
                  )}
                </strong>
                <span>Views</span>
              </div>
            </>
          ) : null}
        </div>
      </section>
      {owner && PLACEHOLDER_HANDLE.test(profile.username) && (
        <p className="portfolio-hint">
          @{profile.username} was given to you by the site. Choose your own
          handle in Settings so your profile link is easy to share.{" "}
          {onEditProfile ? (
            <button type="button" onClick={onEditProfile}>
              Choose your own handle
            </button>
          ) : (
            <a href="/account?tab=settings">Choose your own handle</a>
          )}
        </p>
      )}
      <nav className="portfolio-tabs" aria-label="Profile sections">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            aria-pressed={view === tab.key}
            onClick={() => show(tab.key)}
          >
            {tab.label}
            {tab.count !== undefined ? (
              <>
                {" "}
                <span>{tab.count.toLocaleString()}</span>
              </>
            ) : null}
          </button>
        ))}
      </nav>
      {notice && (
        <p className="portfolio-notice" role="status">
          {notice}
        </p>
      )}
      {view === "overview" ? (
        <PortfolioOverview
          profile={profile}
          loadedPage={loadedPage}
          onPin={(entry) => void pin(entry)}
          onLike={(id, take) => void like(id, take)}
          show={(next) => show(next)}
        />
      ) : view === "circuits" ? (
        !count(profile, "circuits") ? (
          <p className="portfolio-note">No public circuits yet.</p>
        ) : (
          <PortfolioCircuits
            profile={profile}
            page={page}
            go={go}
            onPin={(entry) => void pin(entry)}
            onLike={(id, take) => void like(id, take)}
          />
        )
      ) : view === "contributions" ? (
        <PortfolioContributions profile={profile} show={(next) => show(next)} />
      ) : view === "insights" ? (
        <>
          <PortfolioInsights username={profile.username} />
          {owner && <MyCircuitStatistics />}
        </>
      ) : (
        <MySubmissionsContent />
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
