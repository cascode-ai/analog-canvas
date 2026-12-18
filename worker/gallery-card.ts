import {
  PROCESS_PACKAGES,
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

import {
  drawnSettings,
  measurementDirectives,
  measurementPoints,
} from "./gallery-card-conditions";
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
  cardSummaryReady?: true;
}

export type GalleryCardProjection = GalleryCard & {
  metricReadings?: GalleryMetricReading[];
};

export interface GallerySimulationReading {
  id: string;
  folderIndex: number;
  source: "measured" | "target";
  name: string;
  label: string;
  annotation?: string | undefined;
  value: number | string;
  unit: string;
  folder: string;
  roots: string[];
  analysis?: number | undefined;
  measurement?: string | undefined;
  sample?: string | undefined;
  conditions: string[];
  provenance:
    { path: string; line: number; text: string } | { checkedAt: string };
}

function processOf(name: string | undefined): string | undefined {
  if (!name) return;
  const key = name.toLowerCase();
  const pkg = PROCESS_PACKAGES.find(
    (p) =>
      p.profileId === key ||
      p.masters.some((master) => master.toLowerCase() === key) ||
      p.masterPrefixes.some((prefix) => key.startsWith(prefix)) ||
      p.cells.some((id) => key.startsWith(id + "_")) ||
      key.startsWith(p.id + "_") ||
      key.startsWith(p.id + ":"),
  );
  if (pkg) return pkg.label;
  if (/^gpdk045[_:]/iu.test(name)) return "GPDK045";
  return undefined;
}

/** Follow instance bindings from the experiment's Cell(s). Unused library definitions carry no evidence. */
function deviceProcess(
  project: CircuitProject,
  roots: string[],
): string | undefined {
  const models = roots.flatMap((id) => cellPdkDevices(project, id));
  const processes = new Set(models.map(processOf));
  return processes.size === 1 ? [...processes][0] : undefined;
}

function testbenchReadings(
  source: "measured" | "target",
  project: CircuitProject,
  folder: ProjectSimulationFolder,
  folderIndex: number,
  graph: SimulationSourceGraph,
  labels: ReadonlyMap<string, string>,
  specs: Pick<
    GallerySimulationReading,
    "name" | "value" | "unit" | "provenance"
  >[],
  profile?: string,
  includeSettings = false,
): GallerySimulationReading[] {
  if (!specs.length) return [];
  const config = readSimulationExperimentConfig(folder);
  const environment = config.ok ? config.config.environment : undefined;
  const reachable = folder.input.circuitBindings.filter(
    (binding) =>
      graph.paths.includes(binding.path) ||
      graph.includes.some((edge) => edge.target === binding.path),
  );
  const settings = includeSettings ? drawnSettings(project, reachable) : [];
  const boundRoots = reachable.map((binding) => binding.documentId);
  const roots = [...new Set(boundRoots)];
  const top = project.topDocumentId;
  const promptRoots = roots.includes(top)
    ? [top, ...roots.filter((id) => id !== top)].slice(0, 6)
    : roots.slice(0, 6);
  const pdk =
    deviceProcess(project, roots) ??
    processOf(profile ?? environment?.profileId);
  const points = measurementPoints(graph, environment?.corner);
  const directives = measurementDirectives(graph);
  const analyses = [
    ...new Set([...points.values()].map((point) => point.analysis)),
  ];
  return specs.map(({ name, value, unit, provenance }, index) => {
    const key = name.toLowerCase();
    const point = points.get(key);
    return {
      id: `${folderIndex}/${source}/${index}`,
      folderIndex,
      source,
      name,
      value,
      unit,
      label: galleryMetricLabel(name, labels.get(key), point?.sample),
      annotation: labels.get(key)?.slice(0, 160),
      folder: simulationCheckFolderName(folder.name),
      roots: promptRoots,
      analysis: point ? analyses.indexOf(point.analysis) : undefined,
      measurement: directives.get(key),
      sample: point?.sample,
      conditions: [
        ...(pdk ? [pdk] : []),
        ...(point?.conditions ?? []),
        ...(point?.analysis.kind === "ac" ? settings : []),
      ],
      provenance,
    };
  });
}

export function simulationCardFromReadings(
  readings: readonly GallerySimulationReading[],
): GalleryCardProjection | undefined {
  const first = readings[0];
  if (!first) return undefined;
  const conditions = first.conditions.filter((condition) =>
    readings.every((reading) => reading.conditions.includes(condition)),
  );
  const metricReadings = readings.map(
    (reading, index): GalleryMetricReading => {
      const individual = reading.conditions.filter(
        (condition) => !conditions.includes(condition),
      );
      return {
        label: readings.some(
          (other, otherIndex) =>
            otherIndex !== index && other.label === reading.label,
        )
          ? galleryMetricLabel(reading.name, undefined, reading.sample)
          : reading.label,
        value: galleryMetricValue(reading.value, reading.unit),
        ...(individual.length ? { conditions: individual } : {}),
      };
    },
  );
  return {
    source: first.source,
    metrics: metricReadings.map(({ label, value }) => label + " " + value),
    metricReadings,
    conditions,
  };
}

export function applicableGalleryRun(
  check: SimulationCheck | null,
  folder: ProjectSimulationFolder,
  index: number,
  includeReports: boolean,
) {
  const run =
    includeReports && check?.origin === "author"
      ? check.folderId === folder.id && check.inputRevision
        ? check.folders[0]
        : undefined
      : check?.rule === SIMULATION_CHECK_RULE_VERSION ||
          (includeReports && check?.applicability === "reassessed")
        ? check.folders?.[index]
        : undefined;

  return run &&
    run.name === simulationCheckFolderName(folder.name) &&
    (run.status === "pass" || run.status === "fail")
    ? run
    : undefined;
}

export function simulationCardEvidence(
  project: CircuitProject,
  check: SimulationCheck | null,
  includeReports = false,
): GallerySimulationReading[] {
  const readings: GallerySimulationReading[] = [];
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
    const run = applicableGalleryRun(check, folder, index, includeReports);
    if (run) {
      readings.push(
        ...testbenchReadings(
          "measured",
          project,
          folder,
          index,
          graph,
          labels,
          run.specs.flatMap(({ name, value, unit, judgment }) =>
            value !== null &&
            Number.isFinite(value) &&
            ["pass", "failed", "unconstrained"].includes(judgment)
              ? [
                  {
                    name,
                    value,
                    unit,
                    provenance: { checkedAt: check?.checkedAt ?? "" },
                  },
                ]
              : [],
          ),
          run.profileId,
          includeReports,
        ),
      );
    }
    readings.push(
      ...testbenchReadings(
        "target",
        project,
        folder,
        index,
        graph,
        labels,
        specs.flatMap(({ name, expected, unit, source }) =>
          expected
            ? [
                {
                  name,
                  value: formatSimulationSpec(expected)
                    .replace(">=", "≥")
                    .replace("<=", "≤"),
                  unit,
                  provenance: {
                    path: source.path,
                    line: source.line,
                    text: source.text.slice(0, 256),
                  },
                },
              ]
            : [],
        ),
        undefined,
        includeReports,
      ),
    );
  }
  return readings;
}
