/**
 * Human maintainer-verified top-left 45° diagonal corner ribbon (#2914), shared
 * across Gallery wall tiles, opened reading cards, and the phone circuit view.
 */
export function GalleryVerifiedBadge() {
  return (
    <span
      className="gallery-verified-ribbon"
      data-testid="gallery-verified-badge"
      title="Verified clean schematic by a human maintainer"
    >
      <span className="gallery-verified-ribbon-band">
        <svg
          viewBox="0 0 12 12"
          width="9.5"
          height="9.5"
          aria-hidden="true"
          focusable="false"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M2.3 6.3 4.8 8.8 9.8 3.5" />
        </svg>
        <span>Verified</span>
      </span>
    </span>
  );
}
