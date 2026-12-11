import type { DeviceParameterDefinition } from "./contract.js";
import {
  parseSpiceNumber,
  scaledGeometryExpression,
} from "./geometry-units.js";

const area = { si: "m²", microns: "µm²", scale: "1p", factor: 1e-12 } as const;
const length = { si: "m", microns: "µm", scale: "1u", factor: 1e-6 } as const;
const junctions = [
  ["ad", "Drain junction area", area],
  ["as", "Source junction area", area],
  ["pd", "Drain junction perimeter", length],
  ["ps", "Source junction perimeter", length],
] as const;

function junctionParameters(
  units: "si" | "microns",
): readonly DeviceParameterDefinition[] {
  return junctions.map(([name, label, dimension]) => ({
    name,
    label,
    required: false,
    editor: "text",
    placeholder: "Model default",
    unitHint: dimension[units],
    help: `${label} in ${dimension[units]}. Leave empty to use the model default.`,
    displayRole: "none",
  }));
}

export const mosJunctionParameters = junctionParameters("si");
// Existing SKY130 instance overrides already hold native wrapper units.
export const sky130JunctionParameters = junctionParameters("microns");

/** Only an explicit model change converts saved junction overrides between native units. */
export function convertMosJunctionOverrides(
  parameters: Readonly<Record<string, string>>,
  source: readonly DeviceParameterDefinition[] | undefined,
  target: readonly DeviceParameterDefinition[],
): Record<string, string> {
  const converted: Record<string, string> = {};
  for (const [key, value] of Object.entries(parameters)) {
    const name = key.toLowerCase();
    const junction = junctions.find(([field]) => field === name);
    if (!junction) continue;
    const from = source?.find((p) => p.name === name)?.unitHint;
    const to = target.find((p) => p.name === name)?.unitHint;
    if (!from || !to || from === to) continue;
    const dimension = junction[2];
    const intoSi = to === dimension.si;
    if (!(
      (intoSi && from === dimension.microns) ||
      (from === dimension.si && to === dimension.microns)
    )) {
      throw new Error(`Unknown units for ${key}: ${from} to ${to}.`);
    }
    const expression = scaledGeometryExpression(
      value,
      dimension.scale,
      intoSi ? "*" : "/",
    );
    if (expression !== undefined) converted[key] = expression;
    else {
      try {
        const factor = dimension.factor;
        const n = parseSpiceNumber(value);
        converted[key] = String(
          Number((intoSi ? n * factor : n / factor).toPrecision(12)),
        );
      } catch {
        throw new Error(
          `Cannot convert ${key}=${value} from ${from} to ${to}.`,
        );
      }
    }
  }
  return converted;
}
