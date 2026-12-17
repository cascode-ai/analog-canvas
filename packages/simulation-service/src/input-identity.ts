import { parseSimulationSpecAnnotation } from "./spec-annotation.js";
import { judgeLimit } from "./spec-results.js";
import type { SimulationSpecReport } from "./spec-contract.js";
import type {
  CircuitProject,
  ProjectSimulationFolder,
  SimulationRunVariant,
} from "@icm/model";
import { compileNgspiceSourceSimulation } from "@icm/netlist";
import { sha256 } from "./content-digest.js";

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => (item === undefined ? "null" : canonicalJson(item)))
      .join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Authored/electrical identity is separate from the resolved runtime's prepared digest. */
export function sourceInputRevision(
  folder: ProjectSimulationFolder,
  compiled: Pick<
    Extract<ReturnType<typeof compileNgspiceSourceSimulation>, { ok: true }>,
    "electricalHash" | "files" | "outputs" | "deviceOperatingPoints" | "config"
  >,
) {
  return sha256(
    canonicalJson({
      source: folder.input,
      electricalHash: compiled.electricalHash,
      files: compiled.files,
      outputs: compiled.outputs,
      deviceOperatingPoints: compiled.deviceOperatingPoints,
      environment: compiled.config.environment,
    }),
  );
}

/** One session, one Project revision cache; pure compilation, never an executor call. */
export class ProjectInputIdentity {
  private revision: string | undefined;
  private pending = new Map<string, Promise<string | null>>();
  clear() {
    this.revision = undefined;
    this.pending.clear();
  }
  read(
    project: CircuitProject,
    folderId: string,
    variant?: SimulationRunVariant,
    engine: "ngspice" = "ngspice",
  ): Promise<string | null> {
    // Document edits (including W/L) need not advance structureRevision.
    const revision = JSON.stringify([
      project.id,
      project.structureRevision,
      project.documents.map((d) => [d.id, d.revision]),
    ]);
    if (revision !== this.revision) {
      this.pending.clear();
      this.revision = revision;
    }
    const key = JSON.stringify([folderId, variant ?? null, engine]);
    const existing = this.pending.get(key);
    if (existing) return existing;
    const folder = project.simulationFolders.find(
      (item) => item.id === folderId,
    );
    if (!folder) return Promise.resolve(null);
    const compiled = compileNgspiceSourceSimulation(project, folder, variant);
    const reading = compiled.ok
      ? sourceInputRevision(folder, compiled)
      : Promise.resolve(null);
    this.pending.set(key, reading);
    void reading.catch(() => {
      if (this.pending.get(key) === reading) this.pending.delete(key);
    });
    return reading;
  }
}

/** Restore just the captured limits and prove that every other input still matches. */
export async function reassessLimits(
  project: CircuitProject,
  folderId: string,
  variant: SimulationRunVariant | undefined,
  originalRevision: string,
  report: SimulationSpecReport,
) {
  const live = project.simulationFolders.find((f) => f.id === folderId);
  if (!live) return;
  const folder = structuredClone(live);
  const updated = structuredClone(report);
  let changed = false;
  for (const row of updated.results) {
    if (row.value === null || row.judgment === "not-evaluated") return;
    if (row.judgment === "unconstrained") continue;
    if (!row.expected) return;
    const file = folder.input.files.find((f) => f.path === row.source.path);
    if (!file) return;
    const lines = file.text.split("\n");
    const index = row.source.line - 1;
    const current = live.input.files
      .find((f) => f.path === file.path)
      ?.text.split("\n")
      [index]?.replace(/\r$/u, "");
    if (current === row.source.text) continue;
    if (!current || !/^\s*\*\s*@spec\b/iu.test(current)) return;
    const next = parseSimulationSpecAnnotation(current);
    if (
      next.problems.length ||
      !next.expected ||
      next.name !== row.name ||
      next.unit !== row.unit ||
      next.group !== row.group ||
      canonicalJson(next.label) !== canonicalJson(row.label)
    )
      return;
    lines[index] = row.source.text + (lines[index]!.endsWith("\r") ? "\r" : "");
    file.text = lines.join("\n");
    row.source = { ...row.source, text: current };
    row.expected = next.expected;
    Object.assign(row, judgeLimit(row.value, next.expected));
    changed = true;
  }
  if (!changed) return;
  const restored = compileNgspiceSourceSimulation(project, folder, variant);
  if (
    restored.ok &&
    (await sourceInputRevision(folder, restored)) === originalRevision
  )
    return updated;
}
