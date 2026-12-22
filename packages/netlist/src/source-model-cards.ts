// The model cards and functions a Project's imported files hold, printed again
// where the netlist calls them.
import type {
  CircuitProject,
  ProjectModelSource,
  SourceSpan,
} from "@icm/model";
import { convertNetlist } from "@icm/spice";

import type { DesignNetlistCell, DesignNetlistIR } from "./ir.js";
import type { NetlistFormat } from "./net-name-codec.js";
import { inspectProjectModelSource } from "./project-model-source.js";

/** Names the reader of a netlist defines itself, folded: they print nowhere. */
interface DefinedElsewhere {
  model?(name: string): boolean;
  function?(name: string): boolean;
}

/** Statements of one kind by the name they define, as the file writes them. */
type Cards = Map<string, string>;

/** A file's statements of one kind: its top level's, and each subcircuit's own. */
interface FileCards {
  file: Cards;
  cells: Map<string, Cards>;
}

/** Collects a file's cards into the scope each stands in. */
class CardCollector {
  readonly models: FileCards = { file: new Map(), cells: new Map() };
  readonly functions: FileCards = { file: new Map(), cells: new Map() };
  readonly #open: string[] = [];

  enter(name: string | undefined): void {
    this.#open.push((name ?? "").toLowerCase());
  }

  leave(): void {
    this.#open.pop();
  }

  /**
   * Of two of a name in a scope, the first model and the last function are
   * kept, the one ngspice reads.
   */
  add(kind: "models" | "functions", name: string, lines: readonly string[]) {
    const cards = this[kind];
    const cell = this.#open.at(-1);
    let scope = cards.file;
    if (cell !== undefined) {
      scope = cards.cells.get(cell) ?? new Map<string, string>();
      cards.cells.set(cell, scope);
    }
    const key = name.toLowerCase();
    if (kind === "models" && scope.has(key)) return;
    scope.delete(key);
    scope.set(key, lines.join("\n"));
  }
}

/**
 * The `.model` and `.func` cards of SPICE text by scope: `+` lines continue a card; a
 * card in a `.lib` section, a `.control` block or a Spectre section is a
 * library corner's or a run's, not the circuit's.
 */
function spiceCards(text: string): CardCollector {
  const collector = new CardCollector();
  let skipped = false;
  let card: {
    kind: "models" | "functions";
    name: string;
    lines: string[];
  } | null = null;
  const close = () => {
    if (card) collector.add(card.kind, card.name, card.lines);
    card = null;
  };
  for (const line of text.split(/\r?\n/u)) {
    if (/^\s*\+/u.test(line)) {
      card?.lines.push(line);
      continue;
    }
    if (/^\s*(?:\*|$)/u.test(line)) continue;
    close();
    const words = line.trim().split(/\s+/u);
    const head = words[0]!.toLowerCase();
    if (head === "simulator") skipped = !/lang\s*=\s*spice/iu.test(line);
    else if (head === ".subckt") collector.enter(words[1]);
    else if (head === ".ends") collector.leave();
    else if ((head === ".lib" && words.length === 2) || head === ".control")
      skipped = true;
    else if (head === ".endl" || head === ".endc") skipped = false;
    else if (head === ".model" && words[1] && !skipped)
      card = { kind: "models", name: words[1], lines: [line] };
    else if (head === ".func" && words[1] && !skipped)
      card = {
        kind: "functions",
        name: words[1].replace(/\(.*$/u, ""),
        lines: [line],
      };
  }
  close();
  return collector;
}

/**
 * The `model` statements of Spectre text by scope: a line ending in `\\`
 * goes on; statements in a library section or a SPICE section are not the
 * circuit's.
 */
function spectreCards(text: string): CardCollector {
  const collector = new CardCollector();
  let skipped = false;
  let card: { name: string; lines: string[] } | null = null;
  let continued = false;
  for (const line of text.split(/\r?\n/u)) {
    if (continued) {
      card?.lines.push(line);
      continued = /\\\s*$/u.test(line);
      if (!continued && card) {
        collector.add("models", card.name, card.lines);
        card = null;
      }
      continue;
    }
    if (/^\s*(?:\/\/|\*|$)/u.test(line)) continue;
    const words = line.trim().split(/\s+/u);
    const head = words[0]!.toLowerCase();
    if (head === "simulator") skipped = !/lang\s*=\s*spectre/iu.test(line);
    else if (head === "subckt") collector.enter(words[1]);
    else if (head === "inline" && words[1] === "subckt")
      collector.enter(words[2]);
    else if (head === "ends") collector.leave();
    else if (head === "section") skipped = true;
    else if (head === "endsection") skipped = false;
    else if (head === "model" && words[1] && !skipped) {
      card = { name: words[1], lines: [line] };
      continued = /\\\s*$/u.test(line);
      if (!continued) {
        collector.add("models", card.name, card.lines);
        card = null;
      }
    }
  }
  return collector;
}

/**
 * A SPICE card as Spectre reads it: converted, or in a SPICE section (the
 * converter's own form for a card it keeps as SPICE).
 */
function spectreFromSpice(card: string): string {
  const converted = convertNetlist({
    text: `${card}\n`,
    source: "spice",
    target: "spectre",
    fragment: true,
  });
  return converted.status === "converted"
    ? converted.text
        .replace(/^\s*simulator\s+lang\s*=\s*spectre\s*\n/iu, "")
        .trim()
    : `simulator lang=spice\n${card}\nsimulator lang=spectre`;
}

type SourceFile = NonNullable<CircuitProject["source"]>["files"][number];

/**
 * A file's cards as the format's netlist takes them, and how each prints; of
 * its SPICE text, those within a span of it alone.
 */
function fileCards(
  file: SourceFile,
  format: NetlistFormat,
  span?: SourceSpan,
): { cards: CardCollector; print: (card: string) => string } {
  const original = file.originalContent?.text;
  // A Spectre file is kept as written beside its SPICE reading.
  if (format === "spectre" && original !== undefined)
    return { cards: spectreCards(original), print: (card) => card };
  return {
    cards: spiceCards(
      (file.content?.text ?? "").slice(span?.start.offset, span?.end.offset),
    ),
    print: format === "spectre" ? spectreFromSpice : (card) => card,
  };
}

/** The models a Cell's own instances call that no card it carries defines. */
function modelsCalled(cell: DesignNetlistCell): Set<string> {
  const called = new Set(
    cell.instances.flatMap((instance) =>
      instance.invocationKind === "primitive" && instance.target
        ? [instance.target.toLowerCase()]
        : [],
    ),
  );
  for (const { name } of [...(cell.models ?? []), ...(cell.sourceModels ?? [])])
    called.delete(name.toLowerCase());
  return called;
}

/**
 * Gives each Cell the cards the imported subcircuit it comes from holds
 * itself, for the models its instances call: only that Cell reads them, so
 * they print inside it, whatever the file or another Cell declares under the
 * name.
 */
function addCellModelCards(
  project: Pick<CircuitProject, "source" | "documents">,
  ir: DesignNetlistIR,
  format: NetlistFormat,
  elsewhere: DefinedElsewhere,
): void {
  const files = new Map(
    (project.source?.files ?? []).map((file) => [file.id, file]),
  );
  const documents = new Map(
    project.documents.map((document) => [document.id, document]),
  );
  // A Spectre file is read whole, once for all its Cells.
  const natives = new Map<string, ReturnType<typeof fileCards>>();
  for (const cell of ir.cells) {
    const source = documents.get(cell.id)?.sourceBinding;
    const file = source && files.get(source.sourceRef.fileId);
    if (!source || !file) continue;
    const called = modelsCalled(cell);
    for (const name of called) if (elsewhere.model?.(name)) called.delete(name);
    if (!called.size) continue;
    const native = format === "spectre" && file.originalContent !== undefined;
    const read =
      (native ? natives.get(file.id) : undefined) ??
      fileCards(file, format, source.sourceRef);
    if (native) natives.set(file.id, read);
    const own = [
      ...(read.cards.models.cells.get(source.cellName.toLowerCase()) ?? []),
    ].flatMap(([name, card]) =>
      called.has(name) ? [{ name, card: read.print(card) }] : [],
    );
    if (own.length) cell.sourceModels = own;
  }
}

/**
 * The model cards the files a Project was imported from define at their top
 * level for the models its printed devices call, as each file wrote them (a
 * SPICE card in Spectre as Spectre reads it): the netlist import keeps the
 * files, not their cards, so without them a netlist written again would call
 * models it no longer defines. A card the calling Cell carries (a stand-in,
 * the ideal switch, `addCellModelCards`) or a Project model source declares is
 * printed there instead.
 */
function sourceModelCards(
  project: Pick<CircuitProject, "source">,
  ir: DesignNetlistIR,
  sources: readonly ProjectModelSource[],
  format: NetlistFormat,
  elsewhere: DefinedElsewhere,
): { name: string; card: string }[] {
  const called = new Set(ir.cells.flatMap((cell) => [...modelsCalled(cell)]));
  for (const name of [
    ...ir.cells.flatMap((cell) =>
      (cell.models ?? []).flatMap((model) =>
        model.scope === "global" ? [model.name] : [],
      ),
    ),
    ...sources.flatMap((source) => {
      const inspected = inspectProjectModelSource(source);
      return [...inspected.entries, ...inspected.globalModels].map(
        (declared) => declared.name,
      );
    }),
  ])
    called.delete(name.toLowerCase());
  for (const name of called) if (elsewhere.model?.(name)) called.delete(name);
  const printed: { name: string; card: string }[] = [];
  for (const file of project.source?.files ?? []) {
    const { cards, print } = fileCards(file, format);
    for (const [name, card] of cards.models.file)
      if (called.delete(name)) printed.push({ name, card: print(card) });
  }
  return printed;
}

/** The functions a text calls, folded: each name ahead of a parenthesis. */
const callsIn = (text: string): string[] =>
  [...text.matchAll(/([a-z_][\w.]*)\s*\(/giu)].map((match) =>
    match[1]!.toLowerCase(),
  );

/** What a Cell prints that can call a function. */
const cellExpressions = (cell: DesignNetlistCell): string[] => [
  ...(cell.formalParameters ?? []).flatMap((item) => item.defaultValue ?? []),
  ...[...cell.instances, ...(cell.models ?? [])].flatMap((item) =>
    item.parameters.map(({ rawValue }) => rawValue),
  ),
  ...(cell.sourceModels ?? []).map(({ card }) => card),
  ...(cell.couplings ?? []).map(({ k }) => k),
];

/**
 * The `.func` definitions of the imported files: their top level's, and each
 * Cell's own by Document. One a Project model source defines is that source's.
 */
function declaredFunctions(
  project: Pick<CircuitProject, "source" | "documents">,
  sources: readonly ProjectModelSource[],
): { file: Cards; own: Map<string, Cards> } {
  const texts = new Map(
    (project.source?.files ?? []).flatMap((file) =>
      /\.func\b/iu.test(file.content?.text ?? "")
        ? [[file.id, file.content!.text] as const]
        : [],
    ),
  );
  const file: Cards = new Map(
    [...texts.values()].flatMap((text) => [...spiceCards(text).functions.file]),
  );
  // Only a netlist that holds functions reads the sources' for theirs.
  for (const { text } of file.size ? sources.flatMap((s) => s.files) : [])
    for (const name of spiceCards(text).functions.file.keys())
      file.delete(name);
  const own = new Map<string, Cards>();
  for (const { id, sourceBinding: source } of project.documents) {
    const { start, end } = source?.sourceRef ?? {};
    const cards = spiceCards(
      (texts.get(source?.sourceRef.fileId ?? "") ?? "").slice(
        start?.offset,
        end?.offset,
      ),
    ).functions.cells.get(source?.cellName.toLowerCase() ?? "");
    if (cards) own.set(id, cards);
  }
  return { file, own };
}

/**
 * Gives each Cell the `.func` definitions its imported subcircuit holds for
 * the calls it prints, and answers the files' top-level ones the netlist
 * calls, each with those it calls in turn. A Cell calls its own ahead of a
 * file's of the name.
 */
function addSourceFunctions(
  project: Pick<CircuitProject, "source" | "documents">,
  ir: DesignNetlistIR,
  sources: readonly ProjectModelSource[],
  modelCards: readonly { card: string }[],
  elsewhere: DefinedElsewhere,
): string[] {
  const { file, own } = declaredFunctions(project, sources);
  for (const cards of [file, ...own.values()])
    for (const name of cards.keys())
      if (elsewhere.function?.(name)) cards.delete(name);
  /** Marks what a text calls, looking through the scopes nearest first. */
  const mark = (
    text: string,
    scopes: { cards: Cards; called: Set<string> }[],
  ) => {
    for (const name of callsIn(text)) {
      const at = scopes.findIndex(({ cards }) => cards.has(name));
      const scope = scopes[at];
      if (!scope || scope.called.has(name)) continue;
      scope.called.add(name);
      mark(scope.cards.get(name)!, scopes.slice(at));
    }
  };
  const taken = ({ cards, called }: { cards: Cards; called: Set<string> }) =>
    [...cards].flatMap(([name, card]) => (called.has(name) ? [card] : []));
  const files = { cards: file, called: new Set<string>() };
  for (const cell of ir.cells) {
    const cells = {
      cards: own.get(cell.id) ?? new Map<string, string>(),
      called: new Set<string>(),
    };
    for (const text of cellExpressions(cell)) mark(text, [cells, files]);
    if (cells.called.size) cell.sourceFunctions = taken(cells);
  }
  for (const { card } of modelCards) mark(card, [files]);
  return taken(files);
}

/**
 * The first imported function a model card of the netlist calls. A SPICE
 * card is kept as written in Spectre, which has no `.func`; a Cell's own
 * expressions are refused where they are translated.
 */
export function functionInModelCard(
  project: Pick<CircuitProject, "source" | "documents">,
  ir: DesignNetlistIR,
  sources: readonly ProjectModelSource[],
  modelCards: readonly { name: string; card: string }[],
): { cellId: string; model: string; name: string } | undefined {
  const { file, own } = declaredFunctions(project, sources);
  const scopes = [
    ...ir.cells.map((cell) => ({
      id: cell.id,
      cards: cell.sourceModels ?? [],
    })),
    { id: ir.topCellId, cards: modelCards },
  ];
  for (const { id, cards } of scopes)
    for (const { name: model, card } of cards)
      for (const name of callsIn(card))
        if (file.has(name) || (cards !== modelCards && own.get(id)?.has(name)))
          return { cellId: id, model, name };
  return undefined;
}

export interface ImportedDeclarations {
  functions: string[];
  models: { name: string; card: string }[];
}

/**
 * The imported files' model cards and functions a netlist calls, for a
 * netlist handed out and a run's deck alike. A Cell's own go into the IR, to
 * print inside it; the files' top-level ones are answered.
 */
export function addImportedDeclarations(
  project: Pick<CircuitProject, "source" | "documents">,
  ir: DesignNetlistIR,
  sources: readonly ProjectModelSource[],
  format: NetlistFormat,
  elsewhere: DefinedElsewhere = {},
): ImportedDeclarations {
  addCellModelCards(project, ir, format, elsewhere);
  const models = sourceModelCards(project, ir, sources, format, elsewhere);
  return {
    models,
    // Spectre has no form for a `.func`; a value that calls one is refused.
    functions:
      format === "spice"
        ? addSourceFunctions(project, ir, sources, models, elsewhere)
        : [],
  };
}

/** The top-level imported declarations, as they follow the printed Cells. */
export function printImportedDeclarations(
  format: NetlistFormat,
  { functions, models }: ImportedDeclarations,
): string {
  const block = (title: string, lines: readonly string[]) =>
    lines.length
      ? `\n${format === "spice" ? "*" : "//"} ${title} of the imported files\n${lines.join("\n")}\n`
      : "";
  return (
    block("Functions", functions) +
    block(
      "Models",
      models.map(({ card }) => card),
    )
  );
}
