import { diagnostic } from "./diagnostics.js";
import type { SpiceDiagnostic } from "./diagnostics.js";
import type {
  CircuitCellIR,
  CircuitIR,
  CircuitParameterDeclarationIR,
} from "./ir.js";

const folded = (name: string) => name.toLowerCase();

/** The names an expression or a parameter list reads, folded. */
function namesRead(text: string): string[] {
  return [...text.matchAll(/(?<![\w.])[a-z_]\w*/giu)].map((match) =>
    folded(match[0]),
  );
}

/**
 * The file-level parameters each Cell reads, as its own defaults, where no
 * top Cell of the file's cards holds them: a file of subcircuits alone, whose
 * `.param` the netlist written again would otherwise lose. Each comes with
 * those it reads in turn, a name before what reads it, ahead of the Cell's
 * own. One that cannot keep its meaning there, or that a called file-level
 * model's card reads, is reported.
 */
export function withFileParameters(
  ir: CircuitIR,
  cells: readonly CircuitCellIR[],
  diagnostics: SpiceDiagnostic[],
): CircuitCellIR[] {
  // The last assignment of a name is its value, as ngspice reads the file.
  const byName = new Map(
    ir.parameters.map((parameter) => [folded(parameter.name), parameter]),
  );
  if (!byName.size || ir.cells.some((cell) => cell.name === "__flat__"))
    return [...cells];
  const lost = (parameter: CircuitParameterDeclarationIR, reason: string) =>
    diagnostics.push(
      diagnostic(
        "SPICE_IMPORT_FILE_PARAMETER_LOST",
        "warning",
        "import",
        `File-level parameter ${parameter.name} is not kept: ${reason}`,
        parameter.sourceRef,
      ),
    );
  /** The file-level parameters one reads, itself last. */
  const closure = (name: string, seen = new Set<string>()): string[] => {
    if (seen.has(name)) return [];
    seen.add(name);
    return [
      ...namesRead(byName.get(name)!.rawText)
        .filter((read) => byName.has(read))
        .flatMap((read) => closure(read, seen)),
      name,
    ];
  };
  const withParameters = cells.map((cell) => {
    const own = new Set(cell.parameters.map(({ name }) => folded(name)));
    const carried = new Set<string>();
    const read = new Set(
      [
        ...cell.parameters,
        ...cell.instances.flatMap((item) => Object.values(item.parameters)),
        ...ir.models
          .filter((model) => model.cell === cell.name)
          .map((model) => ({ rawText: model.rawParameters })),
      ].flatMap((parameter) => namesRead(parameter.rawText)),
    );
    for (const name of read) {
      const parameter = byName.get(name);
      if (!parameter || own.has(name)) continue;
      const names = closure(name);
      const shadow = names.find((item) => own.has(item));
      if (shadow === undefined) for (const item of names) carried.add(item);
      else
        lost(
          parameter,
          `${cell.name} reads it, and it reads ${byName.get(shadow)!.name}, which ${cell.name} sets itself. Rename one of the two`,
        );
    }
    return carried.size
      ? {
          ...cell,
          parameters: [
            ...[...carried].map((name) => byName.get(name)!),
            ...cell.parameters,
          ],
        }
      : cell;
  });
  const called = new Set(
    cells.flatMap((cell) =>
      cell.instances.flatMap(({ target }) =>
        target.kind === "model" ? [folded(target.modelName)] : [],
      ),
    ),
  );
  for (const model of ir.models) {
    if (model.cell !== undefined || !called.has(folded(model.name))) continue;
    for (const name of new Set(namesRead(model.rawParameters))) {
      const parameter = byName.get(name);
      if (parameter)
        lost(
          parameter,
          `the card of model ${model.name} reads it, and a netlist written again has no file-level parameters. Write its value in the card`,
        );
    }
  }
  return withParameters;
}
