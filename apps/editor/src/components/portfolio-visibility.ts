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
/**
 * What a view shows after a read: the answer or, when the read failed, what
 * it already showed. Only a missing record (404), or nothing shown yet,
 * ends in null.
 */
export const settle =
  <T>(answer: T | null, status: number) =>
  (shown: T | null | undefined): T | null =>
    answer ?? (status === 404 || shown === undefined ? null : shown);

// The opening document names at most one public overview or phone tree.
// Its first reader takes ownership, including cancellation. A visibility
// change before mount invalidates the handoff just like a mounted read.
function requestCredit(path: string) {
  const controller = new AbortController();
  const result = fetch("/api/gallery/" + path, {
    signal: controller.signal,
    cache: "no-store",
  })
    .then(async (response) => ({
      status: response.status,
      data: response.ok ? await response.json() : null,
    }))
    .catch(() => ({ status: 0, data: null }));
  return { path, controller, result };
}
let opening: ReturnType<typeof requestCredit> | undefined;
function takeOpening() {
  const request = opening;
  opening = undefined;
  unsubscribeOpening?.();
  unsubscribeOpening = undefined;
  return request;
}
function discardOpening() {
  takeOpening()?.controller.abort();
}
let unsubscribeOpening: (() => void) | undefined;
export function preloadCredit(path: string) {
  discardOpening();
  opening = requestCredit(path);
  unsubscribeOpening = subscribe(discardOpening);
}

// Delay through effect replay or a search debounce.
export function readCredit<T>(
  path: string,
  receive: (result: T | null, status: number) => void,
  delay = 0,
) {
  let active: AbortController | undefined;
  const timer = window.setTimeout(() => {
    const request =
      opening?.path === path ? takeOpening()! : requestCredit(path);
    active = request.controller;
    void request.result.then(({ data, status }) => {
      if (!request.controller.signal.aborted) receive(data, status);
    });
  }, delay);
  return () => {
    window.clearTimeout(timer);
    active?.abort();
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
