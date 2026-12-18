import { z } from "zod";
import { SimulationResultSchema } from "@icm/spice-run";
import { sha256 } from "./content-digest.js";
import {
  ArtifactRefSchema,
  PREPARATION_VIEW_ARTIFACT,
  ExperimentResolutionSchema,
  ResolutionSchema,
  SimulationSpecReportSchema,
  SimulationOutputDataSchema,
  Digest,
  Id,
  type ArtifactRef,
  type Prepared,
  type Run,
  type ResultCatalog,
  type SimulationRunRecord,
} from "./contract.js";
import type { SimulationFiles } from "./files.js";
import { jsonBytes, recordObservations } from "./result-catalog.js";

const metadata = SimulationResultSchema.shape.metadata.shape;
const manifestSchema = z.object({
  schemaVersion: z.literal(1),
  run: z.object({ id: Id, preparedId: Id, inputRevision: z.string() }),
  prepared: z.object({ digest: Digest }),
  artifacts: z.array(ArtifactRefSchema).optional(),
  environment: metadata.environment,
  observations: z
    .object({
      input: metadata.input,
      measurementCount: z.number().int().nonnegative(),
      diagnostics: SimulationResultSchema.shape.diagnostics.nullable(),
      outputDiagnostics:
        SimulationOutputDataSchema.shape.diagnostics.nullable(),
    })
    .optional(),
});

/** Only the frozen directory and its metadata files participate in this view. */
export async function capturedRecord(
  files: SimulationFiles,
  catalog: ResultCatalog,
  live?: {
    view: Run;
    prepared: Prepared;
    inputArtifacts?: {
      name: string;
      text: string;
      metadata: { role?: string | undefined };
    }[];
    retryEvidence?: (() => Promise<void>) | undefined;
  },
): Promise<SimulationRunRecord> {
  const omitted: string[] = [];
  const issues: SimulationRunRecord["evidence"]["issues"] = [];
  async function read<T>(
    name: string,
    role: ArtifactRef["role"],
    schema: z.ZodType<T>,
    matches: (data: T, ref?: ArtifactRef) => boolean,
  ) {
    const ref = catalog.files.find((f) => f.role === role && f.name === name);
    const pending = live?.inputArtifacts?.find(
      (f) => f.name === name && f.metadata.role === role,
    );
    const fail = (code: string) => {
      issues.push({ name, code });
    };
    const size =
      ref?.byteLength ?? (pending ? new Blob([pending.text]).size : 0);
    if (size > 512 * 1024) {
      omitted.push(name);
      return fail("RUN_RECORD_ARTIFACT_LIMIT");
    }
    let text = pending?.text;
    if (ref) {
      const item = await files.readArtifact(ref.id);
      if (!item.ok) return fail(item.error.code);
      const { artifact } = item;
      text = item.text;
      if (
        artifact.id !== ref.id ||
        artifact.role !== role ||
        artifact.name !== name ||
        artifact.sha256 !== ref.sha256 ||
        new Blob([text]).size !== ref.byteLength ||
        (await sha256(text)) !== ref.sha256
      )
        return fail("ARTIFACT_INTEGRITY_FAILED");
    }
    if (text === undefined) return;
    try {
      const data = schema.parse(JSON.parse(text));
      if (!matches(data, ref)) return fail("RUN_EVIDENCE_MISMATCH");
      return data;
    } catch {
      return fail("ARTIFACT_INVALID");
    }
  }
  const { runId, preparedId, inputRevision } = catalog;
  const manifest = live
    ? undefined
    : await read(
        "evidence-manifest.json",
        "manifest",
        manifestSchema,
        (m) =>
          m.run.id === runId &&
          m.run.preparedId === preparedId &&
          m.run.inputRevision === inputRevision &&
          (!m.observations ||
            m.observations.input.inputRevision === inputRevision),
      );
  const preparation =
    live?.prepared ??
    (manifest
      ? undefined
      : await read(
          PREPARATION_VIEW_ARTIFACT,
          "prepared",
          z.object({ id: Id, digest: Digest, inputRevision: z.string() }),
          (p) => p.id === preparedId && p.inputRevision === inputRevision,
        ));
  const digest = preparation?.digest ?? manifest?.prepared.digest;
  const report =
    live?.view.outputData?.specs ??
    (await read(
      "specs.json",
      "specs",
      SimulationSpecReportSchema,
      (s) =>
        s.runId === runId &&
        s.preparedId === preparedId &&
        Digest.safeParse(s.inputDigest).success &&
        (!digest || digest === s.inputDigest),
    ));
  const experiment = await read(
    "experiment-resolution.json",
    "prepared",
    ExperimentResolutionSchema,
    (e, ref) => {
      if (e.inputRevision !== undefined && e.inputRevision !== inputRevision)
        return false;
      if (manifest)
        return !!manifest.artifacts?.some(
          (a) => a.id === ref?.id && a.sha256 === ref.sha256,
        );
      return !!live || (!!preparation && e.inputRevision === inputRevision);
    },
  );
  const { result, outputData } = live?.view ?? {};
  const observed =
    result && outputData?.specs
      ? recordObservations(result, outputData.specs, outputData.diagnostics)
      : manifest?.observations;
  // Reserve the rest of the 48 KiB budget for identities, counts and control fields.
  let remaining = 40 * 1024;
  function inline<T>(
    path: string,
    value: T | null | undefined,
    limit = 16 * 1024,
  ) {
    if (value == null) return null;
    const size = jsonBytes(value);
    if (size <= Math.min(limit, remaining)) {
      remaining -= size;
      return value;
    }
    omitted.push(path);
    return null;
  }
  function diagnostic<T>(path: string, values: T | null | undefined) {
    if (values === null) omitted.push(path);
    return inline(path, values);
  }
  const record: SimulationRunRecord = {
    schemaVersion: 1,
    runId,
    preparedId,
    input: {
      source: inline("input.source", catalog.source, 4096),
      inputRevision,
      preparedDigest: digest ?? report?.inputDigest ?? null,
      entry: inline("input.entry", experiment?.entry),
      configPath: inline("input.configPath", experiment?.configPath),
      experiment: inline("input.experiment", experiment?.declared, 8192),
      bindings: inline("input.bindings", experiment?.bindings, 4096),
      digestCoverage: experiment?.digestCoverage ?? null,
      hashes: observed?.input ?? null,
      sweep: inline("input.sweep", experiment?.sweep, 4096),
    },
    resolved: inline(
      "resolved",
      experiment ? ResolutionSchema.parse(experiment) : null,
      12288,
    ),
    execution: {
      status: catalog.execution,
      collection: catalog.collection,
      environment: inline(
        "execution.environment",
        result?.metadata.environment ?? manifest?.environment,
      ),
      internalSteps: null,
      datasetCount: catalog.datasets.length,
      datasets: inline(
        "execution.datasets",
        catalog.datasets.map(({ analysisIndex, analysis, pointCount }) => ({
          analysisIndex,
          analysis,
          pointCount,
        })),
        4096,
      ),
    },
    measurementCount:
      report?.results.length ?? observed?.measurementCount ?? null,
    measurements: inline("measurements", report?.results),
    diagnostics: {
      problem: inline(
        "diagnostics.problem",
        live?.view.error ?? catalog.error,
        4096,
      ),
      execution: diagnostic("diagnostics.execution", observed?.diagnostics),
      output: diagnostic("diagnostics.output", observed?.outputDiagnostics),
    },
    evidence: {
      publication: live?.retryEvidence
        ? "failed"
        : catalog.files.some((f) => f.role === "manifest")
          ? "published"
          : null,
      fileCount: catalog.files.length,
      files: inline("evidence.files", catalog.files),
      issues,
    },
    omitted,
  };
  if (!record.evidence.files)
    record.evidence.continuation = {
      operation: "catalog",
      runId,
      section: "files",
    };
  return structuredClone(record);
}
