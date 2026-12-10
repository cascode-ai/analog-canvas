import { useMemo, useState } from "react";
import type { CircuitProject } from "@icm/model";
import type { ProjectStructureEdit } from "@icm/edit-engine";
import { reviewedExternalBindingForMaster } from "@icm/devices";
import {
  instanceModelTarget,
  planInstancePassiveConversion,
} from "./netlist-process";
import {
  netlistDeviceFamily,
  NETLIST_DEVICE_TARGET_OPTIONS,
  type NetlistExportProfile,
} from "./netlist-process-presets";

export function PassiveConversionControl({
  project,
  documentId,
  instanceId,
  profile,
  onApply,
}: {
  project: CircuitProject;
  documentId: string;
  instanceId: string;
  profile: NetlistExportProfile;
  onApply(edits: ProjectStructureEdit[]): boolean;
}) {
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<string>();
  const instance = project.documents
    .find((cell) => cell.id === documentId)
    ?.instances.find((part) => part.id === instanceId);
  const family = instance && netlistDeviceFamily(instance.symbolId);
  const current = instance && instanceModelTarget(project, instance);
  const passive = family === "resistor" || family === "capacitor";
  const targets =
    instance && passive && current !== undefined
      ? NETLIST_DEVICE_TARGET_OPTIONS[profile.id][family].filter(
          (name) =>
            name !== current &&
            (!name ||
              reviewedExternalBindingForMaster(name, instance.symbolId)),
        )
      : [];
  const preferred = passive ? profile.devices[family].target : undefined;
  const target =
    [choice, preferred].find(
      (name) => name !== undefined && targets.includes(name),
    ) ?? targets[0];
  const preview = useMemo(() => {
    if (!open || target === undefined) return;
    try {
      return planInstancePassiveConversion(
        project,
        documentId,
        instanceId,
        target,
      );
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }, [open, project, documentId, instanceId, target]);
  if (!instance || target === undefined) return null;
  return (
    <details
      className="netlist-edit-hint"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Convert {instance.reference ?? instanceId} by value</summary>
      <label>
        Target{" "}
        <select
          value={target}
          onChange={(event) => setChoice(event.currentTarget.value)}
        >
          {targets.map((name) => (
            <option key={name} value={name}>
              {name || "Ideal"}
            </option>
          ))}
        </select>
      </label>
      {preview &&
        ("error" in preview ? (
          <p role="alert">{preview.error}</p>
        ) : (
          <>
            <p>{preview.conversion.message}</p>
            <button
              type="button"
              disabled={!preview.edits.length}
              onClick={() => onApply(preview.edits)}
            >
              Apply conversion
            </button>
          </>
        ))}
    </details>
  );
}
