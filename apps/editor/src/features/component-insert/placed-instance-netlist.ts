import type { InstanceNetlistData } from "@icm/model";
import {
  deviceDescriptor,
  reviewedExternalBindingForMaster,
} from "@icm/devices";

import {
  supportsGlobalModel,
  globalModelTarget,
  modelPlacementPreset,
  productModelPreset,
  type NetlistExportProfile,
} from "../netlist-export/netlist-process-presets";
import { initialInstanceNetlist } from "../netlist-export/netlist-authoring";
import {
  initialComponentParameterValues,
  type PlacementProjectContext,
} from "./component-parameters";

/**
 * The netlist record a newly placed part carries: supplied parameters,
 * placement defaults and the model selected by the current Process. The
 * library, shapes panel and Agent share this path.
 */
export function placedInstanceNetlist(
  symbolId: string,
  parameters: Readonly<Record<string, string>>,
  modelTarget?: string,
  project?: PlacementProjectContext,
  profile?: NetlistExportProfile,
): InstanceNetlistData | undefined {
  const descriptor = deviceDescriptor(symbolId);
  const supplied = new Set(
    Object.keys(parameters).map((name) => name.toLowerCase()),
  );
  const inherit =
    supportsGlobalModel(symbolId) &&
    (!profile || globalModelTarget(profile, symbolId) !== undefined) &&
    (descriptor?.targetPolicy === "required-model" || !supplied.has("value"));
  const follow = (netlist: InstanceNetlistData | undefined) =>
    netlist && inherit ? { ...netlist, followGlobal: true as const } : netlist;
  if (
    modelTarget &&
    (descriptor?.deviceClass === "capacitor" ||
      descriptor?.deviceClass === "resistor") &&
    reviewedExternalBindingForMaster(modelTarget, symbolId) &&
    !supplied.has("value")
  ) {
    // Leave an unchosen passive unbound until the placement transaction adds
    // the suggested device and its definition together.
    return follow({ parameters: { ...parameters } });
  }
  if (descriptor?.deviceClass === "mos") {
    const target = modelTarget ?? "";
    const model = reviewedExternalBindingForMaster(target, symbolId);
    const preset = profile
      ? modelPlacementPreset(profile, symbolId, target)
      : productModelPreset(symbolId, target);
    const defaults = (["w", "l", "nf", "ng", "m"] as const).flatMap((name) => {
      const value = preset[name];
      return value &&
        !supplied.has(name) &&
        !(name === "ng" && supplied.has("nf"))
        ? [[name, value] as const]
        : [];
    });
    const netlist = initialInstanceNetlist(
      symbolId,
      { ...Object.fromEntries(defaults), ...parameters },
      model ? undefined : modelTarget,
    );
    return follow(
      netlist && defaults.length
        ? { ...netlist, placementDefaults: defaults.map(([name]) => name) }
        : netlist,
    );
  }
  const preset =
    profile && ["resistor", "capacitor", "inductor"].includes(symbolId)
      ? modelPlacementPreset(
          profile,
          symbolId,
          supplied.has("value") ? "" : (modelTarget ?? ""),
        )
      : initialComponentParameterValues(symbolId, project);
  const defaults = Object.fromEntries(
    Object.entries(preset).filter(
      ([name]) => !supplied.has(name.toLowerCase()),
    ),
  );
  const result = follow(
    initialInstanceNetlist(
      symbolId,
      { ...defaults, ...parameters },
      modelTarget,
    ),
  );
  const automatic = Object.keys(defaults).filter(
    (name) => result?.parameters[name],
  );
  if (result?.followGlobal && automatic.length)
    result.placementDefaults = automatic.map((name) => name.toLowerCase());
  return result;
}
