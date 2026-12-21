// One Cell as the netlist sees it: its pins and ground pin, references,
// instances and the model cards it carries.
import { deriveStableId, foldNetName, spellGreekLetters } from "@icm/model";
import {
  portableCellIdentifier,
  resolveCommittedDocumentLogicalNets,
  type PlacedMosBodies,
  type ProjectedNetName,
} from "@icm/derived";
import type { CircuitProject, SchematicDocument } from "@icm/model";
import {
  createReferenceIndex,
  deviceDescriptor,
  hasCanvasGenericModel,
  instanceBuiltInSubcircuit,
  hasBuiltInSubcircuitInterface,
  instanceEvidence,
  isLibraryPart,
  namesModelOutsideSources,
  nextReference,
  resolveExternalTerminalBindings,
} from "@icm/devices";
import type {
  DesignNetlistCell,
  DesignNetlistDeviceClass,
  DesignNetlistInstance,
  DesignNetlistModel,
  NetlistDiagnostic,
} from "./ir.js";
import { defaultBlockSupplies } from "./implicit-mos-supplies.js";
import { spectreParameterExpression } from "./parameter-projection.js";
import {
  spectreCardScalars,
  unwritableSpectreControlledParameters,
} from "./printed-card.js";
import type { CellInterface } from "./extract-interface.js";
import { builtInBlockCallTarget } from "./ideal-analog-block-models.js";
import { extractInductorCouplings } from "./extract-coupling.js";
import { IDEAL_SWITCH_MODEL } from "./ideal-switch-model.js";
import {
  type ResolvedDesignNetlistAnalysisOptions,
  compareText,
  diagnostic,
} from "./extract-common.js";
import { encodeCandidate, buildNetContext } from "./extract-nets.js";
import {
  GROUND_PORT_NAME,
  cellReachesGround,
  groundPinName,
  pinsGround,
  readsGlobalGround,
  groundPortIndex,
} from "./extract-ground-pin.js";
import { undrivenPhaseNodes } from "./extract-switch.js";
import {
  builtInZenerModelName,
  zenerParameter,
  extractDeviceInstance,
} from "./extract-device.js";
import {
  extractHierarchyInstance,
  extractExternalSubcircuitInstance,
  type ExternalSubcircuitCall,
} from "./extract-subcircuit.js";
import { extractBuiltInSubcircuitInstance } from "./extract-block.js";
import {
  reportSubstratesAboveNegativeSupply,
  reportDefaultBodySupplies,
  reportBodiesOffSourceSupply,
} from "./extract-findings.js";
import {
  GENERIC_DIODE_MODEL,
  GENERIC_NJF_MODEL,
  GENERIC_NMOS_DEPLETION_MODEL,
  GENERIC_NMOS_MODEL,
  GENERIC_NPN_MODEL,
  GENERIC_PJF_MODEL,
  GENERIC_PMOS_DEPLETION_MODEL,
  GENERIC_PMOS_MODEL,
  GENERIC_PNP_MODEL,
  GENERIC_SCHOTTKY_MODEL,
  definesGenericModel,
  reportGenericDiodes,
  reportGenericSchottkys,
  reportImportedModelsWithoutCards,
  reportUndefinedGenericModels,
  reportGenericBjts,
  reportGenericDepletionMos,
  reportGenericJfets,
  reportGenericMos,
  standInExportName,
} from "./extract-generic-models.js";

const MAX_INSTANCES_PER_CELL = 100_000;

export function extractCell(
  project: CircuitProject,
  document: SchematicDocument,
  documentsById: Map<string, SchematicDocument>,
  interfaces: ReadonlyMap<string, CellInterface>,
  cellNameByDocumentId: ReadonlyMap<string, string>,
  projectedNames: ReadonlyMap<string, ProjectedNetName>,
  placedBodies: PlacedMosBodies | undefined,
  ownedDeviceModels: ReadonlySet<string>,
  options: ResolvedDesignNetlistAnalysisOptions,
  diagnostics: NetlistDiagnostic[],
): DesignNetlistCell | null {
  if (!document.netlist) {
    diagnostic(
      diagnostics,
      document.id,
      "MISSING_CELL_INTERFACE",
      `Document ${document.id} has no netlist interface`,
    );
    return null;
  }
  for (const formal of document.netlist.formalParameters) {
    if (formal.defaultValue !== undefined) continue;
    diagnostic(
      diagnostics,
      document.id,
      "UNREPRESENTABLE_REQUIRED_FORMAL_PARAMETER",
      `Formal parameter ${formal.name} has no portable SPICE/Spectre default`,
    );
  }
  if (document.instances.length > MAX_INSTANCES_PER_CELL) {
    diagnostic(
      diagnostics,
      document.id,
      "INSTANCE_LIMIT_EXCEEDED",
      `Cell has ${document.instances.length} instances; maximum is ${MAX_INSTANCES_PER_CELL}`,
    );
  }
  const definitions = new Map(
    project.externalSubcircuitDefinitions.map((definition) => [
      definition.id,
      definition,
    ]),
  );
  const components = new Map(
    project.componentDefinitions?.map((component) => [
      component.symbol.id,
      component,
    ]),
  );
  const externalCalls = new Map<string, ExternalSubcircuitCall>();
  for (const instance of document.instances) {
    const binding = instance.netlist?.binding;
    if (binding?.kind !== "external-subcircuit") continue;
    const definition = definitions.get(binding.definitionId);
    if (!definition) continue;
    externalCalls.set(instance.id, {
      definition,
      binding: resolveExternalTerminalBindings(
        definition,
        instance.symbolId,
        components.get(instance.symbolId),
        instance.symbolVariantId,
      ),
    });
  }
  const context = buildNetContext(
    project,
    document,
    documentsById,
    externalCalls,
    projectedNames,
    options,
    diagnostics,
  );
  const interfaceDraft = interfaces.get(document.id)!;
  const interfaceProjection = interfaceDraft.authored;
  // Formal pins read the authored Document, not buildNetContext's recovered
  // power-marker claims. All pins share that same logical projection.
  const interfaceLogicalNets = resolveCommittedDocumentLogicalNets(document);
  const ports: DesignNetlistCell["ports"] = interfaceProjection.ports.flatMap(
    (port) => {
      let hasMissingNet = false;
      for (const netId of port.netIds) {
        if (document.nets.some((candidate) => candidate.id === netId)) continue;
        hasMissingNet = true;
        diagnostic(
          diagnostics,
          document.id,
          "MISSING_INTERFACE_NET",
          `Netlist terminal ${port.name} references unknown Net ${netId}`,
          [netId],
        );
      }
      if (hasMissingNet) return [];
      const logicalNet = interfaceLogicalNets.byBaseNetId.get(port.netIds[0]!);
      const encodedPort = encodeCandidate(
        port.name,
        logicalNet?.scope ?? "local",
        options,
      );
      if (!encodedPort.ok) {
        diagnostic(
          diagnostics,
          document.id,
          encodedPort.code,
          `Port ${port.name} cannot be encoded for ${options.format}: ${encodedPort.message}`,
          [...port.netIds],
        );
        return [];
      }
      const representativeNetId = port.netIds[0]!;
      const netName = context.nameByNetId.get(representativeNetId) ?? port.name;
      const projected = {
        id: representativeNetId,
        name: encodedPort.token,
        netName,
      };
      const scalar = interfaceDraft.scalarByName.get(port.key);
      interfaceDraft.sources.set(projected, {
        kind: "pin",
        port,
        rowId:
          scalar &&
          interfaceDraft.rowByName.get(foldNetName(scalar.aggregateName)),
      });
      return [projected];
    },
  );
  // Ground becomes this Cell's own pin: the node inside is named for it, and
  // the pin joins the interface beside the supplies. A Cell that only passes
  // ground to a child gets the node anyway, so the child's reference has
  // somewhere to come from.
  const printedAsSubcircuit = !(
    options.rootAsTopLevel && document.id === options.rootDocumentId
  );
  if (
    pinsGround(options.groundPin) &&
    !(options.groundPin === "as-read" && readsGlobalGround(document)) &&
    printedAsSubcircuit &&
    cellReachesGround(
      document,
      documentsById,
      undefined,
      options.groundPin === "as-read",
    )
  ) {
    const groundName = groundPinName(document);
    const encodedGround = encodeCandidate(groundName.name, "local", options);
    const groundNet = context.nets.find((net) => net.name === "0");
    const groundToken = encodedGround.ok
      ? encodedGround.token
      : groundName.name;
    // An author who already gave ground a pin of their own keeps it: the
    // policy states a reference, it does not duplicate one. The node then
    // takes that pin's name, so no Cell printed as a subcircuit is left
    // reaching for the global reference under a different name.
    const authoredPin = groundNet
      ? ports.find((port) => port.netName === groundNet.name)
      : undefined;
    const insertGroundPort = (id: string) => {
      const port = { id, name: groundToken, netName: groundToken };
      ports.splice(groundPortIndex(document, ports), 0, port);
      interfaceDraft.sources.set(port, {
        kind: "ground",
        pinName: groundName.name,
      });
    };
    if (authoredPin && groundNet) {
      for (const [netId, name] of context.nameByNetId)
        if (name === groundNet.name)
          context.nameByNetId.set(netId, authoredPin.name);
      context.nameByAuthoredName.set(foldNetName("0"), authoredPin.name);
      groundNet.name = authoredPin.name;
      groundNet.scope = "local";
      authoredPin.netName = authoredPin.name;
    } else if (groundNet) {
      for (const [netId, name] of context.nameByNetId)
        if (name === "0") context.nameByNetId.set(netId, groundToken);
      context.nameByAuthoredName.set(foldNetName("0"), groundToken);
      groundNet.name = groundToken;
      groundNet.scope = "local";
      insertGroundPort(groundNet.id);
    } else {
      // Nothing in this Cell touches ground; it exists only to carry the
      // reference down to a child that does.
      const passThroughId = deriveStableId(
        "netlist",
        "ground-port",
        document.id,
        GROUND_PORT_NAME,
      );
      context.nets.push({
        id: passThroughId,
        name: groundToken,
        scope: "local",
      });
      context.nameByNetId.set(passThroughId, groundToken);
      context.nameByAuthoredName.set(foldNetName("0"), groundToken);
      insertGroundPort(passThroughId);
    }
    // The author may have meant that Net as ground, or not: say which name
    // ground's pin took, and how to make the two one.
    if (!authoredPin && groundName.taken !== undefined)
      diagnostic(
        diagnostics,
        document.id,
        "GROUND_PIN_RENAMED",
        `Ground's pin is named ${groundToken}: ${groundName.taken} is another Net here${
          groundNet
            ? `. If ${groundName.taken} is this Cell's ground, connect it to the ground marker`
            : ""
        }`,
        groundNet ? [groundNet.id] : [],
        "info",
      );
  }
  interfaceDraft.groundNode =
    context.nameByAuthoredName.get(foldNetName("0")) ?? "0";
  // Node names are final here, ground included, so findings use them.
  reportDefaultBodySupplies(document, context, ports, diagnostics);
  reportBodiesOffSourceSupply(document, context, placedBodies, diagnostics);
  const referenceIndex = createReferenceIndex(document, project);
  const syntheticReferences = new Map<string, string>();
  const reservedReferences = new Set(referenceIndex.byReference.keys());
  for (const instance of [...document.instances].sort((left, right) =>
    left.id.localeCompare(right.id),
  )) {
    if (instance.reference) continue;
    const policy = referenceIndex.policyByInstanceId.get(instance.id);
    if (!policy) continue;
    const reference = nextReference(referenceIndex, policy, {
      reservedReferences,
    });
    if (!reference) continue;
    syntheticReferences.set(instance.id, reference);
    reservedReferences.add(reference.toLowerCase());
  }
  const reportedDuplicateReferences = new Set<string>();
  for (const issue of referenceIndex.issues) {
    if (issue.code === "MISSING_REFERENCE") continue;
    const otherInstanceIds = issue.otherInstanceId
      ? [issue.otherInstanceId, issue.instanceId]
      : [issue.instanceId];
    switch (issue.code) {
      case "WRONG_REFERENCE_PREFIX": {
        const policy = referenceIndex.policyByInstanceId.get(issue.instanceId);
        const free = policy
          ? nextReference(referenceIndex, policy, { reservedReferences })
          : undefined;
        diagnostic(
          diagnostics,
          document.id,
          "WRONG_REFERENCE_PREFIX",
          `Reference ${issue.reference} does not match ${issue.instanceId}'s component prefix ${issue.expectedPrefix}${free ? `; ${free} is free` : ""}`,
          otherInstanceIds,
        );
        break;
      }
      case "DUPLICATE_REFERENCE":
        if (
          !issue.reference ||
          reportedDuplicateReferences.has(issue.reference.toLowerCase())
        ) {
          break;
        }
        reportedDuplicateReferences.add(issue.reference.toLowerCase());
        diagnostic(
          diagnostics,
          document.id,
          "DUPLICATE_INSTANCE_REFERENCE",
          `Reference ${issue.reference} is duplicated under case folding`,
          otherInstanceIds,
        );
        break;
    }
  }
  const instances: DesignNetlistInstance[] = [];
  const cellPinInstanceIds = new Set(
    interfaceProjection.ports.flatMap((port) => port.interfaceInstanceIds),
  );
  const spelledReferences = new Map<
    string,
    { reference: string; id: string }
  >();
  for (const source of [...document.instances].sort((a, b) => {
    const left = a.reference ?? syntheticReferences.get(a.id) ?? a.id;
    const right = b.reference ?? syntheticReferences.get(b.id) ?? b.id;
    return compareText(left, right) || a.id.localeCompare(b.id);
  })) {
    // Older/Agent-authored drawings can omit references on primitive devices
    // too. Allocate only in this read-only projection, before dialect prefixes.
    // A Greek letter is written as its standard name (Mφ is Mphi).
    const authoredReference =
      source.reference ?? syntheticReferences.get(source.id);
    const reference =
      authoredReference === undefined
        ? undefined
        : spellGreekLetters(authoredReference);
    let instance =
      reference !== source.reference ? { ...source, reference } : source;
    const netlist = instance.netlist;
    const defaults = netlist?.placementDefaults;
    const bindingKind = netlist?.binding?.kind;
    if (
      options.allowModelDefaultMosGeometry &&
      netlist &&
      defaults &&
      (bindingKind === undefined ||
        bindingKind === "model" ||
        bindingKind === "primitive") &&
      deviceDescriptor(instance.symbolId, project)?.deviceClass === "mos"
    ) {
      const { placementDefaults: _, ...authored } = netlist;
      instance = {
        ...instance,
        netlist: {
          ...authored,
          parameters: Object.fromEntries(
            Object.entries(netlist.parameters).filter(
              ([name]) => !defaults.some((key) => key === name.toLowerCase()),
            ),
          ),
        },
      };
    }
    if (reference && authoredReference) {
      const folded = reference.toLowerCase();
      const prior = spelledReferences.get(folded);
      if (!prior) {
        spelledReferences.set(folded, {
          reference: authoredReference,
          id: source.id,
        });
      } else if (
        prior.reference.toLowerCase() !== authoredReference.toLowerCase()
      ) {
        diagnostic(
          diagnostics,
          document.id,
          "DUPLICATE_INSTANCE_REFERENCE",
          `References ${prior.reference} and ${authoredReference} both export as ${reference}`,
          [prior.id, source.id],
        );
      }
    }
    if (cellPinInstanceIds.has(instance.id)) continue;
    const binding = instance.netlist?.binding;
    const captured = components.get(instance.symbolId);
    if (
      (!binding || binding.kind === "unresolved-subcircuit") &&
      captured?.subcircuit &&
      !hasBuiltInSubcircuitInterface(captured)
    )
      diagnostic(
        diagnostics,
        document.id,
        "MODEL_IMPLEMENTATION_MISSING",
        `${instance.reference ?? instance.id} has an interface-only component definition. Repair its implementation and Pin mapping in User Components.`,
        [instance.id],
      );
    const builtInSubcircuit = instanceBuiltInSubcircuit(project, instance);
    const libraryPart = isLibraryPart(project, instance.symbolId);
    const extracted = builtInSubcircuit
      ? extractBuiltInSubcircuitInstance(
          document,
          instance,
          builtInSubcircuit,
          instance.reference ?? syntheticReferences.get(instance.id)!,
          context,
          options,
          diagnostics,
          libraryPart,
          libraryPart &&
            defaultBlockSupplies(
              builtInBlockCallTarget(instance, builtInSubcircuit),
              options.format,
            ).length === 0,
        )
      : binding?.kind === "subcircuit"
        ? extractHierarchyInstance(
            document,
            instance,
            documentsById,
            interfaces,
            cellNameByDocumentId,
            context,
            options,
            diagnostics,
          )
        : binding?.kind === "external-subcircuit"
          ? extractExternalSubcircuitInstance(
              project,
              document,
              instance,
              externalCalls.get(instance.id),
              context,
              options,
              diagnostics,
            )
          : extractDeviceInstance(
              project,
              document,
              instance,
              context,
              options,
              diagnostics,
            );
    if (extracted && options.format === "spectre") {
      for (const parameter of unwritableSpectreControlledParameters(extracted))
        diagnostic(
          diagnostics,
          document.id,
          "UNTRANSLATABLE_CONTROLLED_SOURCE_PARAMETER",
          `${instance.reference ?? instance.id}.${parameter.name} has no reviewed Spectre form on a ${extracted.deviceClass}. Remove it, or export SPICE`,
          [instance.id],
          "error",
          parameter.name,
        );
      for (const parameter of spectreCardScalars(extracted)) {
        const error = spectreParameterExpression(parameter.rawValue)?.error;
        if (error)
          diagnostic(
            diagnostics,
            document.id,
            "UNTRANSLATABLE_PARAMETER_EXPRESSION",
            `${instance.reference ?? instance.id}.${parameter.name} cannot be written in Spectre: ${error}`,
            [instance.id],
            "error",
            parameter.name,
          );
      }
    }
    if (extracted) instances.push(extracted);
  }
  const models: DesignNetlistModel[] = [];
  if (
    instances.some(
      (instance) =>
        instance.deviceClass === "switch" &&
        instance.target === IDEAL_SWITCH_MODEL.name,
    )
  )
    models.push(structuredClone(IDEAL_SWITCH_MODEL));
  // The parts a generic card stands in for, and the Cell then carries it.
  // Export carries stand-ins in either dialect so they read back. Spectre
  // runs keep relying on the reader's libraries; SPICE runs carry the cards.
  // Names match as SPICE reads them.
  // An imported part naming a model no card declares never takes one,
  // whatever the name: its type draws it, and its model is the reader's.
  // A netlist Canvas wrote, imported again, holds only the stand-in, which
  // keeps it (#1789).
  const outsideSources = new Set(
    document.instances
      .filter((instance) =>
        namesModelOutsideSources(instanceEvidence(project, instance)),
      )
      .map((instance) => instance.id),
  );
  const explicitSelections = new Set(
    document.instances.filter(hasCanvasGenericModel).map(({ id }) => id),
  );
  const carryGenericCard = (
    model: DesignNetlistModel,
    deviceClass: DesignNetlistDeviceClass,
    everyFormat = false,
  ): DesignNetlistInstance[] => {
    const parts =
      everyFormat || options.format === "spice"
        ? instances.filter(
            (instance) =>
              instance.deviceClass === deviceClass &&
              !outsideSources.has(instance.id) &&
              (everyFormat || explicitSelections.has(instance.id)
                ? instance.target?.toUpperCase() === model.name
                : instance.target === model.name),
          )
        : [];
    if (!parts.length) return [];
    const selected = parts.filter((part) => explicitSelections.has(part.id));
    const authorDefinesModel = definesGenericModel(
      project,
      options.deckSources,
      model,
    );
    if (options.run && authorDefinesModel) return [];
    const carried = authorDefinesModel ? selected : parts;
    if (!carried.length) return [];
    const card = structuredClone(model);
    if (selected.length) {
      card.name = standInExportName(
        project,
        model.name,
        options.deckSources,
        ownedDeviceModels,
        authorDefinesModel || ownedDeviceModels.has(model.name.toLowerCase()),
      );
      if (card.name !== model.name) {
        delete card.authoredName;
        if (!options.run) card.scope = "global";
      }
      for (const part of carried) part.target = card.name;
    }
    models.push(card);
    return carried;
  };
  reportSubstratesAboveNegativeSupply(
    document,
    context,
    instances,
    diagnostics,
  );
  const genericDiodes = carryGenericCard(
    GENERIC_DIODE_MODEL,
    "diode",
    !options.run,
  );
  if (genericDiodes.length)
    reportGenericDiodes(document, genericDiodes, diagnostics);
  const genericSchottkys = carryGenericCard(
    GENERIC_SCHOTTKY_MODEL,
    "diode",
    !options.run,
  );
  if (genericSchottkys.length)
    reportGenericSchottkys(document, genericSchottkys, diagnostics);
  const genericBjts = [GENERIC_NPN_MODEL, GENERIC_PNP_MODEL]
    .map((model) => ({
      model,
      parts: carryGenericCard(model, "bjt", !options.run),
    }))
    .filter(({ parts }) => parts.length);
  if (genericBjts.length) reportGenericBjts(document, genericBjts, diagnostics);
  const genericJfets = [GENERIC_NJF_MODEL, GENERIC_PJF_MODEL]
    .map((model) => ({
      model,
      parts: carryGenericCard(model, "jfet", !options.run),
    }))
    .filter(({ parts }) => parts.length);
  if (genericJfets.length)
    reportGenericJfets(document, genericJfets, diagnostics);
  const genericDepletion = [
    GENERIC_NMOS_DEPLETION_MODEL,
    GENERIC_PMOS_DEPLETION_MODEL,
  ]
    .map((model) => ({
      model,
      parts: carryGenericCard(model, "mos", !options.run),
    }))
    .filter(({ parts }) => parts.length);
  if (genericDepletion.length)
    reportGenericDepletionMos(document, genericDepletion, diagnostics);
  // A netlist handed out carries the MOS stand-ins, in either dialect, so it
  // reads back with each part's channel; so does an ngspice run's deck, which
  // otherwise cannot find them (#2555).
  const genericMos =
    options.run && !options.mosStandIns
      ? []
      : [GENERIC_NMOS_MODEL, GENERIC_PMOS_MODEL]
          .map((model) => ({
            model,
            parts: carryGenericCard(model, "mos", true),
          }))
          .filter(({ parts }) => parts.length);
  if (genericMos.length) reportGenericMos(document, genericMos, diagnostics);
  if (options.format === "spice")
    reportUndefinedGenericModels(
      project,
      document,
      instances,
      options.deckSources,
      diagnostics,
      new Set(genericMos.map(({ model }) => model.name)),
    );
  reportImportedModelsWithoutCards(
    project,
    document,
    instances,
    options.run ? options.deckSources : undefined,
    diagnostics,
  );
  for (const extracted of instances) {
    const source = document.instances.find(
      (candidate) => candidate.id === extracted.id,
    );
    if (
      source?.symbolId !== "zener-diode" ||
      source.netlist?.binding !== undefined ||
      extracted.target !== builtInZenerModelName(extracted.reference)
    )
      continue;
    const bv = zenerParameter(source, "bv");
    if (!bv?.trim()) continue;
    const ibv = zenerParameter(source, "ibv");
    models.push({
      name: extracted.target,
      type: "D",
      parameters: [
        { name: "BV", rawValue: bv.trim() },
        ...(ibv?.trim() ? [{ name: "IBV", rawValue: ibv.trim() }] : []),
      ],
    });
  }
  const couplings = extractInductorCouplings(document, instances, diagnostics);
  // A clock phase nothing here drives is this Cell's pin, after the authored
  // ones and ground, for its caller or testbench to drive (#1475).
  if (printedAsSubcircuit)
    for (const token of undrivenPhaseNodes.get(context) ?? []) {
      const net = context.nets.find((candidate) => candidate.name === token)!;
      const port = { id: net.id, name: token, netName: token };
      ports.push(port);
      interfaceDraft.sources.set(port, { kind: "phase" });
    }
  return {
    id: document.id,
    name:
      cellNameByDocumentId.get(document.id) ??
      portableCellIdentifier(document.netlist.name, document.id),
    ports,
    nets: context.nets,
    instances,
    ...(models.length ? { models } : {}),
    ...(couplings.length ? { couplings } : {}),
    formalParameters: document.netlist.formalParameters.map((parameter) => ({
      name: parameter.name,
      ...(parameter.defaultValue === undefined
        ? {}
        : { defaultValue: parameter.defaultValue }),
    })),
  };
}
