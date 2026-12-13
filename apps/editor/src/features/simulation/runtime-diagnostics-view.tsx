import type { ObjectLocator } from "@icm/model";
import type { SimulationSourceLocation } from "@icm/simulation-service/contract";
import type { MappedRuntimeDiagnostic } from "./convergence-diagnostics";
import "./runtime-diagnostics-view.css";

const CATEGORY_LABEL: Record<MappedRuntimeDiagnostic["category"], string> = {
  timestep: "Timestep",
  "singular-matrix": "Singular Matrix",
  homotopy: "Homotopy",
  convergence: "Convergence",
  "floating-node": "Floating Node",
  "device-error": "Device",
  other: "Runtime",
};

export function RuntimeDiagnosticsView({
  diagnostics,
  onFocus,
  onSource,
}: {
  readonly diagnostics: readonly MappedRuntimeDiagnostic[];
  readonly onFocus?: ((locator: ObjectLocator) => void) | undefined;
  readonly onSource?: ((source: SimulationSourceLocation) => void) | undefined;
}) {
  if (diagnostics.length === 0) return null;
  return (
    <section
      className="simulation-runtime-diagnostics"
      aria-label="Mapped runtime diagnostics"
      data-testid="runtime-diagnostics-list"
    >
      {diagnostics.map((item) => (
        <article
          key={item.id}
          className={`simulation-runtime-diagnostic-card${item.severity === "warning" ? " is-warning" : ""}`}
        >
          <div>
            <div className="simulation-runtime-diagnostic-header">
              <span className="simulation-runtime-diagnostic-badge">
                {CATEGORY_LABEL[item.category]}
              </span>
              <strong>{item.title}</strong>
            </div>
            <p className="simulation-runtime-diagnostic-message">
              {item.message}
            </p>
            <p className="simulation-runtime-diagnostic-hint">
              {item.recoveryHint}
            </p>
          </div>
          <div className="simulation-runtime-diagnostic-actions">
            {item.locator && onFocus ? (
              <button
                type="button"
                data-testid={`focus-runtime-diagnostic-${item.id}`}
                onClick={() => onFocus(item.locator!)}
              >
                Show {item.targetLabel ?? "on schematic"}
              </button>
            ) : null}
            {item.source && onSource ? (
              <button
                type="button"
                data-testid={`source-runtime-diagnostic-${item.id}`}
                onClick={() => onSource(item.source!)}
              >
                Show code ({item.source.path}:{item.source.line})
              </button>
            ) : null}
          </div>
        </article>
      ))}
    </section>
  );
}
