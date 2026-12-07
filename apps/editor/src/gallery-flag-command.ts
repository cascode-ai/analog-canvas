/** Ordered browser commands still use the ordinary publication receipt key. */
export function galleryFlagCommandPrefix(
  browser: string,
  entryId: string,
  field: "pinned" | "highlighted",
): string {
  return `gpf_${browser}_${field === "pinned" ? "p" : "h"}_${entryId}_`;
}

let lastOrder = 0;

export function nextGalleryFlagOrder(): number {
  lastOrder = Math.max(
    lastOrder + 1,
    Math.floor((performance.timeOrigin + performance.now()) * 1000),
  );
  try {
    const key = "icm.gallery.presentation.order";
    const previous = Number(localStorage.getItem(key));
    if (Number.isSafeInteger(previous))
      lastOrder = Math.max(previous + 1, lastOrder);
    localStorage.setItem(key, String(lastOrder));
  } catch {
    // A single document keeps its clock even without persistent storage.
  }
  return lastOrder;
}
