import type { GalleryFeedState } from "../gallery-client";

const KEY = "icm.gallery-wall-return.v1";

export type WallPosition = { top: number; href?: string; offset?: number };
export interface WallReturn {
  reader: string;
  query: string;
  wall: GalleryFeedState;
  position: WallPosition;
}

/** The shell scrolls independently of the document. Anchor to a surviving card
 * when a new pin or a withdrawn card changes the masonry above the reader. */
export function wallPosition(): WallPosition {
  const shell = document.querySelector<HTMLElement>(".gallery-shell");
  const top = shell?.scrollTop ?? 0;
  if (!shell || top === 0) return { top };
  const edge = shell.getBoundingClientRect().top;
  for (const tile of shell.querySelectorAll<HTMLAnchorElement>(
    "a.gallery-tile",
  )) {
    const rect = tile.getBoundingClientRect();
    if (rect.bottom > edge && rect.top <= edge + shell.clientHeight)
      return { top, href: tile.getAttribute("href")!, offset: rect.top - edge };
  }
  return { top };
}

function restoreWallPosition(position: WallPosition) {
  const shell = document.querySelector<HTMLElement>(".gallery-shell");
  if (!shell) return;
  const tile =
    position.href &&
    [...shell.querySelectorAll("a.gallery-tile")].find(
      (el) => el.getAttribute("href") === position.href,
    );
  const desired =
    tile && position.offset !== undefined
      ? shell.scrollTop +
        tile.getBoundingClientRect().top -
        shell.getBoundingClientRect().top -
        position.offset
      : position.top;
  if (Math.abs(desired - shell.scrollTop) > 0.5) shell.scrollTop = desired;
}

/** One tab-local return, consumed even on a mismatch. Oversize walls fall back
 * to ordinary navigation if the browser cannot retain their summaries. */
export function saveWallReturn(record: WallReturn) {
  try {
    sessionStorage.removeItem(KEY);
    sessionStorage.setItem(KEY, JSON.stringify(record));
  } catch {
    /* A full or disabled tab store cannot prevent navigation. */
  }
}

export function takeWallReturn(): WallReturn | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    sessionStorage.removeItem(KEY);
    const record = JSON.parse(raw) as WallReturn;
    return record?.wall?.status === "ready" &&
      Array.isArray(record.wall.pages) &&
      record.wall.pages.every(Array.isArray) &&
      Array.isArray(record.wall.pinned) &&
      Number.isFinite(record.position?.top)
      ? record
      : null;
  } catch {
    return null;
  }
}

/** Late preview dimensions can move cards after the first layout. */
export function followWallPosition(position: WallPosition) {
  restoreWallPosition(position);
  const masonry = document.querySelector(".gallery-shell .masonry");
  if (!position.top || !masonry || typeof ResizeObserver === "undefined")
    return;
  const observer = new ResizeObserver(() => restoreWallPosition(position));
  observer.observe(masonry);
  const inputs = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
  const stop = () => {
    observer.disconnect();
    clearTimeout(timer);
    for (const event of inputs) window.removeEventListener(event, stop, true);
  };
  const timer = setTimeout(stop, 2500);
  for (const event of inputs)
    window.addEventListener(event, stop, { capture: true, passive: true });
  return stop;
}
