import { z } from "zod";
import { NetlistSettingsSchema } from "./netlist-settings.js";
import { cellSymbolPinContainmentProblems } from "../cell-symbol-layout.js";
import {
  ComponentDefinitionSchema,
  ComponentLibraryOriginSchema,
} from "./component-definition.js";

import {
  CURRENT_MODEL_SCHEMA_VERSION,
  MAX_FORMAL_PARAMETERS,
  MAX_PART_TERMINALS,
  StableIdSchema,
} from "./common.js";
import { SourceManifestSchema, SymbolLibraryLockSchema } from "./source.js";
import { SchematicDocumentSchema } from "./document.js";
import { CellSymbolPresentationSchema } from "./presentation.js";
import { ProjectSimulationFolderSchema } from "./simulation-source.js";
import { ProjectModelSourceSchema } from "./model-source.js";
import { isValidatedCell } from "../validated-cells.js";
import { reportDuplicateIds } from "./validation.js";
import {
  externalSubcircuitPorts,
  projectCellInterface,
} from "../cell-interface-projection.js";
import { foldNetName } from "../net-name.js";
import { cellPinsByUsualName } from "../part-pin-names.js";
import { hierarchicalSymbolId } from "../ids.js";
import { equalJsonValue } from "../json-equal.js";
import { circuitComponentIssues } from "../circuit-component.js";
import { signalMemberIssues } from "./connectivity.js";
export const ComponentAuthoringDraftSchema = z.strictObject({
  id: StableIdSchema,
  text: z.string().max(1_048_576),
  baselineSymbolId: StableIdSchema.optional(),
  // A public-library authoring snapshot is private, non-executable Project state.
  library: z
    .strictObject({
      componentId: StableIdSchema,
      revision: z.number().int().positive(),
    })
    .optional(),
  target: z
    .strictObject({
      documentId: StableIdSchema,
      instanceId: StableIdSchema,
      expectedSymbolId: StableIdSchema,
    })
    .optional(),
});
export type ComponentAuthoringDraft = z.infer<
  typeof ComponentAuthoringDraftSchema
>;

const ExternalSubcircuitTerminalSchema = z
  .strictObject({
    /** Stable interface identity. Name and presentation may change independently. */
    id: StableIdSchema,
    name: z.string().min(1).max(128),
    direction: z.enum(["input", "output", "inout", "passive"]),
    /** A bus terminal: its `name` is the signal expression, and each member,
     * in this order, is one node of the call (#2728). */
    signal: z
      .strictObject({
        members: z
          .array(
            z.strictObject({
              id: StableIdSchema,
              name: z.string().min(1).max(128),
            }),
          )
          .min(2)
          .max(256),
      })
      .optional(),
  })
  .superRefine((terminal, context) => {
    // Its name is its expression, as a bus Cell Pin's is.
    for (const { path, message } of terminal.signal
      ? signalMemberIssues(terminal.name, terminal.signal.members)
      : [])
      context.addIssue({
        code: "custom",
        message,
        path: path[0] === "expression" ? ["name"] : ["signal", ...path],
      });
  });
const ExternalSubcircuitFormalParameterSchema = z.strictObject({
  /** The native implementation supplies a nonliteral default in its own scope. */
  optional: z.literal(true).optional(),
  name: z.string().min(1).max(128),
  defaultValue: z.string().min(1).max(1024).optional(),
});
export const ExternalSubcircuitDefinitionSchema = z
  .strictObject({
    id: StableIdSchema,
    name: z.string().min(1).max(128),
    /** A captured library model emits a primitive card even without its installed package. */
    nativeDeviceClass: z.literal("diode").optional(),
    /** Automatic artwork has no captured class; publication origin belongs to its owner. */
    libraryOrigin: ComponentLibraryOriginSchema.optional(),
    terminals: z
      .array(ExternalSubcircuitTerminalSchema)
      .max(MAX_PART_TERMINALS),
    formalParameters: z
      .array(ExternalSubcircuitFormalParameterSchema)
      .max(MAX_FORMAL_PARAMETERS),
    /** Imported positional interfaces are valid, but remain visibly provisional. */
    interfaceStatus: z.enum(["declared", "inferred-positional"]),
    presentation: CellSymbolPresentationSchema.optional(),
    /** Preferred artwork for new occurrences; captured peers keep their own ID. */
    symbolId: StableIdSchema.optional(),
    implementation: z
      .discriminatedUnion("kind", [
        z.strictObject({
          kind: z.literal("source"),
          sourceId: StableIdSchema,
          entry: z.string().min(1).max(128),
        }),
        z.strictObject({
          kind: z.literal("placeholder"),
          sourceId: StableIdSchema.optional(),
        }),
      ])
      .optional(),
  })
  .superRefine((definition, context) => {
    if (
      definition.nativeDeviceClass &&
      (definition.implementation ||
        definition.interfaceStatus !== "declared" ||
        definition.terminals.length !== 2 ||
        definition.terminals.some(
          (terminal, index) =>
            terminal.name.toUpperCase() !== ["A", "K"][index],
        ))
    )
      context.addIssue({
        code: "custom",
        message:
          "A native diode model requires a declared A/K interface and a library or authored .model body",
        path: ["nativeDeviceClass"],
      });
    if (definition.presentation?.artwork)
      context.addIssue({
        code: "custom",
        message:
          "An external definition's custom artwork is a circuitBinding component, not block presentation",
        path: ["presentation", "artwork"],
      });
    for (const [index, pin] of (
      definition.presentation?.pinPlacements ?? []
    ).entries())
      if (
        !definition.terminals.some((terminal) => terminal.id === pin.terminalId)
      )
        context.addIssue({
          code: "custom",
          message: `Cell symbol placement references unknown terminal: ${pin.terminalId}`,
          path: ["presentation", "pinPlacements", index, "terminalId"],
        });
    for (const message of cellSymbolPinContainmentProblems(
      definition.terminals,
      definition.presentation,
    ))
      context.addIssue({ code: "custom", message, path: ["presentation"] });
  });

const ProjectFields = z.strictObject({
  // This is the in-memory/runtime model version. Portable Project Code is
  // decoded and encoded by @icm/project-protocol with its own version.
  schemaVersion: z.literal(CURRENT_MODEL_SCHEMA_VERSION),
  id: StableIdSchema,
  name: z.string().min(1),
  source: SourceManifestSchema,
  symbolLibrary: SymbolLibraryLockSchema,
  componentDefinitions: z.array(ComponentDefinitionSchema).max(4096).optional(),
  componentAuthoringDrafts: z
    .array(ComponentAuthoringDraftSchema)
    .max(256)
    .optional(),
  structureRevision: z.number().int().nonnegative(),
  topDocumentId: StableIdSchema,
  netlistSettings: NetlistSettingsSchema.optional(),
  documents: z.array(SchematicDocumentSchema).min(1),
  externalSubcircuitDefinitions: z
    .array(ExternalSubcircuitDefinitionSchema)
    .max(256)
    .default([]),
  /** Named authored intents. Testbench topology remains an ordinary Cell;
   * results and run receipts remain session resources. */
  simulationFolders: z.array(ProjectSimulationFolderSchema).max(64),
  modelSources: z.array(ProjectModelSourceSchema).max(256).optional(),
});

type ProjectData = z.output<typeof ProjectFields>;
type ProjectCell = ProjectData["documents"][number];

const childIdsByInstances = new WeakMap<ProjectCell["instances"], string[]>();

function retainedChildIds(cell: ProjectCell): string[] {
  const cached = childIdsByInstances.get(cell.instances);
  if (cached) return cached;
  const children: string[] = [];
  for (const instance of cell.instances) {
    const binding = instance.netlist?.binding;
    if (binding?.kind === "subcircuit") children.push(binding.childDocumentId);
  }
  childIdsByInstances.set(cell.instances, children);
  return children;
}

/** A retained Cell's cross-checks read child interfaces, external IDs, and
 * native artwork owners. Project-wide naming, ownership and cycle checks still run. */
function retainedCellChecks(
  previous: ProjectData,
  project: ProjectData,
  documents: ReadonlyMap<string, ProjectCell>,
): ((cell: ProjectCell) => string[] | undefined) | undefined {
  // A caller's member endpoints are checked against its definition's bus
  // terminals, so a Cell is retained only while every definition's terminals are.
  const externalTerminals = new Map(
    project.externalSubcircuitDefinitions.map(({ id, terminals }) => [
      id,
      terminals,
    ]),
  );
  if (
    externalTerminals.size !== previous.externalSubcircuitDefinitions.length ||
    previous.externalSubcircuitDefinitions.some(({ id, terminals }) => {
      const next = externalTerminals.get(id);
      return !next || (next !== terminals && !equalJsonValue(next, terminals));
    })
  )
    return undefined;
  const artworkOwners = (value: ProjectData) =>
    new Map(
      (value.componentDefinitions ?? []).flatMap(
        ({ symbol, circuitBinding }) =>
          circuitBinding
            ? [[symbol.id, circuitBinding.definitionId] as const]
            : [],
      ),
    );
  const previousOwners = artworkOwners(previous);
  const owners = artworkOwners(project);
  if (
    owners.size !== previousOwners.size ||
    [...previousOwners].some(([id, owner]) => owners.get(id) !== owner)
  )
    return undefined;

  const before = new Map(previous.documents.map((cell) => [cell.id, cell]));
  const checkedTargets = new Map<string, boolean>();
  function sameChildInterface(id: string): boolean {
    const known = checkedTargets.get(id);
    if (known !== undefined) return known;
    const prior = before.get(id);
    const child = documents.get(id);
    const equal =
      prior !== undefined &&
      child !== undefined &&
      equalJsonValue(child.netlist, prior.netlist);
    checkedTargets.set(id, equal);
    return equal;
  }
  return (cell) => {
    if (before.get(cell.id) !== cell) return undefined;
    const children = retainedChildIds(cell);
    return children.every(sameChildInterface) ? children : undefined;
  };
}

const checkProject =
  (previous?: ProjectData) =>
  (project: ProjectData, context: z.RefinementCtx) => {
    reportDuplicateIds(project.modelSources ?? [], "modelSources", context);
    reportDuplicateIds(
      project.componentAuthoringDrafts ?? [],
      "componentAuthoringDrafts",
      context,
    );
    for (const [
      index,
      definition,
    ] of project.externalSubcircuitDefinitions.entries()) {
      const implementation = definition.implementation;
      if (
        implementation?.sourceId &&
        !project.modelSources?.some(
          (source) => source.id === implementation.sourceId,
        )
      ) {
        context.addIssue({
          code: "custom",
          message:
            "External definition references missing Project model source",
          path: ["externalSubcircuitDefinitions", index, "implementation"],
        });
      }
    }
    const symbolIds = new Set<string>();
    for (const [index, definition] of (
      project.componentDefinitions ?? []
    ).entries()) {
      if (symbolIds.has(definition.symbol.id))
        context.addIssue({
          code: "custom",
          path: ["componentDefinitions", index, "symbol", "id"],
          message: "Duplicate local component definition",
        });
      symbolIds.add(definition.symbol.id);
    }
    const cellNames = new Set<string>();
    for (const [documentIndex, document] of project.documents.entries()) {
      const name = document.netlist?.name.toLowerCase();
      if (!name) continue;
      if (cellNames.has(name)) {
        context.addIssue({
          code: "custom",
          message: `Duplicate netlist Cell name: ${document.netlist!.name}`,
          path: ["documents", documentIndex, "netlist", "name"],
        });
      }
      cellNames.add(name);
    }
    reportDuplicateIds(project.documents, "documents", context);
    reportDuplicateIds(project.simulationFolders, "simulationFolders", context);
    const simulationFolderNames = new Set<string>();
    for (const [folderIndex, folder] of project.simulationFolders.entries()) {
      const normalized = folder.name.toLocaleLowerCase("en-US");
      if (simulationFolderNames.has(normalized)) {
        context.addIssue({
          code: "custom",
          message: `Duplicate simulation folder name: ${folder.name}`,
          path: ["simulationFolders", folderIndex, "name"],
        });
      }
      simulationFolderNames.add(normalized);
    }
    const externalSubcircuitDefinitions = project.externalSubcircuitDefinitions;
    reportDuplicateIds(
      externalSubcircuitDefinitions,
      "externalSubcircuitDefinitions",
      context,
    );
    const externalDefinitionsById = new Map<
      string,
      z.infer<typeof ExternalSubcircuitDefinitionSchema>
    >();
    const externalDefinitionNames: { name: string; nativeSpectre: boolean }[] =
      [];
    for (const [
      definitionIndex,
      definition,
    ] of externalSubcircuitDefinitions.entries()) {
      externalDefinitionsById.set(definition.id, definition);
      reportDuplicateIds(
        definition.terminals,
        `externalSubcircuitDefinitions.${definitionIndex}.terminals`,
        context,
      );
      const nativeSpectre =
        definition.implementation?.kind === "source" &&
        project.modelSources?.some(
          (source) =>
            source.id === definition.implementation?.sourceId &&
            source.language === "spectre",
        );
      if (
        externalDefinitionNames.some((previous) =>
          previous.nativeSpectre && nativeSpectre
            ? previous.name === definition.name
            : previous.name.toLowerCase() === definition.name.toLowerCase(),
        )
      ) {
        context.addIssue({
          code: "custom",
          message: `Duplicate external subcircuit name: ${definition.name}`,
          path: ["externalSubcircuitDefinitions", definitionIndex, "name"],
        });
      }
      externalDefinitionNames.push({
        name: definition.name,
        nativeSpectre: Boolean(nativeSpectre),
      });
      // Terminals name the symbol's pins; their expanded members, one per
      // bus member, name the call's ports, so both stay unique.
      const ports = !definition.terminals.some(({ signal }) => signal)
        ? []
        : externalSubcircuitPorts(definition.terminals).map(
            ({ name, terminalIndex, memberIndex }) => ({
              value: name,
              path:
                memberIndex === undefined
                  ? ["terminals", terminalIndex]
                  : [
                      "terminals",
                      terminalIndex,
                      "signal",
                      "members",
                      memberIndex,
                    ],
            }),
          );
      for (const [field, values] of [
        [
          "terminals",
          definition.terminals.map((terminal, index) => ({
            value: terminal.name,
            path: ["terminals", index],
          })),
        ],
        ["ports", ports],
        [
          "formalParameters",
          definition.formalParameters.map((parameter, index) => ({
            value: parameter.name,
            path: ["formalParameters", index],
          })),
        ],
      ] as const) {
        const seen = new Set<string>();
        for (const { value, path } of values) {
          const normalized = nativeSpectre ? value : value.toLowerCase();
          if (seen.has(normalized)) {
            context.addIssue({
              code: "custom",
              message: `Duplicate external subcircuit ${field} name: ${value}`,
              path: [
                "externalSubcircuitDefinitions",
                definitionIndex,
                ...path,
                "name",
              ],
            });
          }
          seen.add(normalized);
        }
      }
    }
    if (
      !project.documents.some(
        (document) => document.id === project.topDocumentId,
      )
    ) {
      context.addIssue({
        code: "custom",
        message: `Unknown top document: ${project.topDocumentId}`,
        path: ["topDocumentId"],
      });
    }
    for (const [index, component] of (
      project.componentDefinitions ?? []
    ).entries()) {
      if (!component.circuitBinding) continue;
      const owner = externalDefinitionsById.get(
        component.circuitBinding.definitionId,
      );
      if (!owner)
        context.addIssue({
          code: "custom",
          path: [
            "componentDefinitions",
            index,
            "circuitBinding",
            "definitionId",
          ],
          message: "Missing native circuit owner",
        });
      else
        for (const issue of circuitComponentIssues(component, owner))
          context.addIssue({
            code: "custom",
            ...issue,
            path: ["componentDefinitions", index, ...issue.path],
          });
    }
    for (const [index, definition] of externalSubcircuitDefinitions.entries()) {
      if (
        definition.symbolId &&
        !project.componentDefinitions?.some(
          (component) =>
            component.symbol.id === definition.symbolId &&
            component.circuitBinding?.definitionId === definition.id,
        )
      )
        context.addIssue({
          code: "custom",
          path: ["externalSubcircuitDefinitions", index, "symbolId"],
          message: "Preferred artwork must map to this native circuit",
        });
    }
    const documentById = new Map(
      project.documents.map((document) => [document.id, document]),
    );
    const retained =
      previous && retainedCellChecks(previous, project, documentById);
    const childrenByDocument = new Map<string, string[]>();
    for (const [documentIndex, document] of project.documents.entries()) {
      const knownChildren = retained?.(document);
      if (knownChildren) {
        childrenByDocument.set(document.id, knownChildren);
        continue;
      }
      const memberReferences = [
        ...document.nets.flatMap((net, netIndex) =>
          net.terminals.map((terminal, terminalIndex) => ({
            terminal,
            path: [
              "documents",
              documentIndex,
              "nets",
              netIndex,
              "terminals",
              terminalIndex,
            ],
          })),
        ),
        ...document.noConnects.map((item, noConnectIndex) => ({
          terminal: item.endpoint,
          path: [
            "documents",
            documentIndex,
            "noConnects",
            noConnectIndex,
            "endpoint",
          ],
        })),
      ];
      for (const { terminal, path } of memberReferences) {
        const instance = document.instances.find(
          (item) => item.id === terminal.instanceId,
        );
        const binding = instance?.netlist?.binding;
        const declaration =
          binding?.kind === "subcircuit"
            ? documentById
                .get(binding.childDocumentId)
                ?.netlist?.terminals.find(
                  (item) =>
                    foldNetName(item.name) === foldNetName(terminal.pinName),
                )
            : binding?.kind === "external-subcircuit"
              ? externalDefinitionsById
                  .get(binding.definitionId)
                  ?.terminals.find((item) => item.name === terminal.pinName)
              : document.netlist?.terminals.find(
                  (item) =>
                    item.interfaceInstanceIds.includes(terminal.instanceId) &&
                    terminal.pinName === "P",
                );
        const members = declaration?.signal?.members;
        const vector = members && members.length > 1;
        if (
          vector
            ? !members.some((member) => member.id === terminal.memberId)
            : terminal.memberId !== undefined
        ) {
          context.addIssue({
            code: "custom",
            message:
              "Terminal endpoint must select an existing scalar member of its declared interface",
            path,
          });
        }
      }
      for (const [terminalIndex, terminal] of (
        document.netlist?.terminals ?? []
      ).entries()) {
        for (const member of terminal.signal?.members ?? []) {
          const net = document.nets.find((item) => item.id === member.netId);
          if (
            !net ||
            terminal.interfaceInstanceIds.some(
              (instanceId) =>
                !net.terminals.some(
                  (endpoint) =>
                    endpoint.instanceId === instanceId &&
                    endpoint.pinName === "P" &&
                    endpoint.memberId ===
                      (terminal.signal!.members.length > 1
                        ? member.id
                        : undefined),
                ),
            )
          ) {
            context.addIssue({
              code: "custom",
              message:
                "Cell signal member must own its interface endpoint on an existing Net",
              path: [
                "documents",
                documentIndex,
                "netlist",
                "terminals",
                terminalIndex,
                "signal",
              ],
            });
          }
        }
      }
      const children: string[] = [];
      for (const [instanceIndex, instance] of document.instances.entries()) {
        const binding = instance.netlist?.binding;
        const artworkOwner = project.componentDefinitions?.find(
          (component) => component.symbol.id === instance.symbolId,
        )?.circuitBinding?.definitionId;
        if (
          artworkOwner &&
          (binding?.kind !== "external-subcircuit" ||
            binding.definitionId !== artworkOwner)
        )
          context.addIssue({
            code: "custom",
            message: "Native artwork owner does not match the instance target",
            path: [
              "documents",
              documentIndex,
              "instances",
              instanceIndex,
              "netlist",
              "binding",
            ],
          });
        if (binding?.kind !== "subcircuit") continue;
        const child = documentById.get(binding.childDocumentId);
        if (!child) {
          context.addIssue({
            code: "custom",
            message: `Hierarchy binding references unknown Document: ${binding.childDocumentId}`,
            path: [
              "documents",
              documentIndex,
              "instances",
              instanceIndex,
              "netlist",
              "binding",
              "childDocumentId",
            ],
          });
          continue;
        }
        if (!child.netlist) {
          context.addIssue({
            code: "custom",
            message: `Hierarchy binding requires child Document ${child.id} to define a Cell interface`,
            path: [
              "documents",
              documentIndex,
              "instances",
              instanceIndex,
              "netlist",
              "binding",
            ],
          });
          continue;
        }
        // A Cell's Pins are named without case, as its interface groups them:
        // a Library gate bound to the Cell keeps its own pins' spelling (#1450).
        const childPinNames = new Set(
          projectCellInterface(child.netlist).ports.map((port) => port.key),
        );
        // A part drawn with its own symbol rather than the Cell's block (a
        // Library op-amp or gate) meets the Cell's VDD and VSS Pins where the
        // Cell has them: one that takes a supply globally leaves the part's
        // drawn supply pin on the Net its wire gives it (#2337).
        const ownSymbol =
          instance.symbolId !== hierarchicalSymbolId(child.netlist.name);
        const optionalPin = (pinName: string) =>
          ownSymbol && ["vdd", "vss"].includes(foldNetName(pinName));
        // Such a part's inputs and outputs also meet Pins named as netlists
        // usually name them: an op-amp's IN+ the Cell's INP (#2350).
        const usualPins = new Set(
          ownSymbol
            ? [
                ...cellPinsByUsualName(
                  projectCellInterface(child.netlist).ports.map(
                    (port) => port.name,
                  ),
                ).byName.values(),
              ].map(foldNetName)
            : [],
        );
        const referencedPins: Array<{
          pinName: string;
          path: Array<string | number>;
        }> = [];
        for (const [netIndex, net] of document.nets.entries()) {
          for (const [terminalIndex, terminal] of net.terminals.entries()) {
            if (terminal.instanceId !== instance.id) continue;
            referencedPins.push({
              pinName: terminal.pinName,
              path: [
                "documents",
                documentIndex,
                "nets",
                netIndex,
                "terminals",
                terminalIndex,
                "pinName",
              ],
            });
          }
        }
        for (const [routeIndex, route] of document.routes.entries()) {
          const finalTarget = route.legs.at(-1)?.to;
          const routeEndpoints = [
            ["start", route.start],
            [
              "end",
              finalTarget?.kind === "endpoint"
                ? finalTarget.endpoint
                : undefined,
            ],
          ] as const;
          for (const [endpointName, endpoint] of routeEndpoints) {
            if (
              !endpoint ||
              endpoint.kind !== "terminal" ||
              endpoint.instanceId !== instance.id
            )
              continue;
            referencedPins.push({
              pinName: endpoint.pinName,
              path: [
                "documents",
                documentIndex,
                "routes",
                routeIndex,
                ...(endpointName === "start"
                  ? ["start"]
                  : ["legs", route.legs.length - 1, "to", "endpoint"]),
                "pinName",
              ],
            });
          }
        }
        for (const [
          noConnectIndex,
          noConnect,
        ] of document.noConnects.entries()) {
          if (noConnect.endpoint.instanceId !== instance.id) continue;
          referencedPins.push({
            pinName: noConnect.endpoint.pinName,
            path: [
              "documents",
              documentIndex,
              "noConnects",
              noConnectIndex,
              "endpoint",
              "pinName",
            ],
          });
        }
        for (const reference of referencedPins) {
          if (
            childPinNames.has(foldNetName(reference.pinName)) ||
            usualPins.has(foldNetName(reference.pinName)) ||
            optionalPin(reference.pinName)
          )
            continue;
          context.addIssue({
            code: "custom",
            message: `Hierarchy Instance ${instance.id} references unknown child terminal ${reference.pinName}`,
            path: reference.path,
          });
        }
        children.push(child.id);
      }
      for (const [instanceIndex, instance] of document.instances.entries()) {
        const binding = instance.netlist?.binding;
        if (binding?.kind !== "external-subcircuit") continue;
        const definition = externalDefinitionsById.get(binding.definitionId);
        if (!definition) {
          context.addIssue({
            code: "custom",
            message: `External subcircuit binding references unknown definition: ${binding.definitionId}`,
            path: [
              "documents",
              documentIndex,
              "instances",
              instanceIndex,
              "netlist",
              "binding",
              "definitionId",
            ],
          });
          continue;
        }
        // External target terminals and native Symbol pins are deliberately
        // different namespaces (for example SKY130 R0/R1/B maps to the
        // frozen resistor pins 1/2 plus a property-only B terminal). The
        // model layer validates definition identity; the reviewed device
        // registry validates the exact mapping during authoring and export.
      }
      childrenByDocument.set(document.id, children);
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (documentId: string, path: string[]): void => {
      if (visiting.has(documentId)) {
        context.addIssue({
          code: "custom",
          message: `Hierarchy cycle: ${[...path, documentId].join(" -> ")}`,
          path: ["documents"],
        });
        return;
      }
      if (visited.has(documentId)) return;
      visiting.add(documentId);
      for (const childId of childrenByDocument.get(documentId) ?? []) {
        visit(childId, [...path, documentId]);
      }
      visiting.delete(documentId);
      visited.add(documentId);
    };
    for (const document of project.documents) visit(document.id, []);
  };

export const CircuitProjectSchema = ProjectFields.superRefine(checkProject());

/** Only the snapshot owner supplies a fully validated predecessor. Retained
 * and independently validated immutable Cells are admitted by identity; all
 * cross-Cell checks still run on every non-retained Cell. */
export function safeParseWithRetainedCells(
  input: unknown,
  previous: ProjectData,
) {
  const retained = new Set(previous.documents);
  const cell = z.union([
    z.custom<ProjectCell>(
      (value) =>
        retained.has(value as ProjectCell) ||
        (value !== null &&
          typeof value === "object" &&
          isValidatedCell(value as ProjectCell)),
    ),
    SchematicDocumentSchema,
  ]);
  return ProjectFields.extend({ documents: z.array(cell).min(1) })
    .superRefine(checkProject(previous))
    .safeParse(input);
}
