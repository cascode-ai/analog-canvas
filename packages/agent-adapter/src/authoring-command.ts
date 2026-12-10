import { NetlistParameterNameSchema } from "@icm/model";
import { z } from "zod";
import {
  ApplyModelSourceEditSchema,
  CellSymbolArtworkInputSchema,
} from "@icm/edit-engine";
import {
  CellSymbolSideSchema,
  PointSchema,
  StableIdSchema,
  RichTextDocumentSchema,
  PlacementSchema,
  InstancePlacementRequestSchema,
  InstanceNetlistDataSchema,
  SignalFlowParametersSchema,
  ComponentDefinitionSchema,
  NoConnectSchema,
  GridRectSchema,
} from "@icm/model";

/** Small server-planned conveniences; results still commit as existing edits. */
export const AgentPinAnchorSchema = z
  .strictObject({
    pinName: z.string().min(1),
    position: PointSchema,
  })
  .describe(
    "Exact routing grid landing, not artwork contact. Unreachable positions are rejected with the nearest reachable landing.",
  );
const OptionalPinAnchorSchema = AgentPinAnchorSchema.optional().describe(
  "When supplied, solves the origin instead of using placement.position; keeps orientation.",
);
// Reuse schema identities so the full HTTP contract emits one definition per
// shared field shape; runtime constraints are unchanged.
const NameSchema = z.string().min(1).max(128);
const SelectedIdsSchema = z.array(StableIdSchema).default([]);
const NonemptyIdsSchema = z.array(StableIdSchema).min(1);
const SelectionSchema = z.strictObject({
  instanceIds: SelectedIdsSchema,
  routeIds: SelectedIdsSchema,
  junctionIds: SelectedIdsSchema,
  annotationIds: SelectedIdsSchema,
  draftingIds: SelectedIdsSchema,
});
const RouteNetCommandSchema = z.strictObject({
  kind: z.literal("route-net"),
  target: z
    .discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("net"), net: z.string().min(1) }),
      z.strictObject({
        kind: z.literal("member"),
        instanceId: StableIdSchema,
        pinName: z.string().min(1),
      }),
      z.strictObject({
        kind: z.literal("pins"),
        pins: z
          .array(
            z.strictObject({
              instanceId: StableIdSchema,
              pinName: z.string().min(1),
            }),
          )
          .min(2),
      }),
      z.strictObject({
        kind: z.literal("import-net"),
        sourceNetId: StableIdSchema,
      }),
    ])
    .describe(
      "Current Net ID/name, member pin, explicit pins to join, or an original import-reference Net. Routes only missing visible connections.",
    ),
  trunk: z
    .strictObject({ start: PointSchema, end: PointSchema })
    .optional()
    .describe(
      "Straight horizontal/vertical trunk; otherwise use MST guidance. Atomic; refused if it meets a part, another Net's pin or wire (or, with avoid, a label).",
    ),
  avoid: z
    .boolean()
    .optional()
    .describe(
      "Route round part bodies, markers and drawn labels too, searching the grid when no simple path is clear; with trunk, branches go round. No path: refused naming the pins.",
    ),
  prefer: z
    .enum(["above", "below", "left", "right"])
    .optional()
    .describe(
      "The side a detour takes when it must leave the span of its ends.",
    ),
});
const TextInputSchema = z.union([
  z.string().min(1).max(256),
  RichTextDocumentSchema,
]);
const SelectionSchemaWithNoConnects = SelectionSchema.extend({
  noConnectIds: SelectedIdsSchema,
});
const BatchItemSchema = z.discriminatedUnion("kind", [
  z
    .strictObject({
      kind: z.literal("set-properties"),
      instanceId: StableIdSchema,
      reference: NameSchema.optional().describe(
        "The part's Reference; for a Cell Pin, the Pin's name.",
      ),
      parameters: z
        .strictObject({
          set: z
            .record(z.string().min(1), z.string().min(1).max(1024))
            .optional(),
          unset: z.array(z.string().min(1)).max(64).optional(),
        })
        .optional(),
      signalFlow: z
        .strictObject({
          formula: z.string().min(1).max(256).nullable().optional(),
          coefficient: z.string().min(1).max(64).nullable().optional(),
          bodyWidth: SignalFlowParametersSchema.shape.bodyWidth
            .unwrap()
            .nullable()
            .optional(),
          bodyHeight: SignalFlowParametersSchema.shape.bodyHeight
            .unwrap()
            .nullable()
            .optional(),
        })
        .optional()
        .describe("A formula block's drawing; null clears a field."),
      supplies: z
        .strictObject({
          VDD: StableIdSchema.nullable().optional(),
          VSS: StableIdSchema.nullable().optional(),
        })
        .optional()
        .describe("A block's supply Net by ID; null returns it to Auto."),
      terminals: z
        .record(z.string().min(1), StableIdSchema.nullable())
        .optional()
        .describe(
          "The Net of a terminal no pin of the part's symbol draws, by pin (a block's VDD, a substrate's B or SUB, an inductor's CT); null returns a supply to Auto and leaves another unconnected.",
        ),
      control: z
        .union([
          InstanceNetlistDataSchema.shape.control.unwrap(),
          z.string().trim().min(1).max(128),
        ])
        .nullable()
        .optional()
        .describe(
          "A controlled source's control; null clears it. For a switch clocked by its label (a two-terminal switch, a chopper or an SPDT), the clock phase as written, e.g. Φ_1 or PHIA_bar (_bar draws an overbar); null clocks it by its own name. Its label keeps its visibility.",
        ),
      shape: z
        .enum(["circle", "diamond"])
        .optional()
        .describe(
          "A controlled source's outline (vccs, cccs, vcvs, ccvs): circle, the default, or diamond. Its netlist, pins and wires stay.",
        ),
      placement: z
        .strictObject({
          position: PointSchema.optional(),
          pinAnchor: AgentPinAnchorSchema.optional(),
          rotation: PlacementSchema.shape.rotation.optional(),
          mirror: PlacementSchema.shape.mirror.optional(),
          reflect: z
            .enum(["x", "y"])
            .optional()
            .describe("Reflect in place: y flips left-right, x top-bottom."),
          join: z
            .boolean()
            .optional()
            .describe(
              "true: a moved part joins a pin or wire it lands on, as a drag does. Default: it only moves; landing on another Net is warned (LANDED_ON_OTHER_NET).",
            ),
          keepMarkersAttached: z
            .boolean()
            .optional()
            .describe(
              "Default true: grounds, supply markers and Cell Pins standing unwired on the part's pins move with it, and after a turn or mirror stand on the same pins again. false leaves them where they are.",
            ),
        })
        .optional(),
    })
    .describe(
      "Change one part as Apply in Properties does, through the same planner. A move changes no connection unless placement.join is true.",
    ),
  z
    .strictObject({
      kind: z.literal("set-text"),
      target: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("annotation"), id: StableIdSchema }),
        z.strictObject({ kind: z.literal("drafting"), id: StableIdSchema }),
      ]),
      text: TextInputSchema,
    })
    .describe(
      "Commit a text as the canvas editor does; on a part's or Cell Pin's name label, RichText that spells the name only restyles it. A Net label takes set-net-label.",
    ),
  z.strictObject({
    kind: z.literal("add-text"),
    id: StableIdSchema,
    position: PointSchema,
    text: TextInputSchema,
    alignment: z.enum(["start", "middle", "end"]).optional(),
    rotation: z
      .union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)])
      .optional(),
  }),
  z
    .strictObject({
      kind: z.literal("arrange-instances"),
      instanceIds: z.array(StableIdSchema).min(2),
      axis: z.enum(["x", "y"]),
      coordinate: z.number().int().optional(),
    })
    .describe(
      "Line up part origins on one coordinate (the first part's when left out).",
    ),
  z
    .strictObject({
      kind: z.literal("disconnect-pin"),
      instanceId: StableIdSchema,
      pinName: z.string().min(1).max(128),
      memberId: StableIdSchema.optional(),
    })
    .describe(
      "Free one pin from its Net, as its menu does. For a bus, memberId is required and detaches only that lane while preserving other connections.",
    ),
  z
    .strictObject({
      kind: z.literal("set-no-connect"),
      endpoints: z.array(NoConnectSchema.shape.endpoint).min(1),
      marked: z.boolean(),
    })
    .describe(
      "Mark or clear an explicit set of unused scalar pins or bus members atomically. Connected members require explicit disconnection first.",
    ),
  z
    .strictObject({
      kind: z.literal("delete-selection"),
      selection: SelectionSchemaWithNoConnects,
    })
    .describe(
      "Explicit selection. Includes owned displays and formal interface declarations, and, as in the GUI, a wire that only tapped a deleted part into other wiring. Select all object IDs for complete Cell deletion.",
    ),
  z
    .strictObject({
      kind: z.literal("delete-wires"),
      net: z.string().min(1).optional().describe("Net ID or name."),
      bbox: GridRectSchema.optional().describe(
        "Wires with a segment in or across it, as a crossing marquee takes them.",
      ),
      instance: z
        .string()
        .min(1)
        .optional()
        .describe("Reference or ID: the wires ending on its pins."),
    })
    .refine(
      (command) =>
        [command.net, command.bbox, command.instance].filter(
          (given) => given !== undefined,
        ).length === 1,
      { message: "Give exactly one of net, bbox or instance" },
    )
    .describe(
      "Delete wires chosen by exactly one of net, bbox or instance, with the Junctions and Net labels they leave alone, in one undo; parts stay. Matching no wire is refused.",
    ),
  z
    .strictObject({
      kind: z.literal("relocate"),
      parts: z
        .array(
          z.strictObject({
            instance: z
              .string()
              .min(1)
              .describe("Reference, ID or Cell Pin name."),
            position: PointSchema,
            rotation: PlacementSchema.shape.rotation.optional(),
            mirror: PlacementSchema.shape.mirror.optional(),
          }),
        )
        .min(1)
        .max(64),
    })
    .describe(
      "Move and turn parts to these places and redraw their wires with route-net, so every Net keeps exactly its pins and the netlist stays the same; markers standing unwired on their pins go along. One undo; a connection that cannot be redrawn is refused with nothing changed.",
    ),
  z
    .strictObject({
      kind: z.literal("render-net-as"),
      net: z.string().min(1).describe("Net ID or name."),
      as: z.enum(["ground", "supply"]),
    })
    .describe(
      "Draw a Net the textbook way: a ground marker that keeps its name (named ground; node 0 takes the plain ground) or a supply marker named after it on each of its pins, and its wires deleted. Its name, scope and netlist stay; pins already carrying a marker are left alone, and an old marker left touching nothing of it goes. One undo.",
    ),
  // Several Cell instances place in one call and one undo, as place-components
  // places several built-in parts (#1231).
  z.strictObject({
    kind: z.literal("place-cell"),
    childDocumentId: StableIdSchema,
    instanceId: StableIdSchema,
    reference: NameSchema.optional().describe(
      "X and a number; omit it for the next free one, as the GUI names a Cell instance.",
    ),
    placement: PlacementSchema,
    pinAnchor: OptionalPinAnchorSchema,
  }),
  RouteNetCommandSchema,
  z
    .strictObject({
      kind: z.literal("move-junction"),
      junctionId: StableIdSchema,
      position: PointSchema,
    })
    .describe(
      "Move an existing Junction and reshape every incident Route atomically; preserve connectivity and respect protected geometry.",
    ),
  z
    .strictObject({
      kind: z.literal("move-wire-segment"),
      routeId: StableIdSchema,
      segmentIndex: z.number().int().nonnegative().max(4096),
      to: PointSchema,
    })
    .describe(
      "Drag segmentIndex (0-based along polyline) of an ordinary wire to to, inserting doglegs at fixed pins or sliding rail taps as the GUI does.",
    ),
  z.strictObject({
    kind: z.literal("set-port-direction"),
    target: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("terminal"), id: StableIdSchema }),
      z.strictObject({ kind: z.literal("port"), id: StableIdSchema }),
      z.strictObject({ kind: z.literal("port-name"), name: z.string().min(1) }),
    ]),
    direction: z.enum(["input", "output", "inout", "passive"]),
  }),
  z.strictObject({
    kind: z.literal("set-vdd-mode"),
    instanceId: StableIdSchema,
    mode: z.enum(["cell-pin", "internal", "global"]),
  }),
  z
    .strictObject({
      kind: z.literal("set-mos-bulk-default"),
      mos: z.enum(["nmos", "pmos"]),
      net: z
        .string()
        .min(1)
        .nullable()
        .describe("Net ID or name; null clears the default."),
    })
    .describe(
      "The Cell's NMOS or PMOS body default, as its settings in Properties set it: bodies on the old default move to the Net; wired bodies stay.",
    ),
  z
    .strictObject({
      kind: z.literal("add-cell-terminal"),
      net: z
        .string()
        .min(1)
        .describe(
          "Net ID or name; a name no Net has declares a Pin nothing connects yet.",
        ),
      direction: z.enum(["input", "output", "inout", "passive"]).optional(),
    })
    .describe(
      "Make a Net a Cell Pin with no drawn Port, as a .subckt pin is read: its labels and wires stay, the Pin takes its name onto the .subckt line and callers' blocks; remove-cell-terminal undoes it.",
    ),
  z.strictObject({
    kind: z.literal("remove-cell-terminal"),
    terminalId: StableIdSchema,
  }),
  z
    .strictObject({
      kind: z.literal("set-display-alias"),
      instanceId: StableIdSchema.optional().describe(
        "A part or Port, whose name label shows the text.",
      ),
      annotationId: StableIdSchema.optional().describe(
        "A Net label instead of a part.",
      ),
      text: z.string().trim().min(1).max(128).nullable(),
    })
    .describe(
      "Show text on a part's or Port's name label, or on a Net label, while the part keeps its own Reference, the Pin its name and the Net its name in the netlist, connectivity and same-name joining, e.g. an op-amp X1 drawn A1 or Net VEA_OUT drawn VEA,OUT; give exactly one of instanceId or annotationId; null shows the name again. Survives Project Code and Copy as the label's text.",
    ),
  z.strictObject({
    kind: z.literal("set-instance-display"),
    instanceIds: z.array(StableIdSchema).min(1),
    showReference: z.boolean().optional(),
    showValue: z.boolean().optional(),
    showParameters: z
      .record(NetlistParameterNameSchema, z.boolean())
      .optional(),
    showSupplyPins: z.boolean().optional(),
    showVocmPin: z.boolean().optional(),
  }),
  z
    .strictObject({
      kind: z.literal("expand-net-labels"),
      expression: z.string().min(1).max(256),
      routeIds: z.array(StableIdSchema).min(1),
    })
    .describe(
      "Expand a signal expression onto distinct existing scalar branches in explicit routeIds order, with one atomic Label edit.",
    ),
  z.strictObject({
    kind: z.literal("set-net-label"),
    memberMap: z
      .record(StableIdSchema, z.string().min(1).max(256).nullable())
      .optional(),
    convertLegacy: z.boolean().optional(),
    annotationId: StableIdSchema,
    netId: StableIdSchema,
    text: TextInputSchema.describe(
      "Plain text takes the label's standard look (VB1 reads V over a B1 subscript); RichText sets its own, and only restyles an existing label whose name it spells.",
    ),
    position: PointSchema.optional(),
    placement: z.enum(["fixed", "stub-end"]).optional(),
    alignment: z.enum(["start", "middle", "end"]).optional(),
  }),
  z.strictObject({
    kind: z.literal("set-model"),
    instanceId: StableIdSchema,
    model: z.string().max(128),
    preserveValue: z.boolean().optional(),
  }),
  z
    .strictObject({
      kind: z.literal("move-annotation"),
      annotationId: StableIdSchema,
      position: PointSchema,
      alignment: z
        .enum(["start", "middle", "end"])
        .optional()
        .describe(
          "Which end of the text stands at position: start (text to its right), middle or end; omitted keeps the label's.",
        ),
    })
    .describe(
      "Absolute drawing position; preserve electrical binding and object ownership.",
    ),
  z
    .strictObject({
      kind: z.literal("declare-global-net"),
      name: NameSchema,
      powerDomain: z.enum(["vdd", "ground"]).optional(),
    })
    .describe(
      "Declare a scalar global Net in this Cell, independent of drawn markers or terminal bindings.",
    ),
  z
    .strictObject({
      kind: z.literal("remove-global-net"),
      name: NameSchema,
    })
    .describe(
      "Remove the Cell's authored global declaration after unbinding its terminals.",
    ),
  // A VDD rail and a VSS rail draw in one call and one undo (#1517).
  z.strictObject({
    kind: z.literal("add-power-rail"),
    start: PointSchema,
    end: PointSchema,
    netId: StableIdSchema.optional(),
    name: NameSchema.optional(),
    labelEnd: z
      .enum(["start", "end"])
      .optional()
      .describe(
        "End of a new rail that carries its label. Omit to choose a clear end.",
      ),
    scope: z
      .enum(["local", "global"])
      .optional()
      .describe(
        "Defaults to the existing Net scope, otherwise local; global must be intentional.",
      ),
    joinPins: z
      .boolean()
      .optional()
      .describe(
        "true: pins whose contact lies on the rail join it, as the GUI draws a rail; otherwise they stay apart and are warned (RAIL_OVER_UNJOINED_PIN).",
      ),
  }),
  z
    .strictObject({
      kind: z.literal("extend-power-rail"),
      routeId: StableIdSchema.describe("Any segment of the rail."),
      start: PointSchema,
      end: PointSchema,
    })
    .describe(
      "Set a straight Power Rail's two ends on its own line. Taps and the one label stay; no pin is joined.",
    ),
]);
export function isBatchableAuthoringCommand(command: {
  kind: string;
}): command is z.infer<typeof BatchItemSchema> {
  return BatchItemSchema.options.some(
    (option) => option.shape.kind.value === command.kind,
  );
}
export const AgentAuthoringCommandSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("apply-component-artwork"),
    instanceId: StableIdSchema,
    definition: ComponentDefinitionSchema,
  }),
  z.strictObject({
    kind: z.literal("create-component-variant"),
    instanceId: StableIdSchema,
    identity: StableIdSchema,
  }),
  z.strictObject({
    kind: z.literal("apply-component-definition"),
    edit: ApplyModelSourceEditSchema,
  }),
  ...BatchItemSchema.options,
  z
    .strictObject({
      kind: z.literal("arrange-labels"),
      instanceIds: NonemptyIdsSchema,
      compact: z.boolean().optional(),
      avoidCollisions: z.boolean().optional(),
      referenceStyle: z.enum(["preserve", "first-letter-subscript"]).optional(),
      includeManual: z
        .boolean()
        .optional()
        .describe(
          "Also repair labels moved by hand that the label findings report (struck, crowded, overlapping, far from their part), only to a clear place.",
        ),
      hideCrowdedValues: z
        .boolean()
        .optional()
        .describe(
          "With includeManual: hide a visible value display (parameters untouched) as a last resort when it collides with another label and no placement fits name and value cleanly.",
        ),
      side: z
        .enum(["left", "right", "top", "bottom", "outside"])
        .optional()
        .describe(
          "Side tried first; outside = away from the drawing's centre line, mirrored halves.",
        ),
    })
    .describe(
      "Opt-in, bounded one-pass placement of visible default Instance labels. Compact/collision avoidance default true. Preserve manually positioned (unless includeManual), locked and custom-styled labels, bindings and electrical names, and name those left in place (LABELS_LEFT_IN_PLACE); unresolved clashes remain observations.",
    ),
  // One preset today; the enum leaves room for more (#1350).
  z
    .strictObject({
      kind: z.literal("apply-label-preset"),
      preset: z
        .enum(["textbook"])
        .describe(
          "textbook: MOS W/L hidden, other values left as they are, names in their role look (R_L, I_SS, M_1) and labels arranged as arrange-labels arranges them.",
        ),
      instanceIds: NonemptyIdsSchema.optional().describe(
        "Left out: every placed part of the Cell.",
      ),
    })
    .describe(
      "A figure's label convention in one step and one undo. Nothing hidden is shown; labels arrange-labels leaves alone keep their place and look.",
    ),
  z.strictObject({
    kind: z.literal("batch"),
    commands: z
      .array(BatchItemSchema)
      .min(1)
      .describe(
        "Ordered atomic route-net, power rail, label, model, display, annotation move, direction, VDD mode, bulk default or Cell Pin commands; one undo, no partial commit.",
      ),
  }),
  z.strictObject({
    kind: z.literal("place-components"),
    instances: z
      .array(InstancePlacementRequestSchema)
      .min(1)
      .describe(
        "A part without a reference takes the next free name, as a GUI insert does.",
      ),
    pinAnchors: z
      .record(StableIdSchema, AgentPinAnchorSchema)
      .optional()
      .describe(
        "By new Instance ID. Solves placement.position from this pin; preserves rotation/mirror. No implicit connection.",
      ),
    terminalDirections: z
      .record(StableIdSchema, z.enum(["input", "output", "inout", "passive"]))
      .optional(),
    supplyScopes: z
      .record(StableIdSchema, z.enum(["local", "global"]))
      .optional(),
    displays: z
      .record(
        StableIdSchema,
        z.strictObject({
          showReference: z.boolean().optional(),
          showValue: z.boolean().optional(),
        }),
      )
      .optional()
      .describe(
        "By new device Instance ID: its labels from the start. Left out, the name shows alone; showValue:true shows the value given, else the catalog default (#1435).",
      ),
  }),
  z.strictObject({
    kind: z.literal("place-existing"),
    instanceId: StableIdSchema,
    placement: PlacementSchema.optional().describe(
      "Origin and orientation. With pinAnchor only the orientation is read; left out, the part goes upright and unmirrored.",
    ),
    pinAnchor: OptionalPinAnchorSchema,
  }),
  z.strictObject({
    kind: z.literal("transform"),
    selection: SelectionSchema,
    transform: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("translate"), delta: PointSchema }),
      z.strictObject({
        kind: z.literal("rotate"),
        degrees: z.union([
          z.literal(45),
          z.literal(90),
          z.literal(135),
          z.literal(180),
          z.literal(225),
          z.literal(270),
          z.literal(315),
        ]),
        center: PointSchema.optional(),
      }),
      z.strictObject({
        kind: z.literal("mirror"),
        axis: z.enum(["x", "y"]),
        center: PointSchema.optional(),
      }),
    ]),
  }),
  z.strictObject({
    kind: z.literal("copy"),
    selection: SelectionSchema,
    offset: PointSchema,
  }),
  z.strictObject({
    kind: z.literal("align"),
    selection: SelectionSchema,
    mode: z.enum(["left", "right", "top", "bottom", "center-x", "center-y"]),
  }),
  z.strictObject({
    kind: z.literal("detach-move"),
    instanceIds: NonemptyIdsSchema,
    delta: PointSchema,
  }),
  z.strictObject({
    kind: z.literal("unplace"),
    instanceIds: NonemptyIdsSchema,
  }),
  z.strictObject({
    kind: z.literal("reset-cell"),
    mode: z.enum(["clear-drawing", "reset-placement", "reset-body"]),
  }),
  z.strictObject({
    kind: z.literal("create-cell"),
    id: StableIdSchema,
    name: NameSchema,
  }),
  z.strictObject({
    kind: z.literal("rename-cell"),
    id: StableIdSchema,
    name: NameSchema,
  }),
  z.strictObject({ kind: z.literal("delete-cell"), id: StableIdSchema }),
  z
    .strictObject({ kind: z.literal("set-top-cell"), id: StableIdSchema })
    .describe(
      "Make Cell id the Project's default entry. Moves nothing and changes no simulation's Cell.",
    ),
  z
    .strictObject({
      kind: z.literal("make-unique-cell"),
      instanceId: StableIdSchema.describe(
        "A Cell instance in the target Document.",
      ),
      id: StableIdSchema.describe("The copy's new Cell id."),
      name: NameSchema.optional().describe(
        "Defaults to the source's next free number, as Amp_2.",
      ),
    })
    .describe(
      "Give one instance its own copy of its Cell, calling the same children; the Cell's other uses keep it. One undo.",
    ),
  z
    .strictObject({
      kind: z.literal("replace-cell"),
      instanceIds: NonemptyIdsSchema.describe(
        "Cell or external circuit instances in the target Document.",
      ),
      replacementId: StableIdSchema,
      allUses: z
        .boolean()
        .optional()
        .describe(
          "Also every other use, in any Document, of what those instances call.",
        ),
    })
    .describe(
      "Switch instances to a Cell with the same Pin names (any case) and bus members; each member keeps its Net. Refuses a cycle; drops overrides the new Cell does not declare. One undo.",
    ),
  z
    .strictObject({
      kind: z.literal("flatten-instance"),
      instanceId: StableIdSchema.describe(
        "A Cell instance in the target Document.",
      ),
    })
    .describe(
      "Put the instance's Cell parts into the target Document in its place, with its parameter values; Nets stay joined, unrouted. Other uses keep the Cell. One undo.",
    ),
  z
    .strictObject({
      kind: z.literal("cell-from-selection"),
      instanceIds: NonemptyIdsSchema.describe(
        "Parts of the target Document to move.",
      ),
      id: StableIdSchema.describe("The new Cell's id."),
      name: NameSchema,
    })
    .describe(
      "Move parts into a new Cell placed where they were: one Pin per Net leaving them, named after it; parent parameters they use pass through. Refuses splitting an inductor coupling. One undo.",
    ),
  z.strictObject({
    kind: z.literal("bind-cell-parameter"),
    instanceId: StableIdSchema,
    field: NameSchema,
    name: NameSchema,
    defaultValue: z.string().min(1).max(1024).optional(),
  }),
  z.strictObject({
    kind: z.literal("rename-cell-parameter"),
    oldName: NameSchema,
    newName: NameSchema,
  }),
  z.strictObject({
    kind: z.literal("set-cell-parameter-default"),
    name: NameSchema,
    defaultValue: z.string().min(1).max(1024),
  }),
  z.strictObject({
    kind: z.literal("remove-cell-parameter"),
    name: NameSchema,
  }),
  z.strictObject({
    kind: z.literal("rename-cell-terminal"),
    terminalId: StableIdSchema,
    name: NameSchema,
    mergeExistingPort: z.boolean().optional(),
    memberMap: z
      .record(StableIdSchema, z.string().min(1).max(256).nullable())
      .optional(),
    convertLegacy: z.boolean().optional(),
  }),
  z
    .strictObject({
      kind: z.literal("set-cell-symbol-pins"),
      pins: z
        .array(
          z.strictObject({
            name: NameSchema,
            side: CellSymbolSideSchema,
            offset: z
              .number()
              .int()
              .optional()
              .describe(
                "From Symbol origin, multiple of 10. Omitted: unchanged side stays, changed side takes first free slot.",
              ),
          }),
        )
        .min(1)
        .max(256)
        .optional(),
      pack: z.boolean().optional(),
      pitch: z.literal([20, 40]).optional(),
    })
    .refine((command) => Boolean(command.pins?.length || command.pack), {
      message: "Give pins to arrange or pack: true",
    })
    .describe(
      "Arrange or pack this Cell's block Pins (pack:true closes gaps and fits body). Callers keep Nets and redraw.",
    ),
  z
    .strictObject({
      kind: z.literal("set-cell-pin-order"),
      pins: z.array(NameSchema).min(1).max(256),
    })
    .describe(
      "Order this Cell's Pins (its .subckt port order) by name: those named first, as given; the rest after them in their order.",
    ),
  z
    .strictObject({
      kind: z.literal("set-cell-symbol-size"),
      width: z.number().int().positive().max(100_000),
      height: z.number().int().positive().max(100_000),
    })
    .describe(
      "Size this Cell's block body (multiples of 20, 10 inside explicit edges, fitting Pins and names). Callers redraw and keep Nets.",
    ),
  CellSymbolArtworkInputSchema.extend({
    kind: z.literal("set-cell-symbol-artwork"),
  }).describe(
    'Draw this Cell\'s block with its own artwork, or reset it (symbolMode "automatic"). artworkText: raw Symbol JSON (omitted: the current artwork). pinMap: every Cell Pin by name to {pinName} or {supply}; omitted, the current map while it fits, else same names. Callers redraw and keep their Nets and netlist.',
  ),
]);
export type AgentAuthoringCommand = z.infer<typeof AgentAuthoringCommandSchema>;
