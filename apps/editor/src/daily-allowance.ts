import { timeLabel } from "./date-label";

/**
 * Whether a 429 is one of the Worker's daily allowances (publishing, sign-in
 * codes, reviews) rather than its per-address flood limit, which
 * answers `too-many-requests` and lifts within a minute.
 */
export async function isDailyAllowanceRefusal(
  response: Response,
): Promise<boolean> {
  if (response.status !== 429) return false;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { error?: unknown } | null;
  return body?.error !== "too-many-requests";
}

/** A daily allowance's reset time in the reader's own clock, `14:32`. */
export function dailyOpenResetTime(limit: { resetAt: string }): string {
  return timeLabel(limit.resetAt);
}
