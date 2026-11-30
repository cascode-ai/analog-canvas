import {
  formatLabelFirstLetter,
  formatLabelIdentifier,
  formatLabelSubscripts,
  labelTypography,
  rewriteRichTextIdentifier,
  richTextIdentifier,
  semanticTextDocument,
  transformPoint,
} from "@icm/model";
import type {
  DerivedPoint,
  DerivedRect,
  RichTextDocument,
  RichTextRun,
  SchematicDocument,
} from "@icm/model";
import { resolveSignalFlowPinAt } from "@icm/symbols";
import type { SymbolDefinition, SymbolPin } from "@icm/symbols";

import {
  measureRichTextDocument,
  richTextMetrics,
} from "./rich-text-layout.js";
import type { SchematicStyleProfile } from "./style-profile.js";
import {
  labelInkDescentEm,
  uprightTextInkBounds,
  uprightTextInkSpan,
} from "./text-ink.js";

/**
 * Where one visible pin name of a placed instance draws, shared by the SVG
 * render, the editor canvas and visual diagnostics.
 */
export interface PinNamePresentation {
  readonly pin: SymbolPin;
  /** The formatted name the renderer writes. */
  readonly content: RichTextDocument;
  /** Baseline anchor of the first line, before `rotation`. */
  readonly position: DerivedPoint;
  readonly alignment: "start" | "middle" | "end";
  /** -90: rotated about `position`, reading bottom to top. */
  readonly rotation: 0 | -90;
  readonly fontSize: number;
  /** Drawn extent in document coordinates, after `rotation`. */
  readonly inkBounds: DerivedRect;
}

const HIERARCHY_VERTICAL_PIN_NAME_INSET = 10;
/**
 * How far a name keeps off its pin: past the lead along it, and from the pin
 * line to the baseline across it.
 */
const PIN_NAME_OFFSET = 4;

function transformedDirection(
  direction: SymbolPin["direction"],
  placement: NonNullable<SchematicDocument["instances"][number]["placement"]>,
): { x: number; y: number } {
  const vectors = {
    north: { x: 0, y: -1 },
    east: { x: 1, y: 0 },
    south: { x: 0, y: 1 },
    west: { x: -1, y: 0 },
  } as const;
  return transformPoint(vectors[direction], { x: 0, y: 0 }, placement);
}

/** The visible pin names of a placed instance, in definition pin order. */
export function resolvePinNamePresentations(
  definition: SymbolDefinition,
  hiddenPinNames: readonly string[],
  instance: SchematicDocument["instances"][number],
  profile: SchematicStyleProfile,
  presentation?: SchematicDocument["presentation"],
): PinNamePresentation[] {
  const placement = instance.placement;
  if (!placement) return [];
  const hidden = new Set(hiddenPinNames);
  return definition.pins
    .filter(
      (pin) =>
        pin.presentation.showName === true &&
        pin.presentation.visibility === "visible" &&
        !hidden.has(pin.name),
    )
    .map((pin) => {
      const anchor = transformPoint(
        resolveSignalFlowPinAt(definition, pin, instance.signalFlowParameters),
        placement.position,
        placement,
      );
      const outward = transformedDirection(pin.direction, placement);
      const distance = (pin.presentation.leadLength ?? 0) + PIN_NAME_OFFSET;
      // The size render-svg writes for "pin-name" text, unrounded.
      const fontSize =
        profile.typography.netFontSize * (pin.presentation.textSizeScale ?? 1);
      const content = pinNameContent(definition, pin, presentation);
      const alongPin =
        pin.presentation.nameOrientation === "along-pin" && outward.y !== 0;
      const placed = alongPin
        ? {
            // Rotated -90°, the text runs up the page: its edge-side end
            // stands where a horizontal name's would, `distance` inside the
            // pin, and its baseline sits right of the pin line as far as a
            // horizontal name's sits below it.
            position: {
              x: anchor.x + PIN_NAME_OFFSET,
              y: anchor.y - outward.y * distance,
            },
            alignment: outward.y < 0 ? ("end" as const) : ("start" as const),
            rotation: -90 as const,
          }
        : {
            position: horizontalPosition(
              definition,
              pin,
              anchor,
              outward,
              distance,
              fontSize,
            ),
            alignment:
              outward.x < 0
                ? ("start" as const)
                : outward.x > 0
                  ? ("end" as const)
                  : ("middle" as const),
            rotation: 0 as const,
          };
      return {
        pin,
        content,
        ...placed,
        fontSize,
        inkBounds: pinNameInkBounds(content, profile, fontSize, placed),
      };
    });
}

function horizontalPosition(
  definition: SymbolDefinition,
  pin: SymbolPin,
  anchor: DerivedPoint,
  outward: { x: number; y: number },
  distance: number,
  fontSize: number,
): DerivedPoint {
  // A north/south label's baseline otherwise lands on, or nearly on, the
  // Cell body border. Hierarchy labels are always automatic, so keep this
  // as derived renderer geometry rather than a second persisted setting.
  const hierarchyVerticalInset =
    definition.hierarchicalBlock && outward.y !== 0
      ? HIERARCHY_VERTICAL_PIN_NAME_INSET
      : 0;
  // SVG text y is a baseline, not an ink edge. Keep the established
  // baseline correction, then move non-hierarchical north/south labels
  // inward by a font-relative cap-height margin. This keeps both rows of
  // a quarter-turned DFF clear of the body without pretending symmetric
  // baselines have symmetric glyph bounds.
  const verticalInkInset =
    !definition.hierarchicalBlock && outward.y !== 0 ? fontSize * 0.3 : 0;
  // An overbar extends above the glyph box reported for the label. When a
  // complemented output is on a north-facing edge, that decoration faces
  // the body border, so reserve its own cap-height clearance instead of
  // treating Q and Q-bar as having identical ink bounds.
  const outwardOverbarInset =
    pin.role === "output-complement" && outward.y < 0 ? fontSize * 0.16 : 0;
  return {
    x: anchor.x - outward.x * distance,
    y:
      anchor.y -
      outward.y * (distance + verticalInkInset + outwardOverbarInset) +
      PIN_NAME_OFFSET -
      outward.y * hierarchyVerticalInset,
  };
}

function pinNameContent(
  definition: SymbolDefinition,
  pin: SymbolPin,
  presentation: SchematicDocument["presentation"] | undefined,
): RichTextDocument {
  const displayName = pin.presentation.displayName ?? pin.name;
  const mathSymbolRuns: RichTextRun[] = [
    {
      kind: "span",
      style: "italic",
      children: [
        {
          kind: "span",
          style: "bold",
          children: [{ kind: "text", value: displayName }],
        },
      ],
    },
  ];
  const content: RichTextDocument = definition.hierarchicalBlock
    ? (pin.presentation.nameContent ??
      semanticTextDocument(displayName, "formal-port"))
    : pin.presentation.textStyle === "math-symbol"
      ? {
          runs:
            pin.role === "output-complement"
              ? [{ kind: "span", style: "overbar", children: mathSymbolRuns }]
              : mathSymbolRuns,
        }
      : { runs: [{ kind: "text" as const, value: displayName }] };
  const typography = presentation && labelTypography(presentation);
  // Pin names are fixed identifiers, not instance designators: the
  // drawing's after-first-letter rule must not turn CK into C sub K or
  // RST into R sub ST. Keep explicit underscores and complement bars.
  const pinIdentifier = richTextIdentifier(content);
  const scripted =
    typography &&
    ((displayName.includes("_") &&
      (!pin.presentation.nameContent ||
        presentation.labelUnderscoreSubscript === true)) ||
      presentation.labelUnderscoreSubscript === false)
      ? rewriteRichTextIdentifier(
          content,
          formatLabelIdentifier(pinIdentifier, {
            ...typography,
            subscriptAfterFirst: false,
          }),
          {
            underscoreSubscript: typography.underscoreSubscript,
          },
        )
      : content;
  return pin.presentation.nameContent
    ? content
    : typography
      ? formatLabelFirstLetter(
          formatLabelSubscripts(scripted, {
            case: presentation.labelSubscriptCase,
            italic: presentation.labelSubscriptItalic,
          }),
          presentation.labelFirstLetterItalic ?? true,
        )
      : content;
}

/** Ink measured upright on the baseline, then turned with the text. */
function pinNameInkBounds(
  content: RichTextDocument,
  profile: SchematicStyleProfile,
  fontSize: number,
  placed: Pick<PinNamePresentation, "position" | "alignment" | "rotation">,
): DerivedRect {
  const { position, alignment } = placed;
  const metrics = { ...richTextMetrics(profile, "label"), fontSize };
  const layout = measureRichTextDocument(content, metrics);
  const width = Math.max(fontSize * 0.6, layout.width);
  const span = uprightTextInkSpan(content, metrics, alignment, position.x);
  const upright = uprightTextInkBounds({
    left:
      span?.left ??
      (alignment === "start"
        ? position.x
        : alignment === "end"
          ? position.x - width
          : position.x - width / 2),
    width: span?.width ?? width,
    baseline: position.y,
    fontSize,
    fractionAscent: 0,
    descentEm: labelInkDescentEm(content, profile.typography),
    layoutHeight: layout.height,
  });
  if (placed.rotation === 0) return upright;
  // rotate(-90) about the anchor maps (dx, dy) to (dy, -dx).
  return {
    x: position.x + (upright.y - position.y),
    y: position.y - (upright.x + upright.width - position.x),
    width: upright.height,
    height: upright.width,
  };
}
