import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import type { GalleryTagOption } from "../gallery-client";
import { GalleryTagGroups } from "./gallery-tag-groups";
import { galleryOriginTagMark } from "../gallery-origin-tags";

const WIDTH_KEY = "icm.gallery.sidebarWidth";
const COLLAPSED_KEY = "icm.gallery.sidebarCollapsed";
const MIN_SIDEBAR_HEIGHT = 120;
const useIsomorphicLayoutEffect =
  typeof document === "undefined" ? useEffect : useLayoutEffect;

/**
 * Visible height available to a sticky sidebar inside `.gallery-shell`,
 * bounded by both the scroll viewport and the sidebar track (#2654).
 */
export function stickySidebarMaxHeight({
  shellTop,
  shellClientHeight,
  stickyTopOffset,
  trackTop,
  trackBottom,
}: {
  shellTop: number;
  shellClientHeight: number;
  stickyTopOffset: number;
  trackTop: number;
  trackBottom: number;
}): number {
  const visibleTop = Math.max(trackTop, shellTop + stickyTopOffset);
  const visibleBottom = Math.min(shellTop + shellClientHeight, trackBottom);
  return Math.max(MIN_SIDEBAR_HEIGHT, Math.floor(visibleBottom - visibleTop));
}

/**
 * Sticky scrollable body shared by Gallery and Review sidebars. Keeps its
 * max-height within the visible `.gallery-shell` viewport at every scroll
 * offset so the bottom of the menu is reachable without scrolling the page.
 */
export function GallerySidebarScrollArea({
  id,
  testId,
  mobileOpen,
  ariaLabel,
  children,
}: {
  id?: string;
  testId?: string;
  mobileOpen?: boolean;
  ariaLabel: string;
  children: ReactNode;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const asideRef = useRef<HTMLElement>(null);

  useIsomorphicLayoutEffect(() => {
    const track = trackRef.current;
    const aside = asideRef.current;
    const shell = aside?.closest<HTMLElement>(".gallery-shell");
    if (!track || !aside || !shell) return;
    let lastHeight: number | null = null;
    const clear = () => {
      if (lastHeight === null) return;
      aside.style.removeProperty("--gallery-sidebar-max-height");
      lastHeight = null;
    };
    const update = () => {
      const style = getComputedStyle(aside);
      if (style.position !== "sticky") {
        clear();
        return;
      }
      const trackRect = track.getBoundingClientRect();
      if (trackRect.height <= 0 || shell.clientHeight <= 0) return;
      const shellRect = shell.getBoundingClientRect();
      const nextHeight = stickySidebarMaxHeight({
        shellTop: shellRect.top + shell.clientTop,
        shellClientHeight: shell.clientHeight,
        stickyTopOffset: Number.parseFloat(style.top) || 0,
        trackTop: trackRect.top,
        trackBottom: trackRect.bottom,
      });
      if (nextHeight === lastHeight) return;
      aside.style.setProperty(
        "--gallery-sidebar-max-height",
        `${nextHeight}px`,
      );
      lastHeight = nextHeight;
    };
    update();
    shell.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    if (observer) {
      observer.observe(shell);
      observer.observe(track);
      if (track.parentElement) observer.observe(track.parentElement);
      for (const child of shell.children) {
        if (child instanceof HTMLElement && !child.contains(track))
          observer.observe(child);
      }
    }
    return () => {
      shell.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      observer?.disconnect();
      clear();
    };
  }, []);

  return (
    <div ref={trackRef} className="gallery-sidebar-track">
      <div className="gallery-sidebar-track-inner">
        <aside
          ref={asideRef}
          id={id}
          className="gallery-tag-sidebar"
          data-testid={testId}
          data-open={mobileOpen}
          aria-label={ariaLabel}
        >
          {children}
        </aside>
      </div>
    </div>
  );
}

/** Whether a sidebar is folded to the left, remembered under its key. */
export function useCollapsedSidebar(key: string): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  });
  const toggle = () =>
    setCollapsed((current) => {
      try {
        localStorage.setItem(key, current ? "0" : "1");
      } catch {
        // It folds; only the memory of it is lost.
      }
      return !current;
    });
  return [collapsed, toggle];
}

/** The button that folds a sidebar to the left, or opens it again. */
export function SidebarFoldButton({
  collapsed,
  onToggle,
  testId,
}: {
  collapsed: boolean;
  onToggle: () => void;
  testId: string;
}) {
  const label = collapsed ? "Show the sidebar" : "Hide the sidebar";
  return (
    <button
      type="button"
      className="sidebar-fold-button"
      aria-label={label}
      title={label}
      aria-expanded={!collapsed}
      data-testid={testId}
      onClick={onToggle}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <rect
          x="1.75"
          y="2.75"
          width="12.5"
          height="10.5"
          rx="1.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
        />
        <path d="M6 3v10" stroke="currentColor" strokeWidth="1.4" />
        <path
          d={collapsed ? "m9 6.2 1.8 1.8L9 9.8" : "m11 6.2-1.8 1.8 1.8 1.8"}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}
const MIN_WIDTH = 180;
const MAX_WIDTH = 420;

function readSidebarWidth(): number | null {
  try {
    const saved = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(saved) && saved >= MIN_WIDTH
      ? Math.min(saved, MAX_WIDTH)
      : null;
  } catch {
    return null;
  }
}

export function GalleryTagSidebar({
  tags,
  groupCounts,
  countsLoading = false,
  selected,
  onChange,
  search,
  onSearchChange,
  quickFilters,
  quickSelected = 0,
  sizeFilters,
  sizeSelected = 0,
  onClearSizes,
  adminTools,
}: {
  tags: GalleryTagOption[];
  groupCounts?: Readonly<Record<string, number>>;
  countsLoading?: boolean;
  selected: string[];
  onChange: (tags: string[]) => void;
  search: string;
  onSearchChange: (search: string) => void;
  quickFilters: ReactNode;
  quickSelected?: number;
  /** The part-count sizes, any number of which may be chosen. */
  sizeFilters?: ReactNode;
  sizeSelected?: number;
  onClearSizes?: () => void;
  adminTools?: ReactNode;
}) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [collapsed, toggleCollapsed] = useCollapsedSidebar(COLLAPSED_KEY);
  // An origin (From Virtuoso) is a quick filter: the Tags heading neither
  // counts nor clears it.
  const circuitTagsSelected = selected.filter(
    (tag) => !galleryOriginTagMark(tag),
  ).length;
  const totalSelected = circuitTagsSelected + sizeSelected + quickSelected;
  const slotRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    pointerId: number;
    x: number;
    width: number;
  } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [preferredWidth, setPreferredWidth] = useState(readSidebarWidth);
  const [containerWidth, setContainerWidth] = useState(1024);
  useEffect(() => {
    const container = slotRef.current?.parentElement;
    if (!container) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setContainerWidth(entry.contentRect.width);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);
  // Preserve the user's preference when the window temporarily becomes narrow.
  const maxWidth = Math.max(
    MIN_WIDTH,
    Math.min(MAX_WIDTH, Math.floor(containerWidth * 0.45)),
  );
  // 262 px fits every tag name of the taxonomy on one line.
  const width = Math.max(
    MIN_WIDTH,
    Math.min(maxWidth, preferredWidth ?? (containerWidth <= 900 ? 204 : 262)),
  );
  const resize = (next: number) => {
    const bounded = Math.max(MIN_WIDTH, Math.min(maxWidth, Math.round(next)));
    setPreferredWidth(bounded);
    try {
      localStorage.setItem(WIDTH_KEY, String(bounded));
    } catch {
      // Resizing remains available when browser storage is disabled.
    }
  };
  const finishDrag = () => {
    dragRef.current = null;
    setDragging(false);
  };
  // Folded, the sidebar is a strip with the button that opens it again;
  // its search and filters keep their state.
  if (collapsed)
    return (
      <div
        ref={slotRef}
        className="gallery-sidebar-slot"
        data-collapsed="true"
        data-testid="gallery-sidebar-collapsed"
      >
        <SidebarFoldButton
          collapsed
          onToggle={toggleCollapsed}
          testId="gallery-sidebar-fold"
        />
      </div>
    );
  return (
    <div
      ref={slotRef}
      className="gallery-sidebar-slot"
      style={{ "--gallery-sidebar-width": `${width}px` } as CSSProperties}
    >
      <div className="gallery-sidebar-search">
        {/* The magnifier says what the field is; it searches as you type,
            and a click on the magnifier lands in the field. */}
        <label className="gallery-search-field">
          <svg
            className="gallery-search-icon"
            viewBox="0 0 16 16"
            aria-hidden="true"
          >
            <circle
              cx="6.75"
              cy="6.75"
              r="4.75"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
            />
            <path
              d="m10.3 10.3 3.7 3.7"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </svg>
          <input
            className="gallery-search-input"
            autoComplete="off"
            type="search"
            value={search}
            placeholder="Search name, author, tag…"
            aria-label="Search circuits"
            data-testid="gallery-search"
            onChange={(event) => onSearchChange(event.currentTarget.value)}
          />
        </label>
        <SidebarFoldButton
          collapsed={false}
          onToggle={toggleCollapsed}
          testId="gallery-sidebar-fold"
        />
      </div>
      <button
        type="button"
        className="gallery-sidebar-toggle"
        onClick={() => setMobileOpen(!mobileOpen)}
        aria-expanded={mobileOpen}
        aria-controls="gallery-tag-sidebar"
      >
        Search & filters
        {totalSelected ? ` · ${totalSelected} selected` : ""}
        <span aria-hidden="true">{mobileOpen ? "−" : "+"}</span>
      </button>
      <GallerySidebarScrollArea
        id="gallery-tag-sidebar"
        testId="gallery-tag-sidebar"
        mobileOpen={mobileOpen}
        ariaLabel="Gallery filters"
      >
        <div className="gallery-sidebar-quick">{quickFilters}</div>
        <div className="gallery-sidebar-heading">
          <h2>Tags</h2>
          {circuitTagsSelected ? (
            <button
              type="button"
              className="gallery-sidebar-clear"
              data-testid="gallery-tags-clear"
              onClick={() => onChange(selected.filter(galleryOriginTagMark))}
            >
              Clear {circuitTagsSelected} selected
            </button>
          ) : null}
        </div>
        <GalleryTagGroups
          tags={tags}
          {...(groupCounts ? { groupCounts } : {})}
          countsLoading={countsLoading}
          selected={selected}
          onChange={onChange}
        />
        {sizeFilters ? (
          <div className="gallery-sidebar-components">
            <div className="gallery-sidebar-heading">
              <h2>Components</h2>
              {sizeSelected && onClearSizes ? (
                <button
                  type="button"
                  className="gallery-sidebar-clear"
                  data-testid="gallery-parts-clear"
                  onClick={onClearSizes}
                >
                  Clear {sizeSelected} selected
                </button>
              ) : null}
            </div>
            <div className="gallery-sidebar-sizes">{sizeFilters}</div>
          </div>
        ) : null}
        {adminTools ? (
          <div className="gallery-sidebar-admin">{adminTools}</div>
        ) : null}
      </GallerySidebarScrollArea>
      <div
        className="gallery-sidebar-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize Gallery filters"
        aria-controls="gallery-tag-sidebar"
        aria-valuemin={MIN_WIDTH}
        aria-valuemax={maxWidth}
        aria-valuenow={width}
        tabIndex={0}
        title="Drag to resize"
        data-dragging={dragging}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          dragRef.current = {
            pointerId: event.pointerId,
            x: event.clientX,
            width,
          };
          setDragging(true);
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (drag?.pointerId === event.pointerId)
            resize(drag.width + event.clientX - drag.x);
        }}
        onPointerUp={(event) => {
          if (dragRef.current?.pointerId !== event.pointerId) return;
          finishDrag();
          event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={finishDrag}
        onLostPointerCapture={finishDrag}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 32 : 8;
          const next = {
            ArrowLeft: width - step,
            ArrowRight: width + step,
            Home: MIN_WIDTH,
            End: maxWidth,
          }[event.key];
          if (next === undefined) return;
          event.preventDefault();
          resize(next);
        }}
      />
    </div>
  );
}
