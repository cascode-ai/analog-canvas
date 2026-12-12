import type { SymbolResolver } from "@icm/symbols";
import {
  createReferenceIndex,
  deviceDescriptor,
  referenceIssuesForInstance,
  referencePolicyForInstance,
  type ReferenceIndex,
} from "@icm/devices";
import {
  equalJsonValue,
  isFrozenSnapshot,
  isPowerMarkerSymbol,
  type InstanceNetlistData,
  type SchematicDocument,
} from "@icm/model";

import type { EditTransaction } from "./edit-schema.js";
import { writableDraftRow } from "./local-transaction-draft.js";
import type { EditMutationOutcome, RejectEdit } from "./transaction-domain.js";
import {
  refreshInstanceReferenceAnnotation,
  refreshInstanceValueAnnotation,
} from "./transaction-instance-annotations.js";

function remainingPlacementDefaults(
  netlist: InstanceNetlistData,
  set: Record<string, string>,
  unset: readonly string[],
): InstanceNetlistData["placementDefaults"] {
  const defaults = netlist.placementDefaults;
  if (!defaults) return undefined;
  const edited = new Set(
    [
      ...Object.keys(set),
      ...unset.filter((name) => Object.hasOwn(netlist.parameters, name)),
    ].map((name) => name.toLowerCase()),
  );
  const remaining = defaults.filter((name) => !edited.has(name));
  if (remaining.length === defaults.length) return defaults;
  return remaining.length ? remaining : undefined;
}

type InstanceNetlistEdit = Extract<
  EditTransaction["edits"][number],
  {
    kind:
      | "patch_instance_netlist_parameters"
      | "set_instance_reference"
      | "set_instance_binding"
      | "set_instance_netlist"
      | "bulk_patch_instance_netlist";
  }
>;

export interface InstanceNetlistEditContext {
  resolver?: SymbolResolver | undefined;
  draft: SchematicDocument;
  changedObjectIds: Set<string>;
  reject: RejectEdit;
  references?: ReturnType<typeof createReferenceValidationCache>;
}

/** Scoped to one mutable draft. Parameters do not change Reference authority. */
export function createReferenceValidationCache(draft: SchematicDocument) {
  let index: ReferenceIndex | undefined;
  return {
    invalidate() {
      index = undefined;
    },
    read(instanceId: string) {
      const instance = draft.instances.find((item) => item.id === instanceId);
      const policy = instance && referencePolicyForInstance(instance);
      const previous = index?.policyByInstanceId.get(instanceId);
      if (
        !index ||
        policy?.kind !== previous?.kind ||
        (policy?.kind === "required" &&
          previous?.kind === "required" &&
          policy.prefix !== previous.prefix)
      )
        index = createReferenceIndex(draft);
      return index;
    },
  };
}

export type InstanceNetlistEditOutcome = EditMutationOutcome;

export function referencePolicyFailure(
  draft: SchematicDocument,
  instanceId: string,
  references?: InstanceNetlistEditContext["references"],
): string | null {
  const issue = referenceIssuesForInstance(
    references?.read(instanceId) ?? createReferenceIndex(draft),
    instanceId,
  )[0];
  if (!issue) return null;
  switch (issue.code) {
    case "MISSING_REFERENCE":
      return "This component requires an Instance Reference";
    case "WRONG_REFERENCE_PREFIX":
      return `Reference ${issue.reference} does not match this component prefix ${issue.expectedPrefix}`;
    case "DUPLICATE_REFERENCE":
      return `Reference ${issue.reference} is already used by ${issue.otherInstanceId}. Use display alias to show the same text without renaming the device.`;
  }
}

export function applyInstanceNetlistEdit(
  edit: InstanceNetlistEdit,
  context: InstanceNetlistEditContext,
): InstanceNetlistEditOutcome {
  const { draft, changedObjectIds, reject, resolver } = context;

  switch (edit.kind) {
    case "patch_instance_netlist_parameters": {
      const instanceIndex = draft.instances.findIndex(
        (candidate) => candidate.id === edit.instanceId,
      );
      const instance = draft.instances[instanceIndex];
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
      const set = edit.set ?? {};
      const unset = edit.unset ?? [];
      if (
        Object.keys(set).length === 0 &&
        unset.length === 0 &&
        edit.placementDefaults === undefined
      ) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            "Netlist parameter patch must set or unset at least one parameter",
            [],
            [edit.instanceId],
          ),
        };
      }
      const duplicateUnset = new Set(unset);
      if (duplicateUnset.size !== unset.length) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            "Netlist parameter patch cannot unset the same parameter more than once",
            [],
            [edit.instanceId],
          ),
        };
      }
      const conflictingKey = Object.keys(set).find((key) =>
        duplicateUnset.has(key),
      );
      if (conflictingKey) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            `Netlist parameter patch cannot set and unset ${conflictingKey}`,
            [],
            [edit.instanceId],
          ),
        };
      }
      const netlist = instance.netlist;
      if (!netlist) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            "Netlist parameter patch requires an instance netlist record",
            [],
            [edit.instanceId],
          ),
        };
      }
      const nextParameters = { ...netlist.parameters };
      for (const key of unset) delete nextParameters[key];
      for (const [key, value] of Object.entries(set)) {
        nextParameters[key] = value;
      }
      const namesByFoldedName = new Map<string, string>();
      for (const name of Object.keys(nextParameters)) {
        const foldedName = name.toLowerCase();
        const prior = namesByFoldedName.get(foldedName);
        if (prior && prior !== name) {
          return {
            ok: false,
            rejection: reject(
              "EDIT_PRECONDITION",
              `Netlist parameter ${name} duplicates ${prior} under case folding`,
              [],
              [edit.instanceId],
            ),
          };
        }
        namesByFoldedName.set(foldedName, name);
      }
      const authoredDefaults = edit.placementDefaults;
      if (
        authoredDefaults &&
        ((authoredDefaults.length > 0 &&
          deviceDescriptor(instance.symbolId)?.deviceClass !== "mos") ||
          new Set(authoredDefaults).size !== authoredDefaults.length ||
          authoredDefaults.some((name) => !namesByFoldedName.has(name)))
      ) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            "Placement defaults must name distinct retained MOS parameters",
            [],
            [edit.instanceId],
          ),
        };
      }
      const placementDefaults =
        authoredDefaults === undefined
          ? remainingPlacementDefaults(netlist, set, unset)
          : authoredDefaults.length
            ? authoredDefaults
            : undefined;
      const changed =
        !equalJsonValue(placementDefaults, netlist.placementDefaults) ||
        Object.keys(nextParameters).length !==
          Object.keys(netlist.parameters).length ||
        Object.entries(nextParameters).some(
          ([key, value]) => netlist.parameters[key] !== value,
        );
      if (!changed) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            "Netlist parameter patch does not change the instance",
            [],
            [edit.instanceId],
          ),
        };
      }
      const before: SchematicDocument["instances"][number] = isFrozenSnapshot(
        instance,
      )
        ? instance
        : structuredClone(instance);
      const writable = writableDraftRow(
        draft,
        draft.instances,
        instance,
        instanceIndex,
      );
      const { placementDefaults: _previousDefaults, ...facts } = netlist;
      writable.netlist = {
        ...facts,
        parameters: nextParameters,
        ...(placementDefaults ? { placementDefaults } : {}),
      };
      refreshInstanceValueAnnotation(
        draft,
        before,
        edit.instanceId,
        changedObjectIds,
        resolver,
      );
      changedObjectIds.add(edit.instanceId);
      return { ok: true, connectivityChanged: false };
    }
    case "set_instance_reference": {
      const instanceIndex = draft.instances.findIndex(
        (candidate) => candidate.id === edit.instanceId,
      );
      const instance = draft.instances[instanceIndex];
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
      if (
        draft.netlist?.terminals.some((terminal) =>
          terminal.interfaceInstanceIds.includes(instance.id),
        )
      ) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            "A formal Cell Pin is identified by its Cell terminal name, not an Instance reference",
            [],
            [instance.id],
          ),
        };
      }
      if (isPowerMarkerSymbol(instance.symbolId)) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            "A power marker is identified by its visible Net name, not an Instance reference",
            [],
            [instance.id],
          ),
        };
      }
      if (instance.reference === edit.reference) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            "Reference edit does not change the instance",
            [],
            [edit.instanceId],
          ),
        };
      }
      const before: SchematicDocument["instances"][number] = isFrozenSnapshot(
        instance,
      )
        ? instance
        : structuredClone(instance);
      const writable = writableDraftRow(
        draft,
        draft.instances,
        instance,
        instanceIndex,
      );
      writable.reference = edit.reference;
      context.references?.invalidate();
      const failure = referencePolicyFailure(
        draft,
        instance.id,
        context.references,
      );
      if (failure) {
        return {
          ok: false,
          rejection: reject("EDIT_PRECONDITION", failure, [], [instance.id]),
        };
      }
      refreshInstanceReferenceAnnotation(
        draft,
        before,
        instance.id,
        changedObjectIds,
      );
      changedObjectIds.add(instance.id);
      return { ok: true, connectivityChanged: false };
    }
    case "set_instance_binding": {
      const instance = draft.instances.find(
        (candidate) => candidate.id === edit.instanceId,
      );
      if (!instance?.netlist) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            "Binding edit requires an instance netlist record",
            [],
            [edit.instanceId],
          ),
        };
      }
      const before = structuredClone(instance);
      const current = instance.netlist.binding ?? null;
      if (
        equalJsonValue(current, edit.binding) &&
        !instance.netlist.followGlobal
      ) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            "Binding edit does not change the instance",
            [],
            [edit.instanceId],
          ),
        };
      }
      delete instance.netlist.followGlobal;
      if (edit.binding)
        instance.netlist.binding = structuredClone(edit.binding);
      else delete instance.netlist.binding;
      const failure = referencePolicyFailure(
        draft,
        instance.id,
        context.references,
      );
      if (failure) {
        return {
          ok: false,
          rejection: reject("EDIT_PRECONDITION", failure, [], [instance.id]),
        };
      }
      refreshInstanceValueAnnotation(
        draft,
        before,
        edit.instanceId,
        changedObjectIds,
        resolver,
      );
      changedObjectIds.add(edit.instanceId);
      return { ok: true, connectivityChanged: true };
    }
    case "set_instance_netlist": {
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
      if (instance.netlist && equalJsonValue(instance.netlist, edit.netlist)) {
        return {
          ok: false,
          rejection: reject(
            "EDIT_PRECONDITION",
            "Netlist edit does not change the instance",
            [],
            [edit.instanceId],
          ),
        };
      }
      const before: SchematicDocument["instances"][number] =
        structuredClone(instance);
      instance.netlist = structuredClone(edit.netlist);
      const failure = referencePolicyFailure(
        draft,
        instance.id,
        context.references,
      );
      if (failure) {
        return {
          ok: false,
          rejection: reject("EDIT_PRECONDITION", failure, [], [instance.id]),
        };
      }
      refreshInstanceValueAnnotation(
        draft,
        before,
        edit.instanceId,
        changedObjectIds,
        resolver,
      );
      changedObjectIds.add(edit.instanceId);
      return { ok: true, connectivityChanged: true };
    }
    case "bulk_patch_instance_netlist": {
      if (edit.assignments.some((item) => item.reference !== undefined))
        context.references?.invalidate();
      const assignedIds = new Set<string>();
      let connectivityChanged = false;
      for (const assignment of edit.assignments) {
        if (assignedIds.has(assignment.instanceId)) {
          return {
            ok: false,
            rejection: reject(
              "EDIT_PRECONDITION",
              `Bulk netlist patch repeats instance ${assignment.instanceId}`,
              [],
              [assignment.instanceId],
            ),
          };
        }
        assignedIds.add(assignment.instanceId);
        const instance = draft.instances.find(
          (candidate) => candidate.id === assignment.instanceId,
        );
        if (!instance?.netlist) {
          return {
            ok: false,
            rejection: reject(
              "EDIT_PRECONDITION",
              `Bulk netlist patch requires a netlist record: ${assignment.instanceId}`,
              [],
              [assignment.instanceId],
            ),
          };
        }
        const before: SchematicDocument["instances"][number] =
          structuredClone(instance);
        let changed = false;
        let parametersChanged = false;
        if (
          assignment.reference !== undefined &&
          instance.reference !== assignment.reference
        ) {
          instance.reference = assignment.reference;
          changed = true;
        }
        if (assignment.binding !== undefined) {
          if (instance.netlist.followGlobal) {
            delete instance.netlist.followGlobal;
            changed = true;
          }
          const current = instance.netlist.binding ?? null;
          if (!equalJsonValue(current, assignment.binding)) {
            if (assignment.binding) {
              instance.netlist.binding = structuredClone(assignment.binding);
            } else {
              delete instance.netlist.binding;
            }
            changed = true;
            connectivityChanged = true;
          }
        }
        const set = assignment.set ?? {};
        const unset = assignment.unset ?? [];
        const unsetNames = new Set(unset.map((name) => name.toLowerCase()));
        if (unsetNames.size !== unset.length) {
          return {
            ok: false,
            rejection: reject(
              "EDIT_PRECONDITION",
              `Bulk netlist patch repeats an unset parameter on ${instance.id}`,
              [],
              [instance.id],
            ),
          };
        }
        const conflictingKey = Object.keys(set).find((key) =>
          unsetNames.has(key.toLowerCase()),
        );
        if (conflictingKey) {
          return {
            ok: false,
            rejection: reject(
              "EDIT_PRECONDITION",
              `Bulk netlist patch cannot set and unset ${conflictingKey}`,
              [],
              [instance.id],
            ),
          };
        }
        if (Object.keys(set).length > 0 || unset.length > 0) {
          const nextParameters = { ...instance.netlist.parameters };
          for (const key of unset) delete nextParameters[key];
          for (const [key, value] of Object.entries(set)) {
            nextParameters[key] = value;
          }
          const namesByFoldedName = new Map<string, string>();
          for (const name of Object.keys(nextParameters)) {
            const folded = name.toLowerCase();
            const prior = namesByFoldedName.get(folded);
            if (prior && prior !== name) {
              return {
                ok: false,
                rejection: reject(
                  "EDIT_PRECONDITION",
                  `Netlist parameter ${name} duplicates ${prior} under case folding`,
                  [],
                  [instance.id],
                ),
              };
            }
            namesByFoldedName.set(folded, name);
          }
          const placementDefaults = remainingPlacementDefaults(
            instance.netlist,
            set,
            unset,
          );
          parametersChanged =
            placementDefaults !== instance.netlist.placementDefaults ||
            Object.keys(nextParameters).length !==
              Object.keys(instance.netlist.parameters).length ||
            Object.entries(nextParameters).some(
              ([key, value]) => instance.netlist!.parameters[key] !== value,
            );
          if (parametersChanged) {
            instance.netlist.parameters = nextParameters;
            if (placementDefaults)
              instance.netlist.placementDefaults = placementDefaults;
            else delete instance.netlist.placementDefaults;
            changed = true;
          }
        }
        if (!changed) {
          return {
            ok: false,
            rejection: reject(
              "EDIT_PRECONDITION",
              `Bulk netlist patch does not change ${instance.id}`,
              [],
              [instance.id],
            ),
          };
        }
        if (parametersChanged) {
          refreshInstanceValueAnnotation(
            draft,
            before,
            instance.id,
            changedObjectIds,
            resolver,
          );
        }
        refreshInstanceReferenceAnnotation(
          draft,
          before,
          instance.id,
          changedObjectIds,
        );
        changedObjectIds.add(instance.id);
      }
      for (const instanceId of assignedIds) {
        const failure = referencePolicyFailure(
          draft,
          instanceId,
          context.references,
        );
        if (failure) {
          return {
            ok: false,
            rejection: reject("EDIT_PRECONDITION", failure, [], [instanceId]),
          };
        }
      }
      return { ok: true, connectivityChanged };
    }
  }
}
