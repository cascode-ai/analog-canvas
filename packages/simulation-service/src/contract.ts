import { z } from "zod";
import {
  SimulationRawPlotOrdinalsSchema,
  SimulationPostprocessorOriginSchema,
} from "@icm/spice-run";
import { SimulationResultSchema } from "@icm/spice-run";
import {
  ObjectLocatorSchema,
  SimulationCircuitBindingSchema,
  SimulationRunPlanAxisSchema,
  SimulationRunVariantSchema,
  type SimulationRunPlanAxis,
  SimulationEnvironmentSelectionSchema,
  SimulationMeasurementSpecSchema,
  SourceSpanSchema,
} from "@icm/model";
import type {
  CompiledSimulationDeviceOperatingPoint,
  CompiledSimulationExpression,
  CompiledSimulationOutput,
} from "@icm/netlist";

export const Id = z.string().min(1).max(256);
export const Digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const EnvironmentSchema = SimulationEnvironmentSelectionSchema;
export const SimulationSourceLocationSchema = z.strictObject({
  scope: z.enum(["authored", "generated", "prepared", "model-source"]),
  sourceId: Id.optional(),
  revision: z.number().int().nonnegative().optional(),
  path: z.string(),
  textDigest: Digest,
  startOffset: z.number().int().nonnegative(),
  endOffset: z.number().int().nonnegative(),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
});
export type SimulationSourceLocation = z.infer<
  typeof SimulationSourceLocationSchema
>;
export const ProblemSchema = z.strictObject({
  code: Id,
  message: z.string(),
  stage: z.enum(["input", "prepare", "start", "read", "cancel", "export"]),
  recovery: z.enum([
    "fix-input",
    "reprepare",
    "retry-same-request",
    "retry-after",
    "reauthorize",
    "not-retryable",
  ]),
  retryAfterMs: z.number().nonnegative().optional(),
  correlationId: Id.optional(),
  currentRevision: z.number().int().nonnegative().optional(),
  fileEdit: z
    .strictObject({
      applied: z.literal(false),
      path: z.string().optional(),
      operationIndex: z.number().int().nonnegative().optional(),
      operation: z.enum(["replace", "patch", "write", "remove"]).optional(),
      matchCount: z.number().int().nonnegative().optional(),
      expectedRevision: z.number().int().nonnegative().optional(),
    })
    .optional(),
  diagnostics: z
    .array(
      z.strictObject({
        code: Id,
        message: z.string(),
        severity: z.enum(["error", "warning", "info"]),
        primary: ObjectLocatorSchema.optional(),
        field: z.string().optional(),
        path: z.string().optional(),
        sourceRef: SourceSpanSchema.optional(),
        source: SimulationSourceLocationSchema.optional(),
        modelSource: z
          .strictObject({
            sourceId: Id,
            revision: z.number().int().nonnegative(),
          })
          .optional(),
      }),
    )
    .optional(),
});
export type Problem = z.infer<typeof ProblemSchema>;
export function problem(
  code: string,
  message: string,
  stage: Problem["stage"],
  recovery: Problem["recovery"] = "fix-input",
): { ok: false; error: Problem } {
  return { ok: false, error: { code, message, stage, recovery } };
}
export const ArtifactRefSchema = z.strictObject({
  id: Id,
  /** Stable evidence identity; id is the current session's read locator. */
  fileId: Id.optional(),
  name: z.string(),
  mediaType: z.string(),
  byteLength: z.number().int().nonnegative(),
  sha256: Digest,
  /** Producer-assigned semantics; optional only for historical archives. */
  role: z
    .enum([
      "source",
      "prepared",
      "source-map",
      "execution-input",
      "executed",
      "raw",
      "result",
      "table",
      "specs",
      "log",
      "diagnostics",
      "manifest",
    ])
    .optional(),
  sourcePath: z.string().optional(),
  analysisIndex: z.number().int().nonnegative().optional(),
});
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;
/** The run artifact holding a preparation's Prepared view. */
export const PREPARATION_VIEW_ARTIFACT = "preparation.json";
/** Roles of the prepared input a run publishes ahead of its own output. */
export const PREPARED_INPUT_ROLES: ReadonlySet<ArtifactRef["role"]> = new Set([
  "source",
  "prepared",
  "source-map",
  "execution-input",
]);
export const SimulationSignalTargetsSchema = z.record(
  z.string(),
  z.array(
    z.strictObject({
      rootDocumentId: Id,
      documentId: Id,
      netId: Id,
      occurrence: z.array(Id),
      terminal: z
        .strictObject({ instanceId: Id, pinName: z.string().min(1).max(128) })
        .optional(),
    }),
  ),
);
export const ResultCatalogSchema = z.strictObject({
  schemaVersion: z.literal(1),
  runId: Id,
  preparedId: Id,
  inputRevision: z.string(),
  /** Present for new runs; historical catalogs may predate source ownership. */
  source: z.lazy(() => RecordedSourceSchema).optional(),
  /** Missing on historical catalogs: do not infer permission to auto-prune. */
  retentionPolicy: z.literal("cache").optional(),
  signalTargets: SimulationSignalTargetsSchema.optional(),
  execution: z.enum([
    "pending",
    "completed",
    "completed-with-dropped-input",
    "failed",
    "timed-out",
    "cancelled",
    "lost",
  ]),
  collection: z.enum(["pending", "complete", "partial"]),
  error: ProblemSchema.optional(),
  files: z.array(ArtifactRefSchema),
  datasets: z.array(
    z.strictObject({
      id: Id,
      analysisIndex: z.number().int().nonnegative(),
      analysis: z.enum(["op", "dc", "ac", "tran", "noise"]),
      plotName: z.string(),
      pointCount: z.number().int().nonnegative(),
      axis: z
        .strictObject({ name: z.string(), unit: z.string().nullable() })
        .optional(),
      signals: z.array(
        z.strictObject({
          name: z.string(),
          quantity: z.string(),
          unit: z.string().nullable(),
        }),
      ),
      scalars: z
        .array(
          z.strictObject({
            name: z.string(),
            quantity: z.string(),
            unit: z.string().nullable(),
            representations: z.array(
              z.strictObject({
                artifactId: Id,
                fileId: Id,
                selector: z.string(),
              }),
            ),
          }),
        )
        .optional(),
      representations: z.array(
        z.strictObject({
          artifactId: Id,
          fileId: Id,
          selector: z.string(),
        }),
      ),
    }),
  ),
});
export type ResultCatalog = z.infer<typeof ResultCatalogSchema>;
export const SimulationHistoryEntrySchema = ResultCatalogSchema.pick({
  runId: true,
  preparedId: true,
  inputRevision: true,
  source: true,
  execution: true,
  collection: true,
}).extend({
  storedAt: z.number(),
  storage: z.enum(["persistent", "memory"]),
  fileCount: z.number().int().nonnegative(),
  byteLength: z.number().int().nonnegative(),
  retention: z.enum([
    "saved",
    "cache",
    "catalog-only",
    "session-only",
    "unverified",
  ]),
  archiveCount: z.number().int().nonnegative(),
});
export type SimulationHistoryEntry = z.infer<
  typeof SimulationHistoryEntrySchema
>;
export const SimulationHistoryUsageSchema = z.strictObject({
  fileCount: z.number().int().nonnegative(),
  byteLength: z.number().int().nonnegative(),
  unreferencedFileCount: z.number().int().nonnegative(),
  unreferencedBytes: z.number().int().nonnegative(),
  catalogCount: z.number().int().nonnegative(),
  fileLimit: z.number().int().positive(),
  byteLimit: z.number().int().positive(),
  /** Browser evidence can remain pending reclamation while another tab uses it. */
  cleanupDeferred: z.boolean(),
});
export const SimulationHistoryDeletionSchema = z.strictObject({
  runId: Id,
  dryRun: z.boolean(),
  deleted: z.boolean(),
  retention: SimulationHistoryEntrySchema.shape.retention,
  archiveCount: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  byteLength: z.number().int().nonnegative(),
  reclaimedFiles: z.number().int().nonnegative(),
  reclaimedBytes: z.number().int().nonnegative(),
  cleanupDeferred: z.boolean(),
});
export const VectorSchema = z.strictObject({
  probeId: Id,
  vector: z.string(),
  quantity: z.enum(["voltage", "current", "native"]),
});
export const CompiledOutputExpressionSchema: z.ZodType<CompiledSimulationExpression> =
  z.lazy(() =>
    z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("acquisition"),
        acquisitionId: Id,
        quantity: z.enum(["voltage", "current", "native"]),
      }),
      z.strictObject({
        kind: z.literal("constant"),
        value: z.number().finite(),
        unit: z.string().min(1).optional(),
      }),
      ...(
        [
          "negate",
          "magnitude",
          "db20",
          "phase",
          "real",
          "imaginary",
          "absolute",
        ] as const
      ).map((kind) =>
        z.strictObject({
          kind: z.literal(kind),
          operand: CompiledOutputExpressionSchema,
        }),
      ),
      ...(["add", "subtract", "multiply", "divide"] as const).map((kind) =>
        z.strictObject({
          kind: z.literal(kind),
          left: CompiledOutputExpressionSchema,
          right: CompiledOutputExpressionSchema,
        }),
      ),
    ]),
  );
export const CompiledOutputSchema: z.ZodType<CompiledSimulationOutput> =
  z.strictObject({
    id: Id,
    label: z.string().min(1).max(128),
    expression: CompiledOutputExpressionSchema,
  });
export const CompiledDeviceOperatingPointSchema: z.ZodType<CompiledSimulationDeviceOperatingPoint> =
  z.strictObject({
    id: Id,
    documentId: Id,
    instanceId: Id,
    occurrence: z.array(Id),
    reference: z.string().min(1),
    polarity: z.enum(["nmos", "pmos"]),
    values: z.array(
      z.strictObject({
        parameter: z.enum([
          "vgs",
          "vds",
          "vbs",
          "id",
          "gm",
          "gds",
          "gmbs",
          "vth",
          "vdsat",
        ]),
        label: z.string(),
        unit: z.enum(["V", "A", "S"]),
        expression: CompiledOutputExpressionSchema,
      }),
    ),
  });
export const PreparedSchema = z.strictObject({
  id: Id,
  digest: Digest,
  inputRevision: z.string(),
  expiresAt: z.number(),
  // Historical receipts may still be read; new preparations always use source.
  mode: z.enum(["source", "structured", "raw"]),
  environment: EnvironmentSchema,
  vectors: z.array(VectorSchema),
  signalNames: z.record(z.string(), z.string()).optional(),
  /** Canvas addresses captured with the prepared input, never resolved by display label. */
  signalTargets: SimulationSignalTargetsSchema.optional(),
  outputs: z.array(CompiledOutputSchema),
  deviceOperatingPoints: z.array(CompiledDeviceOperatingPointSchema),
  measurements: z.array(SimulationMeasurementSpecSchema).optional(),
  artifacts: z.array(ArtifactRefSchema),
  warnings: z.array(z.string()),
});
export type Prepared = z.infer<typeof PreparedSchema>;
export const OutputPointSchema = z.number().finite().nullable();
/** Meaning is distinct from raw AC storage (a real expression may have zero imaginary samples). */
export const OutputSemanticsSchema = z.strictObject({
  valueKind: z.enum(["real", "complex", "unknown"]),
  quantity: z.string(),
  origin: z.enum(["raw", "expression"]),
  expression: z.string().optional(),
});
export type OutputSemantics = z.infer<typeof OutputSemanticsSchema>;
export const EvaluatedOutputSchema = z.strictObject({
  id: Id,
  label: z.string(),
  unit: z.string(),
  values: z.array(OutputPointSchema),
  imaginary: z.array(OutputPointSchema).optional(),
  semantics: OutputSemanticsSchema.optional(),
});
export const EvaluatedScalarSchema = z.strictObject({
  id: Id,
  label: z.string(),
  unit: z.string(),
  value: z.number().finite(),
  imaginary: z.number().finite().optional(),
  semantics: OutputSemanticsSchema.optional(),
});
export const EvaluatedAnalysisSchema = z.strictObject({
  postprocessor: SimulationPostprocessorOriginSchema.optional(),
  rawPlotOrdinals: SimulationRawPlotOrdinalsSchema.optional(),
  analysis: z.enum(["op", "dc", "ac", "tran", "noise"]),
  plotName: z.string(),
  domain: z
    .strictObject({
      name: z.string(),
      unit: z.string(),
      values: z.array(z.number().finite()),
    })
    .optional(),
  outputs: z.array(EvaluatedOutputSchema),
  /** Captured single values, not sweep samples or automatic waveform measurements. */
  scalars: z.array(EvaluatedScalarSchema).optional(),
  /** Analysis-owned scalar results, such as integrated input/output noise. */
  integrated: z.array(EvaluatedScalarSchema).optional(),
});
export const AutomaticMeasurementSchema = z.discriminatedUnion("status", [
  z.strictObject({
    rawPlotOrdinals: SimulationRawPlotOrdinalsSchema.optional(),
    id: Id,
    analysisIndex: z.number().int().nonnegative(),
    analysis: z.enum(["op", "dc", "ac", "tran", "noise"]),
    plotName: z.string(),
    outputId: Id,
    outputLabel: z.string(),
    metric: z.enum([
      "operating-point",
      "minimum",
      "maximum",
      "peak-to-peak",
      "time-mean",
      "time-rms",
      "sample-at",
    ]),
    label: z.string(),
    unit: z.string(),
    origin: z.enum(["automatic", "authored"]).optional(),
    measurementId: Id.optional(),
    evidence: z
      .union([
        z.strictObject({ kind: z.literal("point"), coordinate: z.number() }),
        z.strictObject({
          kind: z.literal("window"),
          start: z.number(),
          stop: z.number(),
        }),
      ])
      .optional(),
    status: z.literal("available"),
    value: z.number().finite(),
  }),
  z.strictObject({
    rawPlotOrdinals: SimulationRawPlotOrdinalsSchema.optional(),
    id: Id,
    analysisIndex: z.number().int().nonnegative(),
    analysis: z.enum(["op", "dc", "ac", "tran", "noise"]),
    plotName: z.string(),
    outputId: Id,
    outputLabel: z.string(),
    metric: z.enum([
      "operating-point",
      "minimum",
      "maximum",
      "peak-to-peak",
      "time-mean",
      "time-rms",
      "sample-at",
    ]),
    label: z.string(),
    unit: z.string(),
    origin: z.enum(["automatic", "authored"]).optional(),
    measurementId: Id.optional(),
    evidence: z
      .union([
        z.strictObject({ kind: z.literal("point"), coordinate: z.number() }),
        z.strictObject({
          kind: z.literal("window"),
          start: z.number(),
          stop: z.number(),
        }),
      ])
      .optional(),
    status: z.literal("unavailable"),
    reason: z.string(),
  }),
]);
import { SimulationSpecReportSchema } from "./spec-contract.js";
export {
  SimulationSpecReportSchema,
  SimulationSpecResultSchema,
  SimulationSpecConditionSchema,
  formatSimulationSpec,
  type SimulationSpecReport,
  type SimulationSpecResult,
  type SimulationSpecCondition,
} from "./spec-contract.js";
export {
  simulationSpecAnnotationDiagnostics,
  simulationSpecAnnotations,
  type SimulationSpecAnnotation,
  type SimulationSpecAnnotationDiagnostic,
} from "./spec-annotation.js";

export const SimulationOutputDataSchema = z.strictObject({
  schemaVersion: z.literal(1),
  specs: SimulationSpecReportSchema.optional(),
  nativeMeasurements: z
    .array(
      z.discriminatedUnion("status", [
        z.strictObject({
          name: z.string(),
          occurrence: z.number().int().positive(),
          status: z.literal("available"),
          value: z.number().finite(),
          logLine: z.number().int().positive(),
          detail: z.string(),
          unit: z.string().optional(),
          origin: z.literal("postprocessor").optional(),
        }),
        z.strictObject({
          name: z.string(),
          occurrence: z.literal(0),
          status: z.literal("unavailable"),
          logLine: z.number().int().positive().optional(),
          detail: z.string(),
          unit: z.string().optional(),
          origin: z.literal("postprocessor").optional(),
        }),
      ]),
    )
    .optional(),
  analyses: z.array(EvaluatedAnalysisSchema),
  measurements: z.array(AutomaticMeasurementSchema).optional(),
  deviceOperatingPoints: z
    .array(
      z.strictObject({
        analysisIndex: z.number().int().nonnegative().optional(),
        rawPlotOrdinals: SimulationRawPlotOrdinalsSchema.optional(),
        id: Id,
        documentId: Id,
        instanceId: Id,
        occurrence: z.array(Id),
        reference: z.string(),
        polarity: z.enum(["nmos", "pmos"]),
        values: z.array(
          z.discriminatedUnion("status", [
            z.strictObject({
              parameter: Id,
              label: z.string(),
              unit: z.string(),
              status: z.literal("available"),
              value: z.number().finite(),
            }),
            z.strictObject({
              parameter: Id,
              label: z.string(),
              unit: z.string(),
              status: z.literal("unavailable"),
              reason: z.string(),
            }),
          ]),
        ),
      }),
    )
    .optional(),
  diagnostics: z.array(
    z.strictObject({
      outputId: Id,
      code: Id,
      message: z.string(),
      analysisIndex: z.number().int().nonnegative().optional(),
      rawPlotOrdinals: SimulationRawPlotOrdinalsSchema.optional(),
    }),
  ),
});
export type SimulationOutputData = z.infer<typeof SimulationOutputDataSchema>;
const submissionFields: { error: z.core.$ZodErrorMap } = {
  error: (issue) =>
    issue.code === "unrecognized_keys"
      ? `Unexpected field(s) ${issue.keys.join(", ")}. Save electrical changes in SPICE, the drawing or experiment JSON first, then submit the saved revision.`
      : undefined,
};

const FolderSourceSchema = z.strictObject(
  {
    kind: z.literal("project-folder"),
    folderId: Id,
    expectedStructureRevision: z.number().int().nonnegative(),
  },
  submissionFields,
);
const WorkspaceSourceSchema = z.strictObject(
  {
    kind: z.literal("workspace"),
    workspaceId: Id,
    expectedRevision: z.number().int().nonnegative(),
  },
  submissionFields,
);
export const InputSourceSchema = z.discriminatedUnion("kind", [
  FolderSourceSchema,
  WorkspaceSourceSchema,
]);
/** Receipts retain saved sweep projections and historical overrides for reading only. */
const RecordedSourceSchema = z.discriminatedUnion("kind", [
  FolderSourceSchema.extend({ variant: SimulationRunVariantSchema.optional() }),
  WorkspaceSourceSchema,
]);
const MAX_BATCH_ITEMS = 16;
export function sweepLimitMessage(axes: readonly SimulationRunPlanAxis[]) {
  const points = axes.reduce((count, axis) => count * axis.values.length, 1);
  return points > MAX_BATCH_ITEMS
    ? `Sweep expands to ${points} points. Save a Run Plan with at most ${MAX_BATCH_ITEMS} points.`
    : undefined;
}

export const SimulationBatchItemRequestSchema = z.strictObject(
  {
    id: Id,
    folderId: Id,
  },
  submissionFields,
);
export const SimulationBatchPointSchema = z.strictObject({
  axis: z.number().int().nonnegative(),
  kind: z.enum(["corner", "temperature", "variable", "parameter"]),
  value: z.union([z.string(), z.number().finite()]),
  variableId: Id.optional(),
  documentId: Id.optional(),
  instanceId: Id.optional(),
  reference: z.string().min(1).max(128).optional(),
  parameter: z.string().min(1).max(128).optional(),
});
export type SimulationBatchPoint = z.infer<typeof SimulationBatchPointSchema>;
const SimulationBatchSignalSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("available"),
    signal: z.string().min(1).max(256),
    analysisIndex: z.number().int().nonnegative(),
    analysis: z.enum(["op", "dc", "ac", "tran", "noise"]),
    unit: z.string().nullable(),
    value: z.number().finite(),
    aggregation: z.enum(["op", "final"]),
    minimum: z.number().finite().optional(),
    maximum: z.number().finite().optional(),
  }),
  z.strictObject({
    status: z.literal("unavailable"),
    signal: z.string().min(1).max(256),
    reason: z.string(),
  }),
]);
export type SimulationBatchSignal = z.infer<typeof SimulationBatchSignalSchema>;
/** Older clients can echo the saved axes as an assertion. */
export const SimulationSweepAxisSchema = SimulationRunPlanAxisSchema;
export const SimulationOperationSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("authoring-help"),
    profileId: Id.optional(),
    name: z.string().min(1).max(128).optional(),
    context: z.enum(["circuit", "control"]).optional(),
  }),
  z.strictObject({
    operation: z.literal("capabilities"),
    detail: z.enum(["summary", "full"]).optional(),
    profileId: Id.optional(),
  }),
  z.strictObject(
    {
      operation: z.literal("prepare"),
      source: InputSourceSchema,
    },
    submissionFields,
  ),
  z.strictObject(
    {
      operation: z.literal("run"),
      source: InputSourceSchema,
      timeoutMs: z.number().int().positive().max(120000).optional(),
    },
    submissionFields,
  ),
  z.strictObject(
    {
      operation: z.literal("start"),
      preparedId: Id,
      digest: Digest,
      timeoutMs: z.number().int().positive().max(120000).optional(),
    },
    submissionFields,
  ),
  z.strictObject({ operation: z.literal("read"), runId: Id }),
  z.strictObject({
    operation: z.literal("record"),
    runId: Id,
    format: z.literal("run.json").optional(),
  }),
  z.strictObject({
    operation: z.literal("catalog"),
    runId: Id,
    section: z.enum(["files", "datasets"]).optional(),
    offset: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(1000).optional(),
  }),
  z.strictObject({
    operation: z.literal("history"),
    limit: z.number().int().min(1).max(100).default(10),
    cursor: Id.optional(),
  }),
  z.strictObject({ operation: z.literal("history-usage") }),
  z.strictObject({ operation: z.literal("resource-usage") }),
  z.strictObject({
    operation: z.literal("history-delete"),
    runId: Id,
    dryRun: z.boolean().optional(),
    /** Explicitly include manually saved or unclassified legacy archives. */
    includeSaved: z.boolean().optional(),
  }),
  z.strictObject({ operation: z.literal("cancel"), runId: Id }),
  z
    .strictObject(
      {
        operation: z.literal("prepare-batch"),
        expectedStructureRevision: z.number().int().nonnegative(),
        items: z
          .array(SimulationBatchItemRequestSchema)
          .min(1)
          .max(MAX_BATCH_ITEMS),
      },
      submissionFields,
    )
    .superRefine((request, context) => {
      const ids = new Set<string>();
      for (const [index, item] of request.items.entries()) {
        if (ids.has(item.id)) {
          context.addIssue({
            code: "custom",
            message: `Duplicate batch item id: ${item.id}`,
            path: ["items", index, "id"],
          });
        }
        ids.add(item.id);
      }
    }),
  z
    .strictObject(
      {
        operation: z.literal("prepare-sweep"),
        folderId: Id,
        expectedStructureRevision: z.number().int().nonnegative(),
        axes: z
          .array(SimulationSweepAxisSchema)
          .min(1)
          .max(4)
          .optional()
          .describe(
            "Optional check against the complete saved Run Plan, in order. Save changes in the folder before preparing.",
          ),
      },
      submissionFields,
    )
    .superRefine((request, context) => {
      if (!request.axes) return;
      const identities = new Set<string>();
      for (const [index, axis] of request.axes.entries()) {
        const identity =
          axis.kind === "variable"
            ? `${axis.kind}:${axis.variableId}`
            : axis.kind === "parameter"
              ? `${axis.kind}:${axis.documentId}:${axis.instanceId}:${axis.parameter.toLowerCase()}`
              : axis.kind;
        if (identities.has(identity)) {
          context.addIssue({
            code: "custom",
            message: `Duplicate sweep axis: ${identity}`,
            path: ["axes", index],
          });
        }
        identities.add(identity);
      }
      const message = sweepLimitMessage(request.axes);
      if (message) {
        context.addIssue({
          code: "custom",
          message,
          path: ["axes"],
        });
      }
    }),
  z.strictObject(
    {
      operation: z.literal("start-batch"),
      batchId: Id,
      timeoutMs: z.number().int().positive().max(120000).optional(),
    },
    submissionFields,
  ),
  z.strictObject({
    operation: z.literal("read-batch"),
    batchId: Id,
    signals: z.array(z.string().min(1).max(256)).max(64).optional(),
  }),
  z.strictObject({ operation: z.literal("cancel-batch"), batchId: Id }),
  z.strictObject({
    operation: z.literal("export"),
    preparedId: Id.optional(),
    runId: Id.optional(),
  }),
]);
export type SimulationOperation = z.infer<typeof SimulationOperationSchema>;
/**
 * What a capabilities request lists in `accepts` to be told the running
 * simulator's standard-cell libraries (#1596). Clients that predate them
 * omit it and get the shape they parse.
 */
export const CAPABILITIES_ACCEPT_CELL_LIBRARIES = "cell-libraries";
export const CAPABILITIES_ACCEPT_CELL_MASTERS = "cell-masters";
export const CAPABILITIES_ACCEPT_MODEL_RUNTIME = "model-runtime";
export const CAPABILITIES_ACCEPT_MODEL_AVAILABILITY = "model-availability";

/** Pinned wrapper limitations, independent of Profile admission. Keys are case folded. */
const ModelAvailabilitySchema = z.strictObject({
  missingWrappers: z.array(Id).optional(),
  outsideSections: z.array(Id).optional(),
  deviceOsdi: z.record(Id, z.array(Id)).optional(),
});
export type ModelAvailability = z.infer<typeof ModelAvailabilitySchema>;

const ModelReferenceSchema = z.strictObject({
  master: Id,
  analyses: z.array(Id),
  corners: z.array(Id),
  fixture: z.string(),
  conditions: z.string(),
  tolerance: z.string(),
});
export type ModelReference = z.infer<typeof ModelReferenceSchema>;

export const CapabilitiesSchema = z.strictObject({
  discovery: z
    .strictObject({
      detail: z.enum(["summary", "full"]),
      fullRequest: z.strictObject({
        operation: z.literal("capabilities"),
        detail: z.literal("full"),
        profileId: Id.optional(),
      }),
    })
    .optional(),
  configured: z.boolean(),
  /** Explicit collection protocol; absent on pre-source deployments. */
  rawfileCollection: z.enum(["declared-single-ascii"]).optional(),
  maxInputFiles: z.number().int().positive().optional(),
  inputs: z.array(z.enum(["source", "structured", "raw"])),
  analyses: z.array(z.enum(["op", "dc", "ac", "tran", "noise"])),
  parsedAnalyses: z.array(z.enum(["op", "dc", "ac", "tran", "noise"])),
  profiles: z.array(
    z.strictObject({
      id: Id,
      /** Human-facing name. Automation continues to select the stable id. */
      label: z.string().min(1).max(128).optional(),
      /** Execution dialect owned by this Profile, never inferred from filenames. */
      engine: z.literal("ngspice").optional(),
      corners: z.array(z.string()),
      /** Exact model or wrapper names qualified on this hosted environment. */
      devices: z.array(z.string().min(1).max(256)).optional(),
      modelRuntime: z
        .strictObject({
          libraryId: Id,
          dependencyId: Id,
          simulator: z.string(),
          platform: z.string(),
          binarySha256: Digest.optional(),
          modelSha256: Digest.optional(),
          availability: ModelAvailabilitySchema.optional(),
          osdi: z
            .strictObject({ required: z.array(Id), available: z.array(Id) })
            .optional(),
          references: z.array(ModelReferenceSchema),
        })
        .optional(),
      /** Environment-owned files addressable by raw Project dependencies. */
      dependencies: z
        .array(
          z.strictObject({ id: Id, sha256: Digest, libraryId: Id.optional() }),
        )
        .optional(),
      /**
       * Standard-cell libraries the running simulator mounts (#1596), each
       * a dependency by its own identity: `cells` names the library whose
       * cells it defines, `directive` how a deck loads it. Advertised only
       * to a caller that asks for them (`accepts`), so earlier clients
       * keep the shape they parse.
       */
      cellLibraries: z
        .array(
          z.strictObject({
            id: Id,
            sha256: Digest,
            cells: Id,
            masters: z.array(Id).optional(),
            directive: z.literal("include"),
          }),
        )
        .optional(),
    }),
  ),
  modelLibrary: z
    .strictObject({ path: z.string(), section: z.string() })
    .optional(),
  maxTimeoutMs: z.number(),
  maxInputBytes: z.number(),
  /** Maximum raw simulator output returned by the selected execution harness. */
  maxOutputBytes: z.number().int().positive().optional(),
  /** Effective number of simultaneously active runs admitted by this session. */
  maxActiveRuns: z.number().int().positive().optional(),
  cancel: z.boolean(),
  batch: z
    .strictObject({
      maxItems: z.number().int().positive(),
      execution: z.literal("sequential"),
      sweepAxes: z.tuple([
        z.literal("corner"),
        z.literal("temperature"),
        z.literal("variable"),
        z.literal("parameter"),
      ]),
    })
    .optional(),
});
export type Capabilities = z.infer<typeof CapabilitiesSchema>;
export const RunSchema = z.strictObject({
  id: z.string(),
  preparedId: z.string(),
  inputRevision: z.string(),
  state: z.enum(["running", "cancelling", "finished", "cancelled", "lost"]),
  reassessment: SimulationSpecReportSchema.optional(),
  inputStatus: z.enum(["unchanged", "changed", "unavailable"]).optional(),
  resultPreview: z.boolean().optional(),
  details: z
    .strictObject({
      operation: z.literal("catalog"),
      runId: Id,
      execution: ResultCatalogSchema.shape.execution.optional(),
      collection: ResultCatalogSchema.shape.collection.optional(),
      datasetCount: z.number().int().nonnegative().optional(),
      analyses: z
        .array(
          ResultCatalogSchema.shape.datasets.element.pick({
            analysisIndex: true,
            analysis: true,
            plotName: true,
            pointCount: true,
            axis: true,
          }),
        )
        .optional(),
      fileCount: z.number().int().nonnegative().optional(),
      diagnostics: z
        .strictObject({
          total: z.number().int().nonnegative(),
          shown: z.number().int().nonnegative(),
          textMayBeShortened: z.boolean(),
        })
        .optional(),
      outputDiagnostics: z.number().int().nonnegative().optional(),
      specs: z
        .strictObject({
          available: z.boolean(),
          total: z.number().int().nonnegative(),
          passed: z.number().int().nonnegative(),
          failed: z.number().int().nonnegative(),
          notEvaluated: z.number().int().nonnegative(),
          unconstrained: z.number().int().nonnegative(),
        })
        .optional(),
      /** Server-produced observational counters; names are versioned in the workflow docs. */
      timing: z.unknown().optional(),
    })
    .optional(),
  catalog: ResultCatalogSchema.optional(),
  result: SimulationResultSchema.optional(),
  outputData: SimulationOutputDataSchema.optional(),
  error: ProblemSchema.optional(),
  artifacts: z.array(ArtifactRefSchema),
});
export type Run = z.infer<typeof RunSchema>;
export const SimulationBatchItemSchema = z.strictObject({
  id: Id,
  folderId: Id,
  label: z.string().min(1).max(256).optional(),
  prepared: PreparedSchema,
  state: z.enum([
    "prepared",
    "queued",
    "running",
    "finished",
    "failed",
    "cancelled",
    "lost",
  ]),
  runId: Id.optional(),
  error: ProblemSchema.optional(),
  point: z.array(SimulationBatchPointSchema).max(4).optional(),
  outcome: SimulationResultSchema.shape.outcome.optional(),
  execution: ResultCatalogSchema.shape.execution.optional(),
  collection: ResultCatalogSchema.shape.collection.optional(),
  datasetCount: z.number().int().nonnegative().optional(),
  diagnostics: z
    .strictObject({
      total: z.number().int().nonnegative(),
      errors: z.number().int().nonnegative(),
      warnings: z.number().int().nonnegative(),
    })
    .optional(),
  outputDiagnostics: z.number().int().nonnegative().optional(),
  signals: z.array(SimulationBatchSignalSchema).max(64).optional(),
});
export const SimulationBatchSchema = z.strictObject({
  id: Id,
  state: z.enum([
    "prepared",
    "running",
    "cancelling",
    "finished",
    "failed",
    "cancelled",
  ]),
  createdAt: z.number(),
  expiresAt: z
    .number()
    .nullable()
    .describe(
      "Unused preparation expiry; null after completion. Not an evidence retention deadline.",
    ),
  items: z.array(SimulationBatchItemSchema).min(1).max(MAX_BATCH_ITEMS),
});
export type SimulationBatch = z.infer<typeof SimulationBatchSchema>;
export const EvidenceResourceUsageSchema = z.strictObject({
  scope: z.enum([
    "browser-project",
    "session-memory",
    "agent-session-transfer",
  ]),
  usedBytes: z.number().int().nonnegative(),
  logicalBytes: z.number().int().nonnegative().optional(),
  reservedBytes: z.number().int().nonnegative(),
  protectedBytes: z.number().int().nonnegative(),
  reclaimableBytes: z.number().int().nonnegative(),
  pendingReclaimBytes: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  catalogCount: z.number().int().nonnegative().optional(),
  identityCount: z.number().int().nonnegative().optional(),
  byteLimit: z.number().int().positive(),
  fileLimit: z.number().int().positive(),
  blockers: z.array(z.string()).max(4096).optional(),
  originQuota: z
    .strictObject({
      usage: z.number().nonnegative().optional(),
      quota: z.number().nonnegative().optional(),
    })
    .optional(),
});
export type EvidenceResourceUsage = z.infer<typeof EvidenceResourceUsageSchema>;
const setting = z.strictObject({
  value: z.number().nullable(),
  source: z.string(),
});
const configuration = z.looseObject({ version: z.literal([1, 2, 3]) });
const bindings = z.array(SimulationCircuitBindingSchema);
const sweep = z.strictObject({
  index: z.number().int().nonnegative(),
  point: z.array(SimulationBatchPointSchema),
});
const digestCoverage = z.strictObject({
  netlist: z.enum(["empty", "generated", "budget-empty"]),
  testbench: z.enum(["files", "budget-entry"]),
});
export const ResolutionSchema = z.object({
  statements: z
    .array(
      z.strictObject({
        path: z.string(),
        line: z.number().int().positive(),
        text: z.string(),
      }),
    )
    .optional(),
  profileId: Id,
  simulator: z.literal("ngspice"),
  simulatorSource: z.string(),
  generatedInclude: z.string().optional(),
  settings: z.strictObject({
    temp: setting,
    reltol: setting,
    abstol: setting,
    vntol: setting,
  }),
  transients: z.array(
    z.strictObject({
      source: z.string(),
      outputIntervalSeconds: z.number().nullable(),
      maximumStepSeconds: z.number().nullable(),
    }),
  ),
  models: z.array(
    z.object({
      id: Id,
      mountPath: z.string(),
      sha256: Digest,
      section: z.string().nullable(),
      source: z.string().nullable(),
    }),
  ),
  circuit: z.object({
    netlist: z.string().optional(),
    topCellId: Id.optional(),
    dutInstance: Id.optional(),
    dutCellId: Id.optional(),
    parasitics: z.object({ mode: z.enum(["none", "unknown", "embedded"]) }),
    fixture: z
      .array(
        z.object({
          documentId: Id,
          instanceId: Id,
          startOffset: z.number(),
          endOffset: z.number(),
          card: z.string(),
        }),
      )
      .optional(),
  }),
});
export const ExperimentResolutionSchema = ResolutionSchema.extend({
  declared: configuration,
  configPath: z.string(),
  entry: z.string(),
  digestCoverage: digestCoverage.optional(),
  inputRevision: z.string().optional(),
  bindings: bindings.optional(),
  sweep: sweep.nullable().optional(),
});
const resultMetadata = SimulationResultSchema.shape.metadata.shape;
const runRecord = z.strictObject({
  schemaVersion: z.literal(1),
  runId: Id,
  preparedId: Id,
  input: z.strictObject({
    source: RecordedSourceSchema.nullable(),
    inputRevision: z.string(),
    preparedDigest: Digest.nullable(),
    entry: z.string().nullable(),
    configPath: z.string().nullable(),
    experiment: configuration.nullable(),
    bindings: bindings.nullable(),
    hashes: resultMetadata.input.nullable(),
    digestCoverage: digestCoverage.nullable(),
    sweep: sweep.nullable(),
  }),
  resolved: ResolutionSchema.nullable(),
  execution: z.strictObject({
    status: ResultCatalogSchema.shape.execution,
    collection: ResultCatalogSchema.shape.collection,
    environment: resultMetadata.environment.nullable(),
    internalSteps: z.null(),
    datasetCount: z.number().int().nonnegative(),
    datasets: z
      .array(
        ResultCatalogSchema.shape.datasets.element.pick({
          analysisIndex: true,
          analysis: true,
          pointCount: true,
        }),
      )
      .nullable(),
  }),
  measurements: SimulationSpecReportSchema.shape.results.nullable(),
  measurementCount: z.number().int().nonnegative().nullable(),
  diagnostics: z.strictObject({
    problem: ProblemSchema.nullable(),
    execution: SimulationResultSchema.shape.diagnostics.nullable(),
    output: SimulationOutputDataSchema.shape.diagnostics.nullable(),
  }),
  evidence: z.strictObject({
    publication: z.enum(["published", "failed"]).nullable(),
    fileCount: z.number().int().nonnegative(),
    continuation: z
      .strictObject({
        operation: z.literal("catalog"),
        runId: Id,
        section: z.literal("files"),
      })
      .optional(),
    files: z.array(ArtifactRefSchema).nullable(),
    issues: z.array(z.strictObject({ name: z.string(), code: z.string() })),
  }),
  omitted: z.array(z.string()),
});
export type SimulationRunRecord = z.infer<typeof runRecord>;
export const SimulationReplySchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    name: z.literal("run.json"),
    text: z.string(),
  }),
  z.strictObject({
    ok: z.literal(true),
    record: runRecord,
    current: z
      .strictObject({
        inputStatus: RunSchema.shape.inputStatus.unwrap(),
        reassessment: SimulationSpecReportSchema.nullable(),
        reassessmentOmitted: z.literal(true).optional(),
      })
      .nullable(),
  }),
  z.strictObject({
    ok: z.literal(true),
    resources: z.array(EvidenceResourceUsageSchema).max(3),
    resourceProblems: z
      .array(
        z.strictObject({
          scope: z.literal("agent-session-transfer"),
          code: z.string(),
          message: z.string(),
        }),
      )
      .max(1)
      .optional(),
  }),
  z.strictObject({
    ok: z.literal(true),
    helpers: z.array(
      z.strictObject({
        name: z.string(),
        context: z.enum(["circuit", "control"]),
        signature: z.string(),
        summary: z.string(),
        reference: z.string(),
        source: z.string(),
      }),
    ),
  }),
  z.strictObject({ ok: z.literal(false), error: ProblemSchema }),
  z.strictObject({ ok: z.literal(true), capabilities: CapabilitiesSchema }),
  z.strictObject({ ok: z.literal(true), prepared: PreparedSchema }),
  z.strictObject({ ok: z.literal(true), run: RunSchema }),
  z.strictObject({
    ok: z.literal(true),
    catalog: ResultCatalogSchema,
    page: z
      .strictObject({
        section: z.enum(["files", "datasets"]),
        total: z.number().int().nonnegative(),
        nextOffset: z.number().int().nonnegative().nullable(),
      })
      .optional(),
  }),
  z.strictObject({
    ok: z.literal(true),
    runs: z.array(SimulationHistoryEntrySchema),
    nextCursor: Id.nullable(),
  }),
  z.strictObject({ ok: z.literal(true), usage: SimulationHistoryUsageSchema }),
  z.strictObject({
    ok: z.literal(true),
    deletion: SimulationHistoryDeletionSchema,
  }),
  z.strictObject({ ok: z.literal(true), batch: SimulationBatchSchema }),
  z.strictObject({
    ok: z.literal(true),
    artifacts: z.array(ArtifactRefSchema),
  }),
]);
export type SimulationReply = z.infer<typeof SimulationReplySchema>;
