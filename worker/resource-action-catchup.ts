import { RESOURCE_MAX_BYTES } from "./resource-replica";
import {
  deliveryBudget,
  withinBudget,
  REGIONAL_ACTION_TIMEOUT_MS,
  type DeliveryBudget,
} from "./regional-action-budget";
import { readSyncJson } from "./project-sync-http";

export type ResourceCall = (
  operation: string,
  body: unknown,
) => Promise<Response>;
/** Catch up from the durable cursor, including intervening changes and concurrent ticks. */
export async function catchUpResource(
  call: ResourceCall,
  stream: string,
  peer: string,
  token: string | undefined,
  head: { epoch: string; sequence: number },
  budget = deliveryBudget(REGIONAL_ACTION_TIMEOUT_MS),
): Promise<boolean> {
  if (!head.epoch || !Number.isSafeInteger(head.sequence) || head.sequence < 0)
    return false;
  return withinBudget(budget, () =>
    catchUpBefore(call, stream, peer, token, head, budget),
  );
}

async function catchUpBefore(
  call: ResourceCall,
  stream: string,
  peer: string,
  token: string | undefined,
  head: { epoch: string; sequence: number },
  budget: DeliveryBudget,
): Promise<boolean> {
  const { until } = budget;
  while (Date.now() < until) {
    const response = await call("resource-sync/status", { stream });
    if (!response.ok) return false;
    const { received } = await response.json();
    if (received?.epoch === head.epoch && received.sequence >= head.sequence)
      return true;
    if (
      budget.remaining === 0 ||
      (received && received.epoch !== head.epoch) ||
      !token
    )
      return false;
    if (Date.now() >= until) return false;
    budget.remaining--;
    const changes = await fetch(
      `${peer}/api/resource-sync/${stream}/changes?after=${received?.sequence ?? 0}`,
      {
        redirect: "manual",
        signal: AbortSignal.timeout(Math.max(1, until - Date.now())),
        headers: { authorization: "Bearer " + token },
      },
    );
    if (!changes.ok) return false;
    const applied = await call("resource-sync/receive", {
      stream,
      envelope: await readSyncJson(changes, RESOURCE_MAX_BYTES * 2),
    });
    if (!applied.ok) {
      const current = await (
        await call("resource-sync/status", { stream })
      ).json();
      if (
        current.received?.epoch !== head.epoch ||
        current.received.sequence <= (received?.sequence ?? 0)
      )
        return false;
    }
  }
  return false;
}
