import type {
  AgentAuthoringCommand,
  AgentCommandPlan,
  AgentCommandPlanNote,
} from "@icm/agent-adapter";
import {
  buildDocumentDerivedContext,
  deriveDocumentContactEvidence,
  endpointKey,
  resolveEndpointPoint,
} from "@icm/derived";
import {
  instanceParameterContract,
  milliScaleReading,
  quantityForms,
  reviewedExternalDefinitionBinding,
  subcircuitDescriptor,
  validateDeviceParameters,
} from "@icm/devices";
import {
  createRoutingOperationPlan,
  gateRoutingOperationPlan,
  pinAnchoredPlacement,
  type SchematicEdit,
} from "@icm/edit-engine";
import {
  isFrozenSnapshot,
  reflectOrientation,
  routeEndpoints,
  type CircuitProject,
  type Instance,
  type SchematicDocument,
} from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";

import type { ComponentPropertyCodeValue } from "../features/properties/component-property-code";
import { componentSourceShape } from "../features/properties/component-visual-variants";
import {
  hiddenTerminals,
  type HiddenTerminal,
} from "../features/properties/hidden-terminals";
import {
  mosBodyNetEdits,
  takesBodyNetByProperty,
} from "../features/properties/mos-body-net";
import {
  logicGateInputInfo,
  type LogicGateInputCount,
} from "../features/properties/logic-gate-input-count";
import { capacitorPlateNote } from "./capacitor-plate-note";
import { placedInstanceEnvelope } from "../features/instance-display/instance-neighborhood";
import { planPropertyApply } from "../features/properties/property-apply-plan";
import { planPropertyContactMove } from "../features/properties/property-contact-move";
import { switchControlOf } from "../features/properties/switch-control";

type SetProperties = Extract<AgentAuthoringCommand, { kind: "set-properties" }>;

/** Layout arguments foundry MOS wrappers take beyond those Properties lists. */
const MOS_LAYOUT_ARGUMENTS = [
  "ad",
  "as",
  "pd",
  "ps",
  "nrd",
  "nrs",
  "sa",
  "sb",
  "sd",
  "mult",
];

/** What a reviewed MOS takes beyond its listed parameters; else undefined. */
function reviewedMosExtras(
  project: CircuitProject,
  instance: Instance,
): string[] | undefined {
  const binding = instance.netlist?.binding;
  if (binding?.kind !== "external-subcircuit") return undefined;
  const reviewed = reviewedExternalDefinitionBinding(
    project.externalSubcircuitDefinitions.find(
      ({ id }) => id === binding.definitionId,
    ),
    instance.symbolId,
  );
  return reviewed?.deviceClass === "mos"
    ? MOS_LAYOUT_ARGUMENTS.filter(
        (key) => !reviewed.unsupportedArguments?.includes(key),
      )
    : undefined;
}

/**
 * One message per refused parameter, as an Agent needs it to correct the
 * call: the GUI accepts any name and lets ERC report it later; an Agent is
 * told at once, with the names the part's model owns.
 */
export function parameterIssue(
  project: CircuitProject,
  instance: Instance,
  parameters: Readonly<Record<string, string>>,
): string | undefined {
  // The parameters the part's model owns, as export reads them: a part bound
  // to a reviewed SKY130 model takes that model's (a resistor's w, l, mult).
  // Custom and imported symbols outside the registry remain a human-fact
  // boundary; their contracts are not known here.
  const contract = instanceParameterContract(project, instance);
  if (!contract) return undefined;
  // A reviewed MOS wrapper ignores a name it does not take, so a misspelled
  // width simulated the old one; the GUI may still hold such a name.
  const extra = reviewedMosExtras(project, instance);
  const issue = validateDeviceParameters(
    { parameters: contract.definitions },
    extra
      ? Object.fromEntries(
          Object.entries(parameters).filter(
            ([key]) => !extra.includes(key.toLowerCase()),
          ),
        )
      : parameters,
    { open: contract.open && !extra },
  )[0];
  if (!issue) return undefined;
  const allowed = [
    ...new Set([
      ...contract.definitions.map((parameter) => parameter.name),
      ...(extra ?? []),
    ]),
  ];
  const allowedText = allowed.length ? allowed.join(", ") : "(none)";
  switch (issue.kind) {
    case "unknown":
      return `Unknown parameter "${issue.name}" for ${instance.symbolId}${
        issue.suggestion ? `; did you mean "${issue.suggestion}"?` : ""
      }; allowed parameters: ${allowedText}`;
    case "number": {
      // A SPICE number still, but one that reads as milli where mega was meant.
      const milli = milliScaleReading(issue.value);
      return milli
        ? `Parameter "${issue.name}" is "${issue.value}", which ${milli}`
        : `Parameter "${issue.name}" must be ${quantityForms(issue)}; received "${issue.value}"${
            /[µμ]/u.test(issue.value) ? " (SPICE writes micro as u)" : ""
          }`;
    }
    case "duplicate":
      return `Parameter "${issue.name}" duplicates "${issue.previousName}" under case folding`;
    case "select":
      return `Parameter "${issue.name}" must be one of: ${issue.allowed.join(", ")}; received "${issue.value}"`;
    case "decimal":
      return `Parameter "${issue.name}" must be a finite decimal number; received "${issue.value}"`;
  }
}

/** The formula block's drawing after a change; null clears a field. */
function nextSignalFlow(
  instance: Instance,
  change: NonNullable<SetProperties["signalFlow"]>,
  resolver: SymbolResolver,
): Record<string, string | number> {
  const presentation = resolver.resolve(
    instance.symbolId,
    instance.symbolVariantId,
  )?.definition.formulaPresentation;
  const name = instance.reference ?? instance.id;
  if (!presentation)
    throw new Error(`${name} (${instance.symbolId}) draws no formula`);
  const next: Record<string, unknown> = {
    ...(instance.signalFlowParameters ?? {}),
  };
  for (const key of [
    "formula",
    "coefficient",
    "bodyWidth",
    "bodyHeight",
  ] as const) {
    if (!(key in change)) continue;
    const value = change[key];
    if (value === null || value === undefined) delete next[key];
    else next[key] = value;
  }
  return next as Record<string, string | number>;
}

/** The markers a moved part carries when they stand on its pins (#1531). */
export const PIN_MARKERS = {
  ground: "ground",
  "vdd-port": "supply marker",
  "named-ground": "supply marker",
  port: "Cell Pin",
  "port-filled": "Cell Pin",
} as const;

/**
 * The ground, supply and Cell Pin markers that touch one of a part's pins
 * and have no other connection: no wire of their own, and nothing else at
 * that point but the pin. House style stands a ground on its pin, so moving
 * the part alone left the ground behind on a jog wire (#1531). A marker that
 * is wired, shares the point with another pin or is locked in place stays.
 */
export function markersOnPinsOnly(
  document: SchematicDocument,
  resolver: SymbolResolver,
  instance: Instance,
): { marker: Instance; pinName: string }[] {
  if (instance.symbolId in PIN_MARKERS || !instance.placement) return [];
  const instancePins =
    resolver.resolve(instance.symbolId, instance.symbolVariantId)?.definition
      .pins ?? [];
  if (!instancePins.length) return [];
  const pinPointByCoord = new Map<string, string>();
  const derived = isFrozenSnapshot(document)
    ? buildDocumentDerivedContext(document, resolver)
    : undefined;
  for (const pin of instancePins) {
    const ep = {
      kind: "terminal" as const,
      instanceId: instance.id,
      pinName: pin.name,
    };
    const pt =
      derived?.endpointConnections.get(endpointKey(ep))?.contactPoint ??
      resolveEndpointPoint(document, resolver, ep);
    if (pt) pinPointByCoord.set(`${pt.x},${pt.y}`, pin.name);
  }
  if (!pinPointByCoord.size) return [];

  const candidateMarkers = document.instances.filter(
    (marker) => marker.symbolId in PIN_MARKERS && marker.placement !== null,
  );
  if (!candidateMarkers.length) return [];

  const touchingMarkers = candidateMarkers.filter((marker) => {
    const pins =
      resolver.resolve(marker.symbolId, marker.symbolVariantId)?.definition
        .pins ?? [];
    return pins.some((pin) => {
      const ep = {
        kind: "terminal" as const,
        instanceId: marker.id,
        pinName: pin.name,
      };
      const pt =
        derived?.endpointConnections.get(endpointKey(ep))?.contactPoint ??
        resolveEndpointPoint(document, resolver, ep);
      return pt !== null && pinPointByCoord.has(`${pt.x},${pt.y}`);
    });
  });
  if (!touchingMarkers.length) return [];

  const wired = new Set(
    document.routes.flatMap((route) => routeEndpoints(route).map(endpointKey)),
  );
  // A marker held by a locked group or constraint stays, and so does one
  // with a locked label: moving it would move that label, and the move would
  // be refused as a whole.
  const locked = new Set([
    ...[...document.layoutGroups, ...document.constraints].flatMap((owner) =>
      owner.locked ? owner.objectIds : [],
    ),
    ...document.annotations.flatMap((annotation) =>
      annotation.locked && annotation.anchor.kind === "object"
        ? [annotation.anchor.objectId]
        : [],
    ),
  ]);
  let evidence: ReturnType<typeof deriveDocumentContactEvidence> | undefined =
    derived?.contactEvidence;
  return touchingMarkers.flatMap((marker) => {
    if (locked.has(marker.id)) return [];
    const pins = (
      resolver.resolve(marker.symbolId, marker.symbolVariantId)?.definition
        .pins ?? []
    ).map((pin) =>
      endpointKey({
        kind: "terminal",
        instanceId: marker.id,
        pinName: pin.name,
      }),
    );
    if (!pins.length || pins.some((key) => wired.has(key))) return [];
    evidence ??= deriveDocumentContactEvidence(document, resolver);
    let touched: string | undefined;
    for (const key of pins) {
      const contact = evidence.byEndpointKey.get(key);
      if (!contact) continue;
      const other = contact.endpoints.find(
        (endpoint) => endpointKey(endpoint) !== key,
      );
      if (
        contact.endpoints.length !== 2 ||
        other?.kind !== "terminal" ||
        other.instanceId !== instance.id
      )
        return [];
      touched = other.pinName;
    }
    return touched ? [{ marker, pinName: touched }] : [];
  });
}

/** What the receipt says of the markers a move carried (#1531). */
function markersMovedAlongNote(
  instance: Instance,
  carried: readonly { marker: Instance; pinName: string }[],
): AgentCommandPlanNote {
  const listed = carried.map(
    ({ marker, pinName }) =>
      `the ${PIN_MARKERS[marker.symbolId as keyof typeof PIN_MARKERS]} ${marker.reference ?? marker.id} on pin ${pinName}`,
  );
  const list =
    listed.length === 1
      ? listed[0]!
      : `${listed.slice(0, -1).join(", ")} and ${listed.at(-1)!}`;
  return {
    code: "MARKERS_MOVED_ALONG",
    message: `${instance.reference ?? instance.id} moved with ${list}, which touched it with no wire`,
    objectIds: carried.map(({ marker }) => marker.id),
  };
}

/**
 * A move that does not join still says when its pins now lie on another
 * Net's pin, wire end or Junction: the join it would have made, unmade.
 */
function landedOnOtherNetNotes(
  document: SchematicDocument,
  resolver: SymbolResolver,
  instance: Instance,
  edits: readonly SchematicEdit[],
  carried: readonly { marker: Instance }[],
): AgentCommandPlanNote[] {
  const move = edits.find(
    (edit): edit is Extract<SchematicEdit, { kind: "move_instance" }> =>
      edit.kind === "move_instance" && edit.instanceId === instance.id,
  );
  if (!move || !instance.placement) return [];
  if (isFrozenSnapshot(document)) {
    const derived = buildDocumentDerivedContext(document, resolver);
    const dx = move.position.x - instance.placement.position.x;
    const dy = move.position.y - instance.placement.position.y;
    const movingIds = new Set([
      instance.id,
      ...carried.map(({ marker }) => marker.id),
    ]);
    let canTouchExisting = false;
    const junctionPointSet = new Set(
      document.junctions.map((j) => `${j.position.x},${j.position.y}`),
    );
    const otherInstanceBoxes = document.instances.flatMap((other) => {
      if (movingIds.has(other.id) || !other.placement) return [];
      const box = placedInstanceEnvelope(other, resolver, 4);
      return box
        ? [
            {
              minX: box.x,
              maxX: box.x + box.width,
              minY: box.y,
              maxY: box.y + box.height,
            },
          ]
        : [];
    });
    for (const movingInst of [
      instance,
      ...carried.map(({ marker }) => marker),
    ]) {
      const pins =
        resolver.resolve(movingInst.symbolId, movingInst.symbolVariantId)
          ?.definition.pins ?? [];
      for (const pin of pins) {
        const ep = {
          kind: "terminal" as const,
          instanceId: movingInst.id,
          pinName: pin.name,
        };
        const pt =
          derived.endpointConnections.get(endpointKey(ep))?.contactPoint ??
          resolveEndpointPoint(document, resolver, ep);
        if (!pt) continue;
        const target = { x: pt.x + dx, y: pt.y + dy };
        if (
          junctionPointSet.has(`${target.x},${target.y}`) ||
          otherInstanceBoxes.some(
            (box) =>
              target.x >= box.minX &&
              target.x <= box.maxX &&
              target.y >= box.minY &&
              target.y <= box.maxY,
          ) ||
          derived.spatialIndex.routeSegments.queryPoint(target).length > 0
        ) {
          canTouchExisting = true;
          break;
        }
      }
      if (canTouchExisting) break;
    }
    if (!canTouchExisting) return [];
  }
  const joined = planPropertyContactMove(
    document,
    resolver,
    instance,
    [move],
    carried.map(({ marker }) => marker.id),
    true,
  );
  if (!joined?.ok || joined.expectedElectricalEffect.kind !== "merge")
    return [];
  const pins = [
    ...new Set(
      joined.expectedElectricalEffect.endpointGroups
        .flat()
        .filter((key) => key.startsWith(`terminal:${instance.id}:`))
        .map(
          (key) => key.slice(`terminal:${instance.id}:`.length).split(":")[0]!,
        ),
    ),
  ];
  return [
    {
      code: "LANDED_ON_OTHER_NET",
      message: `${instance.reference ?? instance.id} now touches another Net${pins.length ? ` at pin ${pins.join(", ")}` : ""} and was not joined to it; move it with join: true to connect, or move it clear`,
      objectIds: [instance.id],
    },
  ];
}

/**
 * Apply in Properties, for an Agent: the change is written into the value the
 * Properties panel would hold and planned by the same function, so a part
 * changed either way comes out the same, but for one thing: a move carries
 * the markers standing on the part's pins with no wire (#1531).
 */
export function planSetProperties(
  project: CircuitProject,
  document: SchematicDocument,
  resolver: SymbolResolver,
  command: SetProperties,
): AgentCommandPlan {
  const instance = document.instances.find(
    (item) => item.id === command.instanceId,
  );
  if (!instance) throw new Error(`Instance not found: ${command.instanceId}`);
  const name = instance.reference ?? instance.id;
  const value: ComponentPropertyCodeValue = {
    placement: null,
    appearance: {
      color: (instance.styleOverride?.foreground ??
        "auto") as ComponentPropertyCodeValue["appearance"]["color"],
    },
  };
  if (command.shape !== undefined) {
    // A controlled source's outline is its Properties Shape choice.
    if (componentSourceShape(instance) === undefined)
      throw new Error(
        `${name} (${instance.symbolId}) has no shape choice; shape is for vccs, cccs, vcvs and ccvs`,
      );
    value.appearance.shape = command.shape;
  }
  const formalPin = document.netlist?.terminals.some((terminal) =>
    terminal.interfaceInstanceIds.includes(instance.id),
  );
  if (command.reference !== undefined) {
    // A Cell Pin is renamed through its interface, as its name field does.
    if (formalPin) value.displayName = command.reference;
    else value.netlistName = command.reference;
  }
  // A gate's input count is its Properties Inputs choice, not a netlist
  // parameter: set {inputs: "3"} switches the symbol and its default target
  // as that choice does (#1457).
  let parameterChange = command.parameters;
  const inputs = parameterChange?.set?.inputs;
  // A Library block takes any parameter name, so a gate without the choice
  // would export `inputs=3` instead of refusing it.
  if (
    inputs !== undefined &&
    !logicGateInputInfo(instance.symbolId) &&
    subcircuitDescriptor(instance.symbolId)
  )
    throw new Error(
      `${name} (${instance.symbolId}) has no input count; inputs is for the and, nand, or, nor, xor and xnor gates`,
    );
  if (inputs !== undefined && logicGateInputInfo(instance.symbolId)) {
    const count = Number(inputs);
    if (count !== 2 && count !== 3 && count !== 4)
      throw new Error(`inputs must be 2, 3, or 4; received "${inputs}"`);
    value.inputs = count as LogicGateInputCount;
    const { inputs: _inputs, ...set } = parameterChange!.set!;
    parameterChange =
      Object.keys(set).length || parameterChange!.unset?.length
        ? { ...parameterChange, set }
        : undefined;
  }
  if (parameterChange) {
    if (!instance.netlist)
      throw new Error(
        `${name} has no netlist parameters${
          resolver.resolve(instance.symbolId, instance.symbolVariantId)
            ?.definition.formulaPresentation
            ? "; use set-signal-flow for its formula or coefficient"
            : ""
        }`,
      );
    const changed = [
      ...Object.keys(parameterChange.set ?? {}),
      ...(parameterChange.unset ?? []),
    ];
    if (changed.some((key) => key.startsWith("spice.")))
      throw new Error(
        "spice.* keys are migration-only; use typed netlist facts",
      );
    const issue = parameterChange.set
      ? parameterIssue(project, instance, parameterChange.set)
      : undefined;
    if (issue) throw new Error(issue);
    // Properties holds the whole map: a key left out is removed.
    const parameters = {
      ...instance.netlist.parameters,
      ...(parameterChange.set ?? {}),
    };
    for (const key of parameterChange.unset ?? []) delete parameters[key];
    value.parameters = parameters;
  }
  if (command.signalFlow) {
    value.signalFlow = nextSignalFlow(instance, command.signalFlow, resolver);
  }
  const bodyEdits: SchematicEdit[] = [];
  if (command.supplies || command.terminals) {
    // Those Properties lists (#1833): a gate bound to a Cell has the Cell's
    // supplies (#1450), a Circuit Component those it maps to no pin.
    const hidden = hiddenTerminals(project, instance, resolver);
    const choose = (terminal: HiddenTerminal, netId: string | null) => {
      if (netId !== null && !document.nets.some((net) => net.id === netId))
        throw new Error(`Net not found: ${netId}`);
      if (terminal.rail)
        (value.supplies ??= {})[terminal.pinName] = netId ?? "";
      else (value.terminals ??= {})[terminal.pinName] = netId ?? "";
    };
    for (const [supply, netId] of Object.entries(command.supplies ?? {})) {
      if (netId === undefined) continue;
      const exact = hidden.find((item) => item.rail && item.pinName === supply);
      const candidates = hidden.filter((item) => item.rail === supply);
      if (!exact && candidates.length > 1)
        throw new Error(
          `${name} has several ${supply} terminals. Choose one by name: ${candidates.map((item) => item.formalName ?? item.pinName).join(", ")}`,
        );
      const terminal = exact ?? candidates[0];
      if (!terminal)
        throw new Error(`${name} has no ${supply} supply to choose`);
      choose(terminal, netId);
    }
    for (const [pinName, netId] of Object.entries(command.terminals ?? {})) {
      // A MOS body its artwork does not draw joins a Net by name alone, no
      // dashed wire: the drawing stays clean while the netlist keeps it
      // (#2429). null returns it to the Cell's body default.
      if (
        pinName === "B" &&
        netId !== undefined &&
        takesBodyNetByProperty(instance, resolver)
      ) {
        if (netId !== null && !document.nets.some((net) => net.id === netId))
          throw new Error(`Net not found: ${netId}`);
        bodyEdits.push(...mosBodyNetEdits([instance.id], netId));
        continue;
      }
      const exact =
        hidden.find((item) => item.pinName === pinName) ??
        hidden.find((item) => item.formalName === pinName);
      if (exact) {
        choose(exact, netId);
        continue;
      }
      if (
        resolver
          .resolve(instance.symbolId, instance.symbolVariantId)
          ?.definition.pins.some((pin) => pin.name === pinName)
      )
        throw new Error(`${name}.${pinName} is a pin of its symbol: wire it`);
      const aliases = hidden.filter((item) =>
        [item.pinName, item.formalName].some(
          (name) => name?.toLowerCase() === pinName.toLowerCase(),
        ),
      );
      if (aliases.length > 1)
        throw new Error(
          `${pinName} matches several terminals of ${name}. Use the exact terminal name.`,
        );
      const terminal = aliases[0];
      if (terminal) {
        choose(terminal, netId);
        continue;
      }
      const names = hidden.map((item) => item.pinName);
      throw new Error(
        `${name} has no terminal ${pinName} to set; ${
          names.length
            ? `those its symbol draws no pin for are ${
                names.length < 2
                  ? names[0]
                  : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
              }`
            : "its symbol draws every terminal it has"
        }`,
      );
    }
  }
  let clearControl = false;
  const switchControl = switchControlOf(project, document, instance);
  if (command.control !== undefined && switchControl !== undefined) {
    // A switch's control is the clock phase its label names (switch-control.ts).
    if (command.control !== null && typeof command.control !== "string")
      throw new Error(
        `${name} is a switch: its control is a clock phase such as Φ_1, or null for its own name`,
      );
    value.switchControl = command.control;
  } else if (typeof command.control === "string") {
    throw new Error(
      `${name} (${instance.symbolId}) takes no clock phase; a phase is for a switch clocked by its label`,
    );
  } else if (command.control !== undefined) {
    const control = command.control;
    // Properties cannot clear a control or set a legacy current sensor; an
    // Agent can, through the same netlist record.
    if (control === null || control.kind === "current") clearControl = true;
    else
      value.control =
        control.kind === "voltage"
          ? {
              positiveNetId: control.positiveNetId ?? "",
              negativeNetId: control.negativeNetId ?? "",
            }
          : {
              instanceId: control.instanceId ?? "",
              pinName: control.pinName ?? "",
              direction: control.direction,
            };
  }
  if (command.placement) {
    const requested = command.placement;
    if (!instance.placement)
      throw new Error(`${name} is not placed; place it first`);
    if (requested.position && requested.pinAnchor)
      throw new Error("Give position or pinAnchor, not both");
    if (requested.mirror && requested.reflect)
      throw new Error("Give mirror or reflect, not both");
    const rotation = requested.rotation ?? instance.placement.rotation;
    const mirror = requested.reflect
      ? reflectOrientation(
          instance.placement,
          requested.reflect === "y" ? "left-right" : "top-bottom",
        ).mirror
      : (requested.mirror ?? instance.placement.mirror);
    const position = requested.pinAnchor
      ? pinAnchoredPlacement(
          document,
          resolver,
          {
            ...instance,
            placement: { ...instance.placement, rotation, mirror },
          },
          requested.pinAnchor,
        ).position
      : (requested.position ?? instance.placement.position);
    value.placement = {
      coordinate: [position.x, position.y],
      rotation,
      mirror,
    };
  }
  // A move by a step, turning and mirroring nothing, carries the markers.
  const turned =
    value.placement != null &&
    instance.placement !== null &&
    (value.placement.rotation !== instance.placement.rotation ||
      value.placement.mirror !== instance.placement.mirror);
  const turnedPlacement =
    turned && value.placement
      ? {
          position: {
            x: value.placement.coordinate[0],
            y: value.placement.coordinate[1],
          },
          rotation: value.placement.rotation,
          mirror: value.placement.mirror,
        }
      : undefined;
  const keepAttached = command.placement?.keepMarkersAttached !== false;
  const carried =
    value.placement && instance.placement && !turned && keepAttached
      ? markersOnPinsOnly(document, resolver, instance)
      : [];
  // Turned or mirrored, the markers follow the pin they stand on (#2429).
  const following =
    turned && keepAttached && value.placement != null
      ? markersFollowingPins(
          document,
          resolver,
          instance,
          {
            position: {
              x: value.placement.coordinate[0],
              y: value.placement.coordinate[1],
            },
            rotation: value.placement.rotation,
            mirror: value.placement.mirror,
          },
          markersOnPinsOnly(document, resolver, instance),
        )
      : [];
  const plan = planPropertyApply(
    {
      project,
      document,
      resolver,
      instance,
      ...(parameterChange?.set
        ? { explicitlySetParameters: Object.keys(parameterChange.set) }
        : {}),
      ...(carried.length
        ? { carriedInstanceIds: carried.map(({ marker }) => marker.id) }
        : {}),
      // A move changes no connection unless the call asks it to (#2429).
      connectAtDrop: command.placement?.join === true,
    },
    value,
  );
  /** The receipt names the markers the planned edits did move. */
  const withNotes = (edits: SchematicEdit[]): AgentCommandPlan => {
    const moved = carried.filter(({ marker }) =>
      edits.some(
        (edit) =>
          edit.kind === "move_instance" && edit.instanceId === marker.id,
      ),
    );
    const notes = [
      ...(moved.length ? [markersMovedAlongNote(instance, moved)] : []),
      ...(command.placement?.join === true
        ? []
        : landedOnOtherNetNotes(document, resolver, instance, edits, carried)),
      ...(turnedPlacement
        ? [
            capacitorPlateNote(document, resolver, [
              { ...instance, placement: turnedPlacement },
            ]),
          ].filter((note) => note !== undefined)
        : []),
    ];
    return notes.length ? { edits, notes } : { edits };
  };
  const controlEdits = [
    ...bodyEdits,
    ...(clearControl
      ? [
          {
            kind: "set_instance_netlist" as const,
            instanceId: instance.id,
            netlist: {
              ...(instance.netlist?.binding
                ? { binding: instance.netlist.binding }
                : {}),
              // The parameters this same call leaves, not the ones it replaced.
              parameters: value.parameters
                ? Object.fromEntries(
                    Object.entries(value.parameters).filter(
                      ([, raw]) => raw.trim() !== "",
                    ),
                  )
                : { ...(instance.netlist?.parameters ?? {}) },
              ...(typeof command.control === "object" &&
              command.control?.kind === "current"
                ? { control: command.control }
                : {}),
            },
          },
        ]
      : []),
  ];
  switch (plan.kind) {
    case "rejected":
      throw new Error(plan.message);
    case "unchanged":
      return { edits: controlEdits };
    case "structure":
      if (controlEdits.length)
        throw new Error("Change the control in its own call");
      return { structureEdits: plan.structureEdits };
    case "connectivity": {
      const gate = gateRoutingOperationPlan(
        document,
        createRoutingOperationPlan(document, {
          intent: plan.intent,
          edits: plan.edits,
          diagnostics: [],
          expectedElectricalEffect: plan.expectedElectricalEffect,
        }),
        { symbolResolver: resolver },
      );
      if (!gate.ok) throw new Error(gate.message);
      return withNotes([...gate.edits, ...controlEdits]);
    }
    case "edits":
      return withNotes([...plan.edits, ...following, ...controlEdits]);
  }
}

/**
 * Where each marker standing on a pin goes when the part turns or mirrors:
 * by the step its pin moves, so it stands on that pin again.
 */
function markersFollowingPins(
  document: SchematicDocument,
  resolver: SymbolResolver,
  instance: Instance,
  placement: NonNullable<Instance["placement"]>,
  markers: readonly { marker: Instance; pinName: string }[],
): SchematicEdit[] {
  if (!markers.length) return [];
  const turned: SchematicDocument = {
    ...document,
    instances: document.instances.map((item) =>
      item.id === instance.id ? { ...item, placement } : item,
    ),
  };
  return markers.flatMap(({ marker, pinName }) => {
    const pin = { kind: "terminal" as const, instanceId: instance.id, pinName };
    const before = resolveEndpointPoint(document, resolver, pin);
    const after = resolveEndpointPoint(turned, resolver, pin);
    if (!before || !after || !marker.placement) return [];
    const dx = after.x - before.x;
    const dy = after.y - before.y;
    if (!dx && !dy) return [];
    return [
      {
        kind: "move_instance" as const,
        instanceId: marker.id,
        position: {
          x: Math.round(marker.placement.position.x + dx),
          y: Math.round(marker.placement.position.y + dy),
        },
      },
    ];
  });
}
