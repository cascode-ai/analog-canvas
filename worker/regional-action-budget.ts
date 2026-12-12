// A domestic maintenance hold can consume 60 seconds before execution starts.
// Commands retain their receipt and live-session checks throughout this budget.
export const REGIONAL_ACTION_TIMEOUT_MS = 120_000;

// The durable runner owns the remaining work after a writer answers.
export function deliveryBudget(duration = 20_000) {
  return { until: Date.now() + duration, remaining: 64 };
}
export type DeliveryBudget = ReturnType<typeof deliveryBudget>;

export async function withinBudget(
  budget: DeliveryBudget,
  run: () => Promise<boolean>,
) {
  const duration = budget.until - Date.now();
  if (duration <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), duration);
  });
  try {
    return await Promise.race([run(), expired]);
  } finally {
    clearTimeout(timer);
  }
}
