import { readFile } from "node:fs/promises";
import { z } from "zod";
import { RunSchema } from "@icm/simulation-service/contract";
import { sha256 } from "./local-source.js";
import type { LocalWorkspace } from "./local-workspace.js";

export const PreviewSchema = z.strictObject({
  analysisIndex: z.number().int().nonnegative(),
  signal: z.string().min(1),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(1000),
  stride: z.number().int().positive().default(1),
});

type SyncResult = Awaited<ReturnType<LocalWorkspace["sync"]>>;

/** A bounded view over the exact bytes delivered, never a waveform verdict. */
export async function previewSignal(
  files: SyncResult["files"],
  selection: z.infer<typeof PreviewSchema>,
) {
  const file = files.find((item) => item.role === "result");
  const view = { ...selection, evaluation: "not-evaluated" };
  if (!file)
    return {
      ...view,
      status: "unavailable",
      reason: "Sync the result role for this run",
    };
  const bytes = await readFile(file.outputPath);
  if (bytes.length !== file.byteLength || sha256(bytes) !== file.sha256)
    throw new Error("FILE_INTEGRITY_FAILED");
  const result = RunSchema.shape.result
    .unwrap()
    .parse(JSON.parse(bytes.toString("utf8")));
  const analysis = result.data?.analyses[selection.analysisIndex];
  if (!analysis || (analysis.analysis !== "tran" && analysis.analysis !== "dc"))
    return {
      ...view,
      status: "unavailable",
      reason: "Select a transient or DC sweep analysis",
    };
  const probes = analysis.probes.filter((p) => p.name === selection.signal);
  const axis =
    analysis.analysis === "tran" ? analysis.timeSeconds : analysis.sweep.values;
  const probe = probes[0];
  if (
    !probe ||
    probes.length !== 1 ||
    probe.value.length !== axis.length ||
    selection.offset >= axis.length
  )
    return {
      ...view,
      status: "unavailable",
      reason: "Check signal name, uniqueness and point range in the catalog",
    };
  const indices: number[] = [];
  for (
    let i = selection.offset;
    i < axis.length && indices.length < selection.limit;
    i += selection.stride
  )
    indices.push(i);
  const next = selection.offset + indices.length * selection.stride;
  return {
    ...view,
    status: "available",
    artifactId: file.id,
    unit: probe.unit,
    pointCount: axis.length,
    sampled: selection.stride > 1,
    truncated: indices.length < axis.length,
    nextOffset: next < axis.length ? next : null,
    axisUnit: analysis.analysis === "tran" ? "s" : analysis.sweep.unit,
    axis: indices.map((i) => axis[i]),
    values: indices.map((i) => probe.value[i]),
  };
}

/** Task receipt, not a replacement for the complete on-disk registration. */
export function workspaceSyncReceipt(
  result: Awaited<ReturnType<LocalWorkspace["sync"]>>,
) {
  const { runs: _history, files, ...current } = result;
  // Small selections are directly usable; archives have their complete index.
  const inline = files.length <= 16;
  return {
    ...current,
    files: inline
      ? files.map(({ id, outputPath, reused, timing, byteLength, sha256 }) => ({
          id,
          byteLength,
          sha256,
          outputPath,
          reused,
          timing,
        }))
      : [],
    filesOmitted: inline ? 0 : files.length,
    projection: "summary",
    fileMetadata: { indexPath: result.indexPath, runId: result.runId },
  };
}
