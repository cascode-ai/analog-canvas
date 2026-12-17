import type { CircuitProject, ProjectSimulationFolder } from "@icm/model";
import {
  problem,
  type SimulationOperation,
  type Capabilities,
} from "./contract.js";
import { SimulationFiles } from "./files.js";
import { prepareSourceExecutionInput } from "./prepare-source.js";
import { executionConfig } from "./profile-engine.js";

/**
 * One folder of a Project, prepared under the Profile its configuration
 * names. The Simulation panel's Prepare and the Gallery's simulation check
 * (#1545) both enter here.
 */
export async function prepareFolderExecutionInput(
  project: CircuitProject,
  folder: ProjectSimulationFolder,
  caps: Capabilities | undefined,
  selectCapabilities?: (profileId: string) => Promise<Capabilities>,
  sweepIndex?: number,
) {
  const config = executionConfig(folder);
  if (!config.ok) return config;
  const selected = selectCapabilities
    ? await selectCapabilities(config.config.environment.profileId)
    : caps;
  if (!selected?.configured)
    return problem(
      "simulation-not-configured",
      "The selected execution Profile is unavailable; authored input remains available.",
      "prepare",
      "retry-after",
    );
  return prepareSourceExecutionInput(project, folder, selected, sweepIndex);
}

type Prepare = Extract<SimulationOperation, { operation: "prepare" }>;

export function savedFolder(
  project: CircuitProject,
  source: { folderId: string; expectedStructureRevision: number },
) {
  if (project.structureRevision !== source.expectedStructureRevision) {
    const failure = problem(
      "PROJECT_STRUCTURE_REVISION_CONFLICT",
      "Project structure changed; reconcile the source before preparing again",
      "prepare",
      "reprepare",
    );
    return {
      ...failure,
      error: {
        ...failure.error,
        currentRevision: project.structureRevision,
      },
    };
  }
  const folder = project.simulationFolders.find(
    (folder) => folder.id === source.folderId,
  );
  if (!folder)
    return problem(
      "SIMULATION_FOLDER_MISSING",
      "The requested experiment no longer exists",
      "prepare",
    );

  return { ok: true as const, folder };
}

/** Project and session sources enter exactly the same compiler and preparation path. */
export async function prepareExecutionInput(
  op: Prepare,
  caps: Capabilities | undefined,
  project: CircuitProject,
  files: SimulationFiles,
  selectCapabilities?: (profileId: string) => Promise<Capabilities>,
  sweepIndex?: number,
) {
  const source = op.source;
  if (source.kind === "project-folder") {
    const found = savedFolder(project, source);
    if (!found.ok) return found;
    return prepareFolderExecutionInput(
      project,
      found.folder,
      caps,
      selectCapabilities,
      sweepIndex,
    );
  }
  const read = files.snapshot(source.workspaceId, source.expectedRevision);
  if (!read.ok) return read;
  const { workspace } = read;
  const folder: ProjectSimulationFolder = {
    id: workspace.id,
    name: "Session experiment",
    version: 4,
    input: {
      kind: "source",
      entry: workspace.entry!,
      configPath: workspace.configPath,
      files: workspace.files,
      dependencies: [],
      circuitBindings: [],
    },
  };
  return prepareFolderExecutionInput(project, folder, caps, selectCapabilities);
}
