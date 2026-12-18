import { AccountMenu } from "./account";
import {
  CommunityLinks,
  PresenterCredit,
  ProductNavigation,
} from "./product-navigation";
import { GalleryGuides } from "./gallery-guides";

export function GalleryChrome({
  showTour = false,
  subtitle,
  editorNotice = false,
  visitStats,
  editorHref = "/editor",
}: {
  showTour?: boolean;
  editorNotice?: boolean;
  subtitle?: string | undefined;
  visitStats?: { pv: number; uv: number } | null | undefined;
  editorHref?: string;
}) {
  return (
    <header className="gallery-chrome" aria-label={subtitle}>
      <div className="app-brand">
        <ProductNavigation {...(editorNotice ? {} : { editorHref })} />
        {showTour && (
          <a className="gallery-tour" href="/new" title="Quick tour">
            New
          </a>
        )}
      </div>
      <div className="gallery-credit-group">
        <PresenterCredit />
        <a
          className="analytics-link gallery-analytics-link"
          href="/analytics"
          data-testid="gallery-analytics"
          title="Open visitor analytics"
        >
          {visitStats ? (
            <>
              {visitStats.uv.toLocaleString()} visitors ·{" "}
              {visitStats.pv.toLocaleString()} views
            </>
          ) : (
            "Analytics"
          )}
        </a>
      </div>
      <nav className="gallery-actions">
        <GalleryGuides editorHref={editorHref} />
        <CommunityLinks surface="gallery" />
        <AccountMenu />
      </nav>
    </header>
  );
}
