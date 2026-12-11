import { hierarchicalSymbolId } from "./ids.js";
import type { CircuitProject, Instance, SchematicDocument } from "./schema.js";
import {
  isSupplyPortSymbol,
  namesGroundSupply,
  namesNegativeSupply,
} from "./supply-port-symbol.js";

/**
 * The variant of a Cell's automatic block that draws none of the Pins its
 * Cell draws as supplies (#2855): each takes its Net as a gate's hidden VDD
 * does. Its default variant draws them.
 */
export const SUPPLY_PINS_HIDDEN_VARIANT_ID = "supply-pins-hidden";

export interface CellSupplyPin {
  readonly terminalId: string;
  /** The Cell Pin's name, the pin its callers' Net membership names. */
  readonly pinName: string;
  readonly supply: "VDD" | "VSS";
  /**
   * Unbound, it first takes the caller's Net of its own name, as the Cell
   * draws a supply by name (#2855); else the rail's Auto.
   */
  readonly byName?: true;
}

/**
 * The Cell Pins a Cell draws with a supply marker: VDD Power, Named Ground
 * (a negative rail, VSS) or a Power Rail, whose claim says its domain. A
 * Port, however it is spelled, is a signal.
 */
export function cellDrawnSupplyPins(
  document: Pick<
    SchematicDocument,
    "netlist" | "instances" | "annotations" | "connectivityEvidence"
  >,
): CellSupplyPin[] {
  return (document.netlist?.terminals ?? []).flatMap((terminal) => {
    const marker = document.instances.find(
      (instance) =>
        terminal.interfaceInstanceIds.includes(instance.id) &&
        isSupplyPortSymbol(instance.symbolId),
    );
    const rail =
      !marker &&
      terminal.interfaceAnnotationId !== undefined &&
      document.annotations.some(
        (annotation) =>
          annotation.id === terminal.interfaceAnnotationId &&
          annotation.kind === "power-label",
      );
    if (!marker && !rail) return [];
    const ground = marker
      ? marker.symbolId === "named-ground"
      : document.connectivityEvidence.some(
          (evidence) =>
            evidence.kind === "name-claim" &&
            evidence.owner.kind === "power-marker" &&
            evidence.owner.objectId === terminal.interfaceAnnotationId &&
            evidence.powerDomain === "ground",
        );
    return [
      {
        terminalId: terminal.id,
        pinName: terminal.name,
        supply:
          ground ||
          namesNegativeSupply(terminal.name) ||
          namesGroundSupply(terminal.name)
            ? "VSS"
            : "VDD",
      },
    ];
  });
}

/**
 * The Cell Pins a caller's block takes as supplies with no pin drawn, each
 * bound as a block's hidden VDD: those its Cell's own artwork maps to a
 * supply (#2842), or, while the automatic block hides its supply pins, those
 * its Cell draws as supplies (#2855). None for any other part.
 */
export function cellCallerSupplyPins(
  project: Pick<CircuitProject, "documents">,
  instance: Pick<Instance, "symbolId" | "symbolVariantId" | "netlist">,
): CellSupplyPin[] {
  const binding = instance.netlist?.binding;
  if (binding?.kind !== "subcircuit") return [];
  const child = project.documents.find(
    (document) => document.id === binding.childDocumentId,
  );
  const cellName = child?.netlist?.name;
  if (!cellName || instance.symbolId !== hierarchicalSymbolId(cellName))
    return [];
  const artwork = child.presentation.cellSymbol?.artwork;
  if (artwork)
    return artwork.terminals.flatMap((mapping) => {
      if (!("supply" in mapping)) return [];
      const pinName = child.netlist!.terminals.find(
        (terminal) => terminal.id === mapping.terminalId,
      )?.name;
      return pinName
        ? [{ terminalId: mapping.terminalId, pinName, supply: mapping.supply }]
        : [];
    });
  return instance.symbolVariantId === SUPPLY_PINS_HIDDEN_VARIANT_ID
    ? cellDrawnSupplyPins(child).map((pin) => ({ ...pin, byName: true }))
    : [];
}
