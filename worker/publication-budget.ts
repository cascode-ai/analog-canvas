export function maintenanceFraction(waitMs: number) {
  if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs >= 250) return 0;
  return waitMs >= 50 ? 0.25 : 1;
}

/** One five-minute intake. Bootstrap an idle receiver with two small pages.
 * As durable confirmations accumulate, grow to the existing mark batch plus
 * room for migrations. Pause on an undrained queue. With the queue empty one
 * row still moves on a busy host, or a host that is always busy never
 * finishes. */
export function publicationBudget(
  pending: number,
  confirmed: number,
  waitMs: number,
) {
  if (![pending, confirmed].every((n) => Number.isSafeInteger(n) && n >= 0))
    return 0;
  if (pending && !confirmed) return 0;
  const capacity = Math.min(64, 16 + confirmed);
  return Math.max(
    pending ? 0 : 1,
    Math.floor(capacity * maintenanceFraction(waitMs)) - pending,
  );
}
