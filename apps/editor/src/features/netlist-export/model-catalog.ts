import {
  bindsExternalByPartPins,
  bindsProjectCell,
  GPDK045_MOS_MODELS,
  gpdk045MosType,
  ICS55_MOS_MODELS,
  ics55MosType,
  reviewedExternalBindingForMaster,
  reviewedExternalDefinitionBinding,
  reviewedExternalModelSuggestions,
} from "@icm/devices";
import { gateCellTargets, gateExternalTargets } from "@icm/edit-engine";
import type { CircuitProject } from "@icm/model";
import {
  NETLIST_DEVICE_TARGET_OPTIONS,
  NETLIST_PROFILE_LABELS,
  netlistDeviceFamily,
  type NetlistProfileId,
} from "./netlist-process-presets";

export interface ModelChoice {
  value: string;
  label: string;
  source: string;
}

type CellLibraries = Parameters<typeof reviewedExternalModelSuggestions>[2];

export function deviceModelChoices(
  project: CircuitProject,
  documentId: string,
  process: NetlistProfileId,
  symbolId: string,
  libraries?: CellLibraries,
): ModelChoice[] {
  const family = netlistDeviceFamily(symbolId);
  const supportsIdeal =
    symbolId === "resistor" ||
    symbolId === "capacitor" ||
    symbolId === "inductor";
  const generic =
    family && Object.hasOwn(NETLIST_DEVICE_TARGET_OPTIONS.abstract, family)
      ? NETLIST_DEVICE_TARGET_OPTIONS.abstract[
          family as keyof typeof NETLIST_DEVICE_TARGET_OPTIONS.abstract
        ]
      : [];
  const projectMasters = new Set(
    project.externalSubcircuitDefinitions
      .filter((definition) => definition.implementation)
      .map(({ name }) => name.toLowerCase()),
  );
  const pdk = (id: "sky130" | "sg13g2" | "gpdk045" | "ics55") => {
    const primitive =
      id === "gpdk045"
        ? GPDK045_MOS_MODELS
        : id === "ics55"
          ? ICS55_MOS_MODELS
          : undefined;
    const values = primitive
      ? symbolId === "nmos" || symbolId === "pmos"
        ? primitive[symbolId]
        : []
      : reviewedExternalModelSuggestions(
          symbolId,
          id === "sky130" ? "sky130_fd_pr" : "sg13g2_pr",
          libraries,
        );
    return values
      .filter((value) => !projectMasters.has(value.toLowerCase()))
      .map((value) => ({
        value,
        label: value,
        source: NETLIST_PROFILE_LABELS[id],
      }));
  };
  const values: ModelChoice[] = [
    ...(supportsIdeal
      ? [{ value: "", label: "Ideal", source: "Built-in" }]
      : []),
    ...generic
      .filter(Boolean)
      .map((value) => ({ value, label: value, source: "Built-in" })),
    ...(process === "custom"
      ? [...pdk("sky130"), ...pdk("sg13g2"), ...pdk("ics55"), ...pdk("gpdk045")]
      : process !== "abstract"
        ? pdk(process)
        : []),
    ...(bindsProjectCell(symbolId)
      ? gateCellTargets(project, documentId, symbolId).map((cell) => ({
          value: cell.netlist.name,
          label: cell.netlist.name,
          source: "Project Cell",
        }))
      : []),
    ...(bindsExternalByPartPins(project, symbolId)
      ? gateExternalTargets(project, symbolId)
          .filter(
            (definition) =>
              !reviewedExternalDefinitionBinding(definition, symbolId),
          )
          .map(({ name }) => ({
            value: name,
            label: name,
            source: "External subcircuit",
          }))
      : []),
  ];
  const seen = new Set<string>();
  return values.filter(({ value }) => {
    const key = value.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function currentModelChoice(
  symbolId: string,
  value: string,
): ModelChoice {
  const reviewed = reviewedExternalBindingForMaster(value, symbolId);
  const process = reviewed?.libraryId.startsWith("sky130")
    ? "sky130"
    : reviewed?.libraryId.startsWith("sg13g2")
      ? "sg13g2"
      : gpdk045MosType(value)
        ? "gpdk045"
        : ics55MosType(value)
          ? "ics55"
          : undefined;
  const ideal = ["resistor", "capacitor", "inductor"].includes(symbolId);
  return {
    value,
    label: value || (ideal ? "Ideal" : "Unspecified"),
    source: process
      ? NETLIST_PROFILE_LABELS[process]
      : value
        ? "Current model"
        : "Built-in",
  };
}
