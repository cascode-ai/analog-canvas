import {
  InstanceSchema,
  isOptionalSupplyPin,
  NoConnectSchema,
  routeEnd,
  routeEndpoints,
} from "@icm/model";
import type { SchematicDocument } from "@icm/model";
import { symbolDeclaresBodyFill } from "@icm/derived";
import { drawnPinNames, type SymbolResolver } from "@icm/symbols";

import type { EditTransaction } from "./edit-schema.js";
import type { EditMutationOutcome, RejectEdit } from "./transaction-domain.js";
import { removeConnectivityEvidenceOwnedBy } from "./transaction-connectivity.js";
import { lockedLayoutOwner } from "./transaction-routing.js";
import {
  coupledInductorSwapRefusal,
  remapCoupledInductorDots,
} from "./transaction-inductor-coupling.js";

type InstanceLifecycleEdit = Extract<
  EditTransaction["edits"][number],
  {
    kind:
      | "add_instance"
      | "remove_instance"
      | "add_no_connect"
      | "remove_no_connect"
      | "set_instance_symbol";
  }
>;

export interface InstanceLifecycleEditContext {
  draft: SchematicDocument;
  resolver: SymbolResolver | undefined;
  changedObjectIds: Set<string>;
  deferNetPrune(netId: string): void;
  reject: RejectEdit;
}

export type InstanceLifecycleEditOutcome = EditMutationOutcome;

/**
 * Newly drawn optional supply/VOCM target pin names on `instanceId` whose Net
 * is currently set in Properties (in `document.nets` with no drawn wire), in
 * `document.nets` order without duplicates (#1833, #3004).
 */
export function propertyBoundOptionalPins(
  document: SchematicDocument,
  instanceId: string,
  wasDrawn: ReadonlySet<string>,
  targetSymbol: NonNullable<ReturnType<SymbolResolver["resolve"]>>,
  pinMap: Readonly<Record<string, string>> = {},
): string[] {
  const drawn = new Set(drawnPinNames(targetSymbol));
  const routed = new Set(
    document.routes
      .flatMap(routeEndpoints)
      .flatMap((endpoint) =>
        endpoint.kind === "terminal" && endpoint.instanceId === instanceId
          ? [endpoint.pinName]
          : [],
      ),
  );
  const bound: string[] = [];
  for (const net of document.nets) {
    for (const terminal of net.terminals) {
      if (terminal.instanceId !== instanceId) continue;
      const target = pinMap[terminal.pinName] ?? terminal.pinName;
      if (bound.includes(target)) continue;
      const pin = targetSymbol.definition.pins.find(
        (candidate) => candidate.name === target,
      );
      if (
        pin !== undefined &&
        isOptionalSupplyPin(targetSymbol.definition, pin) &&
        drawn.has(target) &&
        !wasDrawn.has(terminal.pinName) &&
        !routed.has(terminal.pinName)
      ) {
        bound.push(target);
      }
    }
  }
  return bound;
}

export function applyInstanceLifecycleEdit(
  edit: InstanceLifecycleEdit,
  context: InstanceLifecycleEditContext,
): InstanceLifecycleEditOutcome {
  const { draft, resolver, changedObjectIds, deferNetPrune, reject } = context;

  switch (edit.kind) {
    case "add_instance": {
      const objectIdExists = [
        ...draft.instances,
        ...draft.nets,
        ...draft.routes,
        ...draft.junctions,
        ...draft.noConnects,
        ...draft.annotations,
        ...draft.layoutGroups,
        ...draft.constraints,
        ...(draft.inductorCouplings ?? []),
      ].some((candidate) => candidate.id === edit.instance.id);
      if (objectIdExists) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            `Object ID already exists: ${edit.instance.id}`,
          ),
        };
      }
      const symbol = resolver?.resolve(
        edit.instance.symbolId,
        edit.instance.symbolVariantId,
      );
      if (!symbol) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            `Symbol does not exist: ${edit.instance.symbolId}`,
          ),
        };
      }
      if (
        edit.instance.bodyFill &&
        !symbolDeclaresBodyFill(symbol.definition)
      ) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            `Instance ${edit.instance.id} has no fillable body`,
            [],
            [edit.instance.id],
          ),
        };
      }
      draft.instances.push(InstanceSchema.parse(edit.instance));
      changedObjectIds.add(edit.instance.id);
      return { ok: true, connectivityChanged: true };
    }
    case "remove_instance": {
      const index = draft.instances.findIndex(
        (candidate) => candidate.id === edit.instanceId,
      );
      if (index < 0) {
        return {
          ok: false,
          rejection: reject(
            "OBJECT_NOT_FOUND",
            `Instance does not exist: ${edit.instanceId}`,
            [],
            [edit.instanceId],
          ),
        };
      }
      const referenced =
        draft.nets.some((net) =>
          net.terminals.some(
            (terminal) => terminal.instanceId === edit.instanceId,
          ),
        ) ||
        draft.noConnects.some(
          (noConnect) =>
            noConnect.endpoint.kind === "terminal" &&
            noConnect.endpoint.instanceId === edit.instanceId,
        ) ||
        draft.annotations.some(
          (annotation) =>
            annotation.anchor.kind === "object" &&
            annotation.anchor.objectId === edit.instanceId,
        ) ||
        draft.layoutGroups.some((group) =>
          group.objectIds.includes(edit.instanceId),
        ) ||
        draft.constraints.some((constraint) =>
          constraint.objectIds.includes(edit.instanceId),
        ) ||
        (draft.inductorCouplings ?? []).some((coupling) =>
          coupling.members.some(
            (member) => member.instanceId === edit.instanceId,
          ),
        );
      if (referenced) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            `Instance is still connected or referenced: ${edit.instanceId}`,
          ),
        };
      }
      const ownerNetIds = removeConnectivityEvidenceOwnedBy(
        draft,
        new Set([edit.instanceId]),
        changedObjectIds,
      );
      draft.instances.splice(index, 1);
      if (draft.instanceGroups) {
        const retained = draft.instanceGroups.flatMap((group) => {
          if (!group.memberIds.includes(edit.instanceId)) return [group];
          changedObjectIds.add(group.id);
          const memberIds = group.memberIds.filter(
            (id) => id !== edit.instanceId,
          );
          return memberIds.length >= 2 ? [{ ...group, memberIds }] : [];
        });
        if (retained.length) draft.instanceGroups = retained;
        else delete draft.instanceGroups;
      }
      changedObjectIds.add(edit.instanceId);
      for (const netId of ownerNetIds) deferNetPrune(netId);
      return { ok: true, connectivityChanged: true };
    }
    case "add_no_connect": {
      const idExists = [
        ...draft.instances,
        ...draft.nets,
        ...draft.routes,
        ...draft.junctions,
        ...draft.noConnects,
        ...draft.annotations,
        ...draft.layoutGroups,
        ...draft.constraints,
        ...(draft.inductorCouplings ?? []),
      ].some((candidate) => candidate.id === edit.noConnect.id);
      if (idExists) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            `Object ID already exists: ${edit.noConnect.id}`,
          ),
        };
      }
      draft.noConnects.push(NoConnectSchema.parse(edit.noConnect));
      changedObjectIds.add(edit.noConnect.id);
      return { ok: true, connectivityChanged: true };
    }
    case "remove_no_connect": {
      const index = draft.noConnects.findIndex(
        (candidate) => candidate.id === edit.noConnectId,
      );
      if (index < 0) {
        return {
          ok: false,
          rejection: reject(
            "OBJECT_NOT_FOUND",
            `NoConnect does not exist: ${edit.noConnectId}`,
            [],
            [edit.noConnectId],
          ),
        };
      }
      draft.noConnects.splice(index, 1);
      changedObjectIds.add(edit.noConnectId);
      return { ok: true, connectivityChanged: true };
    }
    case "set_instance_symbol": {
      const instance = draft.instances.find(
        (candidate) => candidate.id === edit.instanceId,
      );
      if (!instance) {
        return {
          ok: false,
          rejection: reject(
            "OBJECT_NOT_FOUND",
            `Instance does not exist: ${edit.instanceId}`,
            [],
            [edit.instanceId],
          ),
        };
      }
      const lockOwner = lockedLayoutOwner(draft, edit.instanceId);
      if (lockOwner) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            `Instance ${edit.instanceId} is locked by layout intent ${lockOwner}`,
          ),
        };
      }
      if (!resolver) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_CONTEXT_REQUIRED",
            "Symbol edits require a Symbol Resolver",
          ),
        };
      }
      const couplingRefusal = coupledInductorSwapRefusal(
        draft,
        edit.instanceId,
        edit.symbolId,
      );
      if (couplingRefusal)
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            couplingRefusal,
            [],
            [edit.instanceId],
          ),
        };
      const symbolVariantId = edit.symbolVariantId ?? undefined;
      const resolved = resolver.resolve(edit.symbolId, symbolVariantId);
      if (!resolved) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            `Symbol or variant does not exist: ${edit.symbolId}${symbolVariantId ? `/${symbolVariantId}` : ""}`,
          ),
        };
      }
      const targetPins = new Set(
        resolved.definition.pins.map((pin) => pin.name),
      );
      const pinMap = edit.pinMap ?? {};
      if (
        instance.netlist?.binding?.kind === "subcircuit" &&
        instance.importProvenance?.terminalMapping
      ) {
        instance.importProvenance.terminalMapping =
          instance.importProvenance.terminalMapping.filter((terminal) =>
            targetPins.has(pinMap[terminal.pinName] ?? terminal.pinName),
          );
      }
      const currentPins = new Set(
        draft.nets.flatMap((net) =>
          net.terminals
            .filter((terminal) => terminal.instanceId === edit.instanceId)
            .map((terminal) => terminal.pinName),
        ),
      );
      for (const route of draft.routes) {
        for (const endpoint of routeEndpoints(route)) {
          if (
            endpoint.kind === "terminal" &&
            endpoint.instanceId === edit.instanceId
          ) {
            currentPins.add(endpoint.pinName);
          }
        }
      }
      for (const noConnect of draft.noConnects) {
        if (noConnect.endpoint.instanceId === edit.instanceId) {
          currentPins.add(noConnect.endpoint.pinName);
        }
      }
      for (const terminal of instance.importProvenance?.terminalMapping ?? []) {
        currentPins.add(terminal.pinName);
      }
      for (const sourcePin of Object.keys(pinMap)) {
        if (!currentPins.has(sourcePin)) {
          return {
            ok: false,
            rejection: reject(
              "EDIT_PRECONDITION",
              `Pin map source is not connected or routed: ${edit.instanceId}.${sourcePin}`,
            ),
          };
        }
      }
      const memberMap = edit.memberMap ?? {};
      for (const sourcePin of Object.keys(memberMap)) {
        if (!currentPins.has(sourcePin)) {
          return {
            ok: false,
            rejection: reject(
              "EDIT_PRECONDITION",
              `Member map source is not connected or routed: ${edit.instanceId}.${sourcePin}`,
            ),
          };
        }
      }
      // A contact keeps its Net under the new symbol: its member identity
      // follows the map, then its pin name.
      const follow = (end: {
        pinName: string;
        memberId?: string | undefined;
      }) => {
        const memberId = end.memberId && memberMap[end.pinName]?.[end.memberId];
        if (memberId) end.memberId = memberId;
        end.pinName = pinMap[end.pinName] ?? end.pinName;
      };
      const mappedPins = new Map<string, string>();
      for (const sourcePin of currentPins) {
        const targetPin = pinMap[sourcePin] ?? sourcePin;
        if (!targetPins.has(targetPin)) {
          return {
            ok: false,
            rejection: reject(
              "EDIT_PRECONDITION",
              `Target symbol pin does not exist: ${edit.instanceId}.${targetPin}`,
            ),
          };
        }
        const previousSource = mappedPins.get(targetPin);
        if (previousSource && previousSource !== sourcePin) {
          const ownerNetIds = new Set(
            draft.nets.flatMap((net) =>
              net.terminals.some(
                (terminal) =>
                  terminal.instanceId === edit.instanceId &&
                  (terminal.pinName === previousSource ||
                    terminal.pinName === sourcePin),
              )
                ? [net.id]
                : [],
            ),
          );
          if (ownerNetIds.size > 1) {
            return {
              ok: false,
              rejection: reject(
                "EDIT_PRECONDITION",
                `Pin map aliases ${previousSource} and ${sourcePin} to ${targetPin} before their Nets are merged`,
              ),
            };
          }
        }
        mappedPins.set(targetPin, sourcePin);
      }
      // A symbol hides a pin only where nothing is drawn to it: a wire or a
      // No Connect mark on a block's shown supply stays until removed
      // (#1833).
      const drawn = new Set(drawnPinNames(resolved));
      const hides = (pinName: string) => !drawn.has(pinMap[pinName] ?? pinName);
      const wired = draft.routes
        .flatMap(routeEndpoints)
        .find(
          (endpoint) =>
            endpoint.kind === "terminal" &&
            endpoint.instanceId === edit.instanceId &&
            hides(endpoint.pinName),
        );
      const marked = draft.noConnects.find(
        (noConnect) =>
          noConnect.endpoint.instanceId === edit.instanceId &&
          hides(noConnect.endpoint.pinName),
      );
      const covered =
        wired?.kind === "terminal"
          ? { pinName: wired.pinName, what: "a wire", undo: "disconnect it" }
          : marked
            ? {
                pinName: marked.endpoint.pinName,
                what: "a No Connect mark",
                undo: "remove it",
              }
            : undefined;
      if (covered) {
        const pin = `${instance.reference ?? instance.id}.${pinMap[covered.pinName] ?? covered.pinName}`;
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            `${pin} has ${covered.what}; ${covered.undo} before its pin is hidden`,
            [],
            [edit.instanceId],
          ),
        };
      }
      // A supply whose Net Properties chose stays hidden until set back to
      // Auto: drawn, it would show no wire to the Net it joins (#1833).
      const before = resolver.resolve(
        instance.symbolId,
        instance.symbolVariantId,
      );
      const wasDrawn = new Set(before ? drawnPinNames(before) : []);
      const chosen = propertyBoundOptionalPins(
        draft,
        edit.instanceId,
        wasDrawn,
        resolved,
        pinMap,
      )[0];
      if (chosen)
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            `${instance.reference ?? instance.id}.${chosen} has its Net set in Properties; set it to Auto before its pin is drawn`,
            [],
            [edit.instanceId],
          ),
        };
      for (const net of draft.nets) {
        let changed = false;
        for (const terminal of net.terminals) {
          if (terminal.instanceId !== edit.instanceId) continue;
          follow(terminal);
          changed = true;
        }
        if (changed) changedObjectIds.add(net.id);
        if (changed) {
          // Two members of one bus pin may share a Net; each stays.
          net.terminals = net.terminals.filter(
            (terminal, index, terminals) =>
              terminals.findIndex(
                (candidate) =>
                  candidate.instanceId === terminal.instanceId &&
                  candidate.pinName === terminal.pinName &&
                  candidate.memberId === terminal.memberId,
              ) === index,
          );
        }
      }
      for (const route of draft.routes) {
        let changed = false;
        for (const [side, endpoint] of [
          ["start", route.start],
          ["end", routeEnd(route)],
        ] as const) {
          if (
            endpoint.kind !== "terminal" ||
            endpoint.instanceId !== edit.instanceId
          )
            continue;
          // A whole-bus wire maps its lanes to the pin's members at each end.
          const lanes = memberMap[endpoint.pinName] ?? {};
          for (const lane of route.members ?? [])
            if (side === "start")
              lane.startMemberId =
                lanes[lane.startMemberId] ?? lane.startMemberId;
            else lane.endMemberId = lanes[lane.endMemberId] ?? lane.endMemberId;
          follow(endpoint);
          changed = true;
        }
        if (changed) changedObjectIds.add(route.id);
      }
      for (const noConnect of draft.noConnects) {
        if (noConnect.endpoint.instanceId !== edit.instanceId) continue;
        follow(noConnect.endpoint);
        changedObjectIds.add(noConnect.id);
      }
      if (instance.importProvenance?.terminalMapping) {
        instance.importProvenance.terminalMapping =
          instance.importProvenance.terminalMapping.map((terminal) => ({
            ...terminal,
            pinName: pinMap[terminal.pinName] ?? terminal.pinName,
          }));
      }
      remapCoupledInductorDots(
        draft,
        instance.id,
        instance.symbolId,
        edit.symbolId,
        pinMap,
        changedObjectIds,
      );
      instance.symbolId = edit.symbolId;
      if (instance.bodyFill && !symbolDeclaresBodyFill(resolved.definition))
        delete instance.bodyFill;
      if (symbolVariantId === undefined) delete instance.symbolVariantId;
      else instance.symbolVariantId = symbolVariantId;
      changedObjectIds.add(instance.id);
      return { ok: true, connectivityChanged: false };
    }
  }
}
