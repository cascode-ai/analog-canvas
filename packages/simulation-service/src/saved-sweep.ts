import type {
  CircuitProject,
  SimulationExperimentConfig,
  SimulationRunPlanAxis,
  SimulationRunVariant,
} from "@icm/model";
import {
  problem,
  sweepLimitMessage,
  type SimulationBatchPoint,
} from "./contract.js";

/** Only values parsed from this saved folder can reach the compiler. */
export function savedSweep(
  project: CircuitProject,
  config: SimulationExperimentConfig,
  expectedAxes?: SimulationRunPlanAxis[],
) {
  const plan = config.runPlan;
  if (
    plan.mode !== "sweep" ||
    (expectedAxes && JSON.stringify(expectedAxes) !== JSON.stringify(plan.axes))
  )
    return problem(
      "SIMULATION_SAVED_SWEEP_REQUIRED",
      "Save a sweep Run Plan in the folder's version-1 JSON before preparing. Omit axes or match all saved axes in order. For native SPICE, save a loop or use a batch of saved folders.",
      "prepare",
    );
  const limit = sweepLimitMessage(plan.axes);
  if (limit) return problem("SIMULATION_SWEEP_LIMIT", limit, "prepare");
  const variableNames = new Map(
    config.variables.map(({ id, name }) => [id, name]),
  );

  let variants: Array<{
    label: string[];
    point: SimulationBatchPoint[];
    variant: SimulationRunVariant;
  }> = [{ label: [], variant: { parameters: [] }, point: [] }];
  for (const [axisIndex, axis] of plan.axes.entries()) {
    variants = variants.flatMap((existing) =>
      axis.values.map((value) => {
        if (axis.kind === "corner") {
          return {
            label: [...existing.label, `corner=${value}`],
            point: [
              ...existing.point,
              { axis: axisIndex, kind: axis.kind, value: value as string },
            ],
            variant: {
              ...existing.variant,
              environment: {
                ...existing.variant.environment,
                corner: value as string,
              },
            },
          };
        }
        if (axis.kind === "temperature") {
          return {
            label: [...existing.label, `temp=${value}C`],
            point: [
              ...existing.point,
              { axis: axisIndex, kind: axis.kind, value: value as number },
            ],
            variant: {
              ...existing.variant,
              environment: {
                ...existing.variant.environment,
                temperatureC: value as number,
              },
            },
          };
        }
        if (axis.kind === "variable") {
          return {
            label: [
              ...existing.label,
              `${variableNames.get(axis.variableId) ?? axis.variableId}=${value}`,
            ],
            point: [
              ...existing.point,
              {
                axis: axisIndex,
                kind: axis.kind,
                variableId: axis.variableId,
                value: value as string,
              },
            ],
            variant: {
              ...existing.variant,
              variables: [
                ...(existing.variant.variables ?? []),
                { variableId: axis.variableId, value: value as string },
              ],
            },
          };
        }
        const reference = project.documents
          .find((document) => document.id === axis.documentId)
          ?.instances.find(
            (instance) => instance.id === axis.instanceId,
          )?.reference;
        return {
          label: [
            ...existing.label,
            `${reference ?? axis.instanceId}.${axis.parameter}=${value}`,
          ],
          point: [
            ...existing.point,
            {
              axis: axisIndex,
              kind: axis.kind,
              documentId: axis.documentId,
              instanceId: axis.instanceId,
              ...(reference ? { reference } : {}),
              parameter: axis.parameter,
              value: value as string,
            },
          ],
          variant: {
            ...existing.variant,
            parameters: [
              ...(existing.variant.parameters ?? []),
              {
                documentId: axis.documentId,
                instanceId: axis.instanceId,
                parameter: axis.parameter,
                value: value as string,
              },
            ],
          },
        };
      }),
    );
  }

  return { ok: true as const, variants };
}
