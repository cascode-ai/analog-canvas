/**
 * A circuit's views (Spec: community-gallery.md#views). A browser that
 * opens a public circuit counts once a day per circuit: over the wall, on its
 * own page or in the editor. Reads by scripts, Agents and scans do not.
 */

/** The first UTC day of views. Earlier daily rows counted every Project read. */
export const VIEWS_SINCE = "2026-12-20";

export const viewsExplanation =
  "Browsers that opened this circuit, each counted once a day. Its author's own views are not counted.";

export function viewsLabel(views: number) {
  return views.toLocaleString() + (views === 1 ? " view" : " views");
}

const SEEN_KEY = "gallery-viewed";

function today() {
  return new Date().toISOString().slice(0, 10);
}

/** Whether this browser already counted `id` today; marks it if not. */
function firstViewToday(id: string): boolean {
  const day = today();
  try {
    const kept = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "null") as {
      day?: unknown;
      ids?: unknown;
    } | null;
    const ids =
      kept?.day === day && Array.isArray(kept.ids)
        ? kept.ids.filter((value): value is string => typeof value === "string")
        : [];
    if (ids.includes(id)) return false;
    localStorage.setItem(SEEN_KEY, JSON.stringify({ day, ids: [...ids, id] }));
  } catch {
    // Without storage every open of this page counts, as a fresh browser would.
  }
  return true;
}

/** Count one view of a public circuit from this browser, at most once a day. */
export function recordGalleryView(id: string, fetchLike: typeof fetch = fetch) {
  if (!id || !firstViewToday(id)) return;
  void fetchLike("/api/gallery/" + encodeURIComponent(id) + "/view", {
    method: "POST",
    credentials: "same-origin",
    keepalive: true,
  }).catch(() => {
    // A lost view is not worth a retry or a message.
  });
}
