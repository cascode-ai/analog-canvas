import {
  flattenRichText,
  readSimulationExperimentConfig,
  type CircuitProject,
  type ProjectSimulationFolder,
} from "@icm/model";
import {
  cellPdkDevices,
  inspectSimulationSourceGraph,
  type SimulationSourceGraph,
} from "@icm/netlist";
import {
  declaredSimulationSpecs,
  formatSimulationSpec,
  simulationCheckFolderName,
  SIMULATION_CHECK_RULE_VERSION,
  type SimulationCheck,
} from "@icm/simulation-service";

import { measurementPoints } from "./gallery-card-conditions";
import {
  galleryMetricLabel,
  galleryMetricValue,
  type GalleryMetricReading,
} from "./gallery-card-metric";

export interface GalleryCard {
  source: "measured" | "target" | "author";
  metrics: string[];
  conditions: string[];
  feature?: string;
}

export interface GalleryCardFields {
  card?: GalleryCard;
  cardReadings?: GalleryMetricReading[];
}

export type GalleryCardProjection = GalleryCard & {
  metricReadings?: GalleryMetricReading[];
};

function processOf(name: string | undefined): string | undefined {
  if (!name) return;
  if (
    /^(?:sky130_fd_(?:pr|sc)_|sky130-core-continuous-ngspice46-v1$)/iu.test(
      name,
    )
  )
    return "SKY130";
  if (
    /^(?:sg13g2[_:]|sg13_(?:lv|hv)|ihp-sg13g2-complete-ngspice46-v2$)/iu.test(
      name,
    )
  )
    return "IHP SG13G2";
  if (/^gpdk045[_:]/iu.test(name)) return "GPDK045";
  return undefined;
}

/** Follow instance bindings from the experiment's Cell(s). Unused library definitions carry no evidence. */
export function deviceProcess(
  project: CircuitProject,
  roots: string[],
): string | undefined {
  const models = roots.flatMap((id) => cellPdkDevices(project, id));
  const processes = new Set(models.map(processOf));
  return processes.size === 1 ? [...processes][0] : undefined;
}

function testbenchCard(
  source: "measured" | "target",
  project: CircuitProject,
  folder: ProjectSimulationFolder,
  graph: SimulationSourceGraph,
  labels: ReadonlyMap<string, string>,
  specs: { name: string; value: number | string; unit: string }[],
  profile?: string,
): GalleryCardProjection | undefined {
  const first = specs[0];
  if (!first) return undefined;
  const config = readSimulationExperimentConfig(folder);
  const environment = config.ok ? config.config.environment : undefined;
  const roots = folder.input.circuitBindings
    .filter(
      (binding) =>
        graph.paths.includes(binding.path) ||
        graph.includes.some((edge) => edge.target === binding.path),
    )
    .map((binding) => binding.documentId);
  const pdk =
    deviceProcess(project, roots) ??
    processOf(profile ?? environment?.profileId);
  const points = measurementPoints(graph, environment?.corner);
  const point = points.get(first.name.toLowerCase());
  // A shared conditions row describes every displayed reading.
  const readings = specs
    .filter(
      (spec) =>
        points.get(spec.name.toLowerCase())?.analysis === point?.analysis,
    )
    .slice(0, 3)
    .map(({ name, value, unit }) => {
      const key = name.toLowerCase();
      const sample = points.get(key)?.sample;
      return {
        name,
        sample,
        label: galleryMetricLabel(name, labels.get(key), sample),
        value: galleryMetricValue(value, unit),
      };
    });
  const metricReadings = readings.map((reading, index) => ({
    label: readings.some(
      (other, otherIndex) =>
        otherIndex !== index && other.label === reading.label,
    )
      ? galleryMetricLabel(reading.name, undefined, reading.sample)
      : reading.label,
    value: reading.value,
  }));
  return {
    source,
    metrics: metricReadings.map(({ label, value }) => label + " " + value),
    metricReadings,
    conditions: [...(pdk ? [pdk] : []), ...(point?.conditions ?? [])],
  };
}

export function simulationCard(
  project: CircuitProject,
  check: SimulationCheck | null,
): GalleryCardProjection | undefined {
  let target: GalleryCardProjection | undefined;
  for (const [index, folder] of project.simulationFolders.entries()) {
    const graph = inspectSimulationSourceGraph(folder.input);
    const declarations = declaredSimulationSpecs(
      folder.input.files,
      folder.input.entry,
      graph,
    );
    const names = declarations.map((spec) => spec.name.toLowerCase());
    const specs = declarations.filter(
      (spec, i) =>
        !spec.problems.length &&
        names.indexOf(names[i]!) === names.lastIndexOf(names[i]!),
    );
    const labels = new Map(
      specs.flatMap((spec) =>
        spec.label
          ? [[spec.name.toLowerCase(), flattenRichText(spec.label)] as const]
          : [],
      ),
    );
    const run =
      check?.rule === SIMULATION_CHECK_RULE_VERSION
        ? check.folders?.[index]
        : undefined;
    if (
      run &&
      run.name === simulationCheckFolderName(folder.name) &&
      (run.status === "pass" || run.status === "fail")
    ) {
      const measured = testbenchCard(
        "measured",
        project,
        folder,
        graph,
        labels,
        run.specs.flatMap(({ name, value, unit, judgment }) =>
          value !== null &&
          Number.isFinite(value) &&
          ["pass", "failed", "unconstrained"].includes(judgment)
            ? [{ name, value, unit }]
            : [],
        ),
        run.profileId,
      );
      if (measured) return measured;
    }
    target ??= testbenchCard(
      "target",
      project,
      folder,
      graph,
      labels,
      specs.flatMap(({ name, expected, unit }) =>
        expected
          ? [
              {
                name,
                value: formatSimulationSpec(expected)
                  .replace(">=", "≥")
                  .replace("<=", "≤"),
                unit,
              },
            ]
          : [],
      ),
    );
  }
  return target;
}
