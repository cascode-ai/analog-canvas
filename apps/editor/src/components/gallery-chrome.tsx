import { NavigationTip } from "./navigation-tip";
import { AccountMenu } from "./account";
import { CommunityLinks, ProductNavigation } from "./product-navigation";
import { GalleryGuides } from "./gallery-guides";

export function GalleryChrome({
  subtitle,
  editorNotice = false,
  visitStats,
  editorHref = "/editor",
}: {
  editorNotice?: boolean;
  subtitle?: string | undefined;
  visitStats?: { pv: number; uv: number } | null | undefined;
  editorHref?: string;
}) {
  return (
    <>
      <header className="gallery-chrome" aria-label={subtitle}>
        <div className="app-brand">
          <ProductNavigation {...(editorNotice ? {} : { editorHref })} />
        </div>
        <div className="gallery-credit-group">
          <div className="tokenzhang-credit">
            <span className="tokenzhang-credit-kicker">Presented by</span>
            <a
              className="tokenzhang-link"
              href="https://tokenzhang.com"
              target="_blank"
              rel="noreferrer"
              aria-label="TokenZhang"
              title="TokenZhang"
            >
              <img
                className="tokenzhang-link-icon"
                src="/tokenzhang-favicon.png"
                alt=""
                width={16}
                height={16}
              />
              <span className="tokenzhang-link-label">TokenZhang</span>
            </a>
          </div>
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
          <AccountMenu />
        </nav>
        <CommunityLinks surface="gallery" />
      </header>
      {!subtitle && <NavigationTip />}
    </>
  );
}
