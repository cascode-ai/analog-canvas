import { deriveStableId } from "@icm/model";
import type { SourceSpan } from "@icm/model";

import { diagnostic } from "./diagnostics.js";
import type { SpiceDiagnostic } from "./diagnostics.js";
import {
  detectSpiceDialect,
  type SpiceCompileOptions,
  type SpiceDialectEvidence,
} from "./dialect.js";
import {
  canonicalSpiceNumber,
  evaluateSpiceExpression,
  parseSpiceNumber,
} from "./expression.js";
import type { StatementFate, StatementFateKind } from "./ledger.js";
import { CircuitIRSchema } from "./ir.js";
import type {
  CircuitCellIR,
  CircuitIR,
  CircuitInstanceIR,
  CircuitInstanceTargetIRSchema,
  CircuitNetIR,
  CircuitParameterDeclarationIR,
  FunctionDeclarationIR,
  ModelDeclarationIR,
  OpaqueStatement,
  PreservedStatementIR,
} from "./ir.js";
import { createSourceBundle } from "./source.js";
import type { SourceBundle, SpiceSourceInput } from "./source-types.js";
import type {
  InstanceStatement,
  OpaqueSyntaxStatement,
  RawSpiceParameter,
  SpiceStatement,
} from "./syntax.js";
import type { z } from "zod";

type CircuitTarget = z.infer<typeof CircuitInstanceTargetIRSchema>;

interface CellDefinition {
  name: string;
  ports: string[];
  parameters: RawSpiceParameter[];
  instances: InstanceStatement[];
  sourceRef: SourceSpan;
}

export interface SpiceCompileResult {
  bundle: SourceBundle;
  ir: CircuitIR | null;
  diagnostics: SpiceDiagnostic[];
  dialectEvidence: SpiceDialectEvidence;
  successful: boolean;
  /** What elaboration made of each statement (`statementLedger`). */
  statementFates?: StatementFate[];
}

function normalizeName(name: string): string {
  return name.toLowerCase();
}

function circuitNetId(cellName: string, netName: string): string {
  return deriveStableId("net", normalizeName(cellName), normalizeName(netName));
}

function fullSpan(start: SourceSpan, end: SourceSpan): SourceSpan {
  if (start.fileId !== end.fileId) return start;
  return { fileId: start.fileId, start: start.start, end: end.end };
}

function declaration(
  parameter: RawSpiceParameter,
): CircuitParameterDeclarationIR {
  return {
    name: parameter.name,
    rawText: parameter.rawText,
    sourceRef: parameter.sourceRef,
  };
}

function opaqueIr(statement: OpaqueSyntaxStatement): OpaqueStatement {
  return {
    kind: "opaque",
    rawText: statement.rawText,
    sourceRef: statement.sourceRef,
    ...(statement.probableType ? { probableType: statement.probableType } : {}),
  };
}

/** An elaborated statement's fate, as its kind decides it. */
function activeStatementFate(
  statement: SpiceStatement,
): [StatementFateKind, string] {
  switch (statement.kind) {
    case "subckt_start":
    case "subckt_end":
      return ["definition", "subcircuit"];
    case "instance":
      return ["instance", statement.family];
    case "opaque":
      return ["unresolved", "unparsed"];
    case "control_boundary":
    case "control_command":
      return ["preserved", "control"];
    case "directive":
      return ["preserved", statement.name];
    case "conditional":
    case "function":
    case "global":
    case "include":
    case "library":
    case "model":
    case "parameter":
      return ["declaration", statement.kind];
  }
}

/**
 * A subcircuit defined inside another is read as one beside it. That keeps
 * its meaning only where it reads nothing of the one around it and no other
 * definition or call outside has its name; anything else is refused by name.
 */
function nestedDefinitionProblems(
  definitions: readonly CellDefinition[],
  enclosing: ReadonlyMap<CellDefinition, CellDefinition>,
  models: readonly ModelDeclarationIR[],
  functions: readonly FunctionDeclarationIR[],
): SpiceDiagnostic[] {
  const around = (cell: CellDefinition): CellDefinition[] => {
    const outer = enclosing.get(cell);
    return outer ? [outer, ...around(outer)] : [];
  };
  const refuse = (cell: CellDefinition, reason: string, ref = cell.sourceRef) =>
    diagnostic(
      "SPICE_BIND_NESTED_SUBCKT",
      "error",
      "bind",
      `Subcircuit ${cell.name} is defined inside ${enclosing.get(cell)!.name}, and ${reason}. Move it out of ${enclosing.get(cell)!.name}, then import again.`,
      ref,
    );
  return [...enclosing.keys()].flatMap((cell) => {
    const name = normalizeName(cell.name);
    const outers = around(cell);
    if (
      definitions.some(
        (other) => other !== cell && normalizeName(other.name) === name,
      )
    )
      return [refuse(cell, "another subcircuit has its name")];
    const caller = definitions.find(
      (other) =>
        !outers.includes(other) &&
        !around(other).includes(enclosing.get(cell)!) &&
        other.instances.some(
          (item) =>
            item.family === "subcircuit" &&
            normalizeName(item.master ?? "") === name,
        ),
    );
    if (caller)
      return [
        refuse(
          cell,
          `${caller.name === "__flat__" ? "the file" : caller.name}, outside it, calls that name`,
        ),
      ];
    const isOuter = (item: { cell?: string | undefined }) =>
      outers.some((outer) => outer.name === item.cell);
    const own = new Set(
      cell.parameters.map((item) => normalizeName(item.name)),
    );
    const outerNames = new Map(
      [
        ...outers.flatMap((outer) => outer.parameters),
        ...functions.filter(isOuter),
        ...models.filter(isOuter),
      ].map((item) => [normalizeName(item.name), item.name]),
    );
    const read = [
      ...cell.parameters.map((item) => item.rawText),
      ...cell.instances.flatMap((item) => [
        ...(item.family === "subcircuit" ? [] : [item.master ?? ""]),
        ...item.parameters.map((parameter) => parameter.rawText),
      ]),
      ...models
        .filter((item) => item.cell === cell.name)
        .map((item) => item.rawParameters),
    ]
      .flatMap((text) => text.match(/(?<![\w.])[a-z_]\w*/giu) ?? [])
      .map(normalizeName)
      .find((item) => outerNames.has(item) && !own.has(item));
    return read === undefined
      ? []
      : [refuse(cell, `it reads ${outerNames.get(read)} of the one around it`)];
  });
}

function collectDefinitions(
  bundle: SourceBundle,
  diagnostics: SpiceDiagnostic[],
): {
  definitions: CellDefinition[];
  parameters: CircuitParameterDeclarationIR[];
  models: ModelDeclarationIR[];
  functions: FunctionDeclarationIR[];
  globalNames: Map<string, string>;
  opaque: OpaqueStatement[];
  preserved: PreservedStatementIR[];
  fates: StatementFate[];
} {
  const fates: StatementFate[] = [];
  const fate = (
    statement: SpiceStatement,
    kind: StatementFateKind,
    reason?: string,
    cell?: string,
  ): void => {
    fates.push({
      sourceRef: statement.sourceRef,
      fate: kind,
      ...(reason ? { reason } : {}),
      ...(cell ? { cell } : {}),
    });
  };
  const definitions: CellDefinition[] = [];
  const parameters: CircuitParameterDeclarationIR[] = [];
  const models: ModelDeclarationIR[] = [];
  const functions: FunctionDeclarationIR[] = [];
  const globalNames = new Map([["0", "0"]]);
  let firstGlobalDeclaration: SourceSpan | undefined;
  const opaque: OpaqueStatement[] = [];
  const preserved: PreservedStatementIR[] = [];
  const topInstances: InstanceStatement[] = [];
  const topParameters: RawSpiceParameter[] = [];
  const globalSymbols = new Map<string, number>();
  const selectedSectionsByFile = new Map<string, Set<string>>();
  for (const dependency of bundle.dependencies) {
    if (!dependency.targetFileId || !dependency.section) continue;
    const sections =
      selectedSectionsByFile.get(dependency.targetFileId) ?? new Set<string>();
    sections.add(normalizeName(dependency.section));
    selectedSectionsByFile.set(dependency.targetFileId, sections);
  }

  const preserve = (
    statement: SpiceStatement,
    kind: PreservedStatementIR["kind"],
    name: string,
  ): void => {
    preserved.push({
      kind,
      name,
      rawText: statement.rawText,
      sourceRef: statement.sourceRef,
    });
  };

  interface ConditionFrame {
    parentActive: boolean;
    active: boolean;
    branchTaken: boolean;
    resolved: boolean;
    /** A reachable condition here was not evaluated before a branch was
     * taken: which branches count is unknown. */
    ambiguous?: boolean;
  }

  /** Each subcircuit defined inside another, with the one around it. */
  const enclosing = new Map<CellDefinition, CellDefinition>();
  for (const syntaxFile of bundle.syntaxFiles) {
    let current: CellDefinition | null = null;
    /** The definitions still open around `current`, with what they evaluate. */
    const open: { cell: CellDefinition; symbols: Map<string, number> }[] = [];
    let currentSymbols = new Map(globalSymbols);
    let librarySection: string | null = null;
    const selectedSections = selectedSectionsByFile.get(syntaxFile.fileId);
    const conditions: ConditionFrame[] = [];
    const isActive = (): boolean => conditions.every((frame) => frame.active);
    const ambiguous = (): boolean =>
      conditions.some((frame) => frame.ambiguous);
    const conditionalFate = (statement: SpiceStatement) =>
      fate(
        statement,
        ambiguous() ? "unresolved" : "preserved",
        ambiguous() ? "condition not evaluated" : "conditional",
        current?.name,
      );
    for (const statement of syntaxFile.statements) {
      if (statement.kind === "library") {
        preserve(
          statement,
          "library",
          `${statement.mode}:${statement.section}`,
        );
        fate(statement, "declaration", "library", current?.name);
        if (statement.mode === "section-start") {
          librarySection = normalizeName(statement.section);
        } else if (statement.mode === "section-end") {
          librarySection = null;
        }
        continue;
      }
      if (
        selectedSections &&
        (!librarySection || !selectedSections.has(librarySection))
      ) {
        fate(statement, "preserved", "section not selected", current?.name);
        continue;
      }
      if (statement.kind === "conditional") {
        preserve(statement, "conditional", statement.form);
        const parentActive = conditions.every((frame) => frame.active);
        if (statement.form === "if") {
          const value = evaluateSpiceExpression(
            statement.rawExpression ?? "",
            current ? currentSymbols : globalSymbols,
          );
          if (value === null) {
            diagnostics.push(
              diagnostic(
                "SPICE_BIND_CONDITION_UNRESOLVED",
                "warning",
                "bind",
                `Conditional expression was preserved but not elaborated: ${statement.rawExpression ?? ""}`,
                statement.sourceRef,
              ),
            );
            if (parentActive) preserved.at(-1)!.unresolved = true;
          }
          conditions.push({
            parentActive,
            active: parentActive && value !== null && value !== 0,
            branchTaken: value !== null && value !== 0,
            resolved: value !== null,
            ...(parentActive && value === null ? { ambiguous: true } : {}),
          });
          conditionalFate(statement);
        } else {
          const frame = conditions.at(-1);
          if (!frame) {
            diagnostics.push(
              diagnostic(
                "SPICE_BIND_CONDITIONAL_MISMATCH",
                "error",
                "bind",
                `.${statement.form} has no matching .if`,
                statement.sourceRef,
              ),
            );
            fate(statement, "refused", undefined, current?.name);
            continue;
          }
          if (statement.form === "elseif") {
            const value = evaluateSpiceExpression(
              statement.rawExpression ?? "",
              current ? currentSymbols : globalSymbols,
            );
            if (
              value === null &&
              frame.parentActive &&
              frame.resolved &&
              !frame.branchTaken
            ) {
              diagnostics.push(
                diagnostic(
                  "SPICE_BIND_CONDITION_UNRESOLVED",
                  "warning",
                  "bind",
                  `Conditional expression was preserved but not elaborated: ${statement.rawExpression ?? ""}`,
                  statement.sourceRef,
                ),
              );
              preserved.at(-1)!.unresolved = true;
              frame.ambiguous = true;
            }
            frame.resolved = frame.resolved && value !== null;
            frame.active =
              frame.parentActive &&
              frame.resolved &&
              !frame.branchTaken &&
              value !== 0;
            if (value !== null && value !== 0) frame.branchTaken = true;
            conditionalFate(statement);
          } else if (statement.form === "else") {
            frame.active =
              frame.parentActive && frame.resolved && !frame.branchTaken;
            frame.branchTaken = true;
            conditionalFate(statement);
          } else {
            conditionalFate(statement);
            conditions.pop();
          }
        }
        continue;
      }
      if (!isActive()) {
        fate(
          statement,
          ambiguous() ? "unresolved" : "preserved",
          ambiguous() ? "condition not evaluated" : "branch not taken",
          current?.name,
        );
        continue;
      }
      fate(
        statement,
        ...activeStatementFate(statement),
        statement.kind === "subckt_start" ? statement.name : current?.name,
      );
      switch (statement.kind) {
        case "include":
          preserve(statement, "directive", "include");
          break;
        case "subckt_start":
          if (current) open.push({ cell: current, symbols: currentSymbols });
          current = {
            name: statement.name,
            ports: statement.ports,
            parameters: [...statement.parameters],
            instances: [],
            sourceRef: statement.sourceRef,
          };
          if (open.length) enclosing.set(current, open.at(-1)!.cell);
          currentSymbols = new Map(globalSymbols);
          for (const parameter of statement.parameters) {
            const value = evaluateSpiceExpression(
              parameter.rawText,
              currentSymbols,
            );
            if (value !== null)
              currentSymbols.set(normalizeName(parameter.name), value);
          }
          break;
        case "subckt_end":
          if (!current) {
            diagnostics.push(
              diagnostic(
                "SPICE_BIND_UNMATCHED_ENDS",
                "error",
                "bind",
                "Subcircuit end has no matching start",
                statement.sourceRef,
              ),
            );
            opaque.push({
              kind: "opaque",
              rawText: statement.rawText,
              sourceRef: statement.sourceRef,
              probableType: "directive",
            });
            break;
          }
          if (
            statement.name &&
            normalizeName(statement.name) !== normalizeName(current.name)
          ) {
            diagnostics.push(
              diagnostic(
                "SPICE_BIND_ENDS_MISMATCH",
                "error",
                "bind",
                `.ends ${statement.name} does not match .subckt ${current.name}`,
                statement.sourceRef,
                [{ message: "Subcircuit start", sourceRef: current.sourceRef }],
              ),
            );
          }
          current.sourceRef = fullSpan(current.sourceRef, statement.sourceRef);
          definitions.push(current);
          {
            const around = open.pop();
            current = around?.cell ?? null;
            currentSymbols = around?.symbols ?? new Map(globalSymbols);
          }
          break;
        case "parameter":
          if (current) {
            current.parameters.push(...statement.parameters);
          } else {
            parameters.push(...statement.parameters.map(declaration));
            topParameters.push(...statement.parameters);
          }
          for (const parameter of statement.parameters) {
            const target = current ? currentSymbols : globalSymbols;
            const value = evaluateSpiceExpression(parameter.rawText, target);
            if (value !== null)
              target.set(normalizeName(parameter.name), value);
          }
          break;
        case "model":
          models.push({
            name: statement.name,
            modelType: statement.modelType,
            rawParameters: statement.rawParameters,
            sourceRef: statement.sourceRef,
            ...(current ? { cell: current.name } : {}),
          });
          break;
        case "global":
          for (const name of statement.names) {
            const key = normalizeName(name);
            if (!globalNames.has(key)) {
              globalNames.set(key, name);
              firstGlobalDeclaration ??= statement.sourceRef;
            }
          }
          break;
        case "instance":
          if (current) current.instances.push(statement);
          else topInstances.push(statement);
          break;
        case "opaque":
          opaque.push(opaqueIr(statement));
          break;
        case "function":
          preserve(statement, "function", statement.name);
          functions.push({
            name: statement.name,
            arguments: statement.arguments,
            rawExpression: statement.rawExpression,
            ...(current ? { cell: current.name } : {}),
          });
          break;
        case "control_boundary":
          preserve(statement, "control", statement.form);
          break;
        case "control_command":
          preserve(statement, "control", statement.command);
          break;
        case "directive":
          preserve(statement, "directive", statement.name);
          break;
      }
    }
    if (conditions.length > 0) {
      diagnostics.push(
        diagnostic(
          "SPICE_BIND_UNTERMINATED_CONDITIONAL",
          "error",
          "bind",
          "Conditional block has no matching .endif",
        ),
      );
    }
    if (current) {
      diagnostics.push(
        diagnostic(
          "SPICE_BIND_UNTERMINATED_SUBCKT",
          "error",
          "bind",
          `Subcircuit ${current.name} has no matching .ends`,
          current.sourceRef,
        ),
      );
      definitions.push(current, ...open.map(({ cell }) => cell));
    }
  }
  const topSource =
    topInstances[0]?.sourceRef ??
    (definitions.length === 0 ? firstGlobalDeclaration : undefined);
  if (topSource) {
    // The circuit's own file-level .param assignments are its top Cell's
    // parameters, which export prints back as .param. An included library's
    // stay with the library.
    const circuitFiles = new Set([
      topSource.fileId,
      ...topInstances.map((instance) => instance.sourceRef.fileId),
    ]);
    definitions.push({
      name: "__flat__",
      ports: [],
      parameters: topParameters.filter((parameter) =>
        circuitFiles.has(parameter.sourceRef.fileId),
      ),
      instances: topInstances,
      sourceRef: fullSpan(
        topSource,
        topInstances.at(-1)?.sourceRef ?? topSource,
      ),
    });
  }
  for (const finding of nestedDefinitionProblems(
    definitions,
    enclosing,
    models,
    functions,
  ))
    diagnostics.push(finding);
  return {
    definitions,
    parameters,
    models,
    functions,
    globalNames,
    opaque,
    preserved,
    fates,
  };
}

function parameterRecord(
  parameters: RawSpiceParameter[],
  controlSource?: string,
): CircuitInstanceIR["parameters"] {
  const result: CircuitInstanceIR["parameters"] = {};
  const occurrences = new Map<string, number>();
  const add = (name: string, rawText: string): void => {
    const normalizedName = normalizeName(name);
    const occurrence = (occurrences.get(normalizedName) ?? 0) + 1;
    occurrences.set(normalizedName, occurrence);
    const key =
      occurrence === 1 ? normalizedName : `${normalizedName}#${occurrence}`;
    result[key] = {
      normalizedName,
      rawText,
      ...(name !== normalizedName ? { spelling: name } : {}),
    };
  };
  for (const parameter of parameters) add(parameter.name, parameter.rawText);
  if (controlSource) add("control-source", controlSource);
  return result;
}

function defaultPinNames(statement: InstanceStatement): string[] {
  const byFamily: Partial<Record<InstanceStatement["family"], string[]>> = {
    resistor: ["1", "2"],
    capacitor: ["1", "2"],
    inductor: ["1", "2"],
    "voltage-source": ["+", "-"],
    "current-source": ["+", "-"],
    vcvs: ["OUT+", "OUT-", "CTRL+", "CTRL-"],
    vccs: ["OUT+", "OUT-", "CTRL+", "CTRL-"],
    cccs: ["OUT+", "OUT-"],
    ccvs: ["OUT+", "OUT-"],
    diode: ["A", "K"],
    bjt: ["C", "B", "E", "S"],
    jfet: ["D", "G", "S"],
    mesfet: ["D", "G", "S"],
    switch: ["1", "2", "CTRL+", "CTRL-"],
    "current-switch": ["1", "2"],
    mosfet: ["D", "G", "S", "B"],
    "behavioral-source": ["+", "-"],
    "lossless-transmission-line": ["1+", "1-", "2+", "2-"],
    "lossy-transmission-line": ["1+", "1-", "2+", "2-"],
    "single-lossy-transmission-line": ["1+", "1-", "2+", "2-"],
    "uniform-rc-line": ["1", "2", "REF"],
  };
  const known = byFamily[statement.family] ?? [];
  return statement.nodes.map((_, index) => known[index] ?? `P${index + 1}`);
}

/** Bind an external precision poly alias only when dropping its suffix loses no width. */
function externalMaster(
  statement: InstanceStatement,
  definitions: Map<string, CellDefinition>,
): string {
  const master = statement.master!;
  const match =
    /^(sky130_fd_pr__res_x?high_po)_(0p35|0p69|1p41|2p85|5p73)$/u.exec(
      normalizeName(master),
    );
  if (!match || statement.nodes.length !== 3 || definitions.has(match[1]!))
    return master;
  const widths = statement.parameters.filter(
    ({ name }) => normalizeName(name) === "w",
  );
  if (widths.length !== 1) return master;
  const width = parseSpiceNumber(widths[0]!.rawText);
  if (!width || width.suffix || width.trailingUnit) return master;
  return canonicalSpiceNumber(width.raw) ===
    canonicalSpiceNumber(match[2]!.replace("p", "."))
    ? match[1]!
    : master;
}

function targetFor(
  statement: InstanceStatement,
  definitions: Map<string, CellDefinition>,
): { target: CircuitTarget; pinNames: string[]; calledCell?: string } {
  if (statement.family === "subcircuit") {
    const master = statement.master!;
    const definition = definitions.get(normalizeName(master));
    if (definition) {
      return {
        target: { kind: "subcircuit", cellName: definition.name },
        pinNames: statement.nodes.map(
          (_, index) => definition.ports[index] ?? `P${index + 1}`,
        ),
        calledCell: definition.name,
      };
    }
    return {
      target: {
        kind: "external-subcircuit",
        masterName: externalMaster(statement, definitions),
      },
      pinNames: statement.nodes.map((_, index) => `P${index + 1}`),
    };
  }
  if (
    [
      "diode",
      "bjt",
      "jfet",
      "mesfet",
      "switch",
      "current-switch",
      "mosfet",
      "lossy-transmission-line",
      "coupled-multiconductor-line",
      "uniform-rc-line",
      "single-lossy-transmission-line",
    ].includes(statement.family) &&
    statement.master
  ) {
    return {
      target: { kind: "model", modelName: statement.master },
      pinNames: defaultPinNames(statement),
    };
  }
  return {
    target: { kind: "primitive", family: statement.family },
    pinNames: defaultPinNames(statement),
  };
}

function buildCell(
  definition: CellDefinition,
  definitions: Map<string, CellDefinition>,
  globalNames: ReadonlyMap<string, string>,
  diagnostics: SpiceDiagnostic[],
  calledCells: Set<string>,
): CircuitCellIR {
  const netByName = new Map<string, CircuitNetIR>();
  const netFor = (name: string): CircuitNetIR => {
    const normalized = normalizeName(name);
    let net = netByName.get(normalized);
    if (!net) {
      net = {
        id: circuitNetId(definition.name, normalized),
        name,
        scope: globalNames.has(normalized) ? "global" : "local",
      };
      netByName.set(normalized, net);
    }
    return net;
  };

  const ports = definition.ports.map((name, position) => ({
    name,
    position,
    netId: netFor(name).id,
    sourceRef: definition.sourceRef,
  }));
  const instances: CircuitInstanceIR[] = [];
  const seenInstances = new Map<string, number>();
  for (const statement of definition.instances) {
    const normalizedInstance = normalizeName(statement.name);
    const occurrence = (seenInstances.get(normalizedInstance) ?? 0) + 1;
    seenInstances.set(normalizedInstance, occurrence);
    if (occurrence > 1) {
      diagnostics.push(
        diagnostic(
          "SPICE_BIND_DUPLICATE_INSTANCE",
          "error",
          "bind",
          `Duplicate instance ${statement.name} in ${definition.name}`,
          statement.sourceRef,
        ),
      );
    }
    const resolved = targetFor(statement, definitions);
    if (resolved.calledCell)
      calledCells.add(normalizeName(resolved.calledCell));
    if (resolved.target.kind === "subcircuit") {
      const targetDefinition = definitions.get(
        normalizeName(resolved.target.cellName),
      )!;
      if (targetDefinition.ports.length !== statement.nodes.length) {
        diagnostics.push(
          diagnostic(
            "SPICE_BIND_TERMINAL_COUNT",
            "error",
            "bind",
            `${statement.name} has ${statement.nodes.length} terminals; ${targetDefinition.name} requires ${targetDefinition.ports.length}`,
            statement.sourceRef,
          ),
        );
      }
    }
    instances.push({
      id:
        occurrence === 1
          ? statement.name
          : deriveStableId(
              "instance",
              definition.name,
              statement.name,
              String(occurrence),
            ),
      name: statement.name,
      target: resolved.target,
      terminals: statement.nodes.map((name, position) => ({
        position,
        name: resolved.pinNames[position] ?? `P${position + 1}`,
        netId: netFor(name).id,
      })),
      parameters: parameterRecord(
        statement.parameters,
        statement.controlSource,
      ),
      sourceRef: statement.sourceRef,
    });
  }
  return {
    id: deriveStableId("cell", normalizeName(definition.name)),
    name: definition.name,
    ports,
    nets: [...netByName.values()],
    instances,
    parameters: definition.parameters.map(declaration),
    sourceRef: definition.sourceRef,
  };
}

export function compileSourceBundle(
  bundle: SourceBundle,
  options: SpiceCompileOptions = {},
): SpiceCompileResult {
  const diagnostics = [...bundle.diagnostics];
  const dialect = detectSpiceDialect(bundle, options.dialect);
  if (!bundle.entryFileId) {
    return {
      bundle,
      ir: null,
      diagnostics,
      dialectEvidence: dialect,
      successful: false,
    };
  }
  const collected = collectDefinitions(bundle, diagnostics);
  const definitions = new Map<string, CellDefinition>();
  for (const definition of collected.definitions) {
    const key = normalizeName(definition.name);
    const previous = definitions.get(key);
    if (previous) {
      diagnostics.push(
        diagnostic(
          "SPICE_BIND_DUPLICATE_SUBCKT",
          "error",
          "bind",
          `Duplicate subcircuit definition: ${definition.name}`,
          definition.sourceRef,
          [{ message: "First definition", sourceRef: previous.sourceRef }],
        ),
      );
      continue;
    }
    definitions.set(key, definition);
  }
  const calledCells = new Set<string>();
  const cells = [...definitions.values()].map((definition) =>
    buildCell(
      definition,
      definitions,
      collected.globalNames,
      diagnostics,
      calledCells,
    ),
  );
  const topCells = cells
    .filter((cell) => !calledCells.has(normalizeName(cell.name)))
    .map((cell) => cell.name);
  // Global declarations are circuit facts even when no card uses them.
  const globalOwner =
    cells.find((cell) => cell.name === "__flat__") ??
    cells.find((cell) => cell.name === topCells[0]);
  if (globalOwner && collected.globalNames.size > 1) {
    const used = new Set(
      cells.flatMap((cell) => cell.nets.map((net) => normalizeName(net.name))),
    );
    for (const [key, name] of collected.globalNames)
      if (key !== "0" && !used.has(key))
        globalOwner.nets.push({
          id: circuitNetId(globalOwner.name, name),
          name,
          scope: "global",
        });
  }
  if (cells.length > 0 && topCells.length === 0) {
    diagnostics.push(
      diagnostic(
        "SPICE_BIND_NO_ROOT",
        "error",
        "bind",
        "No non-recursive top-cell candidate exists",
      ),
    );
  }
  const candidate = CircuitIRSchema.safeParse({
    dialect: dialect.dialect,
    topCells,
    cells,
    parameters: collected.parameters,
    models: collected.models,
    ...(collected.functions.length ? { functions: collected.functions } : {}),
    preservedStatements: collected.preserved,
    unresolvedStatements: collected.opaque,
  });
  if (!candidate.success) {
    diagnostics.push(
      diagnostic(
        "SPICE_BIND_INVALID_IR",
        "error",
        "bind",
        candidate.error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; "),
      ),
    );
    return {
      bundle,
      ir: null,
      diagnostics,
      dialectEvidence: dialect,
      successful: false,
      statementFates: collected.fates,
    };
  }
  return {
    bundle,
    ir: candidate.data,
    statementFates: collected.fates,
    diagnostics,
    dialectEvidence: dialect,
    successful: !diagnostics.some((item) => item.severity === "error"),
  };
}

export async function compileSpiceSources(
  inputs: readonly SpiceSourceInput[],
  entryPath: string,
  options: SpiceCompileOptions = {},
): Promise<SpiceCompileResult> {
  return compileSourceBundle(
    await createSourceBundle(inputs, entryPath, options.includeRoot),
    options,
  );
}
