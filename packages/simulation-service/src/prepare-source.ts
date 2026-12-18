import type { CircuitProject, ProjectSimulationFolder } from "@icm/model";
import { savedSweep } from "./saved-sweep.js";
import { problem, type Capabilities } from "./contract.js";
import { prepareNgspiceExecutionInput } from "./prepare-ngspice.js";
import { resolveSimulationEngine } from "./profile-engine.js";

/** Public Prepare: same source authority for GUI, MCP and session folders. */
export async function prepareSourceExecutionInput(
  project: CircuitProject,
  folder: ProjectSimulationFolder,
  caps: Capabilities,
  sweepIndex?: number,
) {
  const selected = resolveSimulationEngine(folder, caps);
  if (!selected.ok) return selected;
  if (sweepIndex === undefined && selected.config.runPlan.mode === "sweep")
    return problem(
      "SIMULATION_SWEEP_REQUIRED",
      "This folder declares a sweep. Use prepare-sweep and start-batch, or save a nominal test copy first.",
      "prepare",
    );
  let variant;
  let sweepPoint;
  if (sweepIndex !== undefined) {
    const sweep = savedSweep(project, selected.config);
    if (!sweep.ok) return sweep;
    const point = Number.isInteger(sweepIndex)
      ? sweep.variants[sweepIndex]
      : undefined;
    if (!point)
      return problem(
        "SIMULATION_SWEEP_POINT_INVALID",
        "Select a point in the saved Run Plan. Save electrical changes in SPICE, the drawing or experiment JSON first.",
        "prepare",
      );
    variant = point.variant;
    sweepPoint = { index: sweepIndex, point: point.point };
  }
  const prepared = await prepareNgspiceExecutionInput(
    project,
    folder,
    caps,
    variant,
  );
  if (!prepared.ok) return prepared;
  for (const target of variant?.parameters ?? []) {
    if (
      !prepared.generated.some((file) =>
        file.parameters.some(
          (field) =>
            field.documentId === target.documentId &&
            field.instanceId === target.instanceId &&
            field.parameter === target.parameter,
        ),
      )
    )
      return problem(
        "SIMULATION_SWEEP_PARAMETER_MISSING",
        `Select an emitted parameter. ${target.documentId}/${target.instanceId}.${target.parameter} is absent from the generated netlist.`,
        "prepare",
      );
  }
  return {
    ...prepared,
    variant,
    experiment: { ...prepared.experiment, sweep: sweepPoint ?? null },
  };
}
