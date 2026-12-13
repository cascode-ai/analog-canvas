import type { CircuitProject } from "@icm/model";
import type { ProjectStructureEdit } from "@icm/edit-engine";
import {
  planGlobalModels,
  preferencesForProject,
  type RestoreScope,
} from "./global-models";
import { useMemo, useState } from "react";
import {
  createNetlistExportProfile,
  isNetlistExportProfile,
  NETLIST_DEVICE_FAMILIES,
  NETLIST_PROFILE_IDS,
  setNetlistDefaultTarget,
  type NetlistExportProfile,
  type NetlistProfileId,
  type NetlistQuickTargetFamily,
} from "./netlist-process-presets";
import type { NetlistFormat } from "@icm/netlist";
import {
  netlistMode,
  netlistModeParts,
  type NetlistMode,
} from "./netlist-mode";

const NETLIST_EXPORT_PREFERENCES_KEY = "icm.netlist-export.v1";

/**
 * Which default process a stored preference has already been told about.
 *
 * Abstract was the default nobody chose; the editor now works in SKY130. A
 * stored preference still carrying the old default therefore moves once, so a
 * reader who never picked a process gets the new one. Anyone who does mean
 * Abstract picks it again and keeps it: the marker below is what stops the
 * move from happening a second time.
 */
const DEFAULT_PROCESS_GENERATION = 2;
const SG13_DEFAULTS_GENERATION = 1;
/** Processes the editor no longer offers; a preference naming one reads as Custom. */
const RETIRED_NETLIST_PROFILE_IDS: readonly unknown[] = ["tsmc28", "tsmc180"];
export interface NetlistExportPreferences {
  selected: NetlistProfileId;
  /** The default-process generation this preference has been moved to. */
  defaultProcess?: number;
  /** Records the physical R/C preset update; later explicit Ideal choices stay. */
  sg13Defaults?: number;
  format: NetlistFormat;
  /**
   * Write the drawing into the netlist as RNL: the read-only SPICE+RNL and
   * Spectre+RNL formats. Left out when false.
   */
  rnl?: boolean;
  profiles: Record<NetlistProfileId, NetlistExportProfile>;
}

export function createDefaultNetlistExportPreferences(): NetlistExportPreferences {
  return {
    selected: "sky130",
    defaultProcess: DEFAULT_PROCESS_GENERATION,
    sg13Defaults: SG13_DEFAULTS_GENERATION,
    format: "spice",
    profiles: Object.fromEntries(
      NETLIST_PROFILE_IDS.map((id) => [id, createNetlistExportProfile(id)]),
    ) as NetlistExportPreferences["profiles"],
  };
}

function migrateStoredNetlistExportPreferences(raw: string): string {
  const parsed = JSON.parse(raw) as
    (Partial<NetlistExportPreferences> & { portCase?: unknown }) | null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return raw;
  // Old browsers saved an implicit upper/lower export transformation. Retire
  // that preference without losing the author's process and model choices.
  delete parsed.portCase;
  if (!parsed.profiles)
    return JSON.stringify({
      ...createDefaultNetlistExportPreferences(),
      ...parsed,
    });
  const profiles = parsed.profiles as Partial<
    Record<NetlistProfileId, NetlistExportProfile>
  >;
  const stored: Partial<Record<string, unknown>> = profiles;
  // v1 shipped Abstract, SKY130, and Custom. Add new foundry templates
  // without discarding any edited legacy profile or its selected preset.
  for (const id of NETLIST_PROFILE_IDS)
    if (id !== "custom" && id !== "abstract" && id !== "sky130")
      profiles[id] ??= createNetlistExportProfile(id);
  // TSMC 28 and TSMC 180 are retired, as they are not open processes; one
  // still remembered reads as Custom. Custom takes that process's templates while
  // it is the untouched default, so new parts keep the models their author
  // worked with; an edited Custom stays as its author left it.
  const retired = RETIRED_NETLIST_PROFILE_IDS.includes(parsed.selected);
  const template = retired && {
    ...(stored[parsed.selected as string] as object),
    id: "custom",
  };
  if (
    isNetlistExportProfile(template) &&
    JSON.stringify(profiles.custom) ===
      JSON.stringify(createNetlistExportProfile("custom"))
  )
    profiles.custom = template;
  for (const id of RETIRED_NETLIST_PROFILE_IDS) delete stored[id as string];
  // A device family added since the profile was saved (the JFETs, the
  // Schottky diode, the depletion MOS) takes its
  // defaults; every family the author already has stays as they left it.
  for (const id of NETLIST_PROFILE_IDS) {
    const devices = profiles[id]?.devices as
      Partial<NetlistExportProfile["devices"]> | undefined;
    if (!devices || typeof devices !== "object") continue;
    const defaults = createNetlistExportProfile(id).devices;
    for (const family of NETLIST_DEVICE_FAMILIES)
      devices[family] ??= defaults[family];
  }
  if ((parsed.sg13Defaults ?? 0) < SG13_DEFAULTS_GENERATION) {
    const defaults = createNetlistExportProfile("sg13g2");
    const sg13 = profiles.sg13g2;
    for (const family of ["resistor", "capacitor"] as const) {
      if (sg13?.devices?.[family]?.target === "")
        sg13.devices[family] = {
          ...defaults.devices[family],
          substrate: sg13.devices[family].substrate,
        };
    }
  }
  const moved =
    (parsed.defaultProcess ?? 1) < DEFAULT_PROCESS_GENERATION &&
    parsed.selected === "abstract";
  return JSON.stringify({
    format: "spice",
    ...parsed,
    ...(moved ? { selected: "sky130" as const } : {}),
    ...(retired ? { selected: "custom" as const } : {}),
    defaultProcess: DEFAULT_PROCESS_GENERATION,
    sg13Defaults: SG13_DEFAULTS_GENERATION,
    profiles,
  });
}

export function parseNetlistExportPreferences(
  raw: string,
): NetlistExportPreferences {
  const parsed = JSON.parse(raw) as NetlistExportPreferences | null;
  if (!parsed || !NETLIST_PROFILE_IDS.includes(parsed.selected))
    throw new Error(
      `selected must be one of: ${NETLIST_PROFILE_IDS.join(", ")}.`,
    );
  if (parsed.format !== "spice" && parsed.format !== "spectre")
    throw new Error("format must be spice or spectre.");
  if (parsed.rnl !== undefined && typeof parsed.rnl !== "boolean")
    throw new Error("rnl must be true or false.");
  if ("portCase" in parsed)
    throw new Error("Port names keep their authored case; remove portCase.");
  if (
    !NETLIST_PROFILE_IDS.every(
      (id) =>
        isNetlistExportProfile(parsed.profiles?.[id]) &&
        parsed.profiles[id].id === id,
    )
  )
    throw new Error(
      "Keep every preset with valid device targets and parameters.",
    );
  return parsed;
}
export function readNetlistExportPreferences(
  raw: string | null,
): NetlistExportPreferences {
  try {
    return parseNetlistExportPreferences(
      migrateStoredNetlistExportPreferences(raw ?? "null"),
    );
  } catch {
    return createDefaultNetlistExportPreferences();
  }
}

export function selectNetlistExportProfile(
  preferences: NetlistExportPreferences,
  selected: NetlistProfileId,
): NetlistExportPreferences {
  const profiles = { ...preferences.profiles };
  if (profiles.custom.unavailableProcess) {
    profiles.custom = { ...profiles.custom };
    delete profiles.custom.unavailableProcess;
  }
  return { ...preferences, profiles, selected };
}

export function selectNetlistExportMode(
  preferences: NetlistExportPreferences,
  mode: NetlistMode,
): NetlistExportPreferences {
  const { format, rnl } = netlistModeParts(mode);
  const { rnl: _was, ...rest } = preferences;
  return rnl ? { ...rest, format, rnl } : { ...rest, format };
}

export function setNetlistExportDeviceTarget(
  preferences: NetlistExportPreferences,
  family: NetlistQuickTargetFamily,
  target: string,
): NetlistExportPreferences {
  const profile = setNetlistDefaultTarget(
    preferences.profiles[preferences.selected],
    family,
    target,
  );
  return {
    ...preferences,
    profiles: { ...preferences.profiles, [preferences.selected]: profile },
  };
}

/** Raw JSON is the complete configuration surface; valid edits apply immediately. */
export function useNetlistExportPreferences(
  project: CircuitProject,
  sessionId: string | number,
  commit: (edits: ProjectStructureEdit[]) => boolean,
  report: (message: string) => void,
) {
  const [initial] = useState(() => {
    try {
      return readNetlistExportPreferences(
        window.localStorage.getItem(NETLIST_EXPORT_PREFERENCES_KEY),
      );
    } catch {
      return readNetlistExportPreferences(null);
    }
  });
  const [local, setLocal] = useState(initial);
  const preferences = useMemo(
    () => preferencesForProject(project.netlistSettings, local),
    [project.netlistSettings, local],
  );
  const canonical = JSON.stringify(preferences, null, 2);
  const [draft, setDraft] = useState<{
    sessionId: string | number;
    canonical: string;
    text: string;
    error: string | null;
  }>();
  const active =
    draft?.sessionId === sessionId && draft.canonical === canonical
      ? draft
      : undefined;
  const text = active?.text ?? canonical;
  const error = active?.error ?? null;

  function apply(
    next: NetlistExportPreferences,
    restore?: RestoreScope,
    raw?: string,
  ) {
    try {
      const edits = planGlobalModels(project, preferences, next, restore);
      if (edits.length && !commit(edits))
        throw new Error("Could not update project models. No changes applied.");
      const localOnly = preferencesForProject(undefined, next);
      setLocal(localOnly);
      try {
        window.localStorage.setItem(
          NETLIST_EXPORT_PREFERENCES_KEY,
          JSON.stringify(localOnly),
        );
      } catch {
        /* Local display preferences are optional. */
      }
      setDraft(
        raw === undefined
          ? undefined
          : {
              sessionId,
              canonical: JSON.stringify(next, null, 2),
              text: raw,
              error: null,
            },
      );
      return next;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      if (raw !== undefined)
        setDraft({ sessionId, canonical, text: raw, error: message });
      report(message);
      return null;
    }
  }
  function changeText(source: string) {
    try {
      return apply(parseNetlistExportPreferences(source), undefined, source);
    } catch (reason) {
      setDraft({
        sessionId,
        canonical,
        text: source,
        error: reason instanceof Error ? reason.message : "Invalid JSON",
      });
      return null;
    }
  }
  const selectProfile = (selected: NetlistProfileId) =>
    apply(selectNetlistExportProfile(preferences, selected));
  const selectMode = (mode: NetlistMode) =>
    apply(selectNetlistExportMode(preferences, mode));
  const setDeviceTarget = (
    family: NetlistQuickTargetFamily,
    target: string,
    selected: NetlistProfileId = preferences.selected,
  ) => {
    if (target && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(target)) return;
    apply(
      setNetlistExportDeviceTarget(
        { ...preferences, selected },
        family,
        target,
      ),
    );
  };
  const reset = () => apply(createDefaultNetlistExportPreferences());
  const restore = (scope: RestoreScope) => apply(preferences, scope);
  return {
    restore,
    preferences,
    selected: preferences.selected,
    format: preferences.format,
    rnl: preferences.rnl === true,
    mode: netlistMode(preferences.format, preferences.rnl === true),
    profile: preferences.profiles[preferences.selected],
    text,
    error,
    changeText,
    selectProfile,
    selectMode,
    setDeviceTarget,
    reset,
  };
}
