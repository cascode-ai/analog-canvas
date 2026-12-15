import { useState } from "react";
import type { SimulationCheck } from "@icm/simulation-service";

export function GallerySimulationMaterials({ id }: { id: string }) {
  const [result, setResult] = useState<
    SimulationCheck | null | "loading" | "unavailable"
  >("loading");
  const url = "/api/gallery/" + encodeURIComponent(id);
  async function load() {
    setResult("loading");
    try {
      const response = await fetch(url + "/simulation-check", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!response.ok) throw new Error();
      setResult(
        ((await response.json()) as { check: SimulationCheck | null }).check,
      );
    } catch {
      setResult("unavailable");
    }
  }
  return (
    <details
      className="gallery-materials"
      onToggle={(event) => {
        if (event.currentTarget.open) void load();
      }}
    >
      <summary>Testbenches and simulation results</summary>
      <a href={url + "?download=1"} download={id + ".json"}>
        Download project and simulation materials
      </a>
      <p>
        Open the circuit in the editor, select the Testbench in Simulation and
        choose Run to repeat locally.
      </p>
      {result === "loading" ? (
        <p>Loading saved results…</p>
      ) : result === "unavailable" ? (
        <p>Saved results are unavailable.</p>
      ) : result === null ? (
        <p>No saved run for this version.</p>
      ) : (
        <>
          <p>
            {result.origin === "author"
              ? "Author report"
              : result.origin === "local"
                ? "Gallery Owner · local recheck"
                : "Legacy check"}{" "}
            ·{" "}
            {result.applicability === "reassessed" ? "Original verdict · " : ""}
            {result.reason ?? result.status} · {result.checkedAt}
          </p>
          {result.applicability === "reassessed" && (
            <p>
              Revised limits ·{" "}
              {result.folders
                .flatMap((f) => f.specs)
                .filter((s) => s.revised)
                .map((s) => s.name + " " + s.revised?.judgment)
                .join(", ")}{" "}
              · Same measurements. Run again for a new check.
            </p>
          )}
          <p>Human Verified and independent reproduction are separate.</p>
          <details style={{ overflowWrap: "anywhere" }}>
            <summary>Publication linked to this report (SHA-256)</summary>
            {result.applicability === "equivalent" && (
              <p>The current download compiles to the same inputs.</p>
            )}
            <p>
              These hashes identify published files. The execution hashes below
              identify what ran.
            </p>
            <p>Project · {result.projectDigest ?? "Unknown"}</p>
            <p>Testbench · {result.testbenchDigest ?? "Unknown"}</p>
            <p>
              See the downloaded circuit and Testbench for stimulus, load,
              corner and measurement definitions.
            </p>
          </details>
          {(result.folders ?? []).map((folder, index) => (
            <section key={index}>
              <strong>{folder.name}</strong>
              <p>
                {folder.simulator ?? "Simulator unknown"} ·{" "}
                {folder.profileId ?? "Profile unknown"} ·{" "}
                {result.applicability === "reassessed" ? "Original · " : ""}
                {folder.code ??
                  (folder.specs?.length ? folder.status : "No Specs")}
              </p>
              <p>Model section · {folder.execution?.corner ?? "Unknown"}</p>
              {folder.execution?.measurements?.map((m, i) => (
                <p key={i}>
                  {m.name} · {m.value ?? m.reason} {m.unit || "(unit unknown)"}{" "}
                  · no Spec
                </p>
              ))}
              <details style={{ overflowWrap: "anywhere" }}>
                <summary>Execution (SHA-256)</summary>
                {(
                  [
                    "inputDigest",
                    "netlist",
                    "testbench",
                    "deck",
                    "environment",
                    "process",
                    "models",
                    "binary",
                    "startup",
                  ] as const
                ).map((key) => (
                  <p key={key}>
                    {key} · {folder.execution?.[key] ?? "Unknown"}
                  </p>
                ))}
              </details>
              {folder.code && <p>{folder.message ?? folder.code}</p>}
              {(folder.specs?.length ?? 0) > 0 && (
                <table>
                  <thead>
                    <tr>
                      <th>Spec</th>
                      <th>Target</th>
                      <th>Measured</th>
                      <th>Check</th>
                    </tr>
                  </thead>
                  <tbody>
                    {folder.specs.map((spec, i) => (
                      <tr key={i}>
                        <td>{spec.name}</td>
                        <td>
                          {spec.expected} {spec.unit}
                        </td>
                        <td>
                          {spec.value === null
                            ? "—"
                            : [spec.value, spec.unit].join(" ").trim()}
                        </td>
                        <td>
                          {spec.judgment}
                          {spec.revised && (
                            <p>
                              Revised · {spec.revised.expected} {spec.unit} ·{" "}
                              {spec.revised.judgment}
                            </p>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          ))}
        </>
      )}
    </details>
  );
}
