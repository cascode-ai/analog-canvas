import "./gallery-tier-pyramid.css";

import type { GalleryQuickFilterCounts } from "../gallery-client";
import type { ActiveGalleryTier } from "../gallery-filters";

function GalleryVerifiedIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="12"
      height="12"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="8" cy="8" r="6.25" />
      <path d="M5.35 8.15 7.15 9.95 10.75 6.15" />
    </svg>
  );
}

export function GalleryTierBar({
  activeTier,
  filterCounts,
  onSelectTier,
}: {
  activeTier: ActiveGalleryTier;
  filterCounts?: Partial<GalleryQuickFilterCounts> | undefined;
  onSelectTier: (tier: ActiveGalleryTier) => void;
}) {
  const tiers: readonly {
    id: ActiveGalleryTier;
    label: string;
    count: number | undefined;
    title: string;
  }[] = [
    {
      id: "verified",
      label: "Verified",
      count: filterCounts?.verified,
      title: "Human maintainer-verified clean schematics",
    },
    {
      id: "netlist",
      label: "+ Netlist-ready",
      count: filterCounts?.netlistTier,
      title:
        "Verified schematics plus all circuits that extract to a SPICE netlist",
    },
    {
      id: "all",
      label: "All circuits",
      count: filterCounts?.allTiers,
      title: "Every public circuit, including drafts and block diagrams",
    },
  ];

  return (
    <div
      className="gallery-tier-bar"
      role="group"
      aria-label="Circuit quality tiers"
      data-testid="gallery-tier-bar"
    >
      {tiers.map(({ id, label, count, title }) => (
        <button
          key={id}
          type="button"
          className="gallery-tier-pill"
          data-testid={`gallery-tier-${id}`}
          aria-pressed={activeTier === id}
          title={title}
          onClick={() => onSelectTier(id)}
        >
          {id === "verified" ? <GalleryVerifiedIcon /> : null}
          <span>{label}</span>
          {count !== undefined ? (
            <span className="gallery-tier-count">{count.toLocaleString()}</span>
          ) : null}
        </button>
      ))}
    </div>
  );
}

export function GalleryTierExpand({
  activeTier,
  filterCounts,
  onSelectTier,
}: {
  activeTier: ActiveGalleryTier;
  filterCounts?: Partial<GalleryQuickFilterCounts> | undefined;
  onSelectTier: (tier: ActiveGalleryTier) => void;
}) {
  if (activeTier === "all" || !filterCounts) return null;
  const verifiedCount = filterCounts.verified ?? 0;
  const netlistCount = filterCounts.netlistTier ?? 0;
  const allCount = filterCounts.allTiers ?? 0;

  if (activeTier === "verified") {
    const extraNetlist = netlistCount - verifiedCount;
    const extraDrafts = allCount - netlistCount;
    const extraAll = allCount - verifiedCount;
    if (extraNetlist <= 0 && extraAll <= 0) return null;
    return (
      <div className="gallery-tier-expand" data-testid="gallery-tier-expand">
        {extraNetlist > 0 ? (
          <>
            <button
              type="button"
              className="gallery-tier-expand-primary"
              data-testid="gallery-tier-expand-next"
              onClick={() => onSelectTier("netlist")}
            >
              Show +{extraNetlist.toLocaleString()} netlist-ready{" "}
              {extraNetlist === 1 ? "circuit" : "circuits"}
            </button>
            {extraDrafts > 0 ? (
              <button
                type="button"
                className="gallery-tier-expand-secondary"
                data-testid="gallery-tier-expand-all"
                onClick={() => onSelectTier("all")}
              >
                Show all {allCount.toLocaleString()} circuits
              </button>
            ) : null}
          </>
        ) : (
          <button
            type="button"
            className="gallery-tier-expand-primary"
            data-testid="gallery-tier-expand-next"
            onClick={() => onSelectTier("all")}
          >
            Show +{extraAll.toLocaleString()}{" "}
            {extraAll === 1 ? "draft or diagram" : "drafts & diagrams"}
          </button>
        )}
      </div>
    );
  }

  const extraDrafts = allCount - netlistCount;
  if (extraDrafts <= 0) return null;
  return (
    <div className="gallery-tier-expand" data-testid="gallery-tier-expand">
      <button
        type="button"
        className="gallery-tier-expand-primary"
        data-testid="gallery-tier-expand-next"
        onClick={() => onSelectTier("all")}
      >
        Show +{extraDrafts.toLocaleString()}{" "}
        {extraDrafts === 1 ? "draft or diagram" : "drafts & diagrams"}
      </button>
    </div>
  );
}
