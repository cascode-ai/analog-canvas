import type { AgentSessionClient } from "@icm/agent-client";
import type { AgentSimulationResourceResponse } from "@icm/agent-adapter";
import { AGENT_API_VERSION } from "@icm/agent-adapter";

import type { Run, SimulationBatch } from "@icm/simulation-service/contract";

export function batchObservation(batch: SimulationBatch) {
  const active = batch.state === "running" || batch.state === "cancelling";
  const failedItems = batch.items.filter(
    (item) =>
      item.state === "failed" ||
      item.state === "lost" ||
      (item.execution &&
        item.execution !== "pending" &&
        item.execution !== "completed") ||
      item.collection === "partial",
  );
  return {
    batchId: batch.id,
    observation: {
      failedItems: failedItems.map((item) => item.id),
      evaluation: "not-evaluated",
    },
    ...(active
      ? { nextRequest: { operation: "read-batch", batchId: batch.id } }
      : {}),
  };
}

function evaluation(run: Run) {
  if (run.inputStatus === "changed") return "stale";
  if (
    run.state !== "finished" ||
    run.inputStatus !== "unchanged" ||
    run.error ||
    run.details?.execution !== "completed" ||
    run.details.collection !== "complete"
  )
    return "not-evaluated";
  const specs = run.details.specs;
  if (!specs?.available || specs.total === specs.unconstrained)
    return "no-criterion";
  if (specs.failed) return "failed";
  return specs.passed === specs.total
    ? "captured-criteria-passed"
    : "not-evaluated";
}

export function runObservation(
  run: Run,
  waitMs: number,
  operation: AgentSimulationResourceResponse["operation"],
) {
  // Only read checks the current inputs. A replayed start or a late cancel
  // may carry the input status cached by a much earlier observation.
  const fresh = operation === "read";
  const active = activeStates.has(run.state);
  const resume =
    active ||
    run.state === "lost" ||
    (run.state === "finished" && (!fresh || !run.inputStatus));
  const next =
    run.error?.stage === "export" ? "export" : resume ? "read" : undefined;
  return {
    runId: run.id,
    observation: {
      wait: !waitMs ? "not-requested" : active ? "elapsed" : "ended",
      cancellation:
        run.state === "cancelled"
          ? "confirmed"
          : run.state === "cancelling"
            ? "requested"
            : "not-requested",
      collection: run.details?.collection ?? (active ? "pending" : "unknown"),
      evaluation: fresh ? evaluation(run) : "not-evaluated",
      samples: run.resultPreview ? "omitted" : "unavailable",
    },
    ...(next ? { nextRequest: { operation: next, runId: run.id } } : {}),
  };
}

const activeStates = new Set(["running", "cancelling"]);

function activeRunId(
  response: AgentSimulationResourceResponse,
): string | undefined {
  return response.ok &&
    "run" in response &&
    activeStates.has(response.run.state)
    ? response.run.id
    : undefined;
}

/** One bounded Agent read of a run that is still going. */
export async function waitForSimulation(
  client: AgentSessionClient,
  initial: AgentSimulationResourceResponse,
  waitMs: number,
): Promise<AgentSimulationResourceResponse> {
  const runId = activeRunId(initial);
  if (!runId || waitMs <= 0) return initial;
  return client.simulationResource({
    apiVersion: AGENT_API_VERSION,
    requestId: crypto.randomUUID(),
    operation: "read",
    runId,
    waitMs,
  });
}
