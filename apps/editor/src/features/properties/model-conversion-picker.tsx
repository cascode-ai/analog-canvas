import { useState, useMemo } from "react";
import {
  conversionModels,
  planModelConversion,
} from "../netlist-export/model-conversion";
import type { ProjectStructureEdit } from "@icm/edit-engine";

export type ConversionProps = Parameters<typeof conversionModels>[0] & {
  commit: (edits: ProjectStructureEdit[]) => boolean;
};

export function ModelConversionPicker(props: ConversionProps) {
  const { instance, profile, project, document, commit } = props;
  const [target, setTarget] = useState("");
  const choices = conversionModels(props);
  const selected = choices.find((m) => m.binding.masterName === target);
  const preview = useMemo(() => {
    if (!target) return;
    try {
      return planModelConversion(
        { instance, profile, project, document },
        target,
      );
    } catch (error) {
      return String(error);
    }
  }, [target, instance, profile, project, document]);
  if (!choices.length) return null;
  const coil = choices[0]!.binding.symbolId === "center-tap-inductor";
  const name = coil
    ? "Center-Tap Inductor (CT Coil)"
    : instance.symbolId === "nmos"
      ? "N-channel DMOS"
      : "P-channel DMOS";
  return (
    <div className="model-conversion">
      <label>
        netlistTarget · Change symbol
        <select
          aria-label="Change symbol for netlistTarget"
          value={target}
          onChange={(e) => setTarget(e.target.value)}
        >
          <option value="">Explore {name}…</option>
          {choices.map(({ binding, process }) => (
            <option key={binding.id} value={binding.masterName}>
              {process.label} · {binding.masterName}
            </option>
          ))}
        </select>
      </label>
      {selected && preview && (
        <>
          <strong>
            {instance.reference} → {name}
          </strong>
          <div>{target}</div>
          <p>
            Current parameters ·{" "}
            {Object.entries(instance.netlist?.parameters ?? {})
              .map(
                ([key, value]) =>
                  key +
                  "=" +
                  value +
                  (instance.netlist?.placementDefaults?.includes(
                    key.toLowerCase(),
                  )
                    ? " (preset)"
                    : ""),
              )
              .join(", ") || "none"}
          </p>
          <p>
            {coil
              ? "Keep winding ends 1 → A and 2 → B. Wire the new centre tap (3) and set substrate SUB separately."
              : "Keep drain D, gate G, source S and bulk B on their existing nets."}
          </p>
          {typeof preview === "string" ? (
            <p role="alert">{preview}</p>
          ) : (
            <>
              {preview.reference !== instance.reference && (
                <p>
                  The subcircuit needs an X reference. Rename{" "}
                  {instance.reference} to {preview.reference}.
                </p>
              )}
              <p>
                New parameters ·{" "}
                {preview.fields
                  .map((p) => p.name + "=" + (p.value || "omitted"))
                  .join(", ") || "none"}
              </p>
              <button
                type="button"
                onClick={() => {
                  if (commit(preview.edits)) setTarget("");
                }}
              >
                Confirm conversion
              </button>
            </>
          )}
          <button type="button" onClick={() => setTarget("")}>
            Cancel conversion
          </button>
        </>
      )}
    </div>
  );
}
