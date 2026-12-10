import { groupedBy } from "./grouped-by.js";
import { registerDocumentCache } from "./document-caches.js";
import {
  routeEnd,
  isFrozenSnapshot,
  junctionElectricalEndpoints,
  readDocumentChangeJournal,
  routeElectricalConnections,
} from "@icm/model";
import type { RouteEndpoint, SchematicDocument } from "@icm/model";
import {
  InMemorySymbolResolver,
  stableResolverSource,
  type SymbolResolver,
} from "@icm/symbols";

import {
  collectDocumentContactEvidence,
  deriveContactEndpointGroups,
  type CoincidentContact,
  type DocumentContactEvidence,
} from "./contact.js";
import type { ResolvedDocumentLogicalNets } from "./logical-net.js";
import {
  resolveNetLabelBinding,
  type ResolvedNetLabelBinding,
} from "./net-label.js";
import {
  resolveDocumentRoutingGeometry,
  type ResolvedDocumentRoutingGeometry,
} from "./resolved-route-geometry.js";
import {
  buildDocumentSpatialIndex,
  type DocumentSpatialIndex,
} from "./spatial-index.js";
import {
  endpointKey,
  indexJunctionsByNet,
  buildEndpointObjectLookup,
  resolveEndpointConnection,
  type EndpointConnection,
} from "./endpoint.js";

type Instance = SchematicDocument["instances"][number];
type Net = SchematicDocument["nets"][number];
type Route = SchematicDocument["routes"][number];
type Junction = SchematicDocument["junctions"][number];
type Annotation = SchematicDocument["annotations"][number];
type DraftingObject = NonNullable<
  SchematicDocument["drafting"]
>["objects"][number];

/**
 * One immutable-revision read context for every derived consumer. This is an
 * implementation object only: it is never persisted and never becomes a
 * second electrical protocol.
 */
export interface DocumentDerivedContext {
  readonly documentId: string;
  readonly documentRevision: number;
  readonly instancesById: ReadonlyMap<string, Instance>;
  readonly netsById: ReadonlyMap<string, Net>;
  readonly routesById: ReadonlyMap<string, Route>;
  readonly junctionsById: ReadonlyMap<string, Junction>;
  readonly annotationsById: ReadonlyMap<string, Annotation>;
  readonly draftingById: ReadonlyMap<string, DraftingObject>;
  readonly routesByNetId: ReadonlyMap<string, readonly Route[]>;
  readonly junctionsByNetId: ReadonlyMap<string, readonly Junction[]>;
  readonly annotationsByNetId: ReadonlyMap<string, readonly Annotation[]>;
  readonly routeDegreeByEndpointKey: ReadonlyMap<string, number>;
  readonly endpointConnections: ReadonlyMap<string, EndpointConnection>;
  readonly routingGeometry: ResolvedDocumentRoutingGeometry;
  /** Geometry obtained by resolving authored Route endpoints directly, including ambiguous legacy keys. */
  readonly directRoutingGeometry: ResolvedDocumentRoutingGeometry;
  readonly contactEvidence: DocumentContactEvidence;
  readonly contactsByNetId: ReadonlyMap<string, readonly CoincidentContact[]>;
  readonly netLabelBindingsByNetId: ReadonlyMap<
    string,
    readonly ResolvedNetLabelBinding[]
  >;
  readonly logicalNetResolution: ResolvedDocumentLogicalNets;
  readonly spatialIndex: DocumentSpatialIndex;
}

interface CachedDocumentDerivedContext {
  readonly revision: number;
  readonly resolverKey: object | undefined;
  readonly symbols: string;
  readonly context: DocumentDerivedContext;
  readonly contactEndpointGroups?: readonly (readonly RouteEndpoint[])[];
}

const contextCache = registerDocumentCache(
  new WeakMap<SchematicDocument, CachedDocumentDerivedContext>(),
);

/** Canonical coincident endpoints for file writes, keyed by Cell and resolved symbols. */
export function readDocumentContactEndpointGroups(
  document: SchematicDocument,
  resolver: SymbolResolver,
  junctionsByNetId: ReturnType<typeof indexJunctionsByNet>,
) {
  const cached = contextCache.get(document);
  return cached?.contactEndpointGroups &&
    InMemorySymbolResolver.hasStableDefinitions(resolver) &&
    cached.symbols === resolvedSymbolContext(document, resolver)
    ? cached.contactEndpointGroups
    : deriveContactEndpointGroups(document, resolver, junctionsByNetId);
}

function sameNamingAnnotations(
  before: readonly Annotation[],
  after: readonly Annotation[],
): boolean {
  if (before === after) return true;
  const naming = (items: readonly Annotation[]) =>
    items.filter(
      (item) =>
        item.kind === "power-label" ||
        item.binding?.kind === "net-name" ||
        item.binding?.kind === "cell-terminal-name",
    );
  const left = naming(before);
  const right = naming(after);
  return (
    left.length === right.length &&
    left.every((item, index) => item === right[index])
  );
}

export function buildDocumentDerivedContext(
  document: SchematicDocument,
  resolver: SymbolResolver,
): DocumentDerivedContext {
  const frozen = isFrozenSnapshot(document);
  const resolverKey = stableResolverSource(resolver);
  const cachedDirect = frozen ? contextCache.get(document) : undefined;
  if (
    cachedDirect?.revision === document.revision &&
    ((resolverKey !== undefined && cachedDirect.resolverKey === resolverKey) ||
      cachedDirect.symbols === resolvedSymbolContext(document, resolver))
  ) {
    return cachedDirect.context;
  }
  const journal = frozen ? readDocumentChangeJournal(document) : undefined;
  const previousCached = journal ? contextCache.get(journal.before) : undefined;
  const symbols = frozen
    ? previousCached &&
      journal &&
      resolverKey !== undefined &&
      previousCached.resolverKey === resolverKey &&
      journal.before.instances === document.instances &&
      journal.before.drafting === document.drafting
      ? previousCached.symbols
      : resolvedSymbolContext(document, resolver)
    : undefined;
  if (
    cachedDirect?.revision === document.revision &&
    cachedDirect.symbols === symbols
  ) {
    return cachedDirect.context;
  }
  if (
    previousCached &&
    journal &&
    symbols !== undefined &&
    previousCached.symbols === symbols &&
    journal.before.id === document.id &&
    journal.before.presentation.grid === document.presentation.grid &&
    journal.before.instances === document.instances &&
    journal.before.routes === document.routes &&
    journal.before.junctions === document.junctions &&
    journal.before.nets === document.nets &&
    journal.before.connectivityEvidence === document.connectivityEvidence &&
    journal.before.netlist === document.netlist &&
    journal.before.mosBulkDefaults === document.mosBulkDefaults &&
    (!document.netlist?.terminals.length ||
      sameNamingAnnotations(journal.before.annotations, document.annotations))
  ) {
    const prev = previousCached.context;
    const routingGeometry: ResolvedDocumentRoutingGeometry = {
      ...prev.routingGeometry,
      documentRevision: document.revision,
    };
    const directRoutingGeometry: ResolvedDocumentRoutingGeometry =
      prev.directRoutingGeometry === prev.routingGeometry
        ? routingGeometry
        : {
            ...prev.directRoutingGeometry,
            documentRevision: document.revision,
          };
    const spatialIndex: DocumentSpatialIndex = {
      ...prev.spatialIndex,
      documentRevision: document.revision,
    };
    let annotationsById = prev.annotationsById;
    let annotationsByNetId = prev.annotationsByNetId;
    let netLabelBindingsByNetId = prev.netLabelBindingsByNetId;
    if (journal.before.annotations !== document.annotations) {
      annotationsById = new Map(
        document.annotations.map((item) => [item.id, item]),
      );
      annotationsByNetId = groupedBy(
        document.annotations,
        (item) => item.netId,
      );
      const routesByPrimaryNetId = document.routes.some(
        (route) => route.members,
      )
        ? groupedBy(document.routes, (route) => route.netId)
        : prev.routesByNetId;
      const endpointLookup =
        prev.junctionsById.size === document.junctions.length &&
        prev.instancesById.size === document.instances.length
          ? buildEndpointObjectLookup(document)
          : undefined;
      const labelLookup = {
        netsById: prev.netsById,
        routesById: prev.routesById,
        routesByPrimaryNetId,
        junctionsByNetId: prev.junctionsByNetId,
        junctionsById: prev.junctionsById,
        ...(endpointLookup ? { endpointLookup } : {}),
      };
      const rebuiltBindings = new Map<string, ResolvedNetLabelBinding[]>();
      for (const annotation of document.annotations) {
        const binding = resolveNetLabelBinding(
          document,
          resolver,
          annotation,
          routingGeometry,
          labelLookup,
        );
        if (!binding) continue;
        const bindings = rebuiltBindings.get(binding.netId) ?? [];
        bindings.push(binding);
        rebuiltBindings.set(binding.netId, bindings);
      }
      for (const bindings of rebuiltBindings.values()) {
        bindings.sort((left, right) =>
          left.annotationId.localeCompare(right.annotationId, "en"),
        );
      }
      netLabelBindingsByNetId = rebuiltBindings;
    }
    const draftingById =
      journal.before.drafting === document.drafting
        ? prev.draftingById
        : new Map(
            (document.drafting?.objects ?? []).map((item) => [item.id, item]),
          );
    const reusedContext: DocumentDerivedContext = {
      ...prev,
      documentRevision: document.revision,
      annotationsById,
      draftingById,
      annotationsByNetId,
      routingGeometry,
      directRoutingGeometry,
      netLabelBindingsByNetId,
      spatialIndex,
    };
    contextCache.set(document, {
      revision: document.revision,
      resolverKey,
      symbols,
      context: reusedContext,
      ...(previousCached.contactEndpointGroups
        ? { contactEndpointGroups: previousCached.contactEndpointGroups }
        : {}),
    });
    return reusedContext;
  }
  const endpointLookup = buildEndpointObjectLookup(document);
  const { instancesById, junctionsById, logicalNetResolution } = endpointLookup;
  const routesByNetId = groupedBy(
    document.routes,
    (item) => item.members?.map((member) => member.netId) ?? item.netId,
  );
  const routesById = new Map(document.routes.map((route) => [route.id, route]));
  const junctionsByNetId = indexJunctionsByNet(document.junctions);
  const annotationsByNetId = groupedBy(
    document.annotations,
    (item) => item.netId,
  );
  const endpoints = new Map<string, RouteEndpoint>();
  let hasAliasedEndpoints = false;
  const authoredEndpoints: RouteEndpoint[] = [
    ...document.nets.flatMap((net) =>
      net.terminals.map((terminal) => ({
        kind: "terminal" as const,
        ...terminal,
      })),
    ),
    ...document.junctions.map((junction) => ({
      kind: "junction" as const,
      junctionId: junction.id,
    })),
    ...document.junctions
      .flatMap(junctionElectricalEndpoints)
      .map((item) => item.endpoint),
    ...document.routes
      .flatMap(routeElectricalConnections)
      .flatMap((edge) => edge.endpoints),
    ...document.routes.flatMap((route) => [route.start, routeEnd(route)]),
  ];
  for (const endpoint of authoredEndpoints) {
    const key = endpointKey(endpoint);
    const previous = endpoints.get(key);
    if (previous && previous !== endpoint && !hasAliasedEndpoints) {
      hasAliasedEndpoints =
        previous.memberId !== endpoint.memberId ||
        (previous.kind === "junction" &&
          endpoint.kind === "junction" &&
          previous.junctionId !== endpoint.junctionId) ||
        (previous.kind === "terminal" &&
          endpoint.kind === "terminal" &&
          (previous.instanceId !== endpoint.instanceId ||
            previous.pinName !== endpoint.pinName));
    }
    endpoints.set(key, endpoint);
  }
  const endpointConnections = new Map<string, EndpointConnection>();
  for (const [key, endpoint] of endpoints) {
    const connection = resolveEndpointConnection(
      document,
      resolver,
      endpoint,
      endpointLookup,
    );
    if (connection) endpointConnections.set(key, connection);
  }
  const routingGeometry = resolveDocumentRoutingGeometry(
    document,
    resolver,
    endpointConnections,
    endpointLookup,
  );
  const spatialIndex = buildDocumentSpatialIndex(document, routingGeometry);
  const canReuseContacts =
    symbols !== undefined &&
    InMemorySymbolResolver.hasStableDefinitions(resolver);
  const contactEvidence = collectDocumentContactEvidence(
    document,
    resolver,
    routingGeometry,
    {
      junctionsByNetId,
      routesByNetId,
      routesById,
      spatialIndex,
      endpointConnections,
      endpointLookup,
    },
    canReuseContacts,
  );
  const netsById = new Map(document.nets.map((net) => [net.id, net]));
  // A free label attaches to a Route on its primary Net. Electrical bus
  // membership also indexes the other lanes, which are not attachment targets.
  const routesByPrimaryNetId = document.routes.some((route) => route.members)
    ? groupedBy(document.routes, (route) => route.netId)
    : routesByNetId;
  const labelLookup = {
    netsById,
    routesById,
    routesByPrimaryNetId,
    junctionsByNetId,
    junctionsById,
    // The geometry lookup keeps the last duplicate object. Legacy drafts
    // resolve the first one when measuring distances to fallback endpoints.
    ...(junctionsById.size === document.junctions.length &&
    instancesById.size === document.instances.length
      ? { endpointLookup }
      : {}),
  };
  const netLabelBindingsByNetId = new Map<string, ResolvedNetLabelBinding[]>();
  for (const annotation of document.annotations) {
    const binding = resolveNetLabelBinding(
      document,
      resolver,
      annotation,
      routingGeometry,
      labelLookup,
    );
    if (!binding) continue;
    const bindings = netLabelBindingsByNetId.get(binding.netId) ?? [];
    bindings.push(binding);
    netLabelBindingsByNetId.set(binding.netId, bindings);
  }
  for (const bindings of netLabelBindingsByNetId.values()) {
    bindings.sort((left, right) =>
      left.annotationId.localeCompare(right.annotationId, "en"),
    );
  }
  const routeDegreeByEndpointKey = new Map<string, number>();
  for (const route of document.routes) {
    for (const endpoint of route.members
      ? [
          ...routeElectricalConnections(route).flatMap(
            (edge) => edge.endpoints,
          ),
          route.start,
          routeEnd(route),
        ]
      : [route.start, routeEnd(route)]) {
      const key = endpointKey(endpoint);
      routeDegreeByEndpointKey.set(
        key,
        (routeDegreeByEndpointKey.get(key) ?? 0) + 1,
      );
    }
  }
  const context: DocumentDerivedContext = {
    documentId: document.id,
    documentRevision: document.revision,
    instancesById,
    netsById,
    routesById,
    junctionsById,
    annotationsById: new Map(
      document.annotations.map((item) => [item.id, item]),
    ),
    draftingById: new Map(
      (document.drafting?.objects ?? []).map((item) => [item.id, item]),
    ),
    routesByNetId,
    junctionsByNetId,
    annotationsByNetId,
    routeDegreeByEndpointKey,
    endpointConnections,
    routingGeometry,
    directRoutingGeometry: hasAliasedEndpoints
      ? resolveDocumentRoutingGeometry(
          document,
          resolver,
          undefined,
          endpointLookup,
        )
      : routingGeometry,
    contactEvidence,
    contactsByNetId: groupedBy(contactEvidence.contacts, (item) => item.netId),
    netLabelBindingsByNetId,
    logicalNetResolution,
    spatialIndex,
  };
  if (symbols !== undefined)
    contextCache.set(document, {
      revision: document.revision,
      resolverKey,
      symbols,
      context,
      // Direct endpoint resolution is the file authority when legacy keys alias.
      ...(canReuseContacts && !hasAliasedEndpoints
        ? {
            contactEndpointGroups: Object.freeze(
              contactEvidence.contacts.flatMap(({ endpoints }) =>
                endpoints.length > 1
                  ? [
                      Object.freeze(
                        endpoints.map((endpoint) =>
                          Object.freeze({ ...endpoint }),
                        ),
                      ),
                    ]
                  : [],
              ),
            ),
          }
        : {}),
    });
  return context;
}

export function resolvedSymbolContext(
  document: SchematicDocument,
  resolver: SymbolResolver,
): string {
  const references = new Map<string, readonly [string, string | undefined]>();
  for (const instance of document.instances) {
    const reference = [instance.symbolId, instance.symbolVariantId] as const;
    references.set(JSON.stringify(reference), reference);
  }
  for (const object of document.drafting?.objects ?? []) {
    if (object.kind !== "floating-symbol") continue;
    const reference = [object.symbolId, undefined] as const;
    references.set(JSON.stringify(reference), reference);
  }
  return JSON.stringify(
    [...references.values()].map(
      ([id, variant]) => resolver.resolve(id, variant) ?? null,
    ),
  );
}
