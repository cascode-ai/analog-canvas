import type { InstanceNetlistData } from "@icm/model";
import {
  deviceDescriptor,
  gpdk045MosGeometry,
  gpdk045MosType,
  reviewedExternalBindingForMaster,
} from "@icm/devices";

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
    const definitions =
      model?.deviceClass === "mos" ? model.parameters : descriptor.parameters;
    const geometry = gpdk045MosType(target)
      ? gpdk045MosGeometry(target)
      : undefined;
    const defaults = (["w", "l", "nf", "ng", "m"] as const).flatMap((name) => {
      // The model planner translates an explicitly supplied NF when it binds SG13G2.
      if (supplied.has(name) || (name === "ng" && supplied.has("nf")))
        return [];
      const value =
        (name === "w" || name === "l" ? geometry?.[name] : undefined) ??
        definitions.find((parameter) => parameter.name === name)?.defaultValue;
      return value === undefined ? [] : [[name, value] as const];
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
  const defaults = Object.fromEntries(
    Object.entries(initialComponentParameterValues(symbolId, project)).filter(
      ([name]) => !supplied.has(name.toLowerCase()),
    ),
  );
  return initialInstanceNetlist(
    symbolId,
    { ...defaults, ...parameters },
    modelTarget,
  );
}
