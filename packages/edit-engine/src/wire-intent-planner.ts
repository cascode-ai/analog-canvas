// One Wire intent, as the GUI and Agents state it, expanded into the edits
// a drawn wire commits, or the reason it is refused.
import {
  hasExplicitMosBulkRoute,
  isMosBulkTerminal,
  pointOnSegment,
  resolveEndpointConnection,
} from "@icm/derived";
import { subcircuitDescriptor } from "@icm/devices";
import type {
  Instance,
  Point,
  RouteEndpoint,
  SchematicDocument,
} from "@icm/model";
import {
  electricalConnectionGrid,
  optionalPinsVariantId,
  SUPPLY_PINS_HIDDEN_VARIANT_ID,
  SUPPLY_PINS_VARIANT_ID,
  variantDrawsSupplyPins,
  variantDrawsVocmPin,
  VOCM_PIN_VARIANT_ID,
} from "@icm/model";
import { drawnPinNames, type SymbolResolver } from "@icm/symbols";
import { propertyBoundOptionalPins } from "./transaction-instance-lifecycle.js";
import { splitRoutePieceIds } from "./split-route-ids.js";
import { signalEndpointMembers } from "./signal-endpoint.js";
import {
  evaluateWireMembers,
  selectWireMembers,
  selectWireExpression,
} from "./wire-member-choice.js";
import {
  resolveWireIntentTarget,
  wireTargetReference,
} from "./wire-intent-target.js";
import {
  compileWireDraft,
  type WireCornerOrder,
  type WireDraftOptions,
  type WireRoutingMode,
} from "./wire-draft.js";
import {
  createFreeWireAnchor,
  createRouteWireAnchor,
  proposeWireCommit,
  type WireCommitProposal,
  type WireSource,
} from "./wire-commit-planner.js";

interface WireMemberSelection {
  memberIds?: readonly string[] | undefined;
  selectionExpression?: string | undefined;
}

export type WireIntentAnchor =
  | {
      kind: "wire-at";
      point: Point;
      net?: string | undefined;
      member?:
        | { instanceId: string; pinName: string; memberId?: string | undefined }
        | undefined;
    }
  | { kind: "net"; net: string }
  | ({ kind: "endpoint"; endpoint: RouteEndpoint } & WireMemberSelection)
  | ({
      kind: "route-segment";
      routeId: string;
      legId: string;
      memberId?: string | undefined;
      point: Point;
    } & WireMemberSelection)
  | { kind: "free"; point: Point };

export interface WireIntent {
  shareArrayPin?: boolean | undefined;
  id: string;
  from: WireIntentAnchor;
  to: WireIntentAnchor;
  waypoints?: readonly Point[] | undefined;
  routingMode?: WireRoutingMode | undefined;
  cornerOrder?: WireCornerOrder | undefined;
}

function endpointNetId(
  document: SchematicDocument,
  endpoint: RouteEndpoint,
): string | null {
  switch (endpoint.kind) {
    case "terminal":
      return (
        document.nets.find((net) =>
          net.terminals.some(
            (terminal) =>
              terminal.instanceId === endpoint.instanceId &&
              terminal.pinName === endpoint.pinName &&
              (!endpoint.memberId || terminal.memberId === endpoint.memberId),
          ),
        )?.id ?? null
      );
    case "junction": {
      const junction = document.junctions.find(
        (item) => item.id === endpoint.junctionId,
      );
      return endpoint.memberId
        ? (junction?.members?.find((member) => member.id === endpoint.memberId)
            ?.netId ?? null)
        : (junction?.netId ?? null);
    }
  }
}

/**
 * The MOS whose body `endpoint` is, while that body still follows its Cell's
 * default: it sits on the default's Net by policy, not by a wire anybody
 * drew.
 */
export function defaultBoundMosBody(
  document: SchematicDocument,
  endpoint: RouteEndpoint,
): Instance | undefined {
  if (endpoint.kind !== "terminal" || !isMosBulkTerminal(document, endpoint))
    return undefined;
  const instance = document.instances.find(
    (candidate) => candidate.id === endpoint.instanceId,
  );
  return instance?.mosBulkBinding &&
    !hasExplicitMosBulkRoute(document, instance.id)
    ? instance
    : undefined;
}

function endpointWireSource(
  document: SchematicDocument,
  resolver: SymbolResolver,
  endpoint: RouteEndpoint,
): WireSource | string {
  // A wire ends only on a pin the part draws: a hidden pin keeps its place
  // on the art, but no wire may reach it (#1833).
  const connection = drawsEndpoint(document, resolver, endpoint)
    ? resolveEndpointConnection(document, resolver, endpoint)
    : null;
  if (!connection) {
    const reason = endpointConnectionFailure(document, resolver, endpoint);
    return (
      reason ??
      `Wire endpoint is unresolved or has no grid landing: ${JSON.stringify(endpoint)}`
    );
  }
  // A wire from a MOS body is the GUI's Draw bulk connection: dashed, and a
  // body still on its Cell's default leaves the default first. An Agent's
  // wire from such a body joined the default's Net to whatever it reached:
  // a body wired to its own source put that source on VDD.
  const body = defaultBoundMosBody(document, endpoint);
  const members = signalEndpointMembers(document, resolver, endpoint);
  return {
    endpoint,
    connection,
    ...(members ? { members } : {}),
    netId: body ? null : endpointNetId(document, endpoint),
    preludeEdits: body
      ? [{ kind: "clear_mos_bulk_default", instanceId: body.id }]
      : [],
    ...(isMosBulkTerminal(document, endpoint)
      ? { routePresentation: "bulk-dashed" as const }
      : {}),
  };
}

function drawsEndpoint(
  document: SchematicDocument,
  resolver: SymbolResolver,
  endpoint: RouteEndpoint,
): boolean {
  if (endpoint.kind === "junction") return true;
  const instance = document.instances.find(
    (candidate) => candidate.id === endpoint.instanceId,
  );
  const symbol =
    instance && resolver.resolve(instance.symbolId, instance.symbolVariantId);
  return Boolean(symbol && drawnPinNames(symbol).includes(endpoint.pinName));
}

function optionalPinRefusal(
  document: SchematicDocument,
  instanceId: string,
  label: string,
  pinName: string,
  wasDrawn: ReadonlySet<string>,
  targetSymbol: NonNullable<ReturnType<SymbolResolver["resolve"]>>,
  showPhrase: string,
  displayOption: "showSupplyPins" | "showVocmPin",
): string {
  const bound = propertyBoundOptionalPins(
    document,
    instanceId,
    wasDrawn,
    targetSymbol,
  );
  if (bound.length > 0) {
    const pins = bound.map((name) => `${label}.${name}`).join(" and ");
    return `${label}.${pinName} is not drawn: set its Net (set-terminal-net); to show ${showPhrase} instead, first clear ${pins} to Auto (set-terminal-net net: null), then set-instance-display ${displayOption}`;
  }
  return `${label}.${pinName} is not drawn: show ${showPhrase} (Properties, or set-instance-display ${displayOption}), or set its Net (set-terminal-net)`;
}

function endpointConnectionFailure(
  document: SchematicDocument,
  resolver: SymbolResolver,
  endpoint: RouteEndpoint,
): string | null {
  if (endpoint.kind === "junction") {
    return document.junctions.some(
      (junction) => junction.id === endpoint.junctionId,
    )
      ? null
      : `Junction ${endpoint.junctionId} does not exist`;
  }

  const instance = document.instances.find(
    (candidate) => candidate.id === endpoint.instanceId,
  );
  if (!instance) return `Instance ${endpoint.instanceId} does not exist`;
  const symbol = resolver.resolve(instance.symbolId, instance.symbolVariantId);
  if (!symbol) {
    return `Instance ${instance.reference ?? instance.id} uses unknown symbol ${instance.symbolId}`;
  }

  const pinNames = drawnPinNames(symbol);
  const label = instance.reference ?? instance.id;
  // A block's supply is a pin only where its Instance shows it (#1833); a
  // Circuit Component's mapped supply is never one.
  const pin = symbol.definition.pins.find(
    (candidate) => candidate.name === endpoint.pinName,
  );
  if (pin && !pinNames.includes(pin.name)) {
    if (instance.symbolVariantId === SUPPLY_PINS_HIDDEN_VARIANT_ID) {
      return `${label}.${pin.name} is not drawn: show its supply pins (Properties, or set-instance-display showSupplyPins), or set its Net (set-terminal-net)`;
    }
    const wasDrawn = new Set(pinNames);
    const shown = resolver.resolve(
      instance.symbolId,
      optionalPinsVariantId(
        true,
        variantDrawsVocmPin(instance.symbolVariantId),
      ) ?? SUPPLY_PINS_VARIANT_ID,
    );
    if (shown && drawnPinNames(shown).includes(pin.name)) {
      return optionalPinRefusal(
        document,
        instance.id,
        label,
        pin.name,
        wasDrawn,
        shown,
        "its supply pins",
        "showSupplyPins",
      );
    }
    const vocm = resolver.resolve(
      instance.symbolId,
      optionalPinsVariantId(
        variantDrawsSupplyPins(instance.symbolVariantId),
        true,
      ) ?? VOCM_PIN_VARIANT_ID,
    );
    if (vocm && drawnPinNames(vocm).includes(pin.name)) {
      return optionalPinRefusal(
        document,
        instance.id,
        label,
        pin.name,
        wasDrawn,
        vocm,
        "its VOCM pin",
        "showVocmPin",
      );
    }
    return `${label}.${pin.name} is not drawn: set its Net (set-terminal-net)`;
  }
  if (!pinNames.includes(endpoint.pinName)) {
    const descriptor = subcircuitDescriptor(instance.symbolId);
    const exportedPort = descriptor?.ports.find(
      (port) => "pinName" in port && port.name === endpoint.pinName,
    );
    const alias =
      exportedPort && "pinName" in exportedPort
        ? ` (exported as ${exportedPort.name}; use ${exportedPort.pinName})`
        : "";
    const described = `${label} (${symbol.definition.name})`;
    return `${described} has no pin "${endpoint.pinName}"; pins: ${pinNames.join(", ")}${alias}`;
  }

  return `${label}.${endpoint.pinName} has no grid landing`;
}

/**
 * Expand one ordinary Wire gesture into the same primitive edit sequence used
 * by the GUI. Agent transports call this planner instead of rebuilding Net,
 * route-split, and Junction choreography.
 */
export function proposeWireIntent(
  document: SchematicDocument,
  resolver: SymbolResolver,
  intent: WireIntent,
): WireCommitProposal | string {
  if (
    [intent.from, intent.to].some(
      (anchor) => anchor.kind === "wire-at" || anchor.kind === "net",
    )
  ) {
    const from = resolveWireIntentTarget(
      document,
      resolver,
      intent.from,
      wireTargetReference(intent.waypoints, "from", intent.to),
    );
    if (typeof from === "string") return from;
    const to = resolveWireIntentTarget(
      document,
      resolver,
      intent.to,
      wireTargetReference(intent.waypoints, "to", from),
    );
    if (typeof to === "string") return to;
    return proposeWireIntent(document, resolver, { ...intent, from, to });
  }
  const routeFor = (
    anchor: Extract<WireIntentAnchor, { kind: "route-segment" }>,
  ) => document.routes.find((route) => route.id === anchor.routeId);
  const existingNetId = [intent.from, intent.to]
    .flatMap((anchor) => {
      if (anchor.kind === "route-segment")
        return [routeFor(anchor)?.netId ?? null];
      if (anchor.kind === "endpoint")
        return [endpointNetId(document, anchor.endpoint)];
      return [null];
    })
    .find((netId): netId is string => netId !== null);
  const newNetId = `${intent.id}-net`;
  let freeAnchorCreatedNet = false;
  const source = (
    anchor: WireIntentAnchor,
    side: "from" | "to",
  ): WireSource | string => {
    if (anchor.kind === "net") return "Unresolved Net target";
    if (anchor.kind === "endpoint") {
      return selectedSource(
        endpointWireSource(document, resolver, anchor.endpoint),
        anchor,
        anchor.endpoint.memberId,
      );
    }
    if (anchor.kind === "route-segment") {
      const route = routeFor(anchor);
      if (!route) return `Wire route does not exist: ${anchor.routeId}`;
      const segmentIndex = route.legs.findIndex(
        (leg) => leg.id === anchor.legId,
      );
      if (segmentIndex < 0)
        return `Wire route leg does not exist: ${anchor.legId}`;
      // A named tap lands exactly where it is asked, on the pin grid as a via
      // point does, and is refused off it; it is never moved (#1438).
      const pitch = electricalConnectionGrid(document.presentation.grid);
      if (anchor.point.x % pitch !== 0 || anchor.point.y % pitch !== 0)
        return `Tap (${anchor.point.x}, ${anchor.point.y}) is off grid ${pitch}; a tap on a wire, like a via point, must align to it`;
      const source = createRouteWireAnchor(
        document,
        route,
        anchor.point,
        segmentIndex,
        pitch,
        {
          junctionId: `${intent.id}-${side}-junction`,
          ...splitRoutePieceIds(route.id, `${intent.id}-${side}`),
        },
        resolver,
      );
      return selectedSource(source, anchor, anchor.memberId, true);
    }
    const netId = existingNetId ?? newNetId;
    const createNet = existingNetId === undefined && !freeAnchorCreatedNet;
    if (createNet) freeAnchorCreatedNet = true;
    return createFreeWireAnchor(
      anchor.point,
      netId,
      createNet,
      `${intent.id}-${side}-junction`,
    );
  };
  const selectedSource = (
    source: WireSource | string,
    selection: WireMemberSelection,
    memberId: string | undefined,
    selectSingle = false,
  ): WireSource | string => {
    if (typeof source === "string") return source;
    if (
      [memberId, selection.memberIds, selection.selectionExpression].filter(
        (value) => value !== undefined,
      ).length > 1
    )
      return "Use exactly one of memberId, memberIds or selectionExpression";
    try {
      if (selection.memberIds !== undefined)
        return selectWireMembers(source, selection.memberIds);
      if (selection.selectionExpression !== undefined)
        return selectWireExpression(
          document,
          source,
          selection.selectionExpression,
        );
      if (selectSingle && memberId !== undefined)
        return selectWireMembers(source, [memberId]);
      return source;
    } catch (error) {
      return error instanceof Error
        ? error.message
        : "Invalid bus member selection";
    }
  };
  let from = source(intent.from, "from");
  if (typeof from === "string") return from;
  let to = source(intent.to, "to");
  if (typeof to === "string") return to;
  const evaluated = evaluateWireMembers(
    document,
    from,
    to,
    resolver,
    intent.shareArrayPin,
  );
  if (evaluated.kind === "invalid") return evaluated.message;
  if (evaluated.kind === "choose" && evaluated.choice.sharedPinLabel)
    return evaluated.choice.sharedPinLabel;
  if (evaluated.kind === "choose")
    return evaluated.choice.expectedWidth === 1
      ? "Select one bus member before connecting a scalar endpoint"
      : `Bus widths differ; select ${evaluated.choice.expectedWidth} ordered members before connecting`;
  from = evaluated.from;
  to = evaluated.to;
  const diagonal =
    intent.routingMode || !intent.waypoints?.length
      ? undefined
      : diagonalViaStep([
          from.connection.gridLanding,
          ...intent.waypoints,
          to.connection.gridLanding,
        ]);
  if (diagonal) return diagonal;
  const draft: WireDraftOptions = {
    ...(intent.routingMode ? { routingMode: intent.routingMode } : {}),
    ...(intent.cornerOrder ? { cornerOrder: intent.cornerOrder } : {}),
  };
  const waypoints = followedWaypointOrder(
    from,
    to,
    intent.waypoints ?? [],
    draft,
  );
  if (typeof waypoints === "string") return waypoints;
  return proposeWireCommit(
    from,
    to,
    waypoints,
    {
      routeId: `${intent.id}-route`,
      newNetId,
    },
    draft,
  );
}

/**
 * A 45° step along the requested path (the ends' landings and the via points
 * between them) reads as a diagonal, which the default orthogonal routing
 * would bend into a corner: refused unless a routing mode is named, never
 * silently drawn as an L (#1437).
 */
function diagonalViaStep(path: readonly Point[]): string | undefined {
  const index = path.findIndex((point, at) => {
    const next = path[at + 1];
    if (!next) return false;
    const dx = Math.abs(next.x - point.x);
    return dx > 0 && dx === Math.abs(next.y - point.y);
  });
  if (index < 0) return undefined;
  const at = (point: Point) => `(${point.x}, ${point.y})`;
  return `The step ${at(path[index]!)} → ${at(path[index + 1]!)} is 45°, which orthogonal routing would bend into a corner. Pass routingMode "octilinear" to keep the diagonal, or "orthogonal" for the corner.`;
}

/**
 * The order of the requested via points the routed wire passes through
 * (#1265). Drafting cancels a leg that doubles back, which is right for a
 * hand-drawn wire, but via points listed against the direction from→to make
 * every leg double back, and the requested detour silently became a straight
 * line between the pins. Points listed in reverse are the same detour, so they
 * are followed in that order; points no order can follow are refused with a
 * reason, never committed as some other path.
 */
function followedWaypointOrder(
  from: WireSource,
  to: WireSource,
  waypoints: readonly Point[],
  draft: WireDraftOptions,
): readonly Point[] | string {
  if (!waypoints.length) return waypoints;
  const mode = draft.routingMode ?? "orthogonal";
  const follows = (order: readonly Point[]) => {
    const { points } = compileWireDraft(
      from,
      to,
      order.map((point) => ({
        point,
        routingMode: mode,
        ...(draft.cornerOrder ? { cornerOrder: draft.cornerOrder } : {}),
      })),
      mode,
      draft.cornerOrder ?? "auto",
    );
    return waypoints.every((point) =>
      points.some(
        (end, index) =>
          index > 0 && pointOnSegment(point, points[index - 1]!, end),
      ),
    );
  };
  if (follows(waypoints)) return waypoints;
  const reversed = [...waypoints].reverse();
  if (follows(reversed)) return reversed;
  const at = (point: Point) => `(${point.x},${point.y})`;
  return `The requested path folds back on itself: via ${waypoints.map(at).join(" → ")} from ${at(from.connection.gridLanding)} to ${at(to.connection.gridLanding)} doubles back, so the wire would not pass through them. List via points in order from "from" to "to", one turn per point.`;
}
