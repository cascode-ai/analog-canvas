import { useSyncExternalStore } from "react";

export const visibilityNotice =
  "Hiding your profile leaves published circuits, bylines and contributions visible.";
export function* creditBatches(ids: string[]) {
  for (let start = 0; start < ids.length; start += 60)
    yield ids
      .slice(start, start + 60)
      .map(encodeURIComponent)
      .join(",");
}
const changeKey = "gallery-profile-changed";
let epoch = 0;
const listeners = new Set<() => void>();
function refresh() {
  epoch++;
  for (const listener of listeners) listener();
}
function storage(event: StorageEvent) {
  if (event.key === changeKey) refresh();
}
function restored(event: PageTransitionEvent) {
  if (event.persisted) refresh();
}
function subscribe(listener: () => void) {
  if (!listeners.size) {
    window.addEventListener("storage", storage);
    window.addEventListener("pageshow", restored);
    window.addEventListener("focus", refresh);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      window.removeEventListener("storage", storage);
      window.removeEventListener("pageshow", restored);
      window.removeEventListener("focus", refresh);
    }
  };
}
export function useProfileEpoch() {
  return useSyncExternalStore(
    subscribe,
    () => epoch,
    () => 0,
  );
}
export function profileChanged() {
  refresh();
  try {
    localStorage.setItem(changeKey, String(Date.now()));
  } catch {
    /* Storage can be disabled. */
  }
}
