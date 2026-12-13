import {
  installedProcess,
  equalJsonValue,
  type CircuitProject,
} from "@icm/model";
import type { ProjectStructureEdit } from "@icm/edit-engine";
import type { NetlistExportPreferences } from "./netlist-export-preferences";
import { FOLLOW_GLOBAL, planInstanceModelSelection } from "./model-selection";
import { netlistBatch } from "./netlist-process";
import {
  createNetlistExportProfile,
  NETLIST_PROFILE_IDS,
  NETLIST_DEVICE_FAMILIES,
  netlistDeviceFamily,
  supportsGlobalModel,
  type NetlistDeviceFamily,
} from "./netlist-process-presets";

type Settings = NonNullable<CircuitProject["netlistSettings"]>;

function projectSettings(next: NetlistExportPreferences): Settings {
  const profiles: Settings["profiles"] = {};
  for (const id of NETLIST_PROFILE_IDS) {
    const { devices, targetParameters } = next.profiles[id];
    const defaults = createNetlistExportProfile(id);
    const changed = NETLIST_DEVICE_FAMILIES.filter(
      (key) => !equalJsonValue(devices[key], defaults.devices[key]),
    );
    if (changed.length || targetParameters)
      profiles[id] = {
        devices: Object.fromEntries(changed.map((key) => [key, devices[key]])),
        ...(targetParameters ? { targetParameters } : {}),
      };
  }
  return { process: next.selected, profiles };
}

export function preferencesForProject(
  settings: Settings | undefined,
  local: NetlistExportPreferences,
): NetlistExportPreferences {
  const profiles = { ...local.profiles };
  for (const id of NETLIST_PROFILE_IDS) {
    const defaults = createNetlistExportProfile(id);
    const overrides = settings?.profiles[id];
    const models = local.profiles[id].models;
    profiles[id] = {
      ...defaults,
      ...(overrides?.targetParameters
        ? { targetParameters: overrides.targetParameters }
        : {}),
      devices: { ...defaults.devices, ...overrides?.devices },
      ...(models ? { models } : {}),
    };
  }
  const selected = settings?.process ?? "sky130";
  const result: NetlistExportPreferences = {
    ...local,
    profiles,
    selected: "custom",
  };
  if (installedProcess(selected)) result.selected = selected;
  else profiles.custom.unavailableProcess = selected;
  return result;
}

export type RestoreScope =
  | { family: NetlistDeviceFamily }
  | { documentId: string; instanceIds: readonly string[] };

export function planGlobalModels(
  project: CircuitProject,
  previous: NetlistExportPreferences,
  next: NetlistExportPreferences,
  restore?: RestoreScope,
): ProjectStructureEdit[] {
  const before = previous.profiles[previous.selected];
  const profile = next.profiles[next.selected];
  if (profile.unavailableProcess) {
    if (
      !restore &&
      equalJsonValue(projectSettings(next), projectSettings(previous))
    )
      return [];
    throw Error(
      "Missing process package " +
        profile.unavailableProcess +
        ". Choose an installed process before changing inherited models.",
    );
  }
  const settings = projectSettings(next);
  for (const [id, overrides] of Object.entries(
    project.netlistSettings?.profiles ?? {},
  ))
    if (!installedProcess(id)) settings.profiles[id] = overrides;

  if (
    !restore &&
    !before.unavailableProcess &&
    equalJsonValue(settings, projectSettings(previous))
  )
    return [];
  const edits: ProjectStructureEdit[] = [];
  if (!equalJsonValue(project.netlistSettings, settings))
    edits.push({ kind: "set_netlist_settings", settings });
  const batch = netlistBatch(project);
  for (const cell of project.documents) {
    for (const source of cell.instances) {
      const family = netlistDeviceFamily(source.symbolId);
      if (!family || !source.netlist || !supportsGlobalModel(source.symbolId))
        continue;
      if (restore) {
        if (
          "family" in restore
            ? family !== restore.family
            : restore.documentId !== cell.id ||
              !restore.instanceIds.includes(source.id)
        )
          continue;
      } else if (
        !source.netlist.followGlobal ||
        (!before.unavailableProcess &&
          before.id === profile.id &&
          equalJsonValue(before.devices[family], profile.devices[family]) &&
          equalJsonValue(
            before.targetParameters?.[family],
            profile.targetParameters?.[family],
          ))
      )
        continue;
      const document = batch.project.documents.find((d) => d.id === cell.id)!;
      const instance = document.instances.find((i) => i.id === source.id)!;
      try {
        const plan = planInstanceModelSelection(
          batch.project,
          document,
          instance,
          FOLLOW_GLOBAL,
          profile,
          {},
          { kind: "global", batch, previous: before },
        );
        if (plan.problem) throw new Error(plan.problem);
      } catch (error) {
        throw new Error(
          cell.name +
            " / " +
            (source.reference ?? source.id) +
            " — " +
            (error instanceof Error ? error.message : String(error)),
        );
      }
    }
  }
  return [...edits, ...batch.finish()];
}
