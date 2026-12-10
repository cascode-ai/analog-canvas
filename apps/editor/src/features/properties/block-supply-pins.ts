// A Cell's block drawn without the Pins its Cell draws as supplies (#2855),
// as a gate hides its VDD and VSS: each keeps the Net it is on and takes it
// in Properties, as a block's hidden supply does.
import { planRoutingDeletion, type SchematicEdit } from "@icm/edit-engine";
import {
  routeEnd,
  SUPPLY_PINS_HIDDEN_VARIANT_ID,
  type Instance,
  type RouteEndpoint,
  type SchematicDocument,
} from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";

type Route = SchematicDocument["routes"][number];
type End = Route["start"];

/**
 * Whether a Cell's block shows the Pins its Cell draws as supplies;
 * undefined for any other part, and for a block whose Cell draws none.
 */
export function blockShowsSupplyPins(
  instance: Pick<Instance, "symbolId" | "symbolVariantId">,
  resolver: SymbolResolver | undefined,
): boolean | undefined {
  const hidden = resolver?.resolve(
    instance.symbolId,
    SUPPLY_PINS_HIDDEN_VARIANT_ID,
  );
  if (!hidden?.variant?.hiddenPinNames.length) return undefined;
  return instance.symbolVariantId !== SUPPLY_PINS_HIDDEN_VARIANT_ID;
}

/**
 * Shows the blocks' supply Pins, or hides them, in one transaction. Hidden,
 * each pin stays on its Net: the wire run from it goes, up to where it meets
 * other wiring, a label on that run stays hidden on the block, so the Net
 * keeps its name, and the pin stays joined, unrouted, to the Net's other
 * members, so the netlist is unchanged. Shown again, each pin is drawn on the
 * same Net. None for a block already as asked.
 */
export function blockSupplyPinsEdits(
  document: SchematicDocument,
  instances: readonly Instance[],
  resolver: SymbolResolver,
  shown: boolean,
): SchematicEdit[] {
  const changing = instances.filter(
    (instance) => blockShowsSupplyPins(instance, resolver) === !shown,
  );
  const symbols = changing.map((instance): SchematicEdit => ({
    kind: "set_instance_symbol",
    instanceId: instance.id,
    symbolId: instance.symbolId,
    symbolVariantId: shown ? null : SUPPLY_PINS_HIDDEN_VARIANT_ID,
  }));
  if (shown || !changing.length) return symbols;
  const hiding = new Map(
    changing.map((instance) => [
      instance.id,
      new Set(
        resolver.resolve(instance.symbolId, SUPPLY_PINS_HIDDEN_VARIANT_ID)!
          .variant!.hiddenPinNames,
      ),
    ]),
  );
  const hides = (end: { instanceId: string; pinName: string }) =>
    hiding.get(end.instanceId)?.has(end.pinName) ?? false;
  const labelled = new Set(
    document.annotations.flatMap((annotation) =>
      annotation.anchor.kind === "object" ? [annotation.anchor.objectId] : [],
    ),
  );
  const same = (left: End, right: End) =>
    left.kind === "terminal"
      ? right.kind === "terminal" &&
        left.instanceId === right.instanceId &&
        left.pinName === right.pinName
      : right.kind === "junction" && left.junctionId === right.junctionId;
  const meeting = (junctionId: string) =>
    document.routes.filter((route) =>
      [route.start, routeEnd(route)].some(
        (end) => end.kind === "junction" && end.junctionId === junctionId,
      ),
    );
  // The run from each supply pin, by the block it leaves: on through bends
  // that join nothing else, to another pin, a labelled point or where other
  // wires meet.
  const run = new Map<string, Instance>();
  for (const first of document.routes) {
    const pin = [first.start, routeEnd(first)].find(
      (end) => end.kind === "terminal" && hides(end),
    );
    if (pin?.kind !== "terminal") continue;
    const owner = changing.find(({ id }) => id === pin.instanceId)!;
    let route = first;
    let near: End = pin;
    for (;;) {
      if (run.has(route.id) || route.presentation === "power-rail") break;
      run.set(route.id, owner);
      const far: End = same(route.start, near) ? routeEnd(route) : route.start;
      if (far.kind === "terminal" || labelled.has(far.junctionId)) break;
      const others = meeting(far.junctionId).filter(
        (other) => !run.has(other.id),
      );
      if (others.length !== 1) break;
      route = others[0]!;
      near = far;
    }
  }
  // A label on a run names the Net its pin stays on: it stays, hidden on the
  // block, as a Process's supply label does.
  const kept = document.annotations.flatMap((annotation) => {
    const owner =
      annotation.anchor.kind === "route"
        ? run.get(annotation.anchor.routeId)
        : undefined;
    return owner
      ? [
          {
            ...annotation,
            visible: false,
            anchor: {
              kind: "object" as const,
              objectId: owner.id,
              localOffset: { x: 0, y: 0 },
              fallbackPosition: owner.placement?.position ?? { x: 0, y: 0 },
            },
          },
        ]
      : [];
  });
  const keptIds = new Set(kept.map((annotation) => annotation.id));
  const unrouted = run.size
    ? planRoutingDeletion(
        {
          ...document,
          annotations: [
            ...document.annotations.filter(({ id }) => !keptIds.has(id)),
            ...kept,
          ],
        },
        resolver,
        { routeIds: [...run.keys()], junctionIds: [], instanceIds: [] },
        0,
      )
    : undefined;
  const refusal = unrouted?.diagnostics.find(
    (item) => item.severity === "error",
  );
  if (refusal) throw new Error(refusal.message);
  // A Junction a removed wire ends at may go with it.
  const touched = new Set(
    document.routes.flatMap((route) =>
      run.has(route.id)
        ? [route.start, routeEnd(route)].flatMap((end) =>
            end.kind === "junction" ? [end.junctionId] : [],
          )
        : [],
    ),
  );
  // Each hidden pin stays joined to another member of its Net: a part's pin
  // it keeps, else a Junction no removed wire touches, else the first hidden
  // pin.
  const joins = document.nets.flatMap((net): SchematicEdit[] => {
    const pins = net.terminals.filter(hides);
    if (!pins.length) return [];
    const other = net.terminals.find((terminal) => !hides(terminal));
    const junction = document.junctions.find(
      ({ id, netId }) => netId === net.id && !touched.has(id),
    );
    const anchor: RouteEndpoint = other
      ? { kind: "terminal", ...other }
      : junction
        ? { kind: "junction", junctionId: junction.id }
        : { kind: "terminal", ...pins[0]! };
    return pins.flatMap((pin) =>
      anchor.kind === "terminal" &&
      anchor.instanceId === pin.instanceId &&
      anchor.pinName === pin.pinName
        ? []
        : [
            {
              kind: "connect_endpoints",
              from: { kind: "terminal", ...pin },
              to: anchor,
            },
          ],
    );
  });
  return [
    ...kept.map((annotation): SchematicEdit => ({
      kind: "upsert_schematic_annotation",
      annotation,
    })),
    ...(unrouted?.edits ?? []),
    ...joins,
    ...symbols,
  ];
}
