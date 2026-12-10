import type {
  SimulationSourceDiagnostic,
  SimulationSourceGraph,
} from "@icm/netlist";
import {
  modelGroupNames,
  splitSpiceFields,
  type InstanceStatement,
  type ModelStatement,
  type SubcircuitStartStatement,
} from "@icm/spice";

import {
  nativeParameterScopes,
  parameterValues,
  NativeConditions,
  type Branches,
} from "./ngspice-conditions.js";
type Declaration = {
  path: string;
  statement: SubcircuitStartStatement | ModelStatement;
  branches: Branches;
};
type Participation = "active" | "inactive" | "conditional";
type Call = {
  path: string;
  statement: InstanceStatement;
  branches: Branches;
  active: boolean;
};
interface Scope {
  parent?: Scope;
  declaration?: Declaration;
  subcircuits: Map<string, Scope[]>;
  models: Map<string, Declaration[]>;
  parameters: Set<string>;
  conditions: NativeConditions;
  values: Map<string, number>;
  calls: Call[];
}
function scope(
  parameters: Map<string, string | null>,
  parent?: Scope,
  declaration?: Declaration,
): Scope {
  return {
    ...(parent ? { parent } : {}),
    ...(declaration ? { declaration } : {}),
    subcircuits: new Map(),
    models: new Map(),
    parameters: new Set(parameters.keys()),
    values: parameterValues(parameters, parent?.values),
    conditions: new NativeConditions(),
    calls: [],
  };
}

/** Bare R/C/L values may name either a visible parameter or a native model. */
function callMaster(statement: InstanceStatement, owner: Scope) {
  if (statement.master) return statement.master;
  if (!["resistor", "capacitor", "inductor"].includes(statement.family)) return;
  const raw = statement.parameters.find((p) => p.name === "value")?.rawText;
  for (const token of splitSpiceFields(raw ?? "")) {
    if (
      !/^[a-z_][a-z0-9_.$:-]*$/iu.test(token) ||
      /^(?:on|off|temper|time|hertz)$/iu.test(token)
    )
      continue;
    let parameter = false;
    for (let at: Scope | undefined = owner; at && !parameter; at = at.parent)
      parameter = at.parameters.has(token.toLowerCase());
    if (!parameter) return token;
  }
}

/** Two native alternatives can coexist only if they agree on every shared .if arm. */
function canCoincide(left: Branches, right: Branches) {
  for (const [group, arm] of left)
    if (right.has(group) && right.get(group) !== arm) return false;
  return true;
}

/** Resolve forward references in the calling scope after include expansion.
 * Native conditions stay in the deck. Inspect each possible implementation. */
export function resolveNgspiceMasters(
  graph: SimulationSourceGraph,
  locate: (
    card: Pick<Declaration, "path" | "statement">,
  ) => Pick<SimulationSourceDiagnostic, "path" | "sourceRef" | "modelSource">,
) {
  const parameters = nativeParameterScopes(graph);
  const root = scope(parameters.top);
  const diagnostics: SimulationSourceDiagnostic[] = [];
  let current = root;
  for (const { path, statement } of graph.statements) {
    const { active, branches } = current.conditions;
    if (statement.kind === "conditional")
      current.conditions.read(statement, current.values);
    else if (
      statement.kind === "subckt_start" ||
      (active && statement.kind === "model")
    ) {
      const declaration = {
        path,
        statement,
        branches:
          statement.kind === "subckt_start"
            ? new Map<symbol, number>()
            : branches,
      };
      const name = statement.name.toLowerCase();
      const prior =
        statement.kind === "model"
          ? current.models.get(name)
          : current.subcircuits
              .get(name)
              ?.flatMap((body) => (body.declaration ? [body.declaration] : []));
      if (
        prior?.some(
          (d) =>
            d.statement.name.toLowerCase() === name &&
            canCoincide(d.branches, declaration.branches),
        )
      )
        diagnostics.push({
          code: "MODEL_SOURCE_NAME_CONFLICT",
          severity: "error",
          ...locate(declaration),
          message:
            "Multiple declarations define " +
            statement.name +
            " in the same scope and conditional branch.",
        });
      if (statement.kind === "subckt_start") {
        const child = scope(
          parameters.tables.get(statement) ?? new Map(),
          current,
          declaration,
        );
        current.subcircuits.set(name, [
          ...(current.subcircuits.get(name) ?? []),
          child,
        ]);
        current = child;
      } else {
        for (const alias of modelGroupNames(name))
          current.models.set(alias, [
            ...(current.models.get(alias) ?? []),
            declaration,
          ]);
      }
    } else if (statement.kind === "subckt_end")
      current = current.parent ?? root;
    else if (
      statement.kind === "instance" &&
      (active || statement.family === "subcircuit")
    )
      current.calls.push({ path, statement, branches, active });
  }
  const roots = [...root.subcircuits.values()].flat();
  // X cards and .subckt bodies expand before ngspice removes inactive
  // device/model cards. A body reached only from such a call still resolves
  // its nested X targets, but contributes no active primitive leaves.
  const pending: { owner: Scope; inherited: Participation }[] = (
    root.calls.length ? [root] : [root, ...roots]
  ).map((owner) => ({ owner, inherited: "active" }));
  const reached: Record<Participation, Set<Scope>> = {
    active: new Set(),
    inactive: new Set(),
    conditional: new Set(),
  };
  const calls: (Call & {
    participation: Participation;
    local: Declaration | undefined;
    alternatives: Declaration[];
  })[] = [];
  for (const { owner, inherited } of pending) {
    if (reached[inherited].has(owner)) continue;
    reached[inherited].add(owner);
    for (const card of owner.calls) {
      if (inherited === "inactive" && card.statement.family !== "subcircuit")
        continue;
      const participation =
        !card.active || inherited === "inactive"
          ? "inactive"
          : card.branches.size
            ? "conditional"
            : inherited;
      const master = callMaster(card.statement, owner);
      const call =
        master && master !== card.statement.master
          ? { ...card, statement: { ...card.statement, master } }
          : card;
      const name = master?.toLowerCase();
      if (!name) continue;
      let visible: Declaration[] = [];
      for (
        let at: Scope | undefined = owner;
        at && !visible.length;
        at = at.parent
      ) {
        if (call.statement.family === "subcircuit") {
          for (const child of at.subcircuits.get(name) ?? []) {
            if (
              child.declaration &&
              canCoincide(call.branches, child.declaration.branches)
            ) {
              visible.push(child.declaration);
              pending.push({ owner: child, inherited: participation });
            }
          }
        } else
          visible = (at.models.get(name) ?? []).filter((d) =>
            canCoincide(call.branches, d.branches),
          );
      }
      if (visible.length)
        for (const local of visible)
          calls.push({
            ...call,
            participation,
            local,
            alternatives: visible,
          });
      else
        calls.push({
          ...call,
          participation,
          local: undefined,
          alternatives: [],
        });
    }
  }
  return {
    calls,
    diagnostics,
    globalSubcircuits: roots.flatMap((body) =>
      body.declaration ? [body.declaration] : [],
    ),
  };
}
