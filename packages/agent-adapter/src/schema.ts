import {
  AnnotationSchema,
  BodyFillSchema,
  DrawingOrderEntrySchema,
  InstanceNetlistDataSchema,
  DerivedPointSchema,
  DerivedRectSchema,
  DraftingDiagnosticSchema,
  DraftingObjectSchema,
  LayoutConstraintSchema,
  LayoutGroupSchema,
  JunctionRoleSchema,
  JunctionStyleOverrideSchema,
  NoConnectSchema,
  NetPowerDomainSchema,
  PlacementSchema,
  PointSchema,
  ResolvedDraftingGeometrySchema,
  PresentationIntentSchema,
  GridRectSchema,
  RouteEndpointSchema,
  RouteBranchSchema,
  JunctionSchema,
  RouteLegSchema,
  RoutePresentationSchema,
  RouteStyleOverrideSchema,
  SourceSpanSchema,
  StableIdSchema,
  SymbolLocalPointSchema,
  InstanceStyleOverrideSchema,
  SignalFlowParametersSchema,
  ExternalSubcircuitDefinitionSchema,
  CellNetlistInterfaceSchema,
  CellNetlistTerminalSchema,
  MosBulkDefaultsSchema,
  ProjectSimulationFolderSchema,
  SimulationCircuitBindingSchema,
  SimulationInputPathSchema,
  ProjectModelSourceSchema,
  TerminalRefSchema,
} from "@icm/model";
import { ObjectLocatorSchema, HierarchyFrameSchema } from "@icm/derived";
import {
  createProjectStructureEditSchema,
  SchematicEditSchema,
} from "@icm/edit-engine";
import { z } from "zod";
import { SimulationOperationSchema } from "@icm/simulation-service/contract";

import { lazyJsonSchema } from "./lazy-json-schema.js";
import { AgentAuthoringCommandSchema } from "./authoring-command.js";
export { AgentAuthoringCommandSchema } from "./authoring-command.js";
export type { AgentAuthoringCommand } from "./authoring-command.js";

export const AGENT_API_VERSION = "3.0" as const;
export const AGENT_SNAPSHOT_VERSION = "3.0" as const;
const AgentApiVersionSchema = z.literal(AGENT_API_VERSION);
const RequestBaseSchema = z.strictObject({
  apiVersion: AgentApiVersionSchema,
  requestId: StableIdSchema,
});

export const AgentPermissionsSchema = z.strictObject({
  snapshot: z.boolean(),
  render: z.boolean(),
  sourceSpans: z.boolean(),
  /** Grants non-persisting selection, Net-highlight, and viewport control. */
  semanticControl: z.boolean().optional(),
  edit: z.strictObject({
    geometry: z.boolean(),
    connectivity: z.boolean(),
    presentation: z.boolean(),
  }),
});

export const AgentLimitsSchema = z.strictObject({
  maxSnapshotBytes: z.number().int().positive().max(20_000_000),
  maxTransactionEdits: z.number().int().positive(),
  maxRenderBytes: z.number().int().positive().max(20_000_000),
  maxRequestBytes: z.number().int().positive().max(2_000_000),
  changeHistoryEntries: z.number().int().positive().max(256),
});
const AgentCapabilitiesRequestSchema = RequestBaseSchema.extend({
  operation: z.literal("capabilities"),
  // Existing clients validate the operation list against a closed enum.
  includeRunRecord: z.boolean().optional(),
});
/** Named non-Circuit resource advertised by a live browser Agent session. */
export const AgentFileResourceCapabilitySchema = z.strictObject({
  path: z.literal("/api/agent/sessions/{sessionId}/files"),
  operations: z.array(
    z.enum([
      "download",
      "stage",
      "inspect",
      "discard",
      "request-approval",
      "open",
      "simulation-input",
      "import-cell",
    ]),
  ),
  maxBytes: z.number().int().positive(),
  humanApprovalOperations: z.array(z.literal("request-approval")),
});
/** Separate, short-request Simulation Resource over the shared run registry. */
export const AgentSimulationResourceCapabilitySchema = z.strictObject({
  path: z.literal("/api/agent/sessions/{sessionId}/simulation"),
  operations: z.array(
    z.enum(
      SimulationOperationSchema.options.map(
        (schema) => schema.shape.operation.value,
      ),
    ),
  ),
  analyses: z.array(z.enum(["op", "dc", "ac", "tran", "noise"])),
  maxTimeoutMs: z.number().int().positive(),
  synchronous: z.literal(false),
});
/** Gallery discovery plus active and Cloud Project code operations. */
export const AgentProjectResourceCapabilitySchema = z.strictObject({
  path: z.literal("/api/agent/sessions/{sessionId}/projects"),
  operations: z.tuple([
    z.literal("list-projects"),
    z.literal("workspace"),
    z.literal("list-cells"),
    z.literal("import-cell"),
    z.literal("list-gallery"),
    z.literal("read-gallery-entry"),
    z.literal("read-gallery-entries"),
    z.literal("read-project-code"),
    z.literal("replace-project-code"),
    z.literal("read-netlist"),
    z.literal("replace-netlist"),
  ]),
  importMode: z.literal("project-local-copy"),
});
export const AgentSnapshotRequestSchema = RequestBaseSchema.extend({
  operation: z.literal("snapshot"),
  documentId: StableIdSchema,
  /** Full remains the default; lightweight projections never contain source text. */
  projection: z
    .enum([
      "full",
      "bootstrap",
      "geometry",
      "pins",
      "state",
      "folder-directory",
    ])
    .optional(),
  geometryIds: z.array(StableIdSchema).min(1).max(64).optional(),
  /** Geometry only: measure each annotation's drawn text as well (#1414). */
  textBounds: z.boolean().optional(),
  instanceIds: z.array(StableIdSchema).min(1).max(64).optional(),
  /** Full and pins only: each instance lists its labels as well (#1518). */
  instanceLabels: z.boolean().optional(),
  drawingPresentation: z
    .boolean()
    .optional()
    .describe(
      "Full Snapshot only: read effective drawing order and Instance body fill.",
    ),
  diagnosticDetail: z.enum(["counts", "items"]).optional(),
  includeSourceSpans: z.boolean().optional(),
  traceNet: z
    .strictObject({
      netId: StableIdSchema,
      hierarchyPath: z.array(HierarchyFrameSchema).max(32).optional(),
    })
    .optional(),
});
export const AgentWireAtAnchorSchema = z
  .strictObject({
    kind: z.literal("wire-at"),
    point: PointSchema,
    net: z.string().min(1).optional(),
    member: TerminalRefSchema.optional(),
  })
  .describe(
    "Resolve a tap on the current draft, including wires other connects of the batch draw, before or after it. A point off the tap grid taps at its nearest grid point on a wire (TAP_SNAPPED). Optional net or member restricts the intended Net; a tap joining a different crossing Net is rejected.",
  );
export const AgentWireMemberSelectionShape = {
  memberIds: z
    .array(StableIdSchema)
    .min(1)
    .max(256)
    .optional()
    .describe(
      "Ordered stable member IDs of this endpoint or Route. Use only one of memberId, memberIds or selectionExpression.",
    ),
  selectionExpression: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      "Select existing source members by expression, preserving expansion order. Shorthand such as <3,0> requires one explicit indexed source context. This does not name Nets or widen a scalar.",
    ),
};
const AgentWireIntentAnchorSchema = z
  .discriminatedUnion("kind", [
    AgentWireAtAnchorSchema,
    z
      .strictObject({ kind: z.literal("net"), net: z.string().min(1) })
      .describe(
        "Net ID or name; choose its nearest route to the other endpoint on the current draft.",
      ),
    z.strictObject({
      kind: z.literal("endpoint"),
      endpoint: RouteEndpointSchema,
      ...AgentWireMemberSelectionShape,
    }),
    z.strictObject({
      kind: z.literal("route-segment"),
      routeId: StableIdSchema,
      legId: StableIdSchema,
      memberId: StableIdSchema.optional(),
      ...AgentWireMemberSelectionShape,
      point: PointSchema,
    }),
    z.strictObject({ kind: z.literal("free"), point: PointSchema }),
  ])
  .refine((anchor) => {
    if (anchor.kind !== "endpoint" && anchor.kind !== "route-segment")
      return true;
    const memberId =
      anchor.kind === "endpoint" ? anchor.endpoint.memberId : anchor.memberId;
    return (
      [memberId, anchor.memberIds, anchor.selectionExpression].filter(
        (value) => value !== undefined,
      ).length <= 1
    );
  }, "Use only one of memberId, memberIds or selectionExpression");
export const AgentWireIntentSchema = z.strictObject({
  shareArrayPin: z.boolean().optional(),
  id: StableIdSchema,
  from: AgentWireIntentAnchorSchema,
  to: AgentWireIntentAnchorSchema,
  waypoints: z.array(PointSchema).max(256).optional(),
  routingMode: z.enum(["orthogonal", "octilinear", "free"]).optional(),
  cornerOrder: z
    .enum(["auto", "diagonal-first", "orthogonal-first"])
    .optional(),
});

/** Public subset of the canonical derived `ObjectLocator` runtime schema. */
const AgentObjectLocatorSchema = ObjectLocatorSchema.omit({
  sourceRef: true,
}).extend({
  kind: z.enum([
    "instance",
    "net",
    "route",
    "junction",
    "terminal",
    "annotation",
    "no-connect",
  ]),
});

/**
 * Semantic intents deliberately live inside `transact` so the public operation
 * set remains small. Unlike edits and wire intents, they never enter the
 * Edit Engine and therefore cannot change a Document revision or history.
 */
export const AgentSemanticIntentSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("activate-document") }),
  z.strictObject({
    kind: z.literal("select"),
    locator: AgentObjectLocatorSchema,
  }),
  z.strictObject({
    kind: z.literal("highlight-net"),
    netId: StableIdSchema,
    endpoint: RouteEndpointSchema.optional(),
  }),
  z.strictObject({ kind: z.literal("fit-document") }),
  z.strictObject({ kind: z.literal("clear-focus") }),
]);

/**
 * Agent writes use the exact current authoring contract. This boundary is
 * intentionally narrower than the internal Edit Engine union where product
 * policy forbids a removed asset or style.
 */
export const CELL_STRUCTURE_EDIT_KINDS = [
  "add_cell_terminal",
  "update_cell_terminal",
  "remove_cell_terminal",
  "reorder_cell_terminals",
  "set_cell_formal_parameters",
  "set_cell_symbol_presentation",
] as const;
function publicEdits<T extends { shape: { kind: { value: string } } }>(
  options: readonly T[],
  internalKind: T["shape"]["kind"]["value"],
): [T, ...T[]] {
  const [first, ...rest] = options.filter(
    (option) => option.shape.kind.value !== internalKind,
  );
  if (!first) throw new Error("The Agent needs an edit schema");
  return [first, ...rest];
}

// Groups can travel with a complete Cell. Canvas edits their membership.
// Typed by the edit schema's own name, so declarations that embed it stay
// within what the compiler will write out.
type AgentDocumentEditOption = (typeof SchematicEditSchema.options)[number];
const AgentDocumentEditSchema: z.ZodDiscriminatedUnion<
  [AgentDocumentEditOption, ...AgentDocumentEditOption[]],
  "kind"
> = z.discriminatedUnion(
  "kind",
  publicEdits(SchematicEditSchema.options, "set_instance_group"),
);
export const AgentSchematicEditSchema = AgentDocumentEditSchema.superRefine(
  (edit, context) => {
    if (CELL_STRUCTURE_EDIT_KINDS.some((kind) => edit.kind === kind)) {
      context.addIssue({
        code: "custom",
        message:
          "Cell interface and Cell-symbol edits must be wrapped in structureEdits",
      });
    }
    if (edit.kind === "add_instance") {
      if (edit.instance.symbolId === "vdd") {
        context.addIssue({
          code: "custom",
          path: ["instance", "symbolId"],
          message: "Use add_power_rail; vdd is not a symbol asset",
        });
      }
    }

    if (edit.kind === "set_instance_symbol" && edit.symbolId === "vdd") {
      context.addIssue({
        code: "custom",
        path: ["symbolId"],
        message: "Use add_power_rail; vdd is not a symbol asset",
      });
    }

    if (
      edit.kind === "set_presentation_style" &&
      edit.styleProfileId === "textbook-monochrome-v1"
    ) {
      context.addIssue({
        code: "custom",
        path: ["styleProfileId"],
        message: "Use the current Razavi product style profile",
      });
    }
  },
);
/** The structure path also permits Cell interface edits nested in a Cell transaction. */
const structureOptions = createProjectStructureEditSchema(
  AgentDocumentEditSchema,
).options;
// The Project planner must change settings and every affected follower together.
type AgentStructureOption = (typeof structureOptions)[number];
export const AgentProjectStructureEditSchema: z.ZodDiscriminatedUnion<
  [AgentStructureOption, ...AgentStructureOption[]],
  "kind"
> = z.discriminatedUnion(
  "kind",
  publicEdits(structureOptions, "set_netlist_settings"),
);

// Typed by its members' names, so the request schemas that spread it stay
// within what the compiler will write out.
const TransactionPayloadShape: {
  edits: z.ZodOptional<z.ZodArray<typeof AgentSchematicEditSchema>>;
  wireIntent: z.ZodOptional<
    z.ZodUnion<
      readonly [
        typeof AgentWireIntentSchema,
        z.ZodArray<typeof AgentWireIntentSchema>,
      ]
    >
  >;
  semanticIntent: z.ZodOptional<typeof AgentSemanticIntentSchema>;
  command: z.ZodOptional<typeof AgentAuthoringCommandSchema>;
  structureEdits: z.ZodOptional<
    z.ZodArray<typeof AgentProjectStructureEditSchema>
  >;
  actions: z.ZodOptional<z.ZodArray<z.ZodUnknown>>;
} = {
  edits: z.array(AgentSchematicEditSchema).min(1).optional(),
  wireIntent: z
    .union([AgentWireIntentSchema, z.array(AgentWireIntentSchema).min(1)])
    .optional(),
  semanticIntent: AgentSemanticIntentSchema.optional(),
  command: AgentAuthoringCommandSchema.optional(),
  structureEdits: z.array(AgentProjectStructureEditSchema).min(1).optional(),
  /** High-level authoring actions, which the editor plans as the MCP
   * client compiles them: see the authoring contract. A list with malformed
   * actions is refused with ACTION_COMPILE_FAILED naming each of them. */
  actions: z.array(z.unknown()).min(1).optional(),
};
function oneTransactionForm(
  request: {
    edits?: unknown;
    wireIntent?: unknown;
    semanticIntent?: unknown;
    structureEdits?: unknown;
    command?: unknown;
    actions?: unknown;
  },
  context: z.RefinementCtx,
): void {
  const forms = [
    request.edits,
    request.wireIntent,
    request.semanticIntent,
    request.structureEdits,
    request.command,
    request.actions,
  ];
  if (forms.filter((form) => form !== undefined).length !== 1) {
    context.addIssue({
      code: "custom",
      message:
        "Provide exactly one of edits, wireIntent, semanticIntent, structureEdits, command, or actions",
    });
  }
}
export const AgentTransactionPayloadSchema = z
  .strictObject(TransactionPayloadShape)
  .superRefine(oneTransactionForm);
const AgentTransactRequestSchema = RequestBaseSchema.extend({
  operation: z.literal("transact"),
  documentId: StableIdSchema,
  transactionId: StableIdSchema,
  expectedRevision: z.number().int().nonnegative(),
  expectedStructureRevision: z.number().int().nonnegative().optional(),
  dryRun: z.boolean().optional(),
  diagnosticDeltaDetail: z.enum(["full", "compact"]).optional(),
  /** Answer with `placed`; the editor lists "placed" in transactionForms. */
  includePlaced: z.boolean().optional(),
  /**
   * Run `actions` all-or-nothing ("all", default) or one by one ("each");
   * the editor lists "each" in transactionForms (#2896).
   */
  actionMode: z.enum(["all", "each"]).optional(),
  ...TransactionPayloadShape,
}).superRefine((request, context) => {
  oneTransactionForm(request, context);
  if (request.actionMode !== undefined && request.actions === undefined) {
    context.addIssue({
      code: "custom",
      path: ["actionMode"],
      message: "actionMode applies only to actions",
    });
  }
  if (
    request.structureEdits &&
    request.expectedStructureRevision === undefined
  ) {
    context.addIssue({
      code: "custom",
      path: ["expectedStructureRevision"],
      message: "Structural transactions require expectedStructureRevision",
    });
  }
});
export const AgentRenderRequestSchema = RequestBaseSchema.extend({
  operation: z.literal("render"),
  documentId: StableIdSchema,
  mode: z.enum(["formal", "diagnostics"]),
  bounds: GridRectSchema.optional(),
});

/**
 * Production and local clients use exactly the same four-operation contract.
 * Typed by its members' names, so its declaration stays within what the
 * compiler will write out.
 */
export const AgentProductionCircuitRequestSchema: z.ZodDiscriminatedUnion<
  [
    typeof AgentCapabilitiesRequestSchema,
    typeof AgentSnapshotRequestSchema,
    typeof AgentTransactRequestSchema,
    typeof AgentRenderRequestSchema,
  ],
  "operation"
> = z.discriminatedUnion("operation", [
  AgentCapabilitiesRequestSchema,
  AgentSnapshotRequestSchema,
  AgentTransactRequestSchema,
  AgentRenderRequestSchema,
]);
// Visual diagnostics are derived from rendered geometry. Text measurement and
// rotated drafting AABBs legitimately produce fractional coordinates even
// though persisted schematic coordinates remain integer-grid values.
const AgentDiagnosticBoundsSchema = z.strictObject({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
});

export const AgentDiagnosticSchema = z.strictObject({
  primary: ObjectLocatorSchema.omit({ sourceRef: true }).optional(),
  related: z.array(ObjectLocatorSchema.omit({ sourceRef: true })).optional(),
  code: z.string().min(1),
  domain: z.enum(["schema", "spice", "erc", "routing", "visual"]).optional(),
  severity: z.enum(["error", "warning", "info"]),
  category: z.enum(["structural", "observation"]).optional(),
  confidence: z.enum(["high", "medium", "low"]).optional(),
  gateEligible: z.boolean().optional(),
  message: z.string(),
  objectIds: z.array(StableIdSchema).optional(),
  path: z.array(z.union([z.string(), z.number().int()])).optional(),
  revision: z.number().int().nonnegative().optional(),
  bounds: AgentDiagnosticBoundsSchema.optional(),
  point: DerivedPointSchema.optional(),
  parameters: z
    .record(
      z.string(),
      z.union([z.string(), z.number().finite(), z.boolean(), z.null()]),
    )
    .optional(),
});
export const AgentDiffSchema = z.strictObject({
  documentId: StableIdSchema,
  fromRevision: z.number().int().nonnegative(),
  toRevision: z.number().int().nonnegative(),
  editKinds: z.array(z.string().min(1)),
  changedObjectIds: z.array(StableIdSchema),
});
const SnapshotPrimitiveSchema = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
]);

const AgentSnapshotLogicalNetIdSchema = StableIdSchema.describe(
  "Resolved Logical-Net representative valid only for this Snapshot Document revision; refresh after any committed edit",
);

const AgentSnapshotPinSchema = z.strictObject({
  name: z.string().min(1),
  /**
   * The name the artwork draws, where it differs: a Circuit Component's pin
   * 1 for its subcircuit's port a (#2855). Actions may name the pin by it.
   */
  drawnName: z.string().min(1).optional(),
  members: z
    .array(
      z.strictObject({
        id: StableIdSchema,
        name: z.string().min(1),
        netId: AgentSnapshotLogicalNetIdSchema.nullable(),
      }),
    )
    .min(1)
    .max(256)
    .optional(),
  role: z.string().min(1).nullable(),
  direction: z.enum(["north", "east", "south", "west"]).nullable(),
  visibility: z.enum(["visible", "implicit", "conditional", "unknown"]),
  localPosition: SymbolLocalPointSchema.nullable(),
  connection: z
    .strictObject({
      contactPoint: DerivedPointSchema,
      gridLanding: PointSchema,
      escapePath: z.array(DerivedPointSchema),
      outward: DerivedPointSchema.nullable(),
    })
    .nullable(),
  netId: AgentSnapshotLogicalNetIdSchema.nullable(),
});

const AgentNetlistFactsSchema = z.strictObject({
  control: InstanceNetlistDataSchema.shape.control,
  binding: z
    .discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("primitive"),
        deviceClass: z.string().min(1),
      }),
      z.strictObject({
        kind: z.literal("model"),
        deviceClass: z.string().min(1),
        name: z.string().min(1),
      }),
      z.strictObject({
        kind: z.literal("subcircuit"),
        childDocumentId: StableIdSchema,
      }),
      z.strictObject({
        kind: z.literal("external-subcircuit"),
        definitionId: StableIdSchema,
      }),
      z.strictObject({
        kind: z.literal("unresolved-subcircuit"),
        name: z.string().min(1),
      }),
    ])
    .optional(),
  parameters: z.record(z.string(), z.string()),
  terminalMapping: z
    .array(
      z.strictObject({
        sourcePosition: z.number().int().nonnegative(),
        pinName: z.string().min(1),
      }),
    )
    .optional(),
});

/** A label that names or values one part, as its instance lists it (#1518). */
export const AgentSnapshotInstanceLabelSchema = z.strictObject({
  id: StableIdSchema,
  kind: AnnotationSchema.shape.kind,
  /** The named parameter a value label shows; absent for the part's Value. */
  parameter: z.string().min(1).optional(),
  /** Whether the canvas draws it. */
  visible: z.boolean(),
  resolvedText: z.string(),
  /** Where its text stands: the point a move-annotation position sets. */
  position: DerivedPointSchema,
});

export const AgentSnapshotInstanceSchema = z.strictObject({
  styleOverride: InstanceStyleOverrideSchema.optional(),
  bodyFill: BodyFillSchema.optional(),
  supportsBodyFill: z
    .boolean()
    .optional()
    .describe(
      "Whether the active Symbol has a fillable body. Returned with drawingPresentation.",
    ),
  signalFlowParameters: SignalFlowParametersSchema.optional(),
  id: StableIdSchema,
  reference: z.string().min(1).nullable(),
  cellTerminal: z
    .strictObject({
      id: StableIdSchema,
      name: z.string().min(1),
      direction: z.enum(["input", "output", "inout", "passive"]),
    })
    .optional()
    .describe(
      "A Cell Pin marker's formal terminal. Such a marker has no Reference; this is its name.",
    ),
  masterName: z.string().min(1).nullable(),
  symbolId: StableIdSchema,
  symbolVariantId: StableIdSchema.nullable(),
  target: z.string().nullable(),
  model: z.string().nullable(),
  parameters: z.record(z.string(), SnapshotPrimitiveSchema),
  placement: PlacementSchema.nullable(),
  bounds: DerivedRectSchema.nullable(),
  pins: z.array(AgentSnapshotPinSchema),
  mosBulk: z
    .strictObject({
      status: z.enum([
        "explicit",
        "cell-default",
        "instance-override",
        "supply-default",
        "no-connect",
        "unresolved",
      ]),
      netId: StableIdSchema.nullable(),
    })
    .optional(),
  sourceRef: SourceSpanSchema.optional(),
  netlist: AgentNetlistFactsSchema.optional(),
  annotations: z
    .array(AgentSnapshotInstanceLabelSchema)
    .optional()
    .describe(
      "Asked for with instanceLabels: the part's name, value and parameter labels (a Cell Pin marker's name label too), by annotation id; absent when it has none.",
    ),
});

const AgentSnapshotNetSchema = z.strictObject({
  id: AgentSnapshotLogicalNetIdSchema,
  name: z.string().min(1).nullable(),
  scope: z.enum(["local", "global"]),
  powerDomain: NetPowerDomainSchema,
  terminals: z.array(TerminalRefSchema),
  routeIds: z.array(StableIdSchema),
  junctionIds: z.array(StableIdSchema),
});

const AgentSnapshotRouteSchema = z.strictObject({
  id: StableIdSchema,
  members: RouteBranchSchema.shape.members,
  netId: AgentSnapshotLogicalNetIdSchema,
  start: RouteEndpointSchema,
  legs: z.array(RouteLegSchema).min(1),
  presentation: RoutePresentationSchema.optional(),
  styleOverride: RouteStyleOverrideSchema.optional(),
  polyline: z.array(DerivedPointSchema).min(2).nullable(),
});

const AgentSnapshotJunctionSchema = z.strictObject({
  id: StableIdSchema,
  members: JunctionSchema.shape.members,
  netId: AgentSnapshotLogicalNetIdSchema,
  position: PointSchema,
  role: JunctionRoleSchema.optional(),
  styleOverride: JunctionStyleOverrideSchema.optional(),
  contactAnchor: TerminalRefSchema.optional(),
});

const AgentSnapshotNoConnectSchema = NoConnectSchema;

// The Document's record with each member's Reference beside its ID, so an
// Agent reads which parts are coupled without looking the IDs up.
const AgentSnapshotInductorCouplingMemberSchema = z.strictObject({
  instanceId: StableIdSchema,
  reference: z.string().min(1).nullable(),
  dotPin: z.string().min(1),
});
const AgentSnapshotInductorCouplingSchema = z.strictObject({
  id: StableIdSchema,
  name: z.string().min(1),
  members: z.tuple([
    AgentSnapshotInductorCouplingMemberSchema,
    AgentSnapshotInductorCouplingMemberSchema,
  ]),
  k: z.string().min(1),
  arrow: z.literal(false).optional(),
});

export const AgentSnapshotDocumentSchema = z.strictObject({
  netlist: CellNetlistInterfaceSchema.optional(),
  drawingOrder: z
    .array(DrawingOrderEntrySchema)
    .optional()
    .describe(
      "Effective order from back to front. Returned with drawingPresentation.",
    ),
  mosBulkDefaults: MosBulkDefaultsSchema.optional(),
  inductorCouplings: z
    .array(AgentSnapshotInductorCouplingSchema)
    .min(1)
    .optional()
    .describe(
      "Coupled inductor pairs (SPICE K), absent when none: each member's dotPin is its dotted end; arrow:false hides the curved arrow. Change with couple-inductors, remove with delete {kind:'inductor-coupling'}.",
    ),
  id: StableIdSchema,
  name: z.string().min(1),
  revision: z.number().int().nonnegative(),
  sourceStatus: z.enum([
    "in-sync",
    "geometry-only-changed",
    "connectivity-modified",
  ]),
  sourceBinding: z
    .strictObject({
      cellName: z.string().min(1),
      sourceRef: SourceSpanSchema.optional(),
    })
    .optional(),
  bounds: DerivedRectSchema.nullable(),
  presentation: PresentationIntentSchema,
  cellInterface: z
    .strictObject({
      name: z.string().min(1),
      terminals: z.array(CellNetlistTerminalSchema),
    })
    .nullable(),
  instances: z.array(AgentSnapshotInstanceSchema),
  nets: z.array(AgentSnapshotNetSchema),
  routes: z.array(AgentSnapshotRouteSchema),
  junctions: z.array(AgentSnapshotJunctionSchema),
  noConnects: z.array(AgentSnapshotNoConnectSchema),
  annotations: z.array(
    AnnotationSchema.safeExtend({ resolvedText: z.string().optional() }),
  ),
  // ADR 0010 WP-R4: each drafting object carries its canonical shape plus the
  // derived resolved geometry (position(s)/bounds/diagnostics) computed from
  // the single resolveDraftingObjectGeometry entry.
  drafting: z.strictObject({
    objects: z.array(
      z.strictObject({
        object: DraftingObjectSchema,
        // P1: strict typed contract — no z.unknown. The derived geometry and
        // its diagnostics are validated by the shared model schemas; the entry
        // carries only resolvedGeometry (which includes bounds), not a
        // duplicate top-level bounds.
        resolvedGeometry: ResolvedDraftingGeometrySchema,
        diagnostics: z.array(DraftingDiagnosticSchema),
      }),
    ),
  }),
  layoutGroups: z.array(LayoutGroupSchema),
  constraints: z.array(LayoutConstraintSchema),
  diagnostics: z.array(AgentDiagnosticSchema),
});

const AgentProjectIndexDocumentSchema = z.strictObject({
  id: StableIdSchema,
  name: z.string().min(1),
  instanceCount: z.number().int().nonnegative(),
  netCount: z.number().int().nonnegative(),
  references: z.array(
    z.strictObject({
      instanceId: StableIdSchema,
      targetName: z.string().min(1),
      targetDocumentId: StableIdSchema.nullable(),
      targetKind: z.enum(["internal", "external", "unresolved"]).optional(),
      targetDefinitionId: StableIdSchema.nullable().optional(),
    }),
  ),
});

export const AgentBootstrapSnapshotSchema = z.strictObject({
  snapshotVersion: z.literal(AGENT_SNAPSHOT_VERSION),
  byteLength: z.number().int().nonnegative(),
  project: z.strictObject({
    id: StableIdSchema,
    name: z.string().min(1),
    structureRevision: z.number().int().nonnegative(),
    topDocumentId: StableIdSchema,
    simulationFolderCount: z.number().int().nonnegative(),
    documents: z.array(
      z.strictObject({
        id: StableIdSchema,
        name: z.string().min(1),
        revision: z.number().int().nonnegative(),
        instanceCount: z.number().int().nonnegative(),
        netCount: z.number().int().nonnegative(),
      }),
    ),
  }),
  document: z.strictObject({
    id: StableIdSchema,
    name: z.string().min(1),
    revision: z.number().int().nonnegative(),
    instanceCount: z.number().int().nonnegative(),
    netCount: z.number().int().nonnegative(),
    routeCount: z.number().int().nonnegative(),
    junctionCount: z.number().int().nonnegative(),
    annotationCount: z.number().int().nonnegative(),
    noConnectCount: z.number().int().nonnegative(),
    draftingObjectCount: z.number().int().nonnegative(),
  }),
});

export const AgentSessionSnapshotSchema = z.strictObject({
  snapshotVersion: z.literal(AGENT_SNAPSHOT_VERSION),
  electricalTopologyHash: z.string().regex(/^[a-f0-9]{64}$/u),
  byteLength: z.number().int().nonnegative(),
  project: z.strictObject({
    externalSubcircuitDefinitions: z
      .array(ExternalSubcircuitDefinitionSchema)
      .optional(),
    modelSources: z.array(ProjectModelSourceSchema).optional(),
    id: StableIdSchema,
    name: z.string().min(1),
    structureRevision: z.number().int().nonnegative(),
    topDocumentId: StableIdSchema,
    documents: z.array(AgentProjectIndexDocumentSchema).min(1),
    /** Named saved intents. Prepare addresses one explicitly by stable id. */
    simulationFolders: z.array(ProjectSimulationFolderSchema),
  }),
  document: AgentSnapshotDocumentSchema,
});

const ResponseBaseSchema = z.strictObject({
  apiVersion: AgentApiVersionSchema,
  requestId: StableIdSchema,
});
export const AgentCapabilitiesResponseSchema = ResponseBaseSchema.extend({
  operation: z.literal("capabilities"),
  ok: z.literal(true),
  capabilities: z.strictObject({
    apiVersions: z.tuple([z.literal(AGENT_API_VERSION)]),
    snapshotVersions: z.tuple([z.literal(AGENT_SNAPSHOT_VERSION)]),
    operations: z.tuple([
      z.literal("capabilities"),
      z.literal("snapshot"),
      z.literal("transact"),
      z.literal("render"),
    ]),
    editKinds: z.array(z.string().min(1)),
    commandKinds: z.array(z.string()).optional(),
    transactionForms: z.array(z.string()).optional(),
    permissions: AgentPermissionsSchema,
    limits: AgentLimitsSchema,
    resources: z
      .strictObject({
        file: AgentFileResourceCapabilitySchema,
        simulation: AgentSimulationResourceCapabilitySchema.optional(),
        project: AgentProjectResourceCapabilitySchema.optional(),
      })
      .optional(),
  }),
});
const TraceNetRefSchema = z.strictObject({
  documentId: StableIdSchema,
  netId: StableIdSchema,
  hierarchyPath: z.array(HierarchyFrameSchema),
});
const TraceInterfaceSchema = z.strictObject({
  parentDocumentId: StableIdSchema,
  instanceId: StableIdSchema,
  parentPinName: z.string(),
  childDocumentId: StableIdSchema,
  childTerminalName: z.string(),
  childNetId: StableIdSchema,
  parentMemberId: StableIdSchema.optional(),
  parentMemberName: z.string().optional(),
  childMemberId: StableIdSchema.optional(),
  childMemberName: z.string().optional(),
});
const AgentNetTraceSchema = z.strictObject({
  highlights: z.array(
    TraceNetRefSchema.extend({
      routes: z.array(StableIdSchema),
      junctions: z.array(StableIdSchema),
      visibleEndpoints: z.array(RouteEndpointSchema),
    }),
  ),
  hops: z.array(
    z.union([
      z.strictObject({
        direction: z.enum(["up", "down"]),
        from: TraceNetRefSchema,
        to: TraceNetRefSchema,
        frame: TraceInterfaceSchema,
      }),
      z.strictObject({
        direction: z.literal("global"),
        from: TraceNetRefSchema,
        to: TraceNetRefSchema,
        foldedName: z.string(),
      }),
    ]),
  ),
});
const AgentSnapshotResponseSchema = ResponseBaseSchema.extend({
  apiVersion: z.literal(AGENT_API_VERSION),
  operation: z.literal("snapshot"),
  ok: z.literal(true),
  revision: z.number().int().nonnegative(),
  snapshot: AgentSessionSnapshotSchema,
  diagnostics: z.array(AgentDiagnosticSchema),
  trace: AgentNetTraceSchema.nullable().optional(),
});
export const AgentBootstrapSnapshotResponseSchema = ResponseBaseSchema.extend({
  apiVersion: z.literal(AGENT_API_VERSION),
  operation: z.literal("snapshot"),
  ok: z.literal(true),
  projection: z.literal("bootstrap"),
  revision: z.number().int().nonnegative(),
  context: AgentBootstrapSnapshotSchema,
});

export const AgentDocumentStateResponseSchema = ResponseBaseSchema.extend({
  operation: z.literal("snapshot"),
  ok: z.literal(true),
  projection: z.literal("state"),
  projectId: StableIdSchema,
  structureRevision: z.number().int().nonnegative(),
  documentId: StableIdSchema,
  documentName: z.string().min(1),
  revision: z.number().int().nonnegative(),
  instanceCount: z.number().int().nonnegative(),
  netCount: z.number().int().nonnegative(),
  counts: z.strictObject({
    errors: z.number().int().nonnegative(),
    warnings: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  diagnostics: z.array(AgentDiagnosticSchema).optional(),
});

export const AgentFolderDirectoryResponseSchema = ResponseBaseSchema.extend({
  operation: z.literal("snapshot"),
  ok: z.literal(true),
  projection: z.literal("folder-directory"),
  projectId: StableIdSchema,
  structureRevision: z.number().int().nonnegative(),
  documentId: StableIdSchema,
  revision: z.number().int().nonnegative(),
  folders: z
    .array(
      z.strictObject({
        id: StableIdSchema,
        name: z.string().trim().min(1).max(128),
        entry: SimulationInputPathSchema,
        circuitBindings: z.array(SimulationCircuitBindingSchema).max(1024),
      }),
    )
    .max(64),
});

export const AgentGeometryObjectSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("instance"),
    id: StableIdSchema,
    placement: PlacementSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal("route"),
    id: StableIdSchema,
    netId: StableIdSchema,
    members: RouteBranchSchema.shape.members,
    start: RouteEndpointSchema,
    legs: z.array(RouteLegSchema),
    presentation: RoutePresentationSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("junction"),
    id: StableIdSchema,
    netId: StableIdSchema,
    members: JunctionSchema.shape.members,
    position: PointSchema,
  }),
  z.strictObject({
    kind: z.literal("annotation"),
    id: StableIdSchema,
    anchor: AnnotationSchema.shape.anchor,
    rotation: AnnotationSchema.shape.rotation,
    alignment: AnnotationSchema.shape.alignment,
    /**
     * Asked for with textBounds, for a label the canvas draws: the point its
     * alignment end stands on, which move-annotation's position sets, and
     * the box its glyphs fill.
     */
    text: z
      .strictObject({ position: DerivedPointSchema, bounds: DerivedRectSchema })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("drafting"),
    id: StableIdSchema,
    object: DraftingObjectSchema,
  }),
  z.strictObject({
    kind: z.literal("no-connect"),
    id: StableIdSchema,
    object: NoConnectSchema,
  }),
]);
export const AgentGeometrySnapshotResponseSchema = ResponseBaseSchema.extend({
  operation: z.literal("snapshot"),
  ok: z.literal(true),
  projection: z.literal("geometry"),
  projectId: StableIdSchema,
  structureRevision: z.number().int().nonnegative(),
  documentId: StableIdSchema,
  revision: z.number().int().nonnegative(),
  objects: z.array(AgentGeometryObjectSchema).max(64),
  missingObjectIds: z.array(StableIdSchema).max(64),
});

export const AgentPinsSnapshotResponseSchema = ResponseBaseSchema.extend({
  operation: z.literal("snapshot"),
  ok: z.literal(true),
  projection: z.literal("pins"),
  projectId: StableIdSchema,
  structureRevision: z.number().int().nonnegative(),
  documentId: StableIdSchema,
  revision: z.number().int().nonnegative(),
  instances: z.array(AgentSnapshotInstanceSchema).max(64),
  mosBulkDefaults: AgentSnapshotDocumentSchema.shape.mosBulkDefaults,
  missingInstanceIds: z.array(StableIdSchema).max(64),
});

const AgentSemanticIntentResultSchema = z.strictObject({
  kind: z.enum([
    "activate-document",
    "select",
    "highlight-net",
    "fit-document",
    "clear-focus",
  ]),
  documentId: StableIdSchema,
  objectIds: z.array(StableIdSchema),
  netId: StableIdSchema.optional(),
});
/** An instance a transaction placed, new or put back, by the name it got. */
export const AgentPlacedInstanceSchema = z.strictObject({
  id: StableIdSchema,
  symbolId: StableIdSchema,
  /** Its Reference, or a Cell Pin marker's terminal name; a ground has none. */
  reference: z.string().min(1).optional(),
});
/** One action's outcome in an `actionMode: "each"` transaction (#2896). */
export const AgentActionResultSchema = z.strictObject({
  actionIndex: z.number().int().nonnegative(),
  /** The action's kind, or `schema` for a malformed one. */
  actionKind: z.string().min(1),
  ok: z.boolean(),
  code: z.string().min(1).optional(),
  message: z.string().optional(),
});
export const AgentTransactSuccessResponseSchema = ResponseBaseSchema.extend({
  operation: z.literal("transact"),
  ok: z.literal(true),
  applied: z.boolean(),
  revision: z.number().int().nonnegative(),
  proposedRevision: z.number().int().nonnegative(),
  diff: AgentDiffSchema,
  /** Document-local terminal equivalence only; not full electrical equivalence. */
  terminalConnectivityChanged: z.boolean().optional(),
  diagnostics: z.array(AgentDiagnosticSchema),
  diagnosticDelta: z
    .strictObject({
      added: z.array(AgentDiagnosticSchema),
      removed: z.array(AgentDiagnosticSchema),
      removedIds: z.array(z.string()).optional(),
    })
    .optional(),
  resolvedRoutes: z
    .array(
      z.strictObject({
        routeId: StableIdSchema,
        polyline: z.array(DerivedPointSchema).min(2),
      }),
    )
    .optional(),
  /**
   * A successful semantic transaction's result, or that of the focus an
   * action list ends with, shown once the list committed (#1517).
   */
  semantic: AgentSemanticIntentResultSchema.optional(),
  /**
   * What a committed transaction placed, in Document order, only for
   * `includePlaced`: a strict older client refuses an unknown field (#2697).
   */
  placed: z.array(AgentPlacedInstanceSchema).optional(),
  /**
   * Per-action outcomes, in input order, only for `actionMode: "each"` (#2896).
   */
  actionResults: z.array(AgentActionResultSchema).min(1).optional(),
  projectStructure: z
    .strictObject({
      fromRevision: z.number().int().nonnegative(),
      toRevision: z.number().int().nonnegative(),
      changedDocumentIds: z.array(StableIdSchema),
      documentIds: z.array(StableIdSchema).optional(),
      topDocumentId: StableIdSchema.optional(),
    })
    .optional(),
});
export const AgentRenderResponseSchema = ResponseBaseSchema.extend({
  operation: z.literal("render"),
  ok: z.literal(true),
  revision: z.number().int().nonnegative(),
  artifact: z.strictObject({
    mediaType: z.literal("image/svg+xml"),
    encoding: z.literal("base64"),
    data: z.string(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    byteLength: z.number().int().nonnegative(),
    mode: z.enum(["formal", "diagnostics"]),
  }),
  diagnostics: z.array(AgentDiagnosticSchema),
});
/** One call of an action list that needs several (ACTION_BATCH_NOT_ATOMIC). */
const AgentActionCallSchema = z.strictObject({
  actionIndices: z.array(z.number().int().nonnegative()),
  actionKinds: z.array(z.string()),
  sends: z.enum([
    "command",
    "commands",
    "edit batch",
    "placement batch",
    "delete batch",
    "wires",
    "focus",
  ]),
});
/** One action a refused list refuses (ACTION_COMPILE_FAILED). */
const AgentActionIssueSchema = z.strictObject({
  actionIndex: z.number().int().nonnegative(),
  /** The action's kind, or `schema` for a malformed one. */
  actionKind: z.string().min(1),
  message: z.string(),
  /**
   * Not checked further: the action names a part this earlier action would
   * have placed; repairing that one is the repair.
   */
  dependsOn: z.number().int().nonnegative().optional(),
});
const AgentErrorResponseSchema = ResponseBaseSchema.extend({
  operation: z.enum(["error", "snapshot", "transact", "render"]),
  ok: z.literal(false),
  revision: z.number().int().nonnegative().optional(),
  error: z.strictObject({
    code: z.string().min(1),
    message: z.string(),
    /** ACTION_BATCH_NOT_ATOMIC: the calls to send instead, in order. */
    calls: z.array(AgentActionCallSchema).optional(),
    /** ACTION_BATCH_NOT_ATOMIC: how many transactions the list compiles to. */
    transactions: z.number().int().positive().optional(),
    /** An action list's refusal: the action it concerns. */
    actionIndex: z.number().int().nonnegative().optional(),
    /** The kind of that action, or `schema` for a malformed one. */
    actionKind: z.string().min(1).optional(),
    /** ACTION_COMPILE_FAILED: every action the list refuses, in order. */
    issues: z.array(AgentActionIssueSchema).min(1).optional(),
  }),
  diagnostics: z.array(AgentDiagnosticSchema),
});

const AgentProductionCircuitResponseSchema = z.union([
  AgentCapabilitiesResponseSchema,
  AgentBootstrapSnapshotResponseSchema,
  AgentDocumentStateResponseSchema,
  AgentFolderDirectoryResponseSchema,
  AgentGeometrySnapshotResponseSchema,
  AgentPinsSnapshotResponseSchema,
  AgentSnapshotResponseSchema,
  AgentTransactSuccessResponseSchema,
  AgentRenderResponseSchema,
  AgentErrorResponseSchema,
]);
export const AgentCircuitResponseSchema = AgentProductionCircuitResponseSchema;
export const agentCircuitRequestJsonSchema = lazyJsonSchema(
  AgentProductionCircuitRequestSchema,
);
export const agentCircuitResponseJsonSchema = lazyJsonSchema(
  AgentProductionCircuitResponseSchema,
);

export type AgentPermissions = z.infer<typeof AgentPermissionsSchema>;
export type AgentLimits = z.infer<typeof AgentLimitsSchema>;
export type AgentCircuitRequest = z.infer<
  typeof AgentProductionCircuitRequestSchema
>;
export type AgentSnapshotRequest = z.infer<typeof AgentSnapshotRequestSchema>;
export type AgentSemanticIntent = z.infer<typeof AgentSemanticIntentSchema>;
export type AgentRenderRequest = z.infer<typeof AgentRenderRequestSchema>;
export type AgentCircuitResponse = z.infer<typeof AgentCircuitResponseSchema>;
export type AgentActionResult = z.infer<typeof AgentActionResultSchema>;
export type AgentDiagnostic = z.infer<typeof AgentDiagnosticSchema>;
export type AgentDiff = z.infer<typeof AgentDiffSchema>;
export type AgentBootstrapSnapshot = z.infer<
  typeof AgentBootstrapSnapshotSchema
>;
export type AgentSessionSnapshot = z.infer<typeof AgentSessionSnapshotSchema>;
export type AgentSnapshotDocument = z.infer<typeof AgentSnapshotDocumentSchema>;
export type AgentSnapshotInstanceLabel = z.infer<
  typeof AgentSnapshotInstanceLabelSchema
>;
export type AgentFileResourceCapability = z.infer<
  typeof AgentFileResourceCapabilitySchema
>;
export type AgentSimulationResourceCapability = z.infer<
  typeof AgentSimulationResourceCapabilitySchema
>;
export type AgentProjectResourceCapability = z.infer<
  typeof AgentProjectResourceCapabilitySchema
>;
