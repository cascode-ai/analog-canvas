// The model cards a Project's imported files hold, printed again where the
// netlist calls them.
import type {
  CircuitProject,
  ProjectModelSource,
  SourceSpan,
} from "@icm/model";
import { convertNetlist } from "@icm/spice";

import type { DesignNetlistCell, DesignNetlistIR } from "./ir.js";
import type { NetlistFormat } from "./net-name-codec.js";
import { inspectProjectModelSource } from "./project-model-source.js";

/** Model statements by name, as the file writes them. */
type Cards = Map<string, string>;

/** A file's model statements: its top level's, and each subcircuit's own. */
interface FileCards {
  file: Cards;
  cells: Map<string, Cards>;
}

/** Collects a file's cards into the scope each stands in. */
class CardCollector {
  readonly cards: FileCards = { file: new Map(), cells: new Map() };
  readonly #open: string[] = [];

  enter(name: string | undefined): void {
    this.#open.push((name ?? "").toLowerCase());
  }

  leave(): void {
    this.#open.pop();
  }

  /** The first card of a name in a scope is the one kept. */
  add(name: string, lines: readonly string[]): void {
    const cell = this.#open.at(-1);
    let scope = this.cards.file;
    if (cell !== undefined) {
      scope = this.cards.cells.get(cell) ?? new Map<string, string>();
      this.cards.cells.set(cell, scope);
    }
    const key = name.toLowerCase();
    if (!scope.has(key)) scope.set(key, lines.join("\n"));
  }
}

/**
 * The `.model` cards of SPICE text by scope: `+` lines continue a card; a
 * card in a `.lib` section, a `.control` block or a Spectre section is a
 * library corner's or a run's, not the circuit's.
 */
function spiceCards(text: string): FileCards {
  const collector = new CardCollector();
  let skipped = false;
  let card: { name: string; lines: string[] } | null = null;
  const close = () => {
    if (card) collector.add(card.name, card.lines);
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
      card = { name: words[1], lines: [line] };
  }
  close();
  return collector.cards;
}

/**
 * The `model` statements of Spectre text by scope: a line ending in `\\`
 * goes on; statements in a library section or a SPICE section are not the
 * circuit's.
 */
function spectreCards(text: string): FileCards {
  const collector = new CardCollector();
  let skipped = false;
  let card: { name: string; lines: string[] } | null = null;
  let continued = false;
  for (const line of text.split(/\r?\n/u)) {
    if (continued) {
      card?.lines.push(line);
      continued = /\\\s*$/u.test(line);
      if (!continued && card) {
        collector.add(card.name, card.lines);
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
        collector.add(card.name, card.lines);
        card = null;
      }
    }
  }
  return collector.cards;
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
): { cards: FileCards; print: (card: string) => string } {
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
export function addCellModelCards(
  project: Pick<CircuitProject, "source" | "documents">,
  ir: DesignNetlistIR,
  format: NetlistFormat,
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
    if (!called.size) continue;
    const native = format === "spectre" && file.originalContent !== undefined;
    const read =
      (native ? natives.get(file.id) : undefined) ??
      fileCards(file, format, source.sourceRef);
    if (native) natives.set(file.id, read);
    const own = [
      ...(read.cards.cells.get(source.cellName.toLowerCase()) ?? []),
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
export function sourceModelCards(
  project: Pick<CircuitProject, "source">,
  ir: DesignNetlistIR,
  sources: readonly ProjectModelSource[],
  format: NetlistFormat,
): string[] {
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
  const printed: string[] = [];
  for (const file of project.source?.files ?? []) {
    const { cards, print } = fileCards(file, format);
    for (const [name, card] of cards.file)
      if (called.delete(name)) printed.push(print(card));
  }
  return printed;
}
