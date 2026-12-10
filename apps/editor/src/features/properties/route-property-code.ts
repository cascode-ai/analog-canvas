import {
  derivePowerRailComponent,
  resolveAnnotationName,
  resolveDocumentLogicalNets,
} from "@icm/derived";
import { z } from "zod";

import {
  type Annotation,
  type Point,
  type SchematicDocument,
} from "@icm/model";

import { colorToRgb, parseCanvasColor } from "./component-property-fields";

type Route = SchematicDocument["routes"][number];

const color = z.unknown().transform((value, context) => {
  try {
    return parseCanvasColor(value, "appearance.color");
  } catch (error) {
    context.addIssue({ code: "custom", message: String(error) });
    return z.NEVER;
  }
});

const point = z.strictObject({ x: z.number().int(), y: z.number().int() });

const schema = z.strictObject({
  net: z.strictObject({
    name: z.string().max(128),
    scope: z.enum(["local", "global"]),
  }),
  /** A power rail's label, shown or hidden. */
  display: z.strictObject({ visualAnnotation: z.boolean() }).optional(),
  /** A power rail's two ends; it keeps its line, its taps and its label. */
  span: z.strictObject({ start: point, end: point }).optional(),
  appearance: z.strictObject({
    color,
    lineStyle: z.enum(["solid", "dashed", "dotted"]),
    directionArrow: z.enum(["none", "middle", "end"]),
  }),
});

export type RoutePropertyCodeValue = z.infer<typeof schema>;
export type RoutePropertyCodeResult =
  { ok: true; value: RoutePropertyCodeValue } | { ok: false; message: string };

function netLabelScope(
  document: SchematicDocument,
  annotation: Annotation | null,
): "local" | "global" {
  if (!annotation) return "local";
  const claim = document.connectivityEvidence.find(
    (evidence) =>
      evidence.kind === "name-claim" &&
      evidence.owner.kind === "net-label" &&
      evidence.owner.annotationId === annotation.id,
  );
  return claim?.kind === "name-claim" ? claim.scope : "local";
}

/**
 * The label that names a power rail. A rail carries no Net label: its name is
 * its power label, attached to one of the rail's own Junctions.
 */
export function railPowerLabel(
  document: SchematicDocument,
  route: Route,
): Annotation | null {
  if (route.presentation !== "power-rail") return null;
  const rail = derivePowerRailComponent(document, route.id);
  if (!rail) return null;
  const junctions = new Set(rail.junctionIds);
  return (
    document.annotations.find(
      (annotation) =>
        annotation.kind === "power-label" &&
        annotation.anchor.kind === "object" &&
        junctions.has(annotation.anchor.objectId),
    ) ?? null
  );
}

function powerLabelScope(
  document: SchematicDocument,
  label: Annotation,
): "local" | "global" {
  const claim = document.connectivityEvidence.find(
    (evidence) =>
      evidence.kind === "name-claim" &&
      evidence.owner.kind === "power-marker" &&
      evidence.owner.objectId === label.id,
  );
  if (claim?.kind === "name-claim") return claim.scope;
  return label.binding?.kind === "cell-terminal-name" ? "local" : "global";
}

/** A straight power rail's ends, leading one first, as Properties shows them. */
function railSpan(
  document: SchematicDocument,
  route: Route,
): { span?: { start: Point; end: Point } } {
  if (route.presentation !== "power-rail") return {};
  const rail = derivePowerRailComponent(document, route.id);
  if (rail?.endpointJunctionIds.length !== 2) return {};
  const ends = rail.endpointJunctionIds.flatMap((id) => {
    const junction = document.junctions.find((item) => item.id === id);
    return junction ? [junction.position] : [];
  });
  if (ends.length !== 2) return {};
  const [start, end] = [...ends].sort((left, right) =>
    left.x === right.x ? left.y - right.y : left.x - right.x,
  );
  return {
    span: {
      start: { x: start!.x, y: start!.y },
      end: { x: end!.x, y: end!.y },
    },
  };
}

export function routePropertyCodeValue(
  document: SchematicDocument,
  route: Route,
  netLabel: Annotation | null,
): RoutePropertyCodeValue {
  const railLabel = railPowerLabel(document, route);
  const label = railLabel ?? netLabel;
  const railNet =
    route.presentation === "power-rail"
      ? resolveDocumentLogicalNets(document).byBaseNetId.get(route.netId)
      : undefined;
  return {
    net: {
      name: label
        ? resolveAnnotationName(document, label).trim()
        : (railNet?.name ?? ""),
      scope: railLabel
        ? powerLabelScope(document, railLabel)
        : (railNet?.scope ?? netLabelScope(document, netLabel)),
    },
    ...(railLabel
      ? { display: { visualAnnotation: railLabel.visible !== false } }
      : {}),
    ...railSpan(document, route),
    appearance: {
      color: route.styleOverride?.color
        ? parseCanvasColor(colorToRgb(route.styleOverride.color), "color")
        : "auto",
      lineStyle: route.styleOverride?.lineStyle ?? "solid",
      directionArrow: route.styleOverride?.arrow ?? "none",
    },
  };
}

export function serializeRoutePropertyCode(
  value: RoutePropertyCodeValue,
): string {
  return JSON.stringify(
    {
      ...value,
      appearance: {
        ...value.appearance,
        color:
          value.appearance.color === "auto"
            ? "auto"
            : colorToRgb(value.appearance.color),
      },
    },
    null,
    2,
  );
}

export function parseRoutePropertyCode(
  source: string,
): RoutePropertyCodeResult {
  try {
    return { ok: true, value: schema.parse(JSON.parse(source)) };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Invalid Route JSON",
    };
  }
}
