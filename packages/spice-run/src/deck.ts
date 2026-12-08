import type { SimulationRequest, ModelLibrarySelection } from "./contract.js";
/**
 * The ceiling a request gets when it names none. Loading the Sky130 `tt`
 * corner alone costs about 16 s of CPU on a fast core (measured 2026-09-04
 * with ngspice 46 on a resistor divider), so a circuit that needs models
 * cannot fit a 30 s ceiling on a shared container core.
 */
export const DEFAULT_SIMULATION_TIMEOUT_MS = 60_000;
/**
 * The ceiling a request cannot exceed. A container bills for the time it is
 * awake, not the time it computes, so an unbounded analysis is an unbounded
 * bill as well as a user waiting on nothing.
 */
export const MAX_SIMULATION_TIMEOUT_MS = 120_000;

export function resolveTimeoutMs(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return DEFAULT_SIMULATION_TIMEOUT_MS;
  }
  return Math.min(
    Math.max(Math.trunc(requested), 1),
    MAX_SIMULATION_TIMEOUT_MS,
  );
}

/**
 * Whether a deck needs the environment's device-model library at all.
 *
 * Loading the Sky130 corner is the single most expensive thing a run does:
 * about 16 s of CPU for the `tt` section alone, before any analysis. A
 * resistor divider or an RC network has no model card to look up, so it
 * pays that cost for nothing. The library is added when the deck contains a
 * semiconductor device card, names a SKY130 model, or calls a qualified
 * Profile device. Join continuation lines so a wrapped subcircuit call has
 * the same model selection as a single-line call.
 */
export function deckNeedsModelLibrary(
  text: string,
  profileDevices: readonly string[] = [],
): boolean {
  const devices = new Set(profileDevices.map((name) => name.toLowerCase()));
  const logicalLines = text.replace(/\r?\n[ \t]*\+[ \t]*/gu, " ");
  for (const raw of logicalLines.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("*") || line.startsWith("+")) {
      continue;
    }
    if (/sky130_/iu.test(line)) return true;
    if (/^[mdqj][a-z0-9_$.:-]*\s/iu.test(line)) return true;
    if (
      /^x\S+\s/iu.test(line) &&
      line
        .toLowerCase()
        .split(/\s+/u)
        .slice(1)
        .some((token) => devices.has(token))
    )
      return true;
  }
  return false;
}

/**
 * Whether a prepared deck promises a numeric rawfile.
 *
 * This is an execution expectation, not an attempt to understand SPICE. The
 * harness makes the same observation before collecting output; the Worker
 * uses this copy to decide what result the submitted deck promised. Keeping
 * the expectation beside the result evaluator prevents each consumer from
 * inventing its own meaning for an absent file.
 */
export function deckRequestsRawfile(deck: string): boolean {
  for (const raw of deck.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("*")) continue;
    if (/^\.save\b/iu.test(line)) return true;
    if (/(^|\s|;)write(\s|$)/iu.test(line)) return true;
  }
  return false;
}

/**
 * The deck handed to ngspice: the circuit, then the author's testbench, in
 * that order and with nothing added between them.
 *
 * The model library line is the one thing we contribute, because the author
 * cannot know the container's paths. Everything after it is theirs verbatim.
 */
export function buildSimulationDeck(
  request: Pick<SimulationRequest, "netlist" | "testbench">,
  modelLibrary: ModelLibrarySelection | null,
): string {
  const lines = ["* Analog Canvas simulation deck"];
  if (modelLibrary) {
    lines.push(formatModelLibrarySelection(modelLibrary));
  }
  lines.push(request.netlist.trimEnd(), request.testbench.trimEnd());
  // `.end` closes the deck. An author who wrote their own is not given a
  // second one, since a duplicate ends the deck early and silently.
  if (!/^\s*\.end\s*$/imu.test(request.testbench)) lines.push(".end");
  return lines.join("\n") + "\n";
}

export function formatModelLibrarySelection(
  selection: ModelLibrarySelection,
): string {
  const path = selection.path.trim();
  if (path.length === 0 || /[\r\n"]/u.test(path)) {
    throw new Error(
      "A simulation model-library path must be non-empty and contain no quotes or line breaks.",
    );
  }
  const quotedPath = `"${path}"`;
  if (selection.directive === "include") {
    return `.include ${quotedPath}`;
  }

  const section = selection.section.trim();
  if (!/^[a-z0-9_.+-]+$/iu.test(section)) {
    throw new Error(
      "A simulation model-library section must be one non-empty SPICE token.",
    );
  }
  return `.lib ${quotedPath} ${section}`;
}
