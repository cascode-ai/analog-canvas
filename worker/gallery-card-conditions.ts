import type { SimulationSourceGraph } from "@icm/netlist";

type Statement = SimulationSourceGraph["statements"][number]["statement"];

const scalar = "[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:e[+-]?\\d+)?";
const literal = "(" + scalar + "(?:meg|[fpnumkgt])?)";
const number = new RegExp("^" + literal + "$", "iu");
const supplyLine = new RegExp(
  "^(v\\S*)\\s+(v(?:dd|cc)\\w*)\\s+(?:0|gnd|vss)\\s+(?:dc\\s+)?" +
    literal +
    "(?:\\s+ac\\s+" +
    literal +
    "(?:\\s+" +
    literal +
    ")?)?\\s*$",
  "iu",
);
const loadLine = new RegExp(
  "^c(?:load|_?l)(?:_?([pn])|\\d+)?\\s+(\\S+)\\s+(\\S+)\\s+" +
    literal +
    "\\s*$",
  "iu",
);
const deckTemperature = new RegExp("^\\.temp\\s+(" + scalar + ")\\s*$", "iu");
const optionTemperature = new RegExp(
  "^\\.?options?\\s+(?:.*?\\s)?temp\\s*=\\s*(" + scalar + ")(?=\\s|$)",
  "iu",
);

const sampleAt = new RegExp(
  "(?:^|\\s)at\\s*=\\s*" + literal + "(?=\\s|$)",
  "iu",
);
const ground = /^(?:0|gnd|vss)$/u;
const temperatureSetting = /^\s*(?:\.temp\b|\.?options?\b.*\btemp\s*=)/iu;
export const analysisKinds = new Set([
  "ac",
  "dc",
  "op",
  "tran",
  "noise",
  "pz",
  "tf",
]);
type Analysis = {
  kind: string;
  args: string[];
  temperature: string | undefined;
};

export interface MeasurementPoint {
  analysis: Analysis;
  conditions: string[];
  sample?: string;
}

function signed(raw: string): string {
  return raw.replace(/^-/, "−");
}

function spiceQuantity(raw: string, unit: string): string {
  const match = /^(.+?)(meg|[fpnumkgt])$/iu.exec(raw);
  if (!match) return signed(raw) + " " + unit;
  const suffix =
    ({ meg: "M", u: "µ", g: "G", t: "T" } as Record<string, string>)[
      match[2]!.toLowerCase()
    ] ?? match[2]!.toLowerCase();
  return signed(match[1]!) + " " + suffix + unit;
}

/** Only literal component settings on the bound top-level AC drawing. */
export function drawnSettings(
  project: import("@icm/model").CircuitProject,
  reachable: import("@icm/model").ProjectSimulationFolder["input"]["circuitBindings"],
) {
  const bindings = reachable.filter((b) => b.emission === "top-level");
  if (bindings.length !== 1) return [];
  const top = project.documents.find((d) => d.id === bindings[0]?.documentId);
  return (
    top?.instances.flatMap(({ reference, netlist }) => {
      if (!reference || netlist?.binding?.kind !== "primitive") return [];
      const kind = netlist.binding.deviceClass;
      const setting =
        kind === "capacitor" && /^c(l|load)$/iu.test(reference)
          ? [netlist.parameters.value, "F"]
          : kind === "current-source" && /^ibias$/iu.test(reference)
            ? [netlist.parameters.dc, "A"]
            : kind === "voltage-source" && /^v(dd|cc)$/iu.test(reference)
              ? [netlist.parameters.dc, "V"]
              : undefined;
      if (!setting) return [];
      const [raw, unit] = setting;
      return unit && typeof raw === "string" && number.test(raw)
        ? [reference + " " + spiceQuantity(raw, unit)]
        : [];
    }) ?? []
  );
}

function distinct(values: (string | undefined)[]): string | undefined {
  const available = [...new Set(values.filter((value) => value !== undefined))];
  return available.length === 1 ? available[0] : undefined;
}

export function topLevel(graph: SimulationSourceGraph): Statement[] {
  const statements: Statement[] = [];
  let depth = 0;
  for (const { statement } of graph.statements) {
    if (statement.kind === "subckt_start") depth++;
    if (!depth) statements.push(statement);
    if (statement.kind === "subckt_end") depth = Math.max(0, depth - 1);
  }
  return statements;
}

function loadOf(lines: string[]): string | undefined {
  const loads = lines.flatMap((line) => {
    const match = loadLine.exec(line);
    if (!match) return [];
    const [, side, a, b, raw] = match;
    const terminals = [a!.toLowerCase(), b!.toLowerCase()];
    if (ground.test(terminals[0]!)) terminals.reverse();
    return [
      {
        side: side?.toLowerCase(),
        node: terminals[0]!,
        reference: terminals[1]!,
        value: spiceQuantity(raw!, "F"),
      },
    ];
  });
  const [first, second] = loads;
  if (!first) return undefined;
  if (!second) return "Load " + first.value;
  if (
    loads.length === 2 &&
    first.side &&
    second.side &&
    first.side !== second.side &&
    first.node !== second.node &&
    first.reference === second.reference &&
    ground.test(first.reference) &&
    first.value === second.value
  )
    return "Load " + first.value + "/output";
  return undefined;
}

function dcAxes(
  args: string[],
): { name: string; caption: string; unit: string }[] | undefined {
  if (args.length !== 4 && args.length !== 8) return undefined;
  const result = [];
  for (let i = 0; i < args.length; i += 4) {
    const [element, from, to, step] = args.slice(i, i + 4);
    if (!element || ![from, to, step].every((value) => number.test(value!)))
      return undefined;
    const name = element.toLowerCase();
    const unit =
      name === "temp"
        ? "°C"
        : /^v/u.test(name)
          ? "V"
          : /^i/u.test(name)
            ? "A"
            : undefined;
    if (!unit) return undefined;
    const caption =
      unit === "°C"
        ? signed(from!) + " to " + signed(to!) + " °C sweep"
        : element + " sweep " + quantityRange(from!, to!, unit);
    result.push({ name, caption, unit });
  }
  return result;
}

function quantityRange(from: string, to: string, unit: string): string {
  const lower = spiceQuantity(from, unit);
  const upper = spiceQuantity(to, unit);
  const split = lower.lastIndexOf(" ");
  return (
    (lower.slice(split) === upper.slice(upper.lastIndexOf(" "))
      ? lower.slice(0, split)
      : lower) +
    "–" +
    upper
  );
}

function acRange(args: string[]): string | undefined {
  const [spacing, points, from, to] = args;
  if (
    args.length !== 4 ||
    !/^(?:dec|oct|lin)$/iu.test(spacing!) ||
    !/^\d+$/u.test(points!) ||
    !number.test(from!) ||
    !number.test(to!)
  )
    return undefined;
  return "AC " + spiceQuantity(from!, "Hz") + "–" + spiceQuantity(to!, "Hz");
}

export function syntaxOf(statement: Statement) {
  if (statement.kind === "directive")
    return { command: statement.name.toLowerCase(), args: statement.arguments };
  if (statement.kind === "control_command")
    return {
      command: statement.command.toLowerCase(),
      args: statement.arguments,
    };
  return undefined;
}

/** The verbatim directive describes what each uniquely named measurement probes. */
export function measurementDirectives(
  graph: SimulationSourceGraph,
): ReadonlyMap<string, string> {
  const measurements = new Map<string, string>();
  const seen = new Set<string>();
  for (const statement of topLevel(graph)) {
    const syntax = syntaxOf(statement);
    if (syntax?.command !== "meas" && syntax?.command !== "measure") continue;
    const name = syntax.args[1]?.toLowerCase();
    if (!name) continue;
    if (seen.has(name)) measurements.delete(name);
    else measurements.set(name, statement.rawText.trim().slice(0, 256));
    seen.add(name);
  }
  return measurements;
}

/** Connect each unique .meas or control-language meas to the analysis it reads. */
export function measurementPoints(
  graph: SimulationSourceGraph,
  configuredCorner: string | undefined,
): ReadonlyMap<string, MeasurementPoint> {
  const statements = topLevel(graph);
  // A saved check has no execution trace for branches, loop iterations or plot changes.
  if (
    statements.some(
      (statement) =>
        /^\s*\.?(?:if|elseif|else|while|dowhile|foreach|repeat|alter(?:mod|param)?|step|mc|reset|source|setplot|setscale|load|destroy|set\s+(?:temp|curplot))\b/iu.test(
          statement.rawText,
        ) ||
        (statement.kind === "control_command" &&
          /\b(?:ac|dc|tran|op|noise|pz|tf)\d+\.[a-z_]/iu.test(
            statement.rawText,
          )),
    )
  )
    return new Map();

  const lines = statements
    .filter((statement) => statement.kind !== "control_command")
    .map((statement) => statement.rawText.trim());
  const load = loadOf(lines);
  const supplies = lines.flatMap((line) => {
    const match = supplyLine.exec(line);
    return match
      ? [
          {
            name: match[1]!.toLowerCase(),
            caption:
              match[2]!.toUpperCase() + " " + spiceQuantity(match[3]!, "V"),
          },
        ]
      : [];
  });
  const corner = distinct([
    configuredCorner?.toUpperCase(),
    ...statements.flatMap((statement) =>
      statement.kind === "library" &&
      statement.mode === "include" &&
      /^(?:tt|ff|ss|fs|sf)$/iu.test(statement.section)
        ? [statement.section.toUpperCase()]
        : [],
    ),
  ]);
  const deckTemperatures = lines
    .filter((line) => temperatureSetting.test(line))
    .map(
      (line) =>
        (deckTemperature.exec(line) ?? optionTemperature.exec(line))?.[1],
    );
  const baseTemperature = deckTemperatures.includes(undefined)
    ? undefined
    : distinct(deckTemperatures);
  const declared = new Map<string, Analysis | null>();
  for (const statement of statements) {
    if (statement.kind !== "directive") continue;
    const kind = statement.name.toLowerCase();
    if (analysisKinds.has(kind))
      declared.set(
        kind,
        declared.has(kind)
          ? null
          : {
              kind,
              args: statement.arguments,
              temperature: baseTemperature,
            },
      );
  }

  const executed = new Map<string, Analysis | null>();
  const remember = (kind: string, analysis: Analysis | null) =>
    executed.set(kind, executed.has(kind) ? null : analysis);
  const observations: {
    kind: string;
    name: string;
    control: boolean;
    analysis: Analysis | undefined | null;
    at: string | undefined;
  }[] = [];
  let current: Analysis | undefined;
  let deckRun: Map<string, Analysis | null> | undefined;
  let temperature = baseTemperature;
  let ranAnalysis = false;
  for (const statement of statements) {
    const syntax = syntaxOf(statement);
    if (!syntax) continue;
    const { command, args } = syntax;
    const control = statement.kind === "control_command";
    if (control) {
      if (analysisKinds.has(command)) {
        current = { kind: command, args, temperature };
        deckRun = undefined;
        ranAnalysis = true;
        remember(command, current);
      }
      if (command === "run") {
        current = undefined;
        ranAnalysis = true;
        deckRun = args.length
          ? undefined
          : new Map(
              Array.from(declared, ([kind, analysis]) => [
                kind,
                analysis && { ...analysis, temperature },
              ]),
            );
        for (const [kind, analysis] of deckRun ?? []) remember(kind, analysis);
      }
      if (temperatureSetting.test(statement.rawText))
        temperature = optionTemperature.exec(statement.rawText.trim())?.[1];
    }
    const [type, rawName] = args;
    if ((command !== "meas" && command !== "measure") || !type || !rawName)
      continue;
    const kind = type.toLowerCase();
    observations.push({
      kind,
      name: rawName.toLowerCase(),
      control,
      analysis: current?.kind === kind ? current : deckRun?.get(kind),
      at:
        args[2]?.toLowerCase() === "find"
          ? sampleAt.exec(args.slice(3).join(" "))?.[1]
          : undefined,
    });
  }

  const points = new Map<
    Analysis,
    { conditions: string[]; sampleUnit?: string }
  >();
  const measured = new Map<string, MeasurementPoint>();
  const seen = new Set<string>();
  for (const { kind, name, control, analysis, at } of observations) {
    if (seen.has(name)) {
      measured.delete(name);
      continue;
    }
    seen.add(name);
    const basis = control
      ? analysis
      : (ranAnalysis ? executed : declared).get(kind);
    if (!basis) continue;
    let point = points.get(basis);
    if (!point) {
      const dc = basis.kind === "dc" ? dcAxes(basis.args) : [];
      const fixedSupply = distinct(
        supplies
          .filter(
            (supply) => dc && !dc.some((axis) => axis.name === supply.name),
          )
          .map((supply) => supply.caption),
      );
      const fixedTemp =
        dc &&
        basis.temperature !== undefined &&
        !dc.some((axis) => axis.name === "temp")
          ? signed(basis.temperature) + " °C"
          : undefined;
      const conditions = [
        load,
        fixedSupply,
        corner,
        fixedTemp,
        ...(dc?.map((axis) => axis.caption) ?? []),
        basis.kind === "ac" ? acRange(basis.args) : undefined,
      ].filter((value): value is string => Boolean(value));
      const sampleUnit =
        basis.kind === "ac"
          ? "Hz"
          : basis.kind === "tran"
            ? "s"
            : dc?.[0]?.unit;
      point = { conditions, ...(sampleUnit ? { sampleUnit } : {}) };
      points.set(basis, point);
    }
    measured.set(name, {
      analysis: basis,
      conditions: point.conditions,
      ...(at && point.sampleUnit
        ? { sample: spiceQuantity(at, point.sampleUnit) }
        : {}),
    });
  }
  return measured;
}
