import type { DeviceParameterDefinition } from "./contract.js";

const junctions = [
  ["ad", "Drain junction area", "m²"],
  ["as", "Source junction area", "m²"],
  ["pd", "Drain junction perimeter", "m"],
  ["ps", "Source junction perimeter", "m"],
] as const;

export const mosJunctionParameters: readonly DeviceParameterDefinition[] =
  junctions.map(([name, label, unit]) => ({
    name,
    label,
    required: false,
    editor: "text",
    placeholder: "Model default",
    help: `${label} in ${unit}. Leave empty to use the model default.`,
    displayRole: "none",
  }));
