import type { InstanceNetlistData } from "@icm/model";
import {
  deviceDescriptor,
  reviewedExternalBindingForMaster,
} from "@icm/devices";

import {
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
  if (
    modelTarget &&
    (descriptor?.deviceClass === "capacitor" ||
      descriptor?.deviceClass === "resistor") &&
    reviewedExternalBindingForMaster(modelTarget, symbolId) &&
    !supplied.has("value")
  ) {
    // Leave an unchosen passive unbound until the placement transaction adds
    // the suggested device and its definition together.
    return { parameters: { ...parameters } };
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
    return netlist && defaults.length
      ? { ...netlist, placementDefaults: defaults.map(([name]) => name) }
      : netlist;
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
  return initialInstanceNetlist(
    symbolId,
    { ...defaults, ...parameters },
    modelTarget,
  );
}
