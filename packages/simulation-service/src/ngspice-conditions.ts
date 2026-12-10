import type { SimulationSourceGraph } from "@icm/netlist";
import {
  evaluateSpiceExpression,
  type ConditionalStatement,
  type SubcircuitStartStatement,
} from "@icm/spice";

type Parameters = Map<string, string | null>;

/** Ngspice substitutes the final parameters of a scope before .if selection.
 * A formal, conditional assignment or altered value may depend on the run. */
export function nativeParameterScopes(graph: SimulationSourceGraph) {
  const top: Parameters = new Map();
  const tables = new Map<SubcircuitStartStatement, Parameters>();
  const stack = [{ table: top, depth: 0 }];
  const altered = new Set<string>();
  for (const { statement } of graph.statements) {
    const owner = stack[stack.length - 1];
    if (!owner) continue;
    if (statement.kind === "subckt_start") {
      const table: Parameters = new Map(
        statement.parameters.map((p) => [p.name.toLowerCase(), null]),
      );
      tables.set(statement, table);
      stack.push({ table, depth: 0 });
    } else if (statement.kind === "subckt_end" && stack.length > 1) stack.pop();
    else if (statement.kind === "conditional") {
      if (statement.form === "if") owner.depth++;
      if (statement.form === "endif")
        owner.depth = Math.max(0, owner.depth - 1);
    } else if (statement.kind === "parameter") {
      for (const param of statement.parameters)
        owner.table.set(
          param.name.toLowerCase(),
          owner.depth ? null : param.rawText,
        );
    } else if (
      statement.kind === "control_command" &&
      statement.command.toLowerCase() === "alterparam"
    ) {
      const name = statement.arguments
        .join(" ")
        .split("=")[0]
        ?.trim()
        .split(/\s+/u)
        .at(-1);
      if (name) altered.add(name.toLowerCase());
    }
  }
  for (const table of [top, ...tables.values()])
    for (const name of altered) if (table.has(name)) table.set(name, null);
  return { top, tables };
}

export function parameterValues(
  parameters: Parameters,
  inherited?: ReadonlyMap<string, number>,
) {
  const values = new Map(inherited);
  const dependents = new Map<string, Set<string>>();
  for (const [key, expression] of parameters) {
    values.delete(key);
    for (const match of expression?.matchAll(/[a-z_][a-z0-9_]*/giu) ?? []) {
      const name = match[0].toLowerCase();
      if (!parameters.has(name)) continue;
      const waiting = dependents.get(name) ?? new Set<string>();
      waiting.add(key);
      dependents.set(name, waiting);
    }
  }
  const pending = new Set(parameters.keys());
  for (const key of pending) {
    pending.delete(key);
    const expression = parameters.get(key);
    if (!expression || values.has(key)) continue;
    const value = evaluateSpiceExpression(expression, values);
    if (value === null) continue;
    values.set(key, value);
    for (const dependent of dependents.get(key) ?? []) pending.add(dependent);
  }
  return values;
}

export type Branches = ReadonlyMap<symbol, number>;

/** Conditions within one subcircuit. Unknown native expressions keep all
 * possible arms for later lexical resolution. */
export class NativeConditions {
  private frames: {
    group: symbol;
    arm: number;
    remaining: boolean | null;
    active: boolean | null;
  }[] = [];
  branches: Branches = new Map();
  active = true;

  read(statement: ConditionalStatement, values: ReadonlyMap<string, number>) {
    if (statement.form === "if")
      this.frames.push({
        group: Symbol(),
        arm: 0,
        remaining: true,
        active: true,
      });
    const frame = this.frames.at(-1);
    if (frame) {
      if (statement.form === "endif") this.frames.pop();
      else {
        const result =
          statement.form === "else"
            ? 1
            : evaluateSpiceExpression(statement.rawExpression ?? "", values);
        frame.arm++;
        frame.active =
          frame.remaining === false || result === 0
            ? false
            : frame.remaining === null || result === null
              ? null
              : true;
        if (result !== null && result !== 0) frame.remaining = false;
        else if (result === null && frame.remaining !== false)
          frame.remaining = null;
      }
    }
    this.active = this.frames.every((f) => f.active !== false);
    this.branches = new Map(
      this.frames.filter((f) => f.active === null).map((f) => [f.group, f.arm]),
    );
  }
}
