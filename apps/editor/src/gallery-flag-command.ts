/** Ordered browser commands still use the ordinary publication receipt key. */
export function galleryFlagCommandPrefix(
  browser: string,
  entryId: string,
  field: "pinned" | "highlighted" | "verified",
): string {
  const code = field === "pinned" ? "p" : field === "highlighted" ? "h" : "v";
  return `gpf_${browser}_${code}_${entryId}_`;
}

let lastOrder = 0;
let tabOrderOffset: number | null = null;

export function nextGalleryFlagOrder(clickOrder?: number): number {
  const base =
    clickOrder ??
    Math.max(
      lastOrder + 1,
      Math.floor((performance.timeOrigin + performance.now()) * 1000),
    );
  try {
    const key = "icm.gallery.presentation.order";
    if (clickOrder !== undefined) {
      if (tabOrderOffset === null) {
        const previous = Number(localStorage.getItem(key));
        tabOrderOffset = Number.isSafeInteger(previous)
          ? Math.max(0, previous + 1 - clickOrder)
          : 0;
      }
      const ordered = clickOrder + tabOrderOffset;
      const latest = Number(localStorage.getItem(key));
      if (!Number.isSafeInteger(latest) || latest < ordered)
        localStorage.setItem(key, String(ordered));
      lastOrder = Math.max(lastOrder, ordered);
      return ordered;
    }
    const previous = Number(localStorage.getItem(key));
    lastOrder = Number.isSafeInteger(previous)
      ? Math.max(previous + 1, base)
      : base;
    localStorage.setItem(key, String(lastOrder));
    return lastOrder;
  } catch {
    // A single document keeps its clock even without persistent storage.
    lastOrder = Math.max(lastOrder, base);
    return clickOrder ?? lastOrder;
  }
}
