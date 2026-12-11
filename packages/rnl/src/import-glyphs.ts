import { supplyMarkerForSymbol } from "@icm/derived";
import { deriveStableId } from "@icm/model";
import { builtInSymbols, createProjectSymbolResolver } from "@icm/symbols";

import { acOrientation } from "./orientation.js";
import { acPosition } from "./place.js";
import { applyNativeRnlAppearance } from "./native-terminals.js";
import {
  hasCanvasTypesetting,
  type RnlObjectView,
  rnlIdName,
  isOrient,
  PART_GRID,
} from "./rnl-snapshot.js";
import { acSymbolFor, paintOf } from "./import-symbols.js";
import {
  GROUND_PIN_NAME,
  pinKey,
  removeGroundPin,
  type RnlPowerLabelPort,
} from "./import-pins.js";
import { type LevelScope, type RnlHiddenLabels } from "./import-scope.js";

/** The Analog Canvas symbols that draw a `$GROUND`. */
const GROUND_SYMBOLS: ReadonlySet<string> = new Set(["ground", "named-ground"]);

/** The glyphs a level draws, by usage, and the Cell Pins they place. */
export interface Glyphs {
  /** Each glyph drawn as a Cell Pin or a ground or supply glyph: the pin it is. */
  glyphOf: ReadonlyMap<string, { instanceId: string; pinName: string }>;
  /** Glyphs drawn as no glyph of their net: their net, and the port or net label drawn as its label. */
  openGlyphs: ReadonlyMap<string, { netId: string; label?: RnlObjectView }>;
  /** The Cell Pins a glyph stands for, and those of them it places. */
  movedPins: ReadonlySet<string>;
  placedPins: ReadonlySet<string>;
  /** The marks not read back, by definition. */
  marks: Map<string, number>;
  /** Reads one usage of a virtual element (a port, supply or ground) or counts it unread. */
  read(object: RnlObjectView): void;
}

/**
 * Ground pins Analog Canvas adds, taken out again; returns their nets. A
 * Cell printed as a subcircuit that meets ground takes a pin for it, VSS (or
 * GND, GND__2 …), which its drawing shows as ground, never as a port, and
 * its calls tie to ground. On such a pin the Cell's ground is ground again,
 * as drawn; its callers' ground reaches it as before. A pin a call ties
 * elsewhere stays a port, and so does one drawn as a Named Ground, which
 * shows the pin's own name.
 */
export function reclaimGroundPins(
  { project, document, model, netOf, symbols }: LevelScope,
  tiedToGround: ReadonlySet<string>,
): ReadonlySet<string> {
  const usagesOn = (
    definition: string,
    drawn: (symbol: string | undefined) => boolean = () => true,
  ) =>
    new Set(
      model.objects.flatMap((object) => {
        const attached = object.attach?.["p"];
        const symbol = object.symbol.value
          ? symbols.get(object.symbol.value)?.name
          : undefined;
        const netId =
          object.kind === "usage" &&
          object.definition === definition &&
          drawn(symbol) &&
          typeof attached === "string"
            ? netOf(attached)
            : undefined;
        return netId ? [netId] : [];
      }),
    );
  const groundNets = usagesOn("$GROUND");
  const supplyNets = usagesOn("$SUPPLY");
  const ioPortNets = usagesOn("$IO_PORT");
  const portNets = new Set([
    ...ioPortNets,
    ...usagesOn("$GROUND", (symbol) => symbol === "$NAMED_GROUND_SYMBOL"),
  ]);
  const isPositiveSupply = (item: { netId: string; name: string }) =>
    supplyNets.has(item.netId) || item.name.toUpperCase() === "VDD";
  const canvasWritten = hasCanvasTypesetting(model);
  const groundPins = new Set<string>();
  for (const terminal of [...(document.netlist?.terminals ?? [])])
    if (
      groundNets.has(terminal.netId) &&
      !portNets.has(terminal.netId) &&
      GROUND_PIN_NAME.test(terminal.name) &&
      tiedToGround.has(pinKey(document.id, terminal.name))
    ) {
      const currentTerminals = document.netlist?.terminals ?? [];
      const gndIndex = currentTerminals.indexOf(terminal);
      const vssIndex = currentTerminals.findIndex(
        (item) => item.name.toUpperCase() === "VSS",
      );
      const vddIndex = currentTerminals.findIndex(isPositiveSupply);
      const vssTerminal =
        vssIndex >= 0 ? currentTerminals[vssIndex] : undefined;
      removeGroundPin(project, document, terminal);
      groundPins.add(terminal.netId);
      // When a Canvas Cell with supply-sorted ports had a plain VSS Pin before
      // its positive supplies, its added GND pin printed after VSS (`VDD VSS GND …`);
      // restoring that supply-sorted arrangement keeps `VDD VSS GND …` on re-export.
      if (
        canvasWritten &&
        document.netlist &&
        vssTerminal &&
        ioPortNets.has(vssTerminal.netId) &&
        vddIndex >= 0 &&
        vddIndex < vssIndex &&
        vssIndex < gndIndex
      ) {
        delete document.netlist.pinOrder;
        const withoutVss = document.netlist.terminals.filter(
          (item) => item !== vssTerminal,
        );
        const nextVddIndex = withoutVss.findIndex(isPositiveSupply);
        if (nextVddIndex >= 0) {
          withoutVss.splice(nextVddIndex, 0, vssTerminal);
          document.netlist.terminals = withoutVss;
        }
      }
    }
  return groundPins;
}

/**
 * Each usage of a virtual element on an Analog Canvas glyph, read one by one
 * in the file's order. A Cell Pin is the importer's own, moved where RNL
 * draws it; ground and supply glyphs are added on their nets, each claiming
 * its supply. A ground on `groundPins` or the global 0 is Ground; on any
 * other net (VSS, AGND) it is a Named Ground of that net, however the file
 * draws it.
 */
export function readGlyphs(
  {
    document,
    level,
    model,
    symbols,
    warn,
    instanceOf,
    netOf,
    snap,
  }: LevelScope,
  groundPins: ReadonlySet<string>,
): Glyphs {
  const canvasWritten = hasCanvasTypesetting(model);
  const glyphOf = new Map<string, { instanceId: string; pinName: string }>();
  /** Glyphs drawn as no glyph of their net: their net, and the port drawn as its label. */
  const openGlyphs = new Map<
    string,
    { netId: string; label?: RnlObjectView }
  >();
  const movedPins = new Set<string>();
  const placedPins = new Set<string>();
  const marks = new Map<string, number>();
  const read = (object: RnlObjectView) => {
    if (!object.definition) return;
    const attached = object.attach?.["p"];
    const netId = typeof attached === "string" ? netOf(attached) : undefined;
    const at = object.at.value;
    const orient = object.orient.value;
    const symbol = object.symbol.value
      ? symbols.get(object.symbol.value)
      : undefined;
    if (object.definition === "$JUNCTION") return; // dots are derived
    // What a package's rule makes and leaves to a solver, such as the
    // standard fill's port tags on ports the file draws no tag for and its
    // net labels on pins, is no part of the file's drawing; nor is a usage
    // that draws nothing, such as a differential pair, which only says what
    // its members are.
    if (at === null && /^@[^:]+\.rnl:/u.test(object.id)) return;
    if (!object.symbol.value) return;
    const mapped =
      symbol && isOrient(orient)
        ? acSymbolFor(symbol, orient, { symbolId: "" }, [])
        : null;
    const placementOf = () =>
      at && mapped
        ? {
            position: snap(
              acPosition(at, mapped.orient, mapped.row.offset),
              PART_GRID,
            ),
            ...acOrientation(mapped.orient),
          }
        : null;
    const ground = object.definition === "$GROUND";
    const named = document.importReference?.nets.find(
      (item) => item.id === netId,
    );
    const isGround =
      (netId !== undefined && groundPins.has(netId)) ||
      (named?.name === "0" && named.scope === "global") ||
      (canvasWritten && ground && mapped?.row.ac === "ground");
    // A ground glyph is Ground on ground, else a Named Ground of its net,
    // whichever of the two symbols draws it; nothing else draws a ground.
    const glyphSymbol = ground
      ? mapped && GROUND_SYMBOLS.has(mapped.row.ac ?? "")
        ? isGround
          ? "ground"
          : "named-ground"
        : undefined
      : mapped?.row.ac;
    // A port the Cell has, drawn as a port, a supply or a named ground: the
    // importer's own Cell Pin, moved where RNL draws it, in the glyph RNL
    // draws.
    if (
      object.definition === "$IO_PORT" ||
      object.definition === "$SUPPLY" ||
      (ground && !isGround)
    ) {
      const terminal = document.netlist?.terminals.find(
        (item) =>
          item.netId === netId &&
          item.interfaceInstanceIds.some((id) => !movedPins.has(id)),
      );
      const pinId = terminal?.interfaceInstanceIds.find(
        (id) => !movedPins.has(id),
      );
      const pin = pinId === undefined ? undefined : instanceOf(pinId);
      if (pin && (!ground || glyphSymbol)) {
        const placement = placementOf();
        movedPins.add(pin.id);
        if (placement) placedPins.add(pin.id);
        glyphOf.set(object.id, { instanceId: pin.id, pinName: "P" });
        if (mapped) pin.symbolId = glyphSymbol ?? mapped.row.ac!;
        pin.placement = placement ?? pin.placement;
        Object.assign(pin, paintOf(object));
        return;
      }
      // The same port drawn again: one more Cell terminal of the port's name,
      // which joins it in the one port the netlist prints.
      const drawn = document.netlist?.terminals.find(
        (item) => item.netId === netId,
      );
      if (object.definition === "$IO_PORT" && drawn && netId) {
        const id = deriveStableId("cell-pin", document.id, level.id, object.id);
        const placement = placementOf();
        document.instances.push({
          id,
          symbolId: mapped?.row.ac ?? "port",
          placement,
          ...paintOf(object),
        });
        document.nets
          .find((item) => item.id === netId)
          ?.terminals.push({ instanceId: id, pinName: "P" });
        document.netlist!.terminals.push({
          id: deriveStableId("cell-terminal", document.id, level.id, object.id),
          name: drawn.name,
          netId,
          direction: drawn.direction,
          interfaceInstanceIds: [id],
        });
        movedPins.add(id);
        if (placement) placedPins.add(id);
        glyphOf.set(object.id, { instanceId: id, pinName: "P" });
        return;
      }
      // A port on a net the Cell has but not as a port (a flat file's
      // inputs) is a label of its net, where its wires end.
      if (object.definition === "$IO_PORT") {
        if (netId) openGlyphs.set(object.id, { netId, label: object });
        warn(
          "RNL_IMPORT_PORT_UNMATCHED",
          `${object.id} draws a port on ${String(attached)}, which is not one of the Cell's ports${netId ? "; it is drawn as a label of its net" : ""}`,
        );
        return;
      }
    }
    if (object.definition === "$GROUND" || object.definition === "$SUPPLY") {
      // A ground glyph on ground names its net 0; a Named Ground or supply
      // glyph claims its net by the net's own name. Anything else is drawn
      // as a picture, which the netlist does not read.
      const net = document.nets.find((item) => item.id === netId);
      const pinName = ground
        ? glyphSymbol && supplyMarkerForSymbol(glyphSymbol)?.pinName
        : mapped?.row.pins[0]?.acPin;
      if (!net || !mapped || !glyphSymbol || !pinName) {
        if (net) openGlyphs.set(object.id, { netId: net.id });
        if (mapped && at) {
          document.drafting ??= { objects: [] };
          document.drafting.objects.push({
            id: deriveStableId("drafting", document.id, level.id, object.id),
            locked: false,
            zIndex: document.drafting.objects.length,
            anchor: { kind: "free", position: placementOf()!.position },
            kind: "floating-symbol",
            symbolId: mapped.row.ac!,
            transform: acOrientation(mapped.orient),
          });
        }
        warn(
          "RNL_IMPORT_GLYPH_AS_PICTURE",
          `${object.id} draws ${object.definition} on ${String(attached)}, which is not a net of this Cell; it is drawn as a picture`,
        );
        return;
      }
      const id = deriveStableId("glyph", document.id, level.id, object.id);
      document.instances.push({
        id,
        symbolId: glyphSymbol,
        placement: placementOf(),
        ...paintOf(object),
      });
      net.terminals.push({ instanceId: id, pinName });
      const supply = supplyMarkerForSymbol(glyphSymbol);
      if (supply)
        document.connectivityEvidence.push({
          id: deriveStableId("connectivity-evidence", document.id, id),
          kind: "name-claim",
          netId: net.id,
          owner: { kind: "power-marker", objectId: id },
          powerDomain: supply.domain,
          ...(glyphSymbol === "ground"
            ? { name: supply.name, scope: supply.scope }
            : {
                name:
                  named?.name ??
                  rnlIdName(String(attached), "&") ??
                  supply.name,
                scope: named?.scope ?? "local",
              }),
        });
      glyphOf.set(object.id, { instanceId: id, pinName });
      return;
    }
    // A net label the file places is a label of its net, where its wires
    // end, as a port on no port of the Cell is.
    if (object.definition === "$NET_LABEL" && at && netId) {
      openGlyphs.set(object.id, { netId, label: object });
      return;
    }
    marks.set(object.definition, (marks.get(object.definition) ?? 0) + 1);
  };
  return { glyphOf, openGlyphs, movedPins, placedPins, marks, read };
}

/**
 * What the drawing leaves of the Cell's Pins once its texts are read: the
 * Pins it does not place, the ports it shows only as a power label that
 * names them (#1783), and the placed Pins whose name label stays hidden;
 * with the native appearance, the Pins and grounds placed on their wires.
 */
export function drawnPins(
  { project, document, warn }: LevelScope,
  { movedPins, placedPins }: Pick<Glyphs, "movedPins" | "placedPins">,
  nativeAppearance: boolean,
): {
  undrawnPins: string[];
  powerLabelPorts: RnlPowerLabelPort[];
  hiddenLabels: RnlHiddenLabels[];
} {
  const undrawnPins: string[] = [];
  const powerLabelPorts: RnlPowerLabelPort[] = [];
  const hiddenLabels: RnlHiddenLabels[] = [];
  for (const terminal of document.netlist?.terminals ?? [])
    for (const id of terminal.interfaceInstanceIds)
      if (!movedPins.has(id)) undrawnPins.push(pinKey(document.id, id));
  // A port the drawing shows only as a power label that names it, no Pin
  // drawn (#1783): the label is the port, as the editor keeps a local power
  // label (withPowerLabelPorts, once the drawing is known to keep the
  // circuit).
  for (const terminal of document.netlist?.terminals ?? []) {
    const pinId = terminal.interfaceInstanceIds[0];
    if (!pinId || movedPins.has(pinId)) continue;
    const label = document.annotations.find(
      (item) =>
        item.kind === "power-label" &&
        item.netId === terminal.netId &&
        item.binding?.kind === "cell-terminal-name" &&
        item.binding.terminalId === terminal.id,
    );
    if (label)
      powerLabelPorts.push({
        documentId: document.id,
        terminalId: terminal.id,
        labelId: label.id,
      });
  }
  // A Cell Pin the drawing places but gives no name of its own keeps the
  // editor's default name label hidden, as a part's labels are; a net label
  // beside it may be what shows the name.
  for (const id of movedPins) {
    if (nativeAppearance && !placedPins.has(id)) continue;
    const terminal = document.netlist?.terminals.find((item) =>
      item.interfaceInstanceIds.includes(id),
    );
    if (
      terminal &&
      !document.annotations.some(
        (item) =>
          item.binding?.kind === "cell-terminal-name" &&
          item.binding.terminalId === terminal.id,
      )
    )
      hiddenLabels.push({
        documentId: document.id,
        instanceId: id,
        name: true,
        values: false,
      });
  }
  if (nativeAppearance) {
    const { unplacedPins, unplacedGrounds } = applyNativeRnlAppearance(
      document,
      createProjectSymbolResolver(project, builtInSymbols),
      placedPins,
    );
    if (unplacedPins.length)
      warn(
        "RNL_IMPORT_PIN_NOT_ROUTED",
        `No existing wire end could place Cell Pins on their Nets: ${unplacedPins.join(", ")}`,
      );
    if (unplacedGrounds)
      warn(
        "RNL_IMPORT_GROUND_NOT_PLACED",
        `${unplacedGrounds} ground wire ends kept their source labels because a native Ground could not land there`,
      );
  }
  return { undrawnPins, powerLabelPorts, hiddenLabels };
}
