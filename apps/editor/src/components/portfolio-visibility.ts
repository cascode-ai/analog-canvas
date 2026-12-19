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
// Each mounted view owns one cancellable read. Defer dispatch through
// effect replay, or longer for a search debounce. Never retain results here.
export function readCredit<T>(
  path: string,
  receive: (result: T | null) => void,
  delay = 0,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const timer = window.setTimeout(() => {
    void fetch("/api/gallery/" + path, { signal, cache: "no-store" })
      .then(async (response) => {
        const data = response.ok ? ((await response.json()) as T) : null;
        if (!signal.aborted) receive(data);
      })
      .catch(() => {
        if (!signal.aborted) receive(null);
      });
  }, delay);
  return () => {
    window.clearTimeout(timer);
    controller.abort();
  };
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
// A profile changes when its owner saves it here or in another tab, or when
// a page returns from the back-forward cache; returning to a tab is not one.
function subscribe(listener: () => void) {
  if (!listeners.size) {
    window.addEventListener("storage", storage);
    window.addEventListener("pageshow", restored);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      window.removeEventListener("storage", storage);
      window.removeEventListener("pageshow", restored);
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
