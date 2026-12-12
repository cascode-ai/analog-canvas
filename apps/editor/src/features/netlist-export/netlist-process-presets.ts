import {
  deviceDescriptor,
  GENERIC_MODEL_TARGETS,
  GPDK045_CORNERS,
  GPDK045_MOS_MODELS,
  gpdk045MosGeometry,
  gpdk045MosType,
  ICS55_MOS_MODELS,
  ics55MosType,
  type Gpdk045Corner,
  LIBRARY_PROCESS,
  reviewedExternalDeviceBindings,
  reviewedExternalBindingForMaster,
  reviewedExternalBindingSupportsSymbol,
  reviewedExternalModelSuggestions,
} from "@icm/devices";
import { NETLIST_PROFILE_IDS, NETLIST_DEVICE_FAMILIES } from "@icm/model";
export { NETLIST_PROFILE_IDS, NETLIST_DEVICE_FAMILIES };
export type NetlistProfileId = (typeof NETLIST_PROFILE_IDS)[number];
export const NETLIST_PROFILE_LABELS = {
  abstract: "Abstract",
  sky130: "SKY130",
  sg13g2: "IHP SG13G2",
  ics55: "ICsprout55 (ICS55)",
  gpdk045: "GPDK045",
  custom: "Custom",
} as const;
export const NETLIST_QUICK_TARGET_FAMILIES = [
  "nmos",
  "pmos",
  "resistor",
  "capacitor",
  "inductor",
  "npn",
  "pnp",
] as const;
export type NetlistQuickTargetFamily =
  (typeof NETLIST_QUICK_TARGET_FAMILIES)[number];

function reviewedQuickTargets(
  library: "sky130_fd_pr" | "sg13g2_pr",
  family: NetlistQuickTargetFamily,
) {
  const symbols =
    family === "nmos"
      ? ["nmos", "ndmos"]
      : family === "pmos"
        ? ["pmos", "pdmos"]
        : [family];
  return symbols.flatMap((symbol) =>
    reviewedExternalModelSuggestions(symbol, library),
  );
}

const ABSTRACT_QUICK_TARGETS: Record<
  NetlistQuickTargetFamily,
  readonly string[]
> = {
  npn: [GENERIC_MODEL_TARGETS.npn],
  pnp: [GENERIC_MODEL_TARGETS.pnp],
  nmos: ["NMOS"],
  pmos: ["PMOS"],
  resistor: [""],
  capacitor: [""],
  inductor: [""],
};

export const NETLIST_DEVICE_TARGET_OPTIONS = Object.fromEntries(
  NETLIST_PROFILE_IDS.map((process) => [
    process,
    Object.fromEntries(
      NETLIST_QUICK_TARGET_FAMILIES.map((family) => {
        const builtIn = ABSTRACT_QUICK_TARGETS[family];
        const sky130 = reviewedQuickTargets("sky130_fd_pr", family);
        const ihp = reviewedQuickTargets("sg13g2_pr", family);
        const ideal = builtIn.includes("") ? builtIn : [];
        const ics55 =
          family === "nmos" || family === "pmos"
            ? ICS55_MOS_MODELS[family]
            : [];
        const gpdk =
          family === "nmos" || family === "pmos"
            ? GPDK045_MOS_MODELS[family]
            : [];
        return [
          family,
          {
            abstract: builtIn,
            sky130: [...ideal, ...sky130],
            sg13g2: [...ideal, ...ihp],
            ics55: ics55.length ? ics55 : builtIn,
            gpdk045: gpdk.length ? gpdk : builtIn,
            custom: [...builtIn, ...sky130, ...ihp, ...ics55, ...gpdk],
          }[process],
        ];
      }),
    ),
  ]),
) as Readonly<
  Record<
    NetlistProfileId,
    Readonly<Record<NetlistQuickTargetFamily, readonly string[]>>
  >
>;

export type NetlistDeviceFamily = (typeof NETLIST_DEVICE_FAMILIES)[number];
export interface NetlistDeviceDefaults {
  /** Empty uses an ideal primitive, or leaves a model target unspecified. */
  target: string;
  parameters: Record<string, string>;
  /** Default for new property-only substrate terminals; existing nets win. */
  substrate: string;
}
/**
 * Where a Spectre netlist finds the Process's own model library, written as
 * `include "<directory>/gpdk045.scs" section=<corner>`. Only GPDK045 has one:
 * its models are licensed, so the directory is the reader's own.
 */
export interface NetlistModelLibrary {
  directory: string;
  corner: Gpdk045Corner;
}
export interface NetlistExportProfile {
  id: NetlistProfileId;
  devices: Record<NetlistDeviceFamily, NetlistDeviceDefaults>;
  models?: NetlistModelLibrary;
  /** Placement parameter templates keyed by family and master. */
  targetParameters?: Partial<
    Record<NetlistDeviceFamily, Record<string, Record<string, string>>>
  >;
}
/** Until the reader names the directory holding the kit's `gpdk045.scs`. */
export const GPDK045_DEFAULT_MODELS: NetlistModelLibrary = {
  directory: "<models>",
  corner: "tt",
};

const GENERIC_TARGETS: Partial<Record<NetlistDeviceFamily, string>> = {
  ...GENERIC_MODEL_TARGETS,
  switch: "SW",
};
const SKY130_TARGETS: Partial<Record<NetlistDeviceFamily, string>> = {
  nmos: "sky130_fd_pr__nfet_01v8",
  pmos: "sky130_fd_pr__pfet_01v8",
  npn: "sky130_fd_pr__npn_05v5_W1p00L1p00",
  pnp: "sky130_fd_pr__pnp_05v5_W0p68L0p68",
};
const SG13G2_TARGETS: Partial<Record<NetlistDeviceFamily, string>> = {
  nmos: "sg13_lv_nmos",
  pmos: "sg13_lv_pmos",
  npn: "npn13G2",
  pnp: "pnpMPA",
  resistor: "rppd",
  capacitor: "cap_cmim",
};

/**
 * A drain-extended (DMOS) symbol cannot take a process's core MOS model when
 * that model is drawn as a plain MOS; it takes the process's own
 * high-voltage device instead, with that device's geometry.
 */
export const NETLIST_HIGH_VOLTAGE_TARGETS: Partial<
  Record<NetlistProfileId, Readonly<Record<"ndmos" | "pdmos", string>>>
> = {
  sky130: {
    ndmos: "sky130_fd_pr__nfet_g5v0d16v0",
    pdmos: "sky130_fd_pr__pfet_g5v0d16v0",
  },
};

/**
 * The Process's own device for a symbol that prints nothing itself, such as
 * the MOS Varactor (IHP's `sg13_hv_svaricap`, #2321): the one reviewed
 * device of that Process drawn with it, or undefined where there is none or
 * a choice to make (SKY130's three centre-tapped inductors).
 */
export function processOwnDevice(
  processId: NetlistProfileId,
  symbolId: string,
): string | undefined {
  if (deviceDescriptor(symbolId)?.targetPolicy !== "none") return undefined;
  const devices = reviewedExternalDeviceBindings.filter(
    (binding) =>
      binding.symbolId === symbolId &&
      !binding.legacy &&
      LIBRARY_PROCESS[binding.libraryId] === processId,
  );
  return devices.length === 1 ? devices[0]!.masterName : undefined;
}

export function netlistDeviceFamily(
  symbolId: string,
): NetlistDeviceFamily | undefined {
  // A Zener's model is its own: BV builds one, or the author names one. The
  // diode family's generic model has no breakdown and would refuse BV.
  if (symbolId === "zener-diode") return undefined;
  // A Schottky diode is a diode with its own generic barrier model.
  if (symbolId === "schottky-diode") return "schottky-diode";
  // An ammeter is a 0 V source: a Process's source defaults (1.8 V) never
  // apply to it.
  // So are a thermocouple's millivolts and a noise source's AC 1 (#2444).
  if (
    symbolId === "ammeter" ||
    symbolId === "thermocouple" ||
    symbolId === "noise-voltage-source"
  )
    return undefined;
  // A depletion MOS is on at VGS = 0: no Process's enhancement device fits
  // it, so it is a family of its own with a generic depletion model.
  if (symbolId === "depletion-nmos" || symbolId === "depletion-pmos")
    return symbolId;
  const descriptor = deviceDescriptor(symbolId);
  if (descriptor?.mosBulkClass) return descriptor.mosBulkClass;
  if (descriptor?.deviceClass === "bjt")
    return symbolId === "pnp" ? "pnp" : "npn";
  if (descriptor?.deviceClass === "jfet")
    return symbolId === "pjfet" ? "pjfet" : "njfet";
  if (
    descriptor &&
    (NETLIST_DEVICE_FAMILIES as readonly string[]).includes(
      descriptor.deviceClass,
    )
  )
    return descriptor.deviceClass as NetlistDeviceFamily;
  return undefined;
}

export function createNetlistExportProfile(
  id: NetlistProfileId,
): NetlistExportProfile {
  const foundryTargets: Partial<Record<NetlistDeviceFamily, string>> = {
    abstract: GENERIC_TARGETS,
    custom: GENERIC_TARGETS,
    sky130: SKY130_TARGETS,
    sg13g2: SG13G2_TARGETS,
    ics55: { nmos: ICS55_MOS_MODELS.nmos[0], pmos: ICS55_MOS_MODELS.pmos[0] },
    gpdk045: {
      nmos: GPDK045_MOS_MODELS.nmos[0],
      pmos: GPDK045_MOS_MODELS.pmos[0],
    },
  }[id];
  const devices = Object.fromEntries(
    NETLIST_DEVICE_FAMILIES.map((family) => {
      const parameters = Object.fromEntries(
        (deviceDescriptor(family)?.parameters ?? [])
          .filter(
            (parameter) =>
              parameter.defaultValue !== undefined &&
              (parameter.required ||
                ["w", "l", "m", "nf"].includes(parameter.name)),
          )
          .map((parameter) => [parameter.name, parameter.defaultValue!]),
      );
      const target = foundryTargets[family] ?? GENERIC_TARGETS[family] ?? "";
      if (family === "voltage-source") parameters.dc = "1.8";
      if (family === "current-source") parameters.dc = "100u";
      return [
        family,
        {
          target,
          parameters: target ? productModelPreset(family, target) : parameters,
          substrate:
            family === "pmos" || family === "depletion-pmos"
              ? "VDD"
              : family === "nmos" || family === "depletion-nmos"
                ? "VSS"
                : "0",
        },
      ];
    }),
  ) as Record<NetlistDeviceFamily, NetlistDeviceDefaults>;
  return {
    id,
    devices,
    ...(id === "gpdk045" ? { models: { ...GPDK045_DEFAULT_MODELS } } : {}),
  };
}

/** Canvas starting values are independent of parameters omitted from a native call. */
export function productModelPreset(
  symbolId: string,
  target: string,
): Record<string, string> {
  const reviewed = reviewedExternalBindingForMaster(target, symbolId);
  if (reviewed)
    return Object.fromEntries(
      reviewed.parameters.flatMap((parameter) =>
        parameter.defaultValue === undefined
          ? []
          : [[parameter.name, parameter.defaultValue]],
      ),
    );
  const channel = gpdk045MosType(target);
  if (channel === symbolId)
    return { ...gpdk045MosGeometry(target), nf: "1", m: "1" };
  const ics55 = ics55MosType(target);
  // The pinned v2 9T CDL uses L=60 nm across these threshold variants.
  if (ics55 === symbolId)
    return { w: ics55 === "nmos" ? "230n" : "300n", l: "60n" };
  const descriptor = deviceDescriptor(symbolId);
  if (target && descriptor?.targetPolicy !== "required-model") return {};
  return Object.fromEntries(
    (descriptor?.parameters ?? []).flatMap((parameter) =>
      parameter.defaultValue !== undefined &&
      (parameter.required || ["w", "l", "m", "nf"].includes(parameter.name))
        ? [[parameter.name, parameter.defaultValue]]
        : [],
    ),
  );
}

export function supportsGlobalModel(symbolId: string) {
  return Boolean(
    netlistDeviceFamily(symbolId) &&
    (deviceDescriptor(symbolId)?.targetPolicy === "required-model" ||
      ["resistor", "capacitor", "inductor"].includes(symbolId)),
  );
}

export function fitsPrimitiveMos(target: string, symbolId: string): boolean {
  const channel = ics55MosType(target) ?? gpdk045MosType(target);
  return channel === undefined || channel === symbolId;
}

/** An empty target selects Ideal. Undefined means no compatible default. */
export function globalModelTarget(
  profile: NetlistExportProfile,
  symbolId: string,
): string | undefined {
  const family = netlistDeviceFamily(symbolId);
  if (!family) return undefined;
  if (deviceDescriptor(symbolId)?.targetPolicy === "none")
    return processOwnDevice(profile.id, symbolId);
  const target = profile.devices[family].target;
  if (!target)
    return deviceDescriptor(symbolId)?.targetPolicy === "required-model"
      ? undefined
      : "";
  if (!fitsPrimitiveMos(target, symbolId)) return undefined;
  const reviewed = reviewedExternalBindingForMaster(target);
  if (
    reviewed &&
    !reviewedExternalBindingSupportsSymbol(reviewed, symbolId) &&
    (symbolId === "ndmos" || symbolId === "pdmos")
  )
    return NETLIST_HIGH_VOLTAGE_TARGETS[profile.id]?.[symbolId];
  return target;
}

export function modelPlacementPreset(
  profile: NetlistExportProfile,
  symbolId: string,
  target: string,
): Record<string, string> {
  const family = netlistDeviceFamily(symbolId);
  const defaults = productModelPreset(symbolId, target);
  if (!family) return defaults;
  const active = profile.devices[family];
  const parameters =
    target.toLowerCase() === active.target.toLowerCase()
      ? active.parameters
      : profile.targetParameters?.[family]?.[target.toLowerCase()];
  // Match SPICE parameter names without losing the interface's spelling.
  const preset = { ...defaults };
  const names = new Map(
    Object.keys(preset).map((name) => [name.toLowerCase(), name]),
  );
  for (const [key, value] of Object.entries(parameters ?? {})) {
    const folded = key.toLowerCase();
    const name = names.get(folded) ?? key;
    names.set(folded, name);
    preset[name] = value;
  }
  return preset;
}

export function setNetlistDefaultTarget(
  profile: NetlistExportProfile,
  family: NetlistDeviceFamily,
  target: string,
): NetlistExportProfile {
  const active = profile.devices[family];
  if (active.target === target) return profile;
  const parameters = modelPlacementPreset(profile, family, target);
  return {
    ...profile,
    devices: {
      ...profile.devices,
      [family]: { ...active, target, parameters },
    },
    targetParameters: {
      ...profile.targetParameters,
      [family]: {
        ...profile.targetParameters?.[family],
        [active.target.toLowerCase()]: active.parameters,
      },
    },
  };
}

/** Validate cached authoring templates and pasted configuration. */
export function isNetlistExportProfile(
  value: unknown,
): value is NetlistExportProfile {
  if (!value || typeof value !== "object") return false;
  const p = value as NetlistExportProfile;
  const text = (v: unknown) =>
    typeof v === "string" && v.length <= 1024 && !/[\r\n\0]/u.test(v);
  if (!(NETLIST_PROFILE_IDS as readonly unknown[]).includes(p.id)) return false;
  if (
    p.models !== undefined &&
    !(
      p.id === "gpdk045" &&
      typeof p.models === "object" &&
      text(p.models.directory) &&
      p.models.directory.trim() &&
      !p.models.directory.includes('"') &&
      (GPDK045_CORNERS as readonly unknown[]).includes(p.models.corner)
    )
  )
    return false;
  const validParameters = (parameters: unknown) =>
    !!parameters &&
    typeof parameters === "object" &&
    !Array.isArray(parameters) &&
    Object.entries(parameters).length <= 64 &&
    Object.entries(parameters).every(
      ([key, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) && text(v),
    );
  if (
    p.targetParameters !== undefined &&
    (!p.targetParameters ||
      typeof p.targetParameters !== "object" ||
      !Object.entries(p.targetParameters).every(
        ([family, entries]) =>
          (NETLIST_DEVICE_FAMILIES as readonly string[]).includes(family) &&
          !!entries &&
          typeof entries === "object" &&
          !Array.isArray(entries) &&
          Object.entries(entries).length <= 128 &&
          Object.entries(entries).every(
            ([target, parameters]) =>
              (!target || /^[a-z_][a-z0-9_]*$/u.test(target)) &&
              validParameters(parameters),
          ),
      ))
  )
    return false;
  return NETLIST_DEVICE_FAMILIES.every((family) => {
    const rule = p.devices?.[family];
    return (
      rule &&
      text(rule.target) &&
      (!rule.target || /^[A-Za-z_][A-Za-z0-9_]*$/u.test(rule.target)) &&
      text(rule.substrate) &&
      validParameters(rule.parameters)
    );
  });
}
