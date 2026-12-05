/**
 * Dates as the site writes them (#2758): English month abbreviations,
 * whatever the browser's language. A date in this year leaves the year out,
 * `Nov 11`; another year's keeps it, `Nov 11, 2025`. With the time, to the
 * minute on a 24-hour clock: `Nov 11, 14:32`. Each takes an ISO string or
 * epoch milliseconds.
 */
const DAY = { month: "short", day: "numeric" } as const;
const TIME = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
const MINUTE = new Intl.DateTimeFormat("en-US", TIME);
const FORMATS = {
  day: [
    new Intl.DateTimeFormat("en-US", DAY),
    new Intl.DateTimeFormat("en-US", { ...DAY, year: "numeric" }),
  ],
  time: [
    new Intl.DateTimeFormat("en-US", { ...DAY, ...TIME }),
    new Intl.DateTimeFormat("en-US", { ...DAY, year: "numeric", ...TIME }),
  ],
} as const;

function label(
  at: string | number,
  now: Date,
  kind: keyof typeof FORMATS,
): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return String(at);
  const [thisYear, otherYear] = FORMATS[kind];
  return (
    date.getFullYear() === now.getFullYear() ? thisYear : otherYear
  ).format(date);
}

/** The day: `Nov 11`, or `Nov 11, 2025` in another year. */
export function dateLabel(at: string | number, now = new Date()): string {
  return label(at, now, "day");
}

/** The day and the minute: `Nov 11, 14:32`, or `Nov 11, 2025, 14:32`. */
export function dateTimeLabel(at: string | number, now = new Date()): string {
  return label(at, now, "time");
}

/** The minute alone, where the day goes without saying: `14:32`. */
export function timeLabel(at: string | number): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? String(at) : MINUTE.format(date);
}
