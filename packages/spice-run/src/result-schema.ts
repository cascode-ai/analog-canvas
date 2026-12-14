import { z } from "zod";
export const SimulationPostprocessorOriginSchema = z.strictObject({
  logLine: z.number().int().positive(),
});
export const SimulationRawPlotOrdinalsSchema = z
  .array(z.number().int().nonnegative())
  .min(1);
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const SimulationDiagnosticSchema = z.strictObject({
  severity: z.enum(["error", "warning", "info"]),
  /** ngspice's own line, unedited. */
  text: z.string(),
  location: z
    .strictObject({ file: z.string(), line: z.number().int().positive() })
    .optional(),
  count: z.number().int().positive().optional(),
  /** True when ngspice reported DROPPING part of the deck it was given. */
  droppedInput: z.boolean().optional(),
});

const SimulationOutcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("completed") }),
  z.strictObject({ status: z.literal("completed-with-dropped-input") }),
  z.strictObject({ status: z.literal("failed") }),
  z.strictObject({
    status: z.literal("timed-out"),
    timeoutMs: z.number(),
  }),
]);

const SimulationProbeShape = {
  name: z.string(),
  quantity: z.string(),
  unit: z.string().nullable(),
};
const CapturedScalarsSchema = z
  .array(
    z.strictObject({
      ...SimulationProbeShape,
      value: z.number().finite(),
      imaginary: z.number().finite().optional(),
    }),
  )
  .optional();

const SimulationAnalysisResultSchema = z.discriminatedUnion("analysis", [
  z.strictObject({
    rawPlotOrdinals: SimulationRawPlotOrdinalsSchema.optional(),
    analysis: z.literal("op"),
    postprocessor: SimulationPostprocessorOriginSchema.optional(),
    scalars: CapturedScalarsSchema,
    plotName: z.string(),
    probes: z.array(
      z.strictObject({ ...SimulationProbeShape, value: z.number() }),
    ),
  }),
  z.strictObject({
    analysis: z.literal("ac"),
    postprocessor: SimulationPostprocessorOriginSchema.optional(),
    scalars: CapturedScalarsSchema,
    rawPlotOrdinals: SimulationRawPlotOrdinalsSchema.optional(),
    plotName: z.string(),
    frequencyHz: z.array(z.number()),
    probes: z.array(
      z.strictObject({
        ...SimulationProbeShape,
        // Kept as solved: real and imaginary, never a magnitude and never a
        // "gain". What a magnitude means depends on a testbench this layer
        // does not see.
        real: z.array(z.number()),
        imag: z.array(z.number()),
      }),
    ),
  }),
  z.strictObject({
    analysis: z.literal("dc"),
    postprocessor: SimulationPostprocessorOriginSchema.optional(),
    scalars: CapturedScalarsSchema,
    rawPlotOrdinals: SimulationRawPlotOrdinalsSchema.optional(),
    plotName: z.string(),
    sweep: z.strictObject({
      ...SimulationProbeShape,
      values: z.array(z.number()),
    }),
    probes: z.array(
      z.strictObject({ ...SimulationProbeShape, value: z.array(z.number()) }),
    ),
  }),
  z.strictObject({
    analysis: z.literal("tran"),
    postprocessor: SimulationPostprocessorOriginSchema.optional(),
    scalars: CapturedScalarsSchema,
    rawPlotOrdinals: SimulationRawPlotOrdinalsSchema.optional(),
    plotName: z.string(),
    timeSeconds: z.array(z.number()),
    probes: z.array(
      z.strictObject({ ...SimulationProbeShape, value: z.array(z.number()) }),
    ),
  }),
  z.strictObject({
    analysis: z.literal("noise"),
    postprocessor: SimulationPostprocessorOriginSchema.optional(),
    scalars: CapturedScalarsSchema,
    rawPlotOrdinals: SimulationRawPlotOrdinalsSchema.optional(),
    plotName: z.literal("Noise Analysis"),
    frequencyHz: z.array(z.number()),
    outputNoiseDensity: z.array(z.number()),
    inputNoiseDensity: z.array(z.number().finite().nullable()),
    integratedOutputNoise: z.number().finite().optional(),
    integratedInputNoise: z.number().finite().optional(),
    integrationMethod: z.literal("trapezoidal-psd").optional(),
    probes: z
      .array(
        z.strictObject({
          ...SimulationProbeShape,
          value: z.array(z.number().finite()),
        }),
      )
      .optional(),
    units: z.strictObject({
      outputDensity: z.literal("V/sqrt(Hz)"),
      inputDensity: z.enum(["V/sqrt(Hz)", "A/sqrt(Hz)"]),
      integratedOutput: z.literal("V"),
      integratedInput: z.enum(["V", "A"]),
    }),
  }),
]);

const SimulationResultDataSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** Never empty: a run that produced no vectors is a diagnostic, not a result. */
  analyses: z.array(SimulationAnalysisResultSchema),
  rawPlots: z
    .array(
      z
        .strictObject({
          ordinal: z.number().int().nonnegative(),
          artifactPath: z.string().min(1).optional(),
          artifactPlotOrdinal: z.number().int().nonnegative().optional(),
          plotName: z.string(),
          pointCount: z.number().int().nonnegative(),
          variables: z.array(z.string()),
          analysisIndex: z.number().int().nonnegative().optional(),
        })
        .refine(
          (record) =>
            (record.artifactPath === undefined) ===
            (record.artifactPlotOrdinal === undefined),
          "Native plot provenance requires both its artifact path and artifact-local ordinal",
        ),
    )
    .optional(),
});

const SimulationRunMetadataSchema = z.strictObject({
  schemaVersion: z.literal(1),
  input: z.strictObject({
    inputRevision: z.string().nullable(),
    netlistSha256: Sha256Schema,
    testbenchSha256: Sha256Schema,
    deckSha256: Sha256Schema,
  }),
  configuration: z.strictObject({
    modelLibrary: z
      .union([
        z.strictObject({
          directive: z.literal("include"),
          section: z.null(),
        }),
        z.strictObject({
          directive: z.literal("lib"),
          section: z.string(),
        }),
      ])
      .nullable(),
  }),
  environment: z.strictObject({
    executor: z.enum(["hosted-container", "local-host", "browser-wasm"]),
    reproducibility: z.enum(["observed", "pinned"]),
    profileId: z.string().nullable(),
    platform: z.string(),
    simulator: z.strictObject({
      name: z.literal("ngspice"),
      version: z.string(),
      binarySha256: z.string().nullable(),
    }),
    models: z
      .strictObject({ id: z.string(), contentSha256: z.string() })
      .nullable(),
    processRelease: z
      .strictObject({
        id: z.string().regex(/^[a-z][a-z0-9_]*$/u),
        version: z.string().regex(/^\d+\.\d+\.\d+$/u),
        revision: z.string().regex(/^[a-f0-9]{40,64}$/u),
        sha256: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .optional(),
    startupSha256: z.string().nullable(),
    fingerprint: z.string(),
  }),
});

/**
 * `SimulationResult` from `@icm/spice-run`, plus the hosted route's own
 * `execution` note about which executor answered. Strict: see the file header.
 */
export const SimulationResultSchema = z.strictObject({
  outcome: SimulationOutcomeSchema,
  diagnostics: z.array(SimulationDiagnosticSchema),
  log: z.string(),
  durationMs: z.number(),
  metadata: SimulationRunMetadataSchema,
  data: SimulationResultDataSchema.optional(),
  execution: z
    .strictObject({
      target: z.enum(["cloudflare-container", "operator-host"]),
    })
    .optional(),
});
