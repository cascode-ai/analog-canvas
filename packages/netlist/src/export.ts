import { directObjectLocator } from "@icm/derived";
import { reviewedExternalBindingById } from "@icm/devices";
import type { CircuitProject } from "@icm/model";
import {
  analyzeDesignNetlist,
  type DesignNetlistAnalysisOptions,
} from "./extract.js";
import type { DesignNetlistIR, NetlistDiagnostic } from "./ir.js";
import { type BodyPortOrder, withBodyPortOrder } from "./body-port-order.js";
import {
  printDesignNetlistWithLocations,
  shiftDesignNetlistLocations,
  printDesignNetlist,
  type NetlistFileDescriptor,
} from "./printers.js";
import { designNodeLocations } from "./node-location.js";
import type { NetlistPortCase } from "./net-name-codec.js";
import {
  addCellModelCards,
  addSourceFunctions,
  functionInModelCard,
  sourceModelCards,
} from "./source-model-cards.js";

import type { DesignNetlistLocations } from "./printed-netlist.js";
import {
  collectProjectModelSources,
  appendProjectModelSources,
  projectModelReachability,
} from "./project-model-source.js";

export type DesignNetlistExportResult = {
  diagnostics: NetlistDiagnostic[];
} & (
  | { status: "blocked" }
  | {
      status: "ready";
      file: NetlistFileDescriptor;
      locations: DesignNetlistLocations;
      cellCount: number;
      externalMasterCount: number;
      /** The IR the file was printed from, when `includeIr` asks for it. */
      ir?: DesignNetlistIR;
    }
);

/**
 * Nodes that a single pin touches. The printed card names such a node once
 * and nothing else in the file ever reaches it, so what a simulator meets is
 * a floating node rather than a circuit: the drawing is unfinished, which is
 * a different thing from a missing model or value, which blocks export with a
 * located diagnostic.
 * The legitimate single-pin nodes are excluded by construction — a Cell port
 * carries its node outward to whoever instantiates the Cell, a global net is
 * shared with the rest of the design, an explicit NoConnect is the author
 * saying that this pin ends here on purpose, a node somebody named (or
 * that a SPICE import named) is a declared signal rather than leftover
 * geometry, and a terminal its device floats by design (the tap of a SKY130
 * spiral drawn as a 2-pin inductor, set in Properties, never a pin to wire
 * or mark) ends on its own node on purpose too. What remains is an unnamed
 * node one pin reaches: a wire that was drawn and never finished.
 *
 * This is deliberately the export's own gate rather than an extraction error:
 * the analyzer also serves formal-interface derivation and simulation-source
 * compilation, where a deliberately partial fragment is legitimate input.
 */
function deadEndNodeDiagnostics(
  project: CircuitProject,
  ir: DesignNetlistIR,
  analysed: readonly NetlistDiagnostic[],
): NetlistDiagnostic[] {
  // "Nobody named it" is already answered once, by the warning the analysis
  // raises when it has to invent a node name. Reuse that answer instead of
  // re-deriving name authority here.
  const unnamed = new Set(
    analysed.flatMap((item) =>
      item.code === "GENERATED_NET_NAME" ? item.objectIds.slice(0, 1) : [],
    ),
  );
  const diagnostics: NetlistDiagnostic[] = [];
  for (const cell of ir.cells) {
    const document = project.documents.find((item) => item.id === cell.id);
    if (!document) continue;
    const contacts = new Map<string, string[]>();
    const floating = new Set<string>();
    for (const instance of cell.instances) {
      const binding = reviewedExternalBindingById(
        instance.reviewedExternalBindingId,
      );
      for (const node of instance.nodes) {
        const pins = contacts.get(node.netName);
        const pin = `${instance.reference}.${node.pinName}`;
        if (pins) pins.push(pin);
        else contacts.set(node.netName, [pin]);
        if (
          binding?.terminals.some(
            (terminal) =>
              terminal.targetName === node.pinName &&
              terminal.interaction === "property" &&
              terminal.role === "floating",
          )
        )
          floating.add(pin);
      }
    }
    const ports = new Set(cell.ports.map((port) => port.netName));
    const declared = new Set(document.noConnects.map((item) => item.id));
    for (const net of cell.nets) {
      if (net.scope === "global" || ports.has(net.name)) continue;
      if (declared.has(net.id) || !unnamed.has(net.id)) continue;
      const pins = contacts.get(net.name);
      if (!pins || pins.length !== 1 || floating.has(pins[0]!)) continue;
      diagnostics.push({
        code: NETLIST_DEAD_END_NET,
        severity: "error",
        documentId: document.id,
        objectIds: [net.id],
        primary: directObjectLocator(document.id, "net", net.id),
        message: `Net ${net.name} is a dead end: only ${pins[0]} reaches it. Connect it, or mark that pin NoConnect`,
      });
    }
  }
  return diagnostics;
}

/** Change printed formal nodes while preserving the bound terminal identities. */
function applyPortCase(ir: DesignNetlistIR, portCase: NetlistPortCase): void {
  const spell = (name: string) => {
    // `_bar` is a semantic display marker, not part of the cased signal name.
    const overbar = name.length > 4 && name.endsWith("_bar");
    const body = overbar ? name.slice(0, -4) : name;
    return (
      (portCase === "upper" ? body.toUpperCase() : body.toLowerCase()) +
      (overbar ? "_bar" : "")
    );
  };
  for (const cell of ir.cells) {
    const netRenames = new Map<string, string>();
    for (const port of cell.ports) {
      const nextName = spell(port.name);
      netRenames.set(port.netName, nextName);
      port.name = nextName;
      port.netName = nextName;
    }
    for (const net of cell.nets) {
      const nextName = netRenames.get(net.name);
      if (nextName) net.name = nextName;
    }
    for (const instance of cell.instances) {
      for (const node of instance.nodes) {
        const nextNetName = netRenames.get(node.netName);
        if (nextNetName) node.netName = nextNetName;
      }
    }
  }
}

/**
 * Whether this Cell extracts far enough to write a netlist file.
 *
 * Missing model targets and required device parameters are blocking errors.
 * A structural netlist never substitutes an undefined token for an electrical
 * fact. One definition serves the editor, the Gallery badge and any report, so
 * a circuit is never called extractable in one place and not in another.
 */
/**
 * What answer `designExtractsNetlist` is currently giving.
 *
 * A stored mark is only as good as the rule that produced it, and the rule
 * moves: a body that now follows the drawn supply, a dead-end node that now
 * refuses, a Block supply that is now declared. Bump this whenever a change
 * can turn a stored answer stale, and everything that keeps marks can find
 * the ones it has to ask again.
 *
 * 3 answers with logic Blocks carrying a subcircuit interface, persisted
 * bindings read for every circuit, a Cell stating its ground as its own VSS
 * pin, and a stranded MOS body read as residue.
 * 4 also resolves unconnected schematic MOS bodies without supply symbols.
 * 5 refuses missing model targets and required parameters instead of emitting
 * placeholder identifiers.
 * 6 writes Greek letters in Net, Pin, device and Cell names as their standard
 * names, so a circuit named with them now extracts.
 * 7 writes drawn switches as SPICE `S` cards on the phase their label names,
 * so a switched-capacitor circuit whose switches carry phases now extracts.
 * 8 writes drawn T-coils and transformers as calls on built-in coupled-winding
 * subcircuits, so a circuit drawn with them now extracts.
 * 9 recognizes an explicit Zener BV as a local diode model and a new ideal
 * comparator target as a signal-only ngspice subcircuit.
 * 10 refuses built-in subcircuit targets without an emitted or external
 * definition, including the reviewed logic-symbol set.
 * 11 writes ideal bodies for the logic gates and flip-flops, the adder,
 * multiplier and converters, and ties the unused supplies of an ideal block
 * that never reads them to node 0, so circuits drawn with them now extract.
 * Version 10 had marked those circuits "no netlist" while they still failed.
 * 12 writes a bus bit's brackets as `_` in SPICE (`D<3>` is `D_3_`) and reads
 * full-width characters as their ASCII forms, so a circuit naming Nets or
 * Pins with them now extracts; and a Block whose body reads its supplies, in a
 * Cell that draws none, takes the default an unconnected MOS body takes, so a
 * logic figure drawn without supplies now extracts.
 * 13 reads a Var Cap bound to the SKY130 varactor as the ideal Var Cap it now
 * opens as (#1298): a circuit that part alone blocked extracts when it kept a
 * value.
 * 14 refuses invalid portable component interfaces and calls that contradict
 * a generated built-in model's fixed port order or pin mapping (#1393).
 * 15 refuses unimplemented external placeholders and unverified legacy
 * declarations whose original model bodies are absent from the Project.
 * 16 exports a pulse, sine or AC source without a DC value (#2100): circuits
 * that alone blocked, about 40 of them, extract.
 * 17 no longer calls the tap of a SKY130 spiral drawn as a 2-pin inductor a
 * dead end: its device floats it by design, so a circuit it alone blocked
 * extracts.
 * 18 requires at least one extracted device in the top Cell so empty or
 * box-only drawings without devices do not receive the netlist mark (#2644).
 * 19 also requires every reachable local subcircuit Cell referenced from the
 * top Cell to contain at least one extracted device so placeholder black-box
 * subcircuits with empty `.subckt ... .ends` bodies do not receive the mark.
 * 20 joins a local supply Pin to a remote same-name local label, allowing
 * drawings previously blocked by a net name collision to export.
 * 21 lets a resistor, capacitor, inductor or winding meet an external
 * definition's ports by their usual names (A/B, CT) and a substrate port
 * (#2847, #2855), so a circuit such a binding alone blocked extracts.
 * 22 resolves hidden op-amp supplies to drawn, conventional or default VDD/VSS
 * pins instead of 0, blocking when competing supplies require a selection, and
 * recognizes minus-prefixed negative rails and ground-named return rails (#2805).
 * 23 returns an unbound MOS body left alone on a Net to its Cell default
 * (#3023), so a drawing whose copied bodies a cut stranded extracts.
 */
export const NETLIST_MARK_RULE_VERSION = 23;

export function designExtractsNetlist(
  project: CircuitProject,
  options: DesignNetlistAnalysisOptions = {},
): boolean {
  const result = createDesignNetlistExport(project, {
    format: "spice",
    ...options,
    callsWithoutBodies: false,
    includeIr: true,
  });
  if (
    result.status !== "ready" ||
    unfinishedDrawingDiagnostics(result.diagnostics).length > 0 ||
    !result.ir
  ) {
    return false;
  }
  const cellsById = new Map(result.ir.cells.map((cell) => [cell.id, cell]));
  const cellsByFoldedName = new Map(
    result.ir.cells.map((cell) => [cell.name.toLowerCase(), cell]),
  );
  const topCell = cellsById.get(result.ir.topCellId);
  if (!topCell) return false;
  const visited = new Set<string>();
  const queue = [topCell];
  while (queue.length > 0) {
    const cell = queue.pop()!;
    if (visited.has(cell.id)) continue;
    visited.add(cell.id);
    if (cell.origin !== "generated-model" && cell.instances.length === 0) {
      return false;
    }
    for (const instance of cell.instances) {
      if (instance.invocationKind !== "subcircuit" || !instance.target) {
        continue;
      }
      const child = cellsByFoldedName.get(instance.target.toLowerCase());
      if (child && !visited.has(child.id)) queue.push(child);
    }
  }
  return true;
}

/**
 * Export the circuit exactly as its persisted netlist bindings describe it.
 * Missing device values or models block output; this path never substitutes a
 * different process, model target or device invocation kind.
 */
export function createDesignNetlistExport(
  project: CircuitProject,
  options: DesignNetlistAnalysisOptions & {
    portCase?: NetlistPortCase;
    /** Only interactive source editors need field-level locations. */
    includeLocations?: boolean;
    /** Capture read-only schematic Net provenance along with field locations. */
    includeNodeLocations?: boolean;
    /**
     * Print the bodies the netlist writes itself with their ports in another
     * order (`withBodyPortOrder`). Only the RNL export modes ask for it.
     */
    bodyPortOrder?: BodyPortOrder;
    /** Return the IR the file was printed from, with its printed names. */
    includeIr?: boolean;
    /**
     * Structural export accepts declared external interfaces. Interchange can
     * also preserve inferred calls (true); the Gallery mark requires bodies (false).
     */
    callsWithoutBodies?: boolean;
    /**
     * A Process's own model library, as `include "<path>" section=<section>`
     * after `simulator lang=spectre` (GPDK045). Spectre only; SPICE ignores it.
     */
    modelInclude?: { path: string; section?: string } | undefined;
  } = {},
): DesignNetlistExportResult {
  const format = options.format ?? "spice";
  // A design netlist is the block somebody else reads, so every Cell in it
  // states its own ground reference rather than reaching for SPICE's global
  // node. A deck this editor runs uses the same subcircuits; only its flat
  // root keeps node 0 (`SIMULATION_DECK_GROUND`).
  const analysisOptions = { groundPin: "pin" as const, ...options, format };
  const analysis = analyzeDesignNetlist(project, analysisOptions);
  const blocked = {
    status: "blocked",
    diagnostics: analysis.diagnostics,
  } as const;
  if (analysis.diagnostics.some((item) => item.severity === "error"))
    return blocked;

  const ir = analysis.ir;
  if (!ir) return blocked;
  const models = collectProjectModelSources(
    project,
    (ir.externalMasters ?? []).map((m) => m.id),
    {
      format,
      ...(project.externalSubcircuitDefinitions.length &&
      ir.externalMasters?.length
        ? {
            definitionUses: projectModelReachability(project, [ir.topCellId])
              .definitionUses,
          }
        : {}),
      ...(options.callsWithoutBodies === true
        ? {}
        : {
            structuralCalls:
              options.callsWithoutBodies === false ? "complete" : "declared",
          }),
      reservedNames: ir.cells.map((c) => c.name),
    },
  );
  const modelDiagnostics: NetlistDiagnostic[] = models.diagnostics.map((d) => ({
    code: d.code,
    severity: d.severity,
    message: d.path
      ? `${d.path}${d.sourceRef ? ":" + d.sourceRef.start.line : ""}: ${d.message}`
      : d.message,
    documentId: d.primary?.documentId ?? ir.topCellId,
    objectIds: d.primary ? [d.primary.objectId] : [],
    primary:
      d.primary ?? directObjectLocator(ir.topCellId, "document", ir.topCellId),
  }));
  if (modelDiagnostics.some((d) => d.severity === "error"))
    return {
      status: "blocked",
      diagnostics: [...analysis.diagnostics, ...modelDiagnostics],
    };
  // Reported, not refused. This printer's job is to say what the drawing
  // says; whether the drawing is finished enough to hand out is the caller's
  // question, and `unfinishedDrawingDiagnostics` is how a caller asks it.
  const deadEnds = deadEndNodeDiagnostics(project, ir, analysis.diagnostics);
  if (options.portCase) applyPortCase(ir, options.portCase);
  addCellModelCards(project, ir, format);
  const cards = sourceModelCards(project, ir, models.sources, format);
  const unwritable =
    format === "spectre"
      ? functionInModelCard(project, ir, models.sources, cards)
      : undefined;
  if (unwritable)
    return {
      status: "blocked",
      diagnostics: [
        ...analysis.diagnostics,
        ...modelDiagnostics,
        {
          code: "UNTRANSLATABLE_MODEL_FUNCTION",
          severity: "error",
          message: `The card of model ${unwritable.model} calls the function ${unwritable.name}, which has no reviewed Spectre form. Write its value in the card, or export SPICE`,
          documentId: unwritable.cellId,
          objectIds: [],
          primary: directObjectLocator(
            unwritable.cellId,
            "document",
            unwritable.cellId,
          ),
        },
      ],
    };
  const functions =
    format === "spice"
      ? addSourceFunctions(project, ir, models.sources, cards)
      : [];
  const printedIr = options.bodyPortOrder
    ? withBodyPortOrder(ir, options.bodyPortOrder)
    : ir;
  const atTop = options.rootAsTopLevel ?? false;
  const printed =
    options.includeLocations || options.includeNodeLocations
      ? printDesignNetlistWithLocations(
          format,
          printedIr,
          atTop,
          options.includeNodeLocations
            ? designNodeLocations(project)
            : undefined,
        )
      : null;
  const file = printed?.file ?? printDesignNetlist(format, printedIr, atTop);
  const originalLength = file.text.length;
  // Presentation export omits the strict printer's title. Keep that printer
  // unchanged for simulation/source offsets; a blank SPICE title below keeps
  // the first directive intact when this structural file is used as an entry.
  file.text = file.text.slice(file.text.indexOf("\n") + 1).trimStart();
  if (format === "spice") file.text = `\n${file.text}`;
  else if (options.modelInclude) {
    // Its first line is `simulator lang=spectre`, which carries no field.
    const { path, section } = options.modelInclude;
    const after = file.text.indexOf("\n") + 1;
    file.text = `${file.text.slice(0, after)}include ${JSON.stringify(path)}${
      section ? ` section=${section}` : ""
    }\n${file.text.slice(after)}`;
  }
  const shift = file.text.length - originalLength;
  const composed = appendProjectModelSources(file.text, models.sources, format);
  const imported = (title: string, lines: readonly string[]) =>
    lines.length
      ? `\n${format === "spice" ? "*" : "//"} ${title} of the imported files\n${lines.join("\n")}\n`
      : "";
  file.text = `${composed.text}${imported("Functions", functions)}${imported(
    "Models",
    cards.map(({ card }) => card),
  )}`;
  const locations = printed
    ? shiftDesignNetlistLocations(printed.locations, shift)
    : { instances: [], fields: [] };
  if (composed.segments.length) locations.modelSources = composed.segments;
  return {
    status: "ready",
    diagnostics: [...analysis.diagnostics, ...deadEnds, ...modelDiagnostics],
    file,
    locations,
    cellCount: ir.cells.length,
    externalMasterCount: ir.externalMasters?.length ?? 0,
    ...(options.includeIr ? { ir: printedIr } : {}),
  };
}

/**
 * The code for a node only one pin reaches. Missing models and required values
 * already block export. This separate finding says the drawing itself is
 * unfinished because a wire reaches no peer.
 */
const NETLIST_DEAD_END_NET = "DEAD_END_NET";

/**
 * The findings that say "this drawing is not finished" after strict extraction
 * has otherwise succeeded. Surfaces that hand a netlist to somebody — the
 * editor's export and the Gallery's mark — refuse on these; a preview of what
 * the drawing currently says need not.
 */
export function unfinishedDrawingDiagnostics(
  diagnostics: readonly NetlistDiagnostic[],
): NetlistDiagnostic[] {
  return diagnostics.filter((item) => item.code === NETLIST_DEAD_END_NET);
}
