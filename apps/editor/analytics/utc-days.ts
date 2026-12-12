/** UTC days as Analytics reads and writes them: `YYYY-MM-DD`. */

export function shiftUtcDay(iso: string, delta: number): string {
  const date = new Date(`${iso}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

/** The days from `from` to `to`, both counted; 0 for a reversed range. */
export function dayCount(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
  return Math.round((end - start) / 86_400_000) + 1;
}

const UTC_DAY = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

/** A UTC day as the site writes dates: "Dec 7". */
export function utcDayLabel(iso: string): string {
  return UTC_DAY.format(new Date(`${iso}T00:00:00.000Z`));
}

/** A run of days: "Dec 7 – 11" inside a month, "Nov 28 – Dec 3" across two. */
export function windowLabel(from: string, to: string): string {
  if (from === to) return utcDayLabel(from);
  const end =
    from.slice(0, 7) === to.slice(0, 7)
      ? String(Number(to.slice(8)))
      : utcDayLabel(to);
  return `${utcDayLabel(from)} – ${end}`;
}
