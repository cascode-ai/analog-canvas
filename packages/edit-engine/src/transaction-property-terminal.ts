import { routeEnd, type SchematicDocument } from "@icm/model";
import { drawnPinNames, type SymbolResolver } from "@icm/symbols";
import { mosBulkKind } from "@icm/derived";
import type { SchematicEdit } from "./edit-schema.js";
import { isBaseNetReferenced } from "./net-reference-remap.js";
import { removeConnectivityEvidenceOwnedBy } from "./transaction-connectivity.js";
import { rejectedEditMutation, type RejectEdit } from "./transaction-domain.js";

/** Shared local mutation; the transaction coordinator owns normalization and validation. */
export function applyPropertyTerminalEdit(
  edit: Extract<SchematicEdit, { kind: "set_property_terminal_net" }>,
  context: {
    draft: SchematicDocument;
    resolver: SymbolResolver | undefined;
    changedObjectIds: Set<string>;
    deferNetPrune: (netId: string) => void;
    reject: RejectEdit;
  },
) {
  const { draft, resolver, changedObjectIds, deferNetPrune, reject } = context;
  const refuse = (...args: Parameters<RejectEdit>) =>
    rejectedEditMutation(reject, ...args);
  const instance = draft.instances.find((item) => item.id === edit.instanceId);
  if (!instance)
    return refuse(
      "OBJECT_NOT_FOUND",
      `Instance does not exist: ${edit.instanceId}`,
      [],
      [edit.instanceId],
    );
  const symbol = resolver?.resolve(instance.symbolId, instance.symbolVariantId);
  if (!symbol)
    return refuse(
      "EDIT_PRECONDITION",
      "Property terminal edits require a Symbol Resolver",
      [],
      [instance.id],
    );
  // A pin the symbol draws is wired. One without canvas presence takes its
  // Net here (#1833): a supply a Circuit Component maps to no pin of its
  // artwork, one an op-amp's variant hides, or a 3-terminal MOS body, whose
  // dashed wire is optional (#2429).
  if (
    drawnPinNames(symbol).includes(edit.pinName) &&
    !symbol.variant?.hiddenPinNames.includes(edit.pinName)
  )
    return refuse(
      "EDIT_PRECONDITION",
      `Canvas terminal ${instance.id}.${edit.pinName} must be wired, not property-bound`,
      [],
      [instance.id],
    );
  if (
    draft.routes.some((route) =>
      [route.start, routeEnd(route)].some(
        (endpoint) =>
          endpoint.kind === "terminal" &&
          endpoint.instanceId === instance.id &&
          endpoint.pinName === edit.pinName,
      ),
    ) ||
    draft.noConnects.some(
      (item) =>
        item.endpoint.instanceId === instance.id &&
        item.endpoint.pinName === edit.pinName,
    )
  )
    return refuse(
      "EDIT_PRECONDITION",
      `Property terminal ${instance.id}.${edit.pinName} cannot own Route or NoConnect geometry`,
      [],
      [instance.id],
    );
  if (edit.netId !== null && !draft.nets.some((net) => net.id === edit.netId))
    return refuse(
      "OBJECT_NOT_FOUND",
      `Net does not exist: ${edit.netId}`,
      [],
      [edit.netId],
    );
  const currentNet = draft.nets.find((net) =>
    net.terminals.some(
      (terminal) =>
        terminal.instanceId === instance.id &&
        terminal.pinName === edit.pinName,
    ),
  );
  const mosBody = edit.pinName === "B" && mosBulkKind(instance);
  const binding = instance.mosBulkBinding;
  const changesBulkBinding =
    mosBody &&
    (edit.netId
      ? binding?.origin !== "instance-override" || binding.netId !== edit.netId
      : Boolean(binding));
  if ((currentNet?.id ?? null) === edit.netId && !changesBulkBinding)
    return refuse(
      "EDIT_PRECONDITION",
      "Property terminal Net selection does not change the instance",
      [],
      [instance.id],
    );
  for (const net of draft.nets)
    net.terminals = net.terminals.filter(
      (terminal) =>
        terminal.instanceId !== instance.id ||
        terminal.pinName !== edit.pinName,
    );
  if (edit.netId !== null) {
    draft.nets
      .find((net) => net.id === edit.netId)!
      .terminals.push({ instanceId: instance.id, pinName: edit.pinName });
    changedObjectIds.add(edit.netId);
  }
  if (mosBody) {
    if (edit.netId)
      instance.mosBulkBinding = {
        origin: "instance-override",
        netId: edit.netId,
      };
    else delete instance.mosBulkBinding;
  }
  if (currentNet) {
    changedObjectIds.add(currentNet.id);
    if (!currentNet.terminals.length)
      retireHiddenSupplyLabels(draft, currentNet.id, instance.id, {
        changedObjectIds,
        deferNetPrune,
      });
  }
  changedObjectIds.add(instance.id);
  return { ok: true as const, connectivityChanged: true };
}

/**
 * The hidden label a Process gives a part's substrate or other property
 * terminal (`process-supply-…`, naming ground or a supply) exists only for
 * that terminal. Once the terminal has left its Net and nothing else is on
 * it, the label and its name claim go, and so does the Net, so the export
 * keeps no unused supply pin (#2848).
 */
function retireHiddenSupplyLabels(
  draft: SchematicDocument,
  netId: string,
  instanceId: string,
  context: {
    changedObjectIds: Set<string>;
    deferNetPrune: (netId: string) => void;
  },
) {
  const retired = new Set(
    draft.annotations
      .filter(
        (annotation) =>
          annotation.kind === "net-label" &&
          annotation.visible === false &&
          !annotation.locked &&
          annotation.netId === netId &&
          annotation.anchor.kind === "object" &&
          annotation.anchor.objectId === instanceId,
      )
      .map((annotation) => annotation.id),
  );
  const annotations = draft.annotations.filter(
    (annotation) => !retired.has(annotation.id),
  );
  // Anything else the Net still carries (a wire, a visible label, a Cell
  // Pin) keeps it and its labels.
  if (!retired.size || isBaseNetReferenced({ ...draft, annotations }, netId))
    return;
  removeConnectivityEvidenceOwnedBy(draft, retired, context.changedObjectIds);
  for (const id of retired) context.changedObjectIds.add(id);
  draft.annotations = annotations;
  context.deferNetPrune(netId);
}
