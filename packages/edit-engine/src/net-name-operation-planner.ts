import {
  resolveDocumentLogicalNets,
  resolveMosBulkExportConnection,
  namesNegativeSupply,
  type ResolvedLogicalNet,
  supplyMarkerForSymbol,
} from "@icm/derived";
import {
  deriveStableId,
  equalJsonValue,
  foldNetName,
  renamedLabelFormat,
  richTextPresentsIdentifier,
} from "@icm/model";
import {
  builtInSymbols,
  createProjectSymbolResolver,
  type SymbolResolver,
} from "@icm/symbols";
import type {
  CircuitProject,
  RouteEndpoint,
  SchematicDocument,
} from "@icm/model";
import { encodeNetName } from "@icm/netlist";
import type { ProjectStructureEdit } from "./project-transaction.js";
import { planRenameCellTerminal } from "./cell-interface-change-planner.js";

import { planEnsurePowerNet } from "./power-net-planner.js";
import {
  createRoutingOperationPlan,
  gateRoutingOperationPlan,
  type RoutingOperationPlan,
} from "./routing-operation-plan.js";
import type { SchematicEdit } from "./edit-schema.js";

export type NetNameOperationResult =
  | { readonly status: "noop" }
  | { readonly status: "rejected"; readonly message: string }
  | {
      readonly status: "ready";
      readonly message: string;
      readonly plan: RoutingOperationPlan;
    };

/** Rename the authoritative names while keeping each Base Net in place. */
export function planLogicalNetRename(
  project: CircuitProject,
  documentId: string,
  logicalNetId: string,
  rawName: string,
): ProjectStructureEdit[] | string {
  const documents = project.documents.map((document) => ({
    document,
    nets: resolveDocumentLogicalNets(document),
  }));
  const selected = documents
    .find(({ document }) => document.id === documentId)
    ?.nets.byId.get(logicalNetId);
  if (!selected?.name || selected.conflicts.length)
    return "Select a named Net without conflicting claims.";
  const name = rawName.trim();
  if (!name || name.length > 256 || /[<>\[\],:\r\n]/u.test(name))
    return "Enter a scalar Net name.";
  if (selected.name === name) return [];
  if (selected.name === "0" || name === "0")
    return "Node 0 is reserved for ground.";

  const oldKey = foldNetName(selected.name);
  const newKey = foldNetName(name);
  const global = selected.scope === "global";
  const affected = documents.flatMap(({ document, nets }) => {
    if (!global && document.id !== documentId) return [];
    return nets.groups
      .filter((net) =>
        global
          ? net.scope === "global" && foldNetName(net.name ?? "") === oldKey
          : net.id === logicalNetId,
      )
      .map((net) => ({ document, net }));
  });
  const affectedNets = new Set(affected.map(({ net }) => net));
  if (
    documents.some(
      ({ document, nets }) =>
        (global || document.id === documentId) &&
        nets.groups.some(
          (net) =>
            !affectedNets.has(net) &&
            (net.scope === "global") === global &&
            foldNetName(net.name ?? "") === newKey,
        ),
    )
  )
    return `A Net named ${name} already exists in this scope.`;

  const affectedCellIds = new Set(affected.map(({ document }) => document.id));
  const otherNamedNets = documents.flatMap(({ document, nets }) =>
    nets.groups.filter(
      (net) =>
        Boolean(net.name) &&
        !affectedNets.has(net) &&
        (affectedCellIds.has(document.id) ||
          (global && net.scope === "global")),
    ),
  );
  const collision = printedNameConflict(
    name,
    global ? "global" : "local",
    otherNamedNets,
  );
  if (collision) return collision;

  const resolver = createProjectSymbolResolver(project, builtInSymbols);
  const result: ProjectStructureEdit[] = [];
  const priorTransactions = new Map<string, number>();
  for (const { document, net } of affected) {
    const edits = planCellNetRename(project, document, net, name, resolver);
    if (typeof edits === "string") return edits;
    // A Cell's caller can also own a claim on this global Net. Keep the
    // interface planner's definition-before-caller ordering and fence each
    // document edit at its revision after the preceding Cell's edits.
    const earlier = new Map(priorTransactions);
    for (const edit of edits) {
      if (edit.kind !== "transact_document") {
        result.push(edit);
        continue;
      }
      result.push({
        ...edit,
        expectedRevision:
          edit.expectedRevision + (earlier.get(edit.documentId) ?? 0),
      });
      priorTransactions.set(
        edit.documentId,
        (priorTransactions.get(edit.documentId) ?? 0) + 1,
      );
    }
  }
  return result;
}

function printedNameConflict(
  name: string,
  scope: "local" | "global",
  otherNets: readonly ResolvedLogicalNet[],
): string | null {
  for (const format of ["spice", "spectre"] as const) {
    for (const profile of ["native", "cadence-bang"] as const) {
      const encoded = encodeNetName(name, scope, format, profile);
      if (!encoded.ok) return encoded.message;
      if (encoded.token === "0") return "Node 0 is reserved for ground.";
      for (const net of otherNets) {
        if (!net.name) continue;
        const other = encodeNetName(
          net.name,
          net.scope ?? "local",
          format,
          profile,
        );
        if (other.ok && other.collisionKey === encoded.collisionKey)
          return `Net ${net.name} already uses the printed ${format === "spice" ? "SPICE" : "Spectre"} node ${encoded.token}.`;
      }
    }
  }
  return null;
}

function planCellNetRename(
  project: CircuitProject,
  document: SchematicDocument,
  net: ResolvedLogicalNet,
  name: string,
  resolver: SymbolResolver,
): ProjectStructureEdit[] | string {
  if (net.conflicts.length) return "Resolve the conflicting Net claims first.";
  if (
    net.powerDomain === "vdd" &&
    namesNegativeSupply(net.name ?? "") !== namesNegativeSupply(name)
  )
    return "The new spelling would change this supply's polarity.";
  const claims: SchematicEdit[] = [];
  for (const evidence of document.connectivityEvidence) {
    if (
      evidence.kind !== "name-claim" ||
      !net.evidenceIds.includes(evidence.id)
    )
      continue;
    if (evidence.signal) return "Use the signal editor to rename a bus.";
    if (evidence.name === name) continue;
    claims.push({
      kind: "upsert_connectivity_evidence",
      evidence: { ...evidence, name },
    });
    if (evidence.owner.kind !== "net-label") continue;
    const annotationId = evidence.owner.annotationId;
    const label = document.annotations.find(({ id }) => id === annotationId);
    if (
      !label?.content ||
      label.binding ||
      !richTextPresentsIdentifier(label.content, evidence.name)
    )
      continue;
    const { content, formatOverride: _storedFormat, ...annotation } = label;
    const binding = { kind: "net-name" as const, netId: evidence.netId };
    const formatOverride = renamedLabelFormat(
      { ...annotation, binding, formatOverride: content },
      evidence.name,
      name,
      document.presentation,
    );
    claims.push({
      kind: "upsert_schematic_annotation",
      annotation: {
        ...annotation,
        binding,
        ...(formatOverride ? { formatOverride } : {}),
      },
    });
  }
  if (net.formalTerminalIds.length > 1)
    return "Use Cell Pins to resolve the multiple formal names on this Net.";
  const terminalId = net.formalTerminalIds[0];
  let edits: ProjectStructureEdit[] = [];
  if (terminalId) {
    const terminal = document.netlist?.terminals.find(
      ({ id }) => id === terminalId,
    );
    if (terminal?.signal) return "Use Cell Pins to rename a bus.";
    try {
      edits = planRenameCellTerminal(project, document.id, terminalId, name);
    } catch (error) {
      return error instanceof Error
        ? error.message
        : "The Cell Pin cannot be renamed.";
    }
  }
  const childEdit = edits.find(
    (edit) =>
      edit.kind === "transact_document" && edit.documentId === document.id,
  );
  const operations = [
    ...(childEdit?.kind === "transact_document" ? childEdit.edits : []),
    ...claims,
  ];
  if (!operations.length)
    return net.name === name ? [] : "Add a Net Label to this Net first.";
  const plan = createRoutingOperationPlan(document, {
    intent: "rename-net",
    expectedElectricalEffect: {
      kind: "rename-logical-net",
      logicalNetId: net.id,
      requestedName: name,
      scope: net.scope ?? "local",
    },
    edits: operations,
    diagnostics: [],
  });
  const checked = gateRoutingOperationPlan(document, plan, {
    symbolResolver: resolver,
  });
  if (!checked.ok) return checked.message;
  const final = checked.evaluated.finalDocument;
  const lockedLabels = new Map(
    document.annotations
      .filter((label) => label.locked)
      .map((label) => [label.id, label]),
  );
  if (
    final.annotations.some((label) => {
      const original = lockedLabels.get(label.id);
      return original && !equalJsonValue(original, label);
    })
  )
    return "Unlock the affected Net Labels before renaming this Net.";
  if (changesImplicitBulk(document, final, net.name ?? "", name))
    return "The new name would change an automatic Bulk connection. Choose an explicit Bulk Net first.";
  const rename: ProjectStructureEdit = {
    kind: "transact_document",
    documentId: document.id,
    expectedRevision: document.revision,
    edits: [...checked.edits],
  };
  return childEdit
    ? edits.map((edit) => (edit === childEdit ? rename : edit))
    : [rename];
}

function changesImplicitBulk(
  before: SchematicDocument,
  after: SchematicDocument,
  previousName: string,
  name: string,
): boolean {
  if (![previousName, name].some((value) => /^(vdd|vss)$/iu.test(value)))
    return false;
  const originalNets = resolveDocumentLogicalNets(before);
  const renamedNets = resolveDocumentLogicalNets(after);
  return before.instances.some((instance) => {
    const original = resolveMosBulkExportConnection(
      before,
      instance,
      originalNets,
    );
    if (!original) return false;
    const renamed = resolveMosBulkExportConnection(
      after,
      instance,
      renamedNets,
    );
    const originalNet =
      original.net && originalNets.byBaseNetId.get(original.net.id);
    const renamedNet =
      renamed?.net && renamedNets.byBaseNetId.get(renamed.net.id);
    return originalNet?.id !== renamedNet?.id;
  });
}

/** Rename one marker owner; the old Logical Net and its other owners stay put. */
export function planElectricalMarkerRename(
  document: SchematicDocument,
  instanceId: string,
  rawName: string,
): NetNameOperationResult {
  const instance = document.instances.find((item) => item.id === instanceId);
  if (!instance) {
    return { status: "rejected", message: "Electrical marker is unavailable" };
  }
  if (
    document.netlist?.terminals.some((terminal) =>
      terminal.interfaceInstanceIds.includes(instanceId),
    )
  ) {
    return { status: "rejected", message: "Formal Cell Pins use Cell naming" };
  }
  const marker = supplyMarkerForSymbol(instance.symbolId);
  if (!marker) {
    return {
      status: "rejected",
      message: "Instance is not an electrical marker",
    };
  }
  const endpoint: RouteEndpoint = {
    kind: "terminal",
    instanceId,
    pinName: marker.pinName,
  };
  const oldNet = document.nets.find((net) =>
    net.terminals.some(
      (terminal) =>
        terminal.instanceId === instanceId &&
        terminal.pinName === marker.pinName,
    ),
  );
  if (!oldNet) {
    return { status: "rejected", message: "Electrical marker has no Net" };
  }
  const requestedName = rawName.trim();
  if (!requestedName) {
    return { status: "rejected", message: "An electrical marker needs a name" };
  }
  const currentName = resolveDocumentLogicalNets(document).byBaseNetId.get(
    oldNet.id,
  )?.name;
  if (currentName && foldNetName(currentName) === foldNetName(requestedName)) {
    return { status: "noop" };
  }

  const candidateNetId = deriveStableId(
    "net",
    document.id,
    "power",
    instanceId,
    foldNetName(requestedName),
  );
  const evidenceId = deriveStableId(
    "connectivity-evidence",
    document.id,
    "power-marker",
    instanceId,
    candidateNetId,
  );
  const ensured = planEnsurePowerNet(document, {
    candidateNetId,
    candidateState: "pending-connection",
    domain: marker.domain,
    name: requestedName,
    scope: marker.scope,
    evidenceId,
    owner: { kind: "power-marker", objectId: instanceId },
  });
  if (!ensured.ok) {
    return { status: "rejected", message: ensured.message };
  }
  const staleClaims = document.connectivityEvidence.filter(
    (evidence) =>
      evidence.kind === "name-claim" &&
      evidence.owner.kind === "power-marker" &&
      evidence.owner.objectId === instanceId,
  );
  const boundLabels = document.annotations.filter(
    (annotation) =>
      annotation.binding?.kind === "net-name" &&
      annotation.anchor.kind === "object" &&
      annotation.anchor.objectId === instanceId,
  );
  const edits: SchematicEdit[] = [
    { kind: "disconnect_endpoint", endpoint },
    ...staleClaims.map((evidence): SchematicEdit => ({
      kind: "remove_connectivity_evidence",
      evidenceId: evidence.id,
    })),
    {
      kind: "connect_endpoints",
      from: endpoint,
      to: endpoint,
      newNetId: candidateNetId,
    },
    ...ensured.edits,
    ...boundLabels.map((annotation): SchematicEdit => {
      // The label keeps showing this marker's name, so its stored format
      // must follow the new spelling rather than keep the old one.
      const { formatOverride: _format, ...rest } = annotation;
      const format = renamedLabelFormat(
        annotation,
        currentName ?? requestedName,
        requestedName,
        document.presentation,
      );
      return {
        kind: "upsert_schematic_annotation",
        annotation: {
          ...rest,
          ...(format ? { formatOverride: format } : {}),
          netId: ensured.netId,
          binding: { kind: "net-name", netId: ensured.netId },
        },
      };
    }),
  ];
  return {
    status: "ready",
    message: `Supply named ${requestedName}`,
    plan: createRoutingOperationPlan(document, {
      intent: "rename-marker",
      expectedElectricalEffect: {
        kind: "rebind-name-owner",
        ownerKey: `power-marker:${instanceId}`,
        fromBaseNetId: oldNet.id,
        requestedName,
        scope: marker.scope,
      },
      edits,
      diagnostics: [],
    }),
  };
}
