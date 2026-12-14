import type { SchematicDocument } from "@icm/model";

import { conventionalSupplyNet } from "@icm/derived";
import {
  logicalNetChoiceForNet,
  logicalNetChoices,
} from "../logical-net-choices";
import {
  propertyCodeSpans,
  type PropertyCodeSpan,
} from "../properties/component-property-code-assists";
import type {
  CanvasPropertyField,
  CanvasPropertyOptionPreview,
} from "../properties/component-property-fields";
import { DOCUMENT_FONT_LABELS, type DocumentFontCode } from "./document-font";
import {
  bulkDefaultCode,
  createDocumentSettingsCodeParser,
  parseDocumentSettingsCode,
} from "./document-settings-code";
import { STYLE_KNOBS, STYLE_SCALE_OPTIONS } from "./style-knobs";

/** The canvas-wide font choice; objects' Properties offer the same ones. */
const DOCUMENT_FONT_FIELD: CanvasPropertyField = {
  path: "font",
  label: "Canvas font",
  kind: "choice",
  options: Object.entries(DOCUMENT_FONT_LABELS).map(([value, label]) => ({
    value,
    label,
    preview: { kind: "font", face: value as DocumentFontCode },
  })),
  description: "",
  help: "One font for every text on this canvas and in its SVG, PNG and PDF exports",
};

/** The canvas-wide wire crossings; a selected wire's Properties offer it too. */
const DOCUMENT_CROSSINGS_FIELD: CanvasPropertyField = {
  path: "crossings",
  label: "Wire crossings",
  kind: "choice",
  options: [
    {
      value: "plain",
      label: "Plain crossing",
      preview: { kind: "crossing", style: "plain" },
    },
    {
      value: "hop",
      label: "Hop over",
      preview: { kind: "crossing", style: "hop" },
    },
  ],
  description: "",
  help: "How wires that cross without connecting draw on this canvas and in its exports; a dot still marks every connection",
};

function fields(document: SchematicDocument): readonly CanvasPropertyField[] {
  const labelPreview = (
    overrides: Partial<Extract<CanvasPropertyOptionPreview, { kind: "label" }>>,
  ): CanvasPropertyOptionPreview => ({
    kind: "label",
    first: "V",
    suffix: "in",
    firstItalic: true,
    suffixItalic: false,
    subscript: true,
    ...overrides,
  });
  const scaleTargets: Record<
    (typeof STYLE_KNOBS)[number]["key"],
    Extract<CanvasPropertyOptionPreview, { kind: "scale" }>["target"]
  > = {
    fontScale: "font",
    wireStrokeScale: "wire",
    symbolStrokeScale: "symbol",
    annotationStrokeScale: "drawing",
    junctionRadiusScale: "junction",
  };
  const scaleOptions = STYLE_SCALE_OPTIONS.map((value) => ({
    value,
    label: value === 1 ? "Default · 1×" : `${value}×`,
  }));
  const netOptions = (
    kind: "nmos" | "pmos",
    device: "NMOS" | "PMOS",
    rail: "VSS" | "VDD",
  ) => {
    const choices = logicalNetChoices(document);
    const supply = conventionalSupplyNet(document, kind);
    const target = logicalNetChoiceForNet(choices, supply?.id)?.label ?? rail;
    return [
      {
        value: "",
        label: supply ? `Auto · ${target}` : `Auto · ${target} on export`,
        preview: { kind: "bulk", device, rail: target } as const,
      },
      ...choices.map((choice) => ({
        value: bulkDefaultCode(choice),
        label: choice.label,
        preview: { kind: "bulk", device, rail: choice.label } as const,
      })),
    ];
  };
  return [
    DOCUMENT_FONT_FIELD,
    DOCUMENT_CROSSINGS_FIELD,
    {
      path: "labels.first_letter_italic",
      label: "First letter",
      kind: "choice",
      options: [
        {
          value: true,
          label: "Italic first letter",
          preview: labelPreview({ firstItalic: true }),
        },
        {
          value: false,
          label: "Upright first letter",
          preview: labelPreview({ firstItalic: false }),
        },
      ],
      description: "",
    },
    {
      path: "labels.subscript_after_first",
      label: "Subscript after first letter",
      kind: "choice",
      options: [
        {
          value: true,
          label: "Subscript after the first letter",
          preview: labelPreview({ subscript: true }),
        },
        {
          value: false,
          label: "Keep the suffix on the baseline",
          preview: labelPreview({ subscript: false }),
        },
      ],
      description: "",
    },
    {
      path: "labels.subscript_case",
      label: "Subscript case",
      kind: "choice",
      options: [
        {
          value: "preserve",
          label: "Preserve typed case",
          preview: labelPreview({ suffix: "inP" }),
        },
        {
          value: "uppercase",
          label: "Make suffix uppercase",
          preview: labelPreview({ suffix: "INP" }),
        },
        {
          value: "lowercase",
          label: "Make suffix lowercase",
          preview: labelPreview({ suffix: "inp" }),
        },
      ],
      description: "",
    },
    {
      path: "labels.subscript_italic",
      label: "Subscript style",
      kind: "choice",
      options: [
        {
          value: false,
          label: "Upright subscript",
          preview: labelPreview({ suffixItalic: false }),
        },
        {
          value: true,
          label: "Italic subscript",
          preview: labelPreview({ suffixItalic: true }),
        },
      ],
      description: "",
    },
    {
      path: "labels.underscore_subscript",
      label: "Underscore subscript",
      kind: "choice",
      options: [
        {
          value: true,
          label: "Convert underscore suffix to subscript",
          preview: labelPreview({ suffix: "in", subscript: true }),
        },
        {
          value: false,
          label: "Keep the typed underscore",
          preview: labelPreview({ suffix: "_in", subscript: false }),
        },
      ],
      description: "",
    },
    ...STYLE_KNOBS.map((knob): CanvasPropertyField => ({
      path: `appearance.${knob.key}`,
      label: knob.label,
      kind: "choice",
      options: scaleOptions.map((option) => ({
        ...option,
        preview: {
          kind: "scale",
          target: scaleTargets[knob.key],
          factor: option.value,
        },
      })),
      description: "",
      help: `${knob.label} scale from 0.5× to 2×`,
    })),
    // The NMOS body default also settles the p-substrate the PDK ties an
    // NPN's S and a resistor's, varactor's or inductor's substrate to: a
    // drawn negative supply while it is VSS, else this Net (#1530).
    {
      path: "bulkDefaults.nmos",
      label: "NMOS body / substrate",
      kind: "choice",
      options: netOptions("nmos", "NMOS", "VSS"),
      description: "and substrate",
      help: "Choose an NMOS body net or Auto. The PDK substrate follows this setting or the drawn negative supply",
    },
    {
      path: "bulkDefaults.pmos",
      label: "PMOS",
      kind: "choice",
      options: netOptions("pmos", "PMOS", "VDD"),
      description: "",
      help: "Choose a PMOS body net or Auto",
    },
    {
      path: "canvas.showGrid",
      label: "Canvas grid",
      kind: "choice",
      options: [
        {
          value: true,
          label: "Grid on",
          preview: { kind: "grid", enabled: true, spacing: 5 },
        },
        {
          value: false,
          label: "Grid off",
          preview: { kind: "grid", enabled: false, spacing: 5 },
        },
      ],
      description: "",
    },
    {
      path: "canvas.annotationGrid",
      label: "Annotation grid",
      kind: "choice",
      options: ([1, 5, 10] as const).map((value) => ({
        value,
        label: `${value} unit${value === 1 ? "" : "s"}`,
        preview: { kind: "grid", enabled: true, spacing: value } as const,
      })),
      description: "",
    },
    {
      path: "canvas.drawAngle",
      label: "Draw angle",
      kind: "choice",
      options: [
        {
          value: "free",
          label: "Free angle",
          preview: { kind: "angle", mode: "free" },
        },
        {
          value: "45",
          label: "45° increments",
          preview: { kind: "angle", mode: "45" },
        },
        {
          value: "orthogonal",
          label: "Orthogonal only",
          preview: { kind: "angle", mode: "orthogonal" },
        },
      ],
      description: "",
    },
    {
      path: "canvas.scrollBehavior",
      label: "Scroll behavior",
      kind: "choice",
      options: [
        {
          value: "auto",
          label: "Auto · trackpad pans, wheel zooms",
          preview: { kind: "scroll", mode: "auto" },
        },
        {
          value: "zoom",
          label: "Always zoom",
          preview: { kind: "scroll", mode: "zoom" },
        },
        {
          value: "pan",
          label: "Always pan",
          preview: { kind: "scroll", mode: "pan" },
        },
      ],
      description: "",
    },
  ];
}

export function documentSettingsCodeSpans(
  source: string,
  document: SchematicDocument,
): PropertyCodeSpan[] {
  return propertyCodeSpans(source, undefined, fields(document));
}

/**
 * Replace only selected JSON values; preserve all unrelated authored bytes.
 * @internal Uncached oracle for prepared-reader differential contract tests.
 */
export function documentSettingsCodeChanges(
  source: string,
  document: SchematicDocument,
  values: Readonly<Record<string, unknown>>,
): readonly { from: number; to: number; insert: string }[] {
  try {
    JSON.parse(source);
  } catch {
    return [];
  }
  const spans = documentSettingsCodeSpans(source, document);
  return changesForSpans(source, values, spans, (candidate) =>
    parseDocumentSettingsCode(candidate, document),
  );
}

/** Prepare the shared reader once for the editor's committed Document. */
export function createDocumentSettingsCodeAdapter(document: SchematicDocument) {
  const parse = createDocumentSettingsCodeParser(document);
  const preparedFields = fields(document);
  function read(source: string) {
    let validJson = true;
    try {
      JSON.parse(source);
    } catch {
      validJson = false;
    }
    return {
      source,
      validJson,
      parsed: parse(source),
      spans: propertyCodeSpans(source, undefined, preparedFields),
    };
  }
  // Only the current source is held; candidate validation never evicts it.
  let current: ReturnType<typeof read> | undefined;
  function prepared(source: string) {
    if (!current || current.source !== source) current = read(source);
    return current;
  }
  return {
    parse: (source: string) => prepared(source).parsed,
    // CodeMirror's linter sorts this array to locate the most specific field.
    spans: (source: string) => [...prepared(source).spans],
    changes: (source: string, values: Readonly<Record<string, unknown>>) => {
      const state = prepared(source);
      return state.validJson
        ? changesForSpans(source, values, state.spans, parse)
        : [];
    },
  };
}

function changesForSpans(
  source: string,
  values: Readonly<Record<string, unknown>>,
  spans: readonly PropertyCodeSpan[],
  parse: (source: string) => { ok: boolean },
): readonly { from: number; to: number; insert: string }[] {
  const changes = Object.entries(values).map(([path, value]) => {
    const matches = spans.filter((item) => item.field.path === path);
    const span = matches.length === 1 ? matches[0] : undefined;
    return span
      ? { from: span.from, to: span.to, insert: JSON.stringify(value) }
      : null;
  });
  if (changes.some((change) => change === null)) return [];
  const sorted = changes
    .filter((change) => change !== null)
    .sort((left, right) => left.from - right.from);
  let candidate = source;
  for (const change of [...sorted].reverse())
    candidate =
      candidate.slice(0, change.from) +
      change.insert +
      candidate.slice(change.to);
  return parse(candidate).ok ? sorted : [];
}
