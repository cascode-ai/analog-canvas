import { parseProject } from "@icm/project-protocol";
import type { SimulationCheck } from "@icm/simulation-service";
import { simulationCardEvidence } from "./gallery-card";
import { galleryMetricValue } from "./gallery-card-metric";
import type { GalleryEntrySummary } from "./gallery-store";
import { sha256Hex } from "@icm/derived";

export function publicMeasurement(
  entry: Pick<
    GalleryEntrySummary,
    "hiddenReadings" | "card" | "cardReadings" | "publicSimulation"
  >,
  projectText: string,
  check: SimulationCheck | null,
) {
  const hidden = entry.hiddenReadings;
  if (hidden === "all") return;
  const description =
    entry.card?.source === "author" && entry.cardReadings?.[0]
      ? {
          source: "From description",
          conditions: entry.card.conditions,
          readings: entry.cardReadings
            .filter(
              (r) =>
                JSON.stringify(r.conditions) ===
                JSON.stringify(entry.cardReadings?.[0]?.conditions),
            )
            .slice(0, 2),
        }
      : undefined;
  if (!entry.publicSimulation) return description;
  try {
    const project = parseProject(projectText);
    const current =
      check?.origin === "local" || check?.origin === "author" ? check : null;
    const candidates = simulationCardEvidence(project, current, true).filter(
      (r) =>
        r.measurement &&
        r.analysis !== undefined &&
        r.roots.includes(project.topDocumentId) &&
        !hidden?.some((name) => name.toLowerCase() === r.label.toLowerCase()),
    );
    const measured = candidates.filter((r) => r.source === "measured");
    const pool = measured.length ? measured : candidates;
    // A passing corner with the same metric name must not obscure a failure.
    const failed = measured.find((r) => {
      const run =
        current?.folders[current.origin === "author" ? 0 : r.folderIndex];
      return run?.specs.some(
        (s) =>
          s.name === r.name &&
          (s.judgment === "failed" || s.revised?.judgment === "failed"),
      );
    });
    const first =
      failed ??
      entry.cardReadings
        ?.map((r) => pool.find((item) => item.label === r.label))
        .find(Boolean) ??
      pool[0];
    if (!first) return description;
    const folder = project.simulationFolders[first.folderIndex];
    if (!folder) return description;
    const run =
      first.source === "measured"
        ? current?.folders[current.origin === "author" ? 0 : first.folderIndex]
        : undefined;
    const readings = pool
      .filter(
        (r) =>
          r.folderIndex === first.folderIndex && r.analysis === first.analysis,
      )
      .sort((a, b) => Number(b === failed) - Number(a === failed))
      .map((r) => {
        const spec = run?.specs.find(
          (s) => s.name === r.name && s.unit === r.unit && s.value === r.value,
        );
        return {
          name: r.name,
          label: r.label,
          value: galleryMetricValue(r.value, r.unit),
          unit: r.unit,
          method: r.measurement,
          ...(spec
            ? {
                actual: spec.value,
                expected: spec.expected,
                judgment: spec.judgment,
                revised: spec.revised,
              }
            : { expected: String(r.value) }),
        };
      });
    return {
      source: !run
        ? "Design target"
        : current?.origin === "author"
          ? "Author report"
          : "Simulated",
      folderId: folder.id,
      folderName: folder.name,
      binding: sha256Hex(projectText),
      conditions: first.conditions,
      readings,
      ...(run
        ? {
            status: run.status,
            checkedAt: current?.checkedAt,
            applicability: current?.applicability,
          }
        : {}),
    };
  } catch {
    return description;
  }
}
