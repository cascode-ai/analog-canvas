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

/** The Analytics link: the site's counts, shown only where they fit beside the
 * whole credit (gallery.css). */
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
    >
      {full ?? "Analytics"}
    </a>
  );
}
