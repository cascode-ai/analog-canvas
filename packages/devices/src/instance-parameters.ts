import type { CircuitProject, ExternalSubcircuitDefinition } from "@icm/model";

import type {
  DeviceDescriptor,
  DeviceParameterDefinition,
} from "./contract.js";
import { deviceDescriptor, subcircuitDescriptor } from "./registry.js";
import {
  builtInModelContract,
  type BuiltInModelContract,
} from "./built-in-model-contracts.js";
import {
  instanceEvidence,
  namesModelOutsideSources,
  type EvidenceOwner,
} from "./instance-evidence.js";
import { mosJunctionParameters } from "./mos-junction-parameters.js";
import {
  resolveReviewedExternalBinding,
  reviewedExternalDefinitionBinding,
  type ReviewedExternalDeviceBinding,
} from "./reviewed-external.js";

/**
 * The part of an Instance this needs. Structural, so an Agent Snapshot's
 * Instance qualifies as well as a Project's.
 */
export interface ParameterOwner extends EvidenceOwner {
  readonly symbolId: string;
  readonly netlist?:
    | {
        readonly binding?:
          | {
              readonly kind?: unknown;
              readonly definitionId?: unknown;
              readonly name?: unknown;
              readonly childDocumentId?: unknown;
            }
          | undefined;
      }
    | null
    | undefined;
}

/** The parameters an Instance's model owns. */
export interface InstanceParameterContract {
  readonly definitions: readonly DeviceParameterDefinition[];
  /** Implementation availability belongs to the selected master, not its artwork. */
  readonly model?: BuiltInModelContract;
  /**
   * Names beyond `definitions` stay authored. An unverified model reports
   * them together as information.
   */
  readonly open: boolean;
  /** The available model facts cover only the names in `definitions`. */
  readonly unverified?: true;
  /** Definitions are formal parameters eligible for explicit drawing labels. */
  readonly formal?: true;
}

function isReviewedMosInterface(definition: {
  readonly name: string;
  readonly terminals: readonly { readonly name: string }[];
}): boolean {
  return (
    resolveReviewedExternalBinding(
      definition.name,
      definition.terminals.map(({ name }) => name),
    )?.deviceClass === "mos"
  );
}

/** A source-backed declaration gives the complete public call interface. */
function sourceDeclaresExternalFormals(
  definition: ExternalSubcircuitDefinition | undefined,
): boolean {
  return (
    definition?.implementation?.kind === "source" &&
    definition.interfaceStatus === "declared"
  );
}

const formalDefinitions = (
  parameters: readonly { name: string; defaultValue?: string | undefined }[],
) =>
  parameters.map((p): DeviceParameterDefinition => ({
    name: p.name,
    label: p.name,
    required: p.defaultValue === undefined,
    editor: "text",
    placeholder: p.defaultValue ?? "Required",
    displayRole: "none",
    help:
      p.defaultValue === undefined
        ? "This definition requires an instance value."
        : `Inherited: ${p.defaultValue}. Empty uses the definition default.`,
    ...(p.defaultValue !== undefined ? { defaultValue: p.defaultValue } : {}),
  }));

/** The selected external declaration owns both editor and netlist call arguments. */
export function externalCallParameterContract(
  definition: ExternalSubcircuitDefinition | undefined,
  reviewed: ReviewedExternalDeviceBinding | undefined,
  descriptor: DeviceDescriptor | undefined,
): InstanceParameterContract {
  if (reviewed) {
    if (reviewed.deviceClass === "mos")
      return {
        definitions: reviewed.parameters,
        open: true,
        unverified: true,
      };
    const definitions: readonly DeviceParameterDefinition[] =
      reviewed.parameters.some((p) => p.alsoParallelM)
        ? [
            ...reviewed.parameters,
            {
              name: "m",
              label: "M",
              required: false,
              editor: "text",
              displayRole: "none",
              placeholder: "Call multiplier",
              help: "Independent native call multiplier; omission follows the wrapper count.",
              authoringVisibility: "compatibility",
            },
          ]
        : reviewed.parameters;
    return { definitions, open: false };
  }
  const sourceDeclaresMosParameters =
    definition?.implementation !== undefined &&
    (descriptor?.deviceClass === "mos" || isReviewedMosInterface(definition));
  return {
    definitions: definition
      ? formalDefinitions(definition.formalParameters)
      : (descriptor?.parameters ?? []),
    open:
      !sourceDeclaresMosParameters &&
      !sourceDeclaresExternalFormals(definition),
    ...(definition ? { formal: true } : {}),
  };
}

/** Explicit authored bindings win over the Symbol's default black-box master. */
export function instanceBuiltInSubcircuit(
  project: Partial<Pick<CircuitProject, "componentDefinitions">>,
  instance: ParameterOwner,
) {
  const binding = instance.netlist?.binding;
  if (binding && binding.kind !== "unresolved-subcircuit") return undefined;
  return subcircuitDescriptor(
    instance.symbolId,
    project.componentDefinitions
      ? { componentDefinitions: project.componentDefinitions }
      : undefined,
  );
}

/**
 * Which parameters an Instance may carry, decided the way export decides it.
 *
 * - A reviewed PDK binding owns its parameters: a SKY130 resistor takes `w`,
 *   `l` and `mult`, not the built-in resistor's `value`.
 * - A MOS wrapper with a source checks its declared formal parameters.
 *   Other external subcircuits and Cells offer formal parameters for editing.
 * - An unresolved registered master offers the shared built-in model facts;
 *   an unknown target does not inherit model facts from its artwork.
 * - Any other Instance has its built-in descriptor.
 *
 * Undefined when nothing describes the Instance's parameters: a custom,
 * imported or PDK symbol outside the registry.
 */
export function instanceParameterContract(
  project: Partial<
    Pick<
      CircuitProject,
      | "componentDefinitions"
      | "externalSubcircuitDefinitions"
      | "documents"
      | "source"
    >
  >,
  instance: ParameterOwner,
): InstanceParameterContract | undefined {
  const descriptor = deviceDescriptor(
    instance.symbolId,
    project.componentDefinitions
      ? { componentDefinitions: project.componentDefinitions }
      : undefined,
  );
  const binding = instance.netlist?.binding;
  if (binding?.kind === "external-subcircuit") {
    const definitionId = binding.definitionId;
    const definition = project.externalSubcircuitDefinitions?.find(
      (candidate) => candidate.id === definitionId,
    );
    const reviewed = reviewedExternalDefinitionBinding(
      definition,
      instance.symbolId,
    );
    return externalCallParameterContract(definition, reviewed, descriptor);
  }
  if (binding?.kind === "subcircuit") {
    const definition = project.documents?.find(
      (d) => d.id === binding.childDocumentId,
    )?.netlist;
    return definition
      ? {
          definitions: formalDefinitions(definition.formalParameters),
          open: false,
          formal: true,
        }
      : { definitions: descriptor?.parameters ?? [], open: true };
  }
  const subcircuit = instanceBuiltInSubcircuit(project, instance);
  const target =
    binding?.kind === "unresolved-subcircuit"
      ? binding.name
      : !binding
        ? subcircuit?.target
        : undefined;
  const model =
    typeof target === "string" && subcircuit
      ? builtInModelContract(target)
      : undefined;
  if (model)
    return {
      definitions: model.parameters,
      open: model.family !== "comparator" && model.implementation !== "delay",
      model,
    };
  if (binding?.kind === "unresolved-subcircuit")
    return { definitions: descriptor?.parameters ?? [], open: true };
  const parameters = descriptor?.parameters;
  const definitions =
    binding?.kind === "model" && descriptor?.deviceClass === "mos"
      ? [
          ...descriptor.parameters,
          ...mosJunctionParameters.filter(
            ({ name }) =>
              !descriptor.parameters.some((p) => p.name.toLowerCase() === name),
          ),
        ]
      : parameters;
  // Check the known instance parameters of a model declared outside its sources.
  if (
    binding?.kind === "model" &&
    namesModelOutsideSources(instanceEvidence(project, instance))
  )
    return {
      definitions: definitions ?? [],
      open: true,
      unverified: true,
    };
  return definitions ? { definitions, open: false } : undefined;
}
