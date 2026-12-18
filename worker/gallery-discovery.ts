import {
  PROCESS_PACKAGES,
  readSimulationExperimentConfig,
  type CircuitProject,
} from "@icm/model";
import { cellPdkDevices, inspectSimulationSourceGraph } from "@icm/netlist";
import type { GalleryDiscovery } from "../apps/editor/src/gallery-search";
import type { GalleryHiddenReadings } from "../apps/editor/src/gallery-hidden-readings";
import { analysisKinds, syntaxOf, topLevel } from "./gallery-card-conditions";
import { applicableGalleryRun, simulationCardEvidence } from "./gallery-card";
import type { SimulationCheck } from "@icm/simulation-service";

function unique(names: string[]) {
  return [
    ...new Map(names.map((name) => [name.toLowerCase(), name])).values(),
  ].sort();
}

function drawingDevices(project: CircuitProject) {
  const devices: string[] = [];
  const reachable = new Set([project.topDocumentId]);
  const documents = new Map(project.documents.map((d) => [d.id, d]));
  const definitions = new Map(
    project.externalSubcircuitDefinitions.map((d) => [d.id, d.name]),
  );
  for (const id of reachable) {
    for (const { netlist } of documents.get(id)?.instances ?? []) {
      const binding = netlist?.binding;
      if (binding?.kind === "subcircuit")
        reachable.add(binding.childDocumentId);
      else if (binding?.kind === "primitive") devices.push(binding.deviceClass);
      else if (
        binding?.kind === "model" ||
        binding?.kind === "unresolved-subcircuit"
      )
        devices.push(binding.name);
      else if (binding?.kind === "external-subcircuit") {
        const name = definitions.get(binding.definitionId);
        if (name) devices.push(name);
      }
    }
  }
  return unique(devices);
}

export function galleryDiscovery(
  project: CircuitProject,
  shared: boolean,
  hidden: GalleryHiddenReadings | undefined,
  check: SimulationCheck | null,
): GalleryDiscovery {
  const devices = drawingDevices(project);
  const processes = new Set<string>();
  for (const name of cellPdkDevices(project, project.topDocumentId)) {
    const key = name.toLowerCase();
    const pkg = PROCESS_PACKAGES.find(
      (p) =>
        p.masters.some((m) => m.toLowerCase() === key) ||
        p.masterPrefixes.some((prefix) => key.startsWith(prefix)) ||
        p.cells.some((id) => key.startsWith(id + "_")),
    );
    if (pkg) processes.add(pkg.id);
  }
  const analyses = new Set<string>();
  const names: string[] = [];
  const blocked = new Set(
    hidden === "all" ? [] : hidden?.map((name) => name.toLowerCase()),
  );
  if (shared) {
    for (const [index, folder] of project.simulationFolders.entries()) {
      const run = applicableGalleryRun(check, folder, index, true);
      for (const measurement of run?.execution?.measurements ?? []) {
        if (Number.isFinite(measurement.value)) names.push(measurement.name);
      }
      const config = readSimulationExperimentConfig(folder);
      if (config.ok) {
        const pkg = PROCESS_PACKAGES.find(
          (p) => p.profileId === config.config.environment.profileId,
        );
        if (pkg) processes.add(pkg.id);
      }
      const graph = inspectSimulationSourceGraph(folder.input);
      const invalid = new Set(
        graph.diagnostics
          .filter((item) => item.severity === "error")
          .map((item) => item.sourceRef),
      );
      let depth = 0;
      for (const statement of topLevel(graph)) {
        if (statement.kind === "conditional") {
          if (statement.form === "if") depth++;
          if (statement.form === "endif") depth = Math.max(0, depth - 1);
          continue;
        }
        if (invalid.has(statement.sourceRef)) continue;
        const syntax = syntaxOf(statement);
        if (!syntax) continue;
        const { command, args } = syntax;
        if (command === "end" && statement.kind === "directive") break;
        if (["if", "while", "dowhile", "foreach", "repeat"].includes(command))
          depth++;
        if (command === "end" || command === "endif")
          depth = Math.max(0, depth - 1);
        if (depth) continue;
        if (analysisKinds.has(command) && (command === "op" || args.length))
          analyses.add(command);
        if (
          (command === "measure" || command === "meas") &&
          analysisKinds.has(args[0]?.toLowerCase() ?? "") &&
          args[1] &&
          /^[a-z_][\w.$-]*$/iu.test(args[1]) &&
          args[2] &&
          /^(?:find|when|trig|min|max|avg|rms|integ|pp|min_at|max_at|deriv|param|param=.+)$/iu.test(
            args[2],
          ) &&
          (args.length > 3 || /^param=.+/iu.test(args[2]))
        )
          names.push(args[1]);
      }
    }
    if (check || hidden) {
      for (const reading of simulationCardEvidence(project, check, true)) {
        if (blocked.has(reading.label.toLowerCase()))
          blocked.add(reading.name.toLowerCase());
        if (
          reading.source === "measured" &&
          !names.some(
            (name) => name.toLowerCase() === reading.name.toLowerCase(),
          )
        )
          names.push(reading.name);
      }
    }
  }
  return {
    devices,
    process: [...processes].sort(),
    analyses: [...analyses].sort(),
    measurements:
      hidden === "all"
        ? []
        : unique(names.filter((name) => !blocked.has(name.toLowerCase()))),
  };
}
