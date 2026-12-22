import type { CircuitProject, Instance, RichTextDocument } from "@icm/model";
import {
  parameterDisplayContract,
  type InstanceParameterResolver,
  type ParameterOwner,
  referencePolicyForInstance,
  type DeviceParameterDefinition,
} from "@icm/devices";

export type InstanceValueDisplay =
  | { readonly kind: "displayable"; readonly content: RichTextDocument }
  | {
      readonly kind: "undisplayable";
      readonly reason: string;
      /** The part has no such value at all, rather than an empty one. */
      readonly undeclared?: true;
    };

/**
 * Structural input: a full Instance satisfies it, and callers can project a
 * not-yet-committed parameter draft without inventing netlist fields the
 * formatter never reads.
 */
export interface InstanceValueSource extends ParameterOwner {
  readonly symbolId: string;
  readonly netlist?:
    | {
        readonly parameters: Record<string, string>;
        readonly binding?: NonNullable<ParameterOwner["netlist"]>["binding"];
      }
    | undefined;
}

function effectiveParameterValue(
  instance: InstanceValueSource,
  parameter: DeviceParameterDefinition,
): string {
  const netlist = instance.netlist?.parameters[parameter.name];
  if (netlist !== undefined) return netlist.trim();
  return "";
}

// The units a part's value is drawn with, by its value parameter's unit hint.
const DRAWN_UNITS: Readonly<Record<string, string>> = {
  Ohm: "Ω",
  Ω: "Ω",
  F: "F",
  H: "H",
  A: "A",
  V: "V",
};

const SPICE_TO_DRAWN_PREFIX: Readonly<Record<string, string>> = {
  f: "f",
  p: "p",
  n: "n",
  u: "µ",
  µ: "µ",
  μ: "µ",
  m: "m",
  k: "k",
  meg: "M",
  g: "G",
  t: "T",
};

const NUMBER = String.raw`[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`;
const BARE_SPICE_VALUE = new RegExp(`^(${NUMBER})(meg|[fpnuµμmkgt])?$`, "iu");
const DRAWN_VALUE = new RegExp(`^(${NUMBER})([fpnuµμmkMGT])?$`, "u");

/** The unit a value parameter is drawn with, or undefined. */
export function drawnValueUnit(
  unitHint: string | undefined,
): string | undefined {
  return unitHint === undefined ? undefined : DRAWN_UNITS[unitHint];
}

/**
 * A bare SPICE number as drawn: its unit added and its SI letter as written
 * on paper (10u reads 10µA, 1Meg reads 1MΩ). A value that carries a unit or
 * is an expression stays as authored, and so does a lone M, which SPICE
 * reads as milli while authors often mean mega.
 */
export function drawnValueText(
  value: string,
  unitHint: string | undefined,
): string {
  const unit = drawnValueUnit(unitHint);
  const match = unit ? BARE_SPICE_VALUE.exec(value) : null;
  if (!unit || !match || match[2] === "M") return value;
  const prefix = match[2] ? SPICE_TO_DRAWN_PREFIX[match[2].toLowerCase()] : "";
  return `${match[1]}${prefix}${unit}`;
}

/**
 * The SPICE text for a value typed in its drawn spelling, so editing a drawn
 * 10µA label writes 10u and 1MΩ writes 1Meg. Any other text is returned as
 * typed.
 */
export function spiceValueFromDrawnText(
  text: string,
  unitHint: string | undefined,
): string {
  const unit = drawnValueUnit(unitHint);
  const withUnit = unit !== undefined && text.endsWith(unit);
  const match = DRAWN_VALUE.exec(
    withUnit ? text.slice(0, -unit.length).trimEnd() : text,
  );
  if (!match) return text;
  const prefix = match[2] ?? "";
  if (/^[µμu]$/u.test(prefix)) return `${match[1]}u`;
  if (!withUnit) return text;
  return `${match[1]}${prefix === "M" ? "Meg" : prefix}`;
}

function boldText(value: string): RichTextDocument["runs"][number] {
  return {
    kind: "span",
    style: "bold",
    children: [{ kind: "text", value }],
  };
}

function boldDocument(value: string): RichTextDocument {
  return { runs: [boldText(value)] };
}

/**
 * A parameter under its textbook name: the letter, then the rest as its
 * subscript (a magnetic device's L₁, L₂, C_B, L_p; a block's V_BO),
 * followed by any value. A one-letter name such as K stays as it is.
 */
function textbookNameDocument(label: string, rest = ""): RichTextDocument {
  const match = /^([A-Za-z])([A-Za-z0-9]+)$/u.exec(label);
  if (!match) return boldDocument(`${label}${rest}`);
  return {
    runs: [
      {
        kind: "span",
        style: "bold",
        children: [
          { kind: "text", value: match[1]! },
          {
            kind: "span",
            style: "subscript",
            children: [{ kind: "text", value: match[2]! }],
          },
          ...(rest ? [{ kind: "text" as const, value: rest }] : []),
        ],
      },
    ],
  };
}

/** Whether the actual model has a summary, even when its values are still empty. */
export function instanceSupportsValueAnnotation(
  instance: ParameterOwner,
  resolver?: InstanceParameterResolver,
): boolean {
  return parameterDisplayContract(instance, resolver).summary !== "none";
}

export function magneticDisplayParameters(
  symbolId: string,
): readonly DeviceParameterDefinition[] {
  const contract = parameterDisplayContract({ symbolId });
  return contract.magnetic ? contract.individual : [];
}

export function instanceDisplayParameters(
  instance: ParameterOwner,
  resolver?: InstanceParameterResolver,
): readonly DeviceParameterDefinition[] {
  return parameterDisplayContract(instance, resolver).individual;
}

/** Preserve authored values and units while identifying which parameter is shown. */
export function displayableInstanceParameter(
  instance: InstanceValueSource,
  name: string,
  options: { showValue?: boolean } = {},
  resolver?: InstanceParameterResolver,
): InstanceValueDisplay {
  const contract = parameterDisplayContract(instance, resolver);
  const parameter = contract.definitions.find(
    (candidate) => candidate.name.toLowerCase() === name.toLowerCase(),
  );
  if (!parameter)
    return {
      kind: "undisplayable",
      reason: `Parameter ${name} is not declared by this model`,
      undeclared: true,
    };
  const label = parameter.label;
  const multiplier = parameter?.displayRole === "multiplier";
  const magnetic = contract.magnetic;
  const named = (rest = "") =>
    magnetic
      ? textbookNameDocument(label, rest)
      : boldDocument(`${label}${rest}`);
  // A multiplier reads as a count of devices, "×8", not "M = 8".
  const counted = (value: string) =>
    multiplier ? boldDocument(`×${value}`) : named(` = ${value}`);
  if (options.showValue === false) {
    return {
      kind: "displayable",
      content: named(),
    };
  }
  const value = Object.entries(instance.netlist?.parameters ?? {})
    .find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
    .trim();
  if (!value)
    return { kind: "undisplayable", reason: `Parameter ${name} is empty` };
  return {
    kind: "displayable",
    content: counted(value),
  };
}

/**
 * Whether this Instance gets a reference designator, by the policy that
 * names it. A placed Cell's block is derived per Project, so its Symbol has
 * no designator of its own, yet the Cell instance is X1 in the netlist; a
 * person probing `v(xdut.x1.net0)` needs to show it (#1317).
 */
export function instanceCarriesReference(
  instance: Instance,
  project?: Pick<CircuitProject, "componentDefinitions">,
): boolean {
  return referencePolicyForInstance(instance, project).kind !== "none";
}

/**
 * Whether a part's value prints this parameter as its ×m: a MOS's W/L does
 * (#752), so its own ×m label is wanted only while the W/L is hidden.
 */
export function valuePrintsMultiplier(
  instance: ParameterOwner | undefined,
  parameterName: string,
  resolver?: InstanceParameterResolver,
): boolean {
  const parameters = instance
    ? parameterDisplayContract(instance, resolver).definitions
    : [];
  return (
    parameters.some(
      (parameter) =>
        parameter.displayRole === "multiplier" &&
        parameter.name.toLowerCase() === parameterName.toLowerCase(),
    ) && parameters.some((parameter) => parameter.displayRole === "width")
  );
}

/**
 * The multiplier a part's W/L prints after its fraction once it has W and
 * L, or undefined. A parallel multiplier changes the device the drawing
 * stands for, so it is part of the value rather than a hidden parameter.
 * One is the implicit default and stays unwritten.
 */
export function printedValueMultiplier(
  instance: InstanceValueSource,
  resolver?: InstanceParameterResolver,
): string | undefined {
  const multiplier = parameterDisplayContract(
    instance,
    resolver,
  ).definitions.find((parameter) => parameter.displayRole === "multiplier");
  if (
    !multiplier ||
    !valuePrintsMultiplier(instance, multiplier.name, resolver)
  )
    return undefined;
  const value = effectiveParameterValue(instance, multiplier);
  return value !== "" && Number(value) !== 1 ? value : undefined;
}

export function displayableInstanceValue(
  instance: InstanceValueSource,
  resolver?: InstanceParameterResolver,
): InstanceValueDisplay {
  const contract = parameterDisplayContract(instance, resolver);
  const definition = {
    parameters: contract.definitions,
    deviceClass: instance.symbolId,
  };
  if (!contract.definitions.length) {
    return {
      kind: "undisplayable",
      reason: `Symbol ${instance.symbolId} has no netlist device class`,
      undeclared: true,
    };
  }
  const width = definition.parameters.find(
    (parameter) => parameter.displayRole === "width",
  );
  const length = definition.parameters.find(
    (parameter) => parameter.displayRole === "length",
  );
  if (width || length) {
    const widthValue = width ? effectiveParameterValue(instance, width) : "";
    const lengthValue = length ? effectiveParameterValue(instance, length) : "";
    if (!widthValue || !lengthValue || !width || !length) {
      return {
        kind: "undisplayable",
        reason:
          definition.deviceClass === "mos"
            ? "MOS value needs both W and L"
            : `${definition.deviceClass} value needs both width and length`,
      };
    }
    const multiplierValue = printedValueMultiplier(instance, resolver);
    if (contract.summary === "geometry")
      return {
        kind: "displayable",
        content: boldDocument(
          `W=${widthValue} L=${lengthValue}${multiplierValue !== undefined ? ` ×${multiplierValue}` : ""}`,
        ),
      };
    return {
      kind: "displayable",
      content: {
        runs: [
          {
            kind: "fraction",
            numerator: boldDocument(widthValue),
            denominator: boldDocument(lengthValue),
          },
          ...(multiplierValue !== undefined
            ? [
                {
                  kind: "span" as const,
                  style: "bold" as const,
                  children: [
                    { kind: "text" as const, value: ` ×${multiplierValue}` },
                  ],
                },
              ]
            : []),
        ],
      },
    };
  }
  const value = definition.parameters.find(
    (parameter) => parameter.displayRole === "value",
  );
  const valueText = value ? effectiveParameterValue(instance, value) : "";
  if (!value) {
    return {
      kind: "undisplayable",
      reason: `${definition.deviceClass} has no defined value display`,
    };
  }
  if (!valueText) {
    return {
      kind: "undisplayable",
      reason: `${definition.deviceClass} value parameter is empty`,
    };
  }
  // A block's value whose bare number would not say what it is prints its
  // textbook name first, as a winding's does: V_BO = 10V.
  const drawn = drawnValueText(valueText, value.unitHint);
  return {
    kind: "displayable",
    content: value.valueName
      ? textbookNameDocument(value.valueName, ` = ${drawn}`)
      : boldDocument(drawn),
  };
}
