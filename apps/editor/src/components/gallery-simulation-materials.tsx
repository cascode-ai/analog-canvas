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
      {result === "loading" ? (
        <p>Loading saved results…</p>
      ) : result === "unavailable" ? (
        <p>Saved results are unavailable.</p>
      ) : result === null ? (
        <p>No saved run for this version.</p>
      ) : (
        <>
          <p>Saved run · {result.checkedAt}</p>
          {(result.folders ?? []).map((folder, index) => (
            <section key={index}>
              <strong>{folder.name}</strong>
              {folder.profileId && <p>{folder.profileId}</p>}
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
                        <td>{spec.judgment}</td>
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
