import {
  deriveStableId,
  routeElectricalConnections,
  type RouteBranch,
  type RouteEndpoint,
  type SchematicDocument,
} from "@icm/model";
import {
  endpointKey,
  resolveDocumentLogicalNets,
  type ResolvedLogicalNet,
} from "@icm/derived";
import { drawnPinNames, type SymbolResolver } from "@icm/symbols";
import type { SchematicEdit } from "./edit-schema.js";
import { executeTransaction } from "./transaction.js";
import {
  createRoutingOperationPlan,
  gateRoutingOperationPlan,
} from "./routing-operation-plan.js";
import { planWireBatch } from "./wire-batch-planner.js";

type Terminal = Extract<RouteEndpoint, { kind: "terminal" }>;

function touchesEndpoint(route: RouteBranch, key: string): boolean {
  return routeElectricalConnections(route).some(({ endpoints }) =>
    endpoints.some((endpoint) => endpointKey(endpoint) === key),
  );
}

/** Change a pin's membership using a property binding or an ordinary routed wire. */
export function planTerminalReconnect(
  document: SchematicDocument,
  endpoint: Terminal,
  targetNetId: string,
  resolver: SymbolResolver,
): SchematicEdit[] | string {
  const instance = document.instances.find(
    ({ id }) => id === endpoint.instanceId,
  );
  if (!instance) return "Select a current node with a known terminal.";
  const symbol = resolver.resolve(instance.symbolId, instance.symbolVariantId);
  if (!symbol) return "The selected terminal has no resolved symbol.";
  const target =
    resolveDocumentLogicalNets(document).byBaseNetId.get(targetNetId);
  if (!target || target.conflicts.length)
    return "Select an unambiguous target Net.";
  const key = endpointKey(endpoint);
  const drawn =
    drawnPinNames(symbol).includes(endpoint.pinName) &&
    !symbol.variant?.hiddenPinNames.includes(endpoint.pinName);
  const routed = document.routes.some((route) => touchesEndpoint(route, key));
  const edits: SchematicEdit[] | string =
    drawn || routed || endpoint.memberId
      ? planRoutedReconnect(document, endpoint, target, targetNetId, resolver)
      : [
          {
            kind: "set_property_terminal_net",
            instanceId: instance.id,
            pinName: endpoint.pinName,
            netId: targetNetId,
          },
        ];
  if (typeof edits === "string") return edits;
  const plan = createRoutingOperationPlan(document, {
    intent: "reconnect-terminal",
    expectedElectricalEffect: {
      kind: "reconnect-terminal",
      endpointKey: key,
      targetBaseNetId: targetNetId,
    },
    edits,
    diagnostics: [],
  });
  const checked = gateRoutingOperationPlan(document, plan, {
    symbolResolver: resolver,
  });
  return checked.ok ? [...checked.edits] : checked.message;
}

function planRoutedReconnect(
  document: SchematicDocument,
  endpoint: Terminal,
  target: ResolvedLogicalNet,
  targetNetId: string,
  resolver: SymbolResolver,
): SchematicEdit[] | string {
  const id = deriveStableId(
    "reconnect-terminal",
    document.id,
    String(document.revision),
    endpointKey(endpoint),
  );
  const preview = (edits: SchematicEdit[]) =>
    executeTransaction(
      document,
      {
        transactionId: id,
        documentId: document.id,
        expectedRevision: document.revision,
        actor: { kind: "human", id: "netlist" },
        edits,
      },
      { symbolResolver: resolver },
    );
  const key = endpointKey(endpoint);
  const incident = document.routes.filter((route) =>
    touchesEndpoint(route, key),
  );
  if (
    incident.some(
      (route) => route.members?.length || route.presentation === "power-rail",
    )
  )
    return "Use the canvas to detach this pin from its bundle or rail.";
  // Unroute the incident arms before detaching this pin. Other memberships
  // remain electrically connected through the ordinary unroute operation.
  const detached: SchematicEdit[] = incident.map((route) => ({
    kind: "remove_route_geometry",
    routeId: route.id,
  }));
  if (
    document.nets.some((net) =>
      net.terminals.some(
        (pin) => endpointKey({ kind: "terminal", ...pin }) === key,
      ),
    )
  )
    detached.push({ kind: "disconnect_endpoint", endpoint });
  const staged = detached.length ? preview(detached) : null;
  if (staged && !staged.ok) return staged.error.message;
  const source = staged?.document ?? document;
  const from = { kind: "endpoint" as const, endpoint };
  let plan = planWireBatch(
    source,
    resolver,
    {
      id,
      from,
      to: { kind: "net", net: targetNetId },
    },
    { keepClear: true },
  );
  // A supply marker or Cell Pin can be a legal landing before it has a wire.
  if (typeof plan === "string") {
    for (const net of source.nets) {
      if (!target.baseNetIds.includes(net.id)) continue;
      for (const pin of net.terminals) {
        const next = planWireBatch(
          source,
          resolver,
          {
            id,
            from,
            to: { kind: "endpoint", endpoint: { kind: "terminal", ...pin } },
          },
          { keepClear: true },
        );
        if (typeof next !== "string") {
          plan = next;
          break;
        }
      }
      if (typeof plan !== "string") break;
    }
  }
  if (typeof plan === "string") return plan;
  return [...detached, ...plan.edits];
}
