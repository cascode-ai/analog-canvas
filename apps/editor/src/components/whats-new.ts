import { useLayoutEffect, useState } from "react";

/**
 * What's new (`/changelog`): its newest day, and whether this browser has
 * read the page since. Headers carry only this date, not the change log;
 * change-log.test.ts keeps it equal to the log's newest day.
 */
export const LATEST_CHANGE_DATE = "2026-12-21";

const READ = "icm.whatsnew.seen";
const READ_EVENT = "icm:whats-new-read";

export const latestChangeLabel = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
}).format(new Date(`${LATEST_CHANGE_DATE}T00:00:00.000Z`));

function unread(): boolean {
  try {
    const read = localStorage.getItem(READ);
    return read !== null && read < LATEST_CHANGE_DATE;
  } catch {
    return false;
  }
}

/**
 * Whether What's new gained a day since this browser last read it. A first
 * visit has no last visit to compare with: it only notes the newest day.
 */
export function useWhatsNewUnread(): boolean {
  const [value, setValue] = useState(unread);
  // A layout effect, so a page that marks the read as it mounts clears the
  // dot before the first paint.
  useLayoutEffect(() => {
    try {
      if (localStorage.getItem(READ) === null)
        localStorage.setItem(READ, LATEST_CHANGE_DATE);
    } catch {
      // Without storage there is never a dot.
    }
    const update = () => setValue(unread());
    window.addEventListener("storage", update);
    window.addEventListener(READ_EVENT, update);
    return () => {
      window.removeEventListener("storage", update);
      window.removeEventListener(READ_EVENT, update);
    };
  }, []);
  return value;
}

/** Reading What's new clears its dot in this tab and the others. */
export function markWhatsNewRead(): void {
  try {
    localStorage.setItem(READ, LATEST_CHANGE_DATE);
  } catch {
    // Without storage there is never a dot.
  }
  window.dispatchEvent(new Event(READ_EVENT));
}
