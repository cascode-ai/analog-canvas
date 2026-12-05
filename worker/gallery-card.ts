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

export interface GalleryCard {
  source: "measured" | "target" | "author";
  metrics: string[];
  conditions: string[];
  feature?: string;
}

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

const scalar = "[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:e[+-]?\\d+)?";
function displayValue(raw: string, unit: string): string {
  const match = /^(.+?)(meg|[fpnumkgt])$/iu.exec(raw);
  if (!match) return raw + " " + unit;
  const suffix =
    ({ meg: "M", u: "µ", g: "G", t: "T" } as Record<string, string>)[
      match[2]!.toLowerCase()
    ] ?? match[2]!.toLowerCase();
  return match[1] + " " + suffix + unit;
}

function operatingPoint(
  project: CircuitProject,
  folder: ProjectSimulationFolder,
  graph: SimulationSourceGraph,
  profile?: string,
): string[] {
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
  // Conditional branches and imperative parameter changes can run with different
  // values from the initial deck. A saved check does not trace those values.
  if (
    graph.statements.some(({ statement }) =>
      /^\s*\.?(?:if|elseif|else|while|dowhile|foreach|repeat|alter(?:mod)?|step|mc|reset|source|setplot|set\s+temp)\b/iu.test(
        statement.rawText,
      ),
    )
  )
    return pdk ? [pdk] : [];
  const values = new Map<string, Set<string>>();
  const add = (key: string, value: string) => {
    const set = values.get(key) ?? new Set<string>();
    set.add(value);
    values.set(key, set);
  };
  if (environment?.corner) add("corner", environment.corner.toUpperCase());
  const literal = "(" + scalar + "(?:meg|[fpnumkgt])?)";
  const supply = new RegExp(
    "^v\\S*\\s+(vdd\\w*|vcc\\w*)\\s+(?:0|gnd|vss)\\s+(?:dc\\s+)?" +
      literal +
      "(?:\\s+(?:ac\\s|$)|\\s*$)",
    "iu",
  );
  const load = new RegExp(
    "^c(?:load|_?l)\\d*\\s+\\S+\\s+\\S+\\s+" + literal + "\\s*$",
    "iu",
  );
  const dcSweep = new RegExp(
    "^\\.?dc\\s+([VI]\\S*)\\s+" + literal + "\\s+" + literal + "\\s+\\S+\\s*$",
    "iu",
  );
  const acSweep = new RegExp(
    "^\\.?ac\\s+(?:dec|oct|lin)\\s+\\d+\\s+" +
      literal +
      "\\s+" +
      literal +
      "\\s*$",
    "iu",
  );
  const swept = new Set<string>();
  const supplies = new Map<string, string>();
  let depth = 0;
  for (const { statement } of graph.statements) {
    if (statement.kind === "subckt_start") depth++;
    if (statement.kind === "subckt_end") depth = Math.max(0, depth - 1);
    if (depth) continue;
    const line = statement.rawText.trim();
    const voltage = supply.exec(line),
      capacitor = load.exec(line);
    if (voltage)
      supplies.set(
        line.split(/\s+/u)[0]!.toLowerCase(),
        voltage[1]!.toUpperCase() + " " + displayValue(voltage[2]!, "V"),
      );
    if (capacitor) add("load", "Load " + displayValue(capacitor[1]!, "F"));
    const temp =
      /^(?:\.temp\s+|(?:\.options?\s+temp|set\s+temp)\s*=\s*)([+-]?\d+(?:\.\d+)?)\s*$/iu.exec(
        line,
      );
    if (temp) add("temp", temp[1] + " °C");
    if (
      statement.kind === "library" &&
      statement.mode === "include" &&
      /^(?:tt|ff|ss|fs|sf)$/iu.test(statement.section)
    )
      add("corner", statement.section.toUpperCase());
    const dc = dcSweep.exec(line);
    if (dc) {
      swept.add(dc[1]!.toLowerCase());
      add(
        "sweep",
        dc[1] +
          " sweep " +
          dc[2] +
          "–" +
          dc[3] +
          (/^v/iu.test(dc[1]!) ? " V" : " A"),
      );
    }
    const ac = acSweep.exec(line);
    if (ac)
      add(
        "sweep",
        "AC " + displayValue(ac[1]!, "Hz") + "–" + displayValue(ac[2]!, "Hz"),
      );
  }
  for (const [name, value] of supplies)
    if (!swept.has(name)) add("supply", value);
  const conditions = pdk ? [pdk] : [];
  for (const key of ["load", "supply", "corner", "temp", "sweep"]) {
    const set = values.get(key);
    if (set?.size === 1) conditions.push(...set);
  }
  return conditions;
}

export function simulationCard(
  project: CircuitProject,
  check: SimulationCheck | null,
): GalleryCard | undefined {
  let target: GalleryCard | undefined;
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
    const label = (name: string) => {
      const spec = specs.find(
        (item) => item.name.toLowerCase() === name.toLowerCase(),
      );
      return spec?.label ? flattenRichText(spec.label) : name;
    };
    const run =
      check?.rule === SIMULATION_CHECK_RULE_VERSION
        ? check.folders?.[index]
        : undefined;
    if (
      run &&
      run.name === simulationCheckFolderName(folder.name) &&
      (run.status === "pass" || run.status === "fail")
    ) {
      const metrics = run.specs
        .filter(
          (spec) =>
            Number.isFinite(spec.value) &&
            ["pass", "failed", "unconstrained"].includes(spec.judgment),
        )
        .slice(0, 3)
        .map((spec) =>
          [label(spec.name), spec.value, spec.unit]
            .filter((value) => value !== "")
            .join(" "),
        );
      if (metrics.length)
        return {
          source: "measured",
          metrics,
          conditions: operatingPoint(project, folder, graph, run.profileId),
        };
    }
    if (!target) {
      const metrics = specs
        .filter((spec) => spec.expected)
        .slice(0, 3)
        .map((spec) =>
          [
            label(spec.name),
            formatSimulationSpec(spec.expected)
              .replace(">=", "≥")
              .replace("<=", "≤"),
            spec.unit,
          ]
            .filter(Boolean)
            .join(" "),
        );
      if (metrics.length)
        target = {
          source: "target",
          metrics,
          conditions: operatingPoint(project, folder, graph),
        };
    }
  }
  return target;
}
