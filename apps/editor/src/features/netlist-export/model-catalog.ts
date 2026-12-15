import {
  LIBRARY_PROCESS,
  reviewedExternalDeviceBindings,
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
import {
  PROCESS_PACKAGES,
  processPackage,
  type CircuitProject,
  type ProcessPackageId,
} from "@icm/model";
import {
  NETLIST_DEVICE_TARGET_OPTIONS,
  NETLIST_PROFILE_LABELS,
  netlistDeviceFamily,
  type NetlistProfileId,
  type NetlistExportProfile,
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
  const pdk = (id: ProcessPackageId | "gpdk045" | "ics55") => {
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
          processPackage(id)!.libraryId,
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
      ? [
          ...PROCESS_PACKAGES.flatMap((pack) => pdk(pack.id)),
          ...pdk("ics55"),
          ...pdk("gpdk045"),
        ]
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
  const process =
    (reviewed
      ? processPackage(LIBRARY_PROCESS[reviewed.libraryId])?.id
      : undefined) ??
    (gpdk045MosType(value)
      ? "gpdk045"
      : ics55MosType(value)
        ? "ics55"
        : undefined);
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

export function discoverModels(
  project: CircuitProject,
  profile: NetlistExportProfile,
  query: string,
) {
  const term = query.trim().toLowerCase();
  const matches = reviewedExternalDeviceBindings
    .flatMap((binding) => {
      const name = binding.masterName.toLowerCase();
      if (binding.legacy || !name.includes(term)) return [];
      const process = processPackage(LIBRARY_PROCESS[binding.libraryId]);
      if (!process) return [];
      const exact =
        name === term ||
        ("shortNamePrefix" in process &&
          name === process.shortNamePrefix + term);
      const problem = profile.unavailableProcess
        ? "Missing process package " + profile.unavailableProcess
        : profile.id !== "custom" && profile.id !== process.id
          ? "Select " + process.label + " in Netlist first"
          : project.externalSubcircuitDefinitions.some(
                (d) => d.implementation && d.name.toLowerCase() === name,
              )
            ? "Overridden by a Project definition"
            : undefined;
      return [{ binding, process, exact, problem }];
    })
    .sort((a, b) => Number(b.exact) - Number(a.exact));
  const exact = matches.filter((m) => m.exact);
  if (exact.length > 1)
    for (const match of exact)
      match.problem ??= "Ambiguous name. Search by full master and process.";
  return matches;
}
/** A catalogue link selects a picker row in a new circuit only. */
export function deviceLink(search: string) {
  const params = new URLSearchParams(search);
  if (params.get("new") !== "1" || !params.has("binding")) return;
  const process = PROCESS_PACKAGES.find(
    (p) =>
      p.id === params.get("process") &&
      p.packageSha256 === params.get("release"),
  );
  const matches = reviewedExternalDeviceBindings.filter(
    (b) =>
      !b.legacy &&
      b.id === params.get("binding") &&
      b.masterName === params.get("master") &&
      b.libraryId === process?.libraryId,
  );
  const binding = matches[0];
  if (!process || !binding || matches.length !== 1) return null;
  return { process: process.id, binding };
}
