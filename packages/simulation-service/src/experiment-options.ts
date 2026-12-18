import type { CanvasExperiment, SourceSpan } from "@icm/model";
import {
  canonicalSpiceNumber,
  parseSpiceNumber,
  parseSpiceSource,
  type SpiceStatement,
} from "@icm/spice";
import type {
  SimulationSourceGraph,
  SimulationSourceDiagnostic,
} from "@icm/netlist";

type Setting = { value: number | null; source: string };
type Declaration = {
  token: string;
  source: string;
  sourceRef: SourceSpan;
  literal: string | null;
};
const fields = {
  temp: "temperatureC",
  reltol: "solver.reltol",
  abstol: "solver.abstol",
  vntol: "solver.vntol",
} as const;
type Option = keyof typeof fields;
const optionName = "(?:^|\\s)(" + Object.keys(fields).join("|") + ")";
const writes = new RegExp(optionName + "(?=\\s|=|$)", "giu");
const assignments = new RegExp(optionName + "\\s*=\\s*(\\S+)", "giu");

/** The generic SPICE parser preserves ngspice .opt* aliases as opaque cards.
 * Reuse its continuation and comment rules without rewriting the execution deck. */
function optionCard(statement: SpiceStatement, path: string) {
  if (statement.kind === "directive") return statement;
  if (
    statement.kind !== "opaque" ||
    statement.probableType !== "directive" ||
    !/^\s*\.opt/iu.test(statement.rawText)
  )
    return;
  const text = statement.rawText.replace(/^\s*\.opt\S*/iu, ".option");
  const card = parseSpiceSource({
    id: path,
    path,
    text,
    hash: "",
    encoding: "utf-8",
  }).statements[0];
  return card?.kind === "directive" ? card : undefined;
}

/** ngspice can apply .opt* from an instantiated child. Its activation is uncertain. */
function rootOptions(graph: SimulationSourceGraph) {
  const native = new Map<string, Declaration[]>();
  const controlled = new Map<string, string>();
  const uncertainLoads = new Set<SourceSpan>();
  let ended = false;
  let depth = 0,
    conditional = 0;
  for (const { path, statement: s } of graph.statements) {
    if (s.kind === "subckt_start") depth++;
    if (s.kind === "subckt_end") depth--;
    if (s.kind === "conditional") {
      if (s.form === "if") conditional++;
      if (s.form === "endif") conditional--;
    }
    if (s.kind === "directive" && s.name === "end") ended = true;
    if (
      (conditional || depth || ended) &&
      (s.kind === "include" || s.kind === "library")
    )
      uncertainLoads.add(s.sourceRef);
    if (ended) continue;
    const source = path + ":" + s.sourceRef.start.line;
    if (
      s.kind === "control_command" &&
      /^(?:set|unset|options?)$/iu.test(s.command)
    ) {
      for (const m of s.arguments.join(" ").matchAll(writes))
        controlled.set(m[1]!.toLowerCase(), source);
    }
    const card = optionCard(s, path);
    if (!card) continue;
    const add = (key: string, token: string) => {
      const name = key.toLowerCase();
      const entries = native.get(name) ?? [];
      entries.push({
        token,
        source,
        sourceRef: s.sourceRef,
        literal: conditional || depth ? null : canonicalSpiceNumber(token),
      });
      native.set(name, entries);
    };
    if (card.name === "temp") add("temp", card.arguments.join(" "));
    if (card.name === "option" || card.name === "options") {
      for (const m of card.arguments.join(" ").matchAll(assignments))
        add(m[1]!, m[2]!);
    }
  }
  return { native, controlled, uncertainLoads };
}

export function experimentOptions(
  environment: CanvasExperiment["environment"],
  configPath: string,
  graph: SimulationSourceGraph,
  diagnostics: SimulationSourceDiagnostic[],
) {
  const requested = { temp: environment.temperatureC, ...environment.solver };
  const { native, controlled, uncertainLoads } = rootOptions(graph);
  const settings = {} as Record<Option, Setting>;
  const options: string[] = [];
  for (const name of Object.keys(fields) as Option[]) {
    const value = requested[name];
    const field = "environment." + fields[name];
    const source = configPath + "#" + field;
    const declarations = native.get(name) ?? [];
    // A symbolic or scoped declaration cannot hide a later literal disagreement.
    const first =
      declarations.find((d) => d.literal !== null) ?? declarations[0];
    if (first) {
      const expected =
        value === undefined
          ? first.literal
          : canonicalSpiceNumber(String(value));
      const owner = value === undefined ? first.source : source;
      for (const prior of declarations) {
        if (value === undefined && prior === first) continue;
        if (prior.literal !== null && prior.literal === expected)
          diagnostics.push({
            code: "SIMULATION_SETTING_REDUNDANT",
            severity: "warning",
            message: `${prior.source} duplicates ${owner} for ${name}. Keeping the native declaration.`,
          });
        else if (
          value !== undefined ||
          (expected !== null && prior.literal !== null)
        )
          diagnostics.push({
            code: "SIMULATION_SETTING_CONFLICT",
            severity: "error",
            path: prior.sourceRef.fileId,
            sourceRef: prior.sourceRef,
            field,
            message: `${prior.source} (${name}=${prior.token}) disagrees with or cannot be compared to ${owner} (${value ?? first.token}). Remove one declaration or use the same unconditional literal.`,
          });
      }
      const number = parseSpiceNumber(first.token)?.value;
      settings[name] = {
        value:
          declarations.every(
            (d) => d.literal !== null && d.literal === first.literal,
          ) &&
          number !== undefined &&
          Number.isFinite(number)
            ? number
            : null,
        source:
          declarations.find((d) => d.literal === null)?.source ?? first.source,
      };
    } else if (value !== undefined) {
      options.push(name + "=" + value);
      settings[name] = { value, source };
    } else settings[name] = { value: null, source: "ngspice default" };
    // A control program can change a value between analyses. No run-wide claim.
    const command = controlled.get(name);
    if (command) settings[name] = { value: null, source: command };
  }
  const transients = graph.statements.flatMap(({ path, statement: s }) => {
    if (s.kind !== "control_command" && s.kind !== "directive") return [];
    const command = s.kind === "control_command" ? s.command : s.name;
    if (command.toLowerCase() !== "tran") return [];
    const seconds = (index: number) => {
      const number = parseSpiceNumber(s.arguments[index] ?? "")?.value;
      return number !== undefined && Number.isFinite(number) && number > 0
        ? number
        : null;
    };
    return [
      {
        source: path + ":" + s.sourceRef.start.line,
        outputIntervalSeconds: seconds(0),
        maximumStepSeconds: seconds(3),
      },
    ];
  });
  return { settings, options, transients, uncertainLoads };
}
