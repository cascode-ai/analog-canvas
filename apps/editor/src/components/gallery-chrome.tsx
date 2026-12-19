import { AccountMenu, type AccountState } from "./account";
import {
  CommunityLinks,
  PresenterCredit,
  ProductNavigation,
} from "./product-navigation";
import { GalleryGuides } from "./gallery-guides";
import { SITE_CHANGE_LOG_PATH } from "./site-resource-links";
import { useWhatsNewUnread } from "./whats-new";

export function GalleryChrome({
  account = null,
  showWhatsNew = false,
  subtitle,
  editorNotice = false,
  visitStats,
  editorHref = "/editor",
}: {
  account?: Promise<AccountState> | null;
  /** What's new beside Gallery and Editor, carrying the page's dot. */
  showWhatsNew?: boolean;
  editorNotice?: boolean;
  subtitle?: string | undefined;
  visitStats?: { pv: number; uv: number } | null | undefined;
  editorHref?: string;
}) {
  const unread = useWhatsNewUnread();
  return (
    <header className="gallery-chrome" aria-label={subtitle}>
      <div className="app-brand">
        <ProductNavigation
          {...(editorNotice ? {} : { editorHref })}
          brandDot={!showWhatsNew}
        />
        {showWhatsNew && (
          <a
            className="gallery-whats-new"
            href={SITE_CHANGE_LOG_PATH}
            aria-label={unread ? "What's new, unread" : "What's new"}
          >
            <span className="gallery-whats-new-wide">What's new</span>
            <span className="gallery-whats-new-short">New</span>
            {unread ? (
              <span className="whats-new-dot" aria-hidden="true" />
            ) : null}
          </a>
        )}
      </div>
      <div className="gallery-credit-group">
        <PresenterCredit />
        <VisitorStats visitStats={visitStats} />
      </div>
      <nav className="gallery-actions">
        <GalleryGuides editorHref={editorHref} />
        <CommunityLinks surface="gallery" />
        <AccountMenu preload={account} />
      </nav>
    </header>
  );
}

const compactCount = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumSignificantDigits: 3,
});

/** The Analytics link. Its words, short counts and chart mark are all
 * rendered; gallery.css shows the one the header's width allows, and the
 * full counts stay its name and tooltip. */
function VisitorStats({
  visitStats,
}: {
  visitStats: { pv: number; uv: number } | null | undefined;
}) {
  const full = visitStats
    ? `${visitStats.uv.toLocaleString("en")} visitors · ${visitStats.pv.toLocaleString("en")} views`
    : null;
  return (
    <a
      className="analytics-link gallery-analytics-link"
      href="/analytics"
      data-testid="gallery-analytics"
      title={full ?? "Open visitor analytics"}
      aria-label={full ?? undefined}
    >
      <span className="analytics-words">{full ?? "Analytics"}</span>
      {visitStats && (
        <span className="analytics-counts" aria-hidden="true">
          <svg viewBox="0 0 16 16">
            <circle cx="8" cy="5.5" r="2.5" />
            <path d="M3 13.5c.6-2.6 2.6-4 5-4s4.4 1.4 5 4" />
          </svg>
          {compactCount.format(visitStats.uv)}
          <svg viewBox="0 0 16 16">
            <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" />
            <circle cx="8" cy="8" r="2" />
          </svg>
          {compactCount.format(visitStats.pv)}
        </span>
      )}
      <svg className="analytics-mark" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M2.5 13.5h11M4.5 11V8M8 11V4M11.5 11V6.5" />
      </svg>
    </a>
  );
}
