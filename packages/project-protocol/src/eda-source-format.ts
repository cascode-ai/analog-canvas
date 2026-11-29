import { z } from "zod";

/**
 * eda-source, the file another EDA tool reads a Canvas Cell from
 * (docs/specs/eda-source.md). Readers ignore fields they do not know; a
 * change that removes a field or changes its meaning raises the version.
 */
export const EDA_SOURCE_SCHEMA = "analog-canvas-eda-source-v1";
/** The `eda-source` version `interfaces.json` publishes for plugins. */
export const EDA_SOURCE_VERSION = 1;

const Point = z
  .looseObject({ x: z.number(), y: z.number() })
  .meta({ id: "Point" });
const Transform = z
  .looseObject({
    rotation: z.union([
      z.literal(0),
      z.literal(45),
      z.literal(90),
      z.literal(135),
      z.literal(180),
      z.literal(225),
      z.literal(270),
      z.literal(315),
    ]),
    mirror: z.enum(["none", "horizontal", "vertical", "both"]),
  })
  .meta({ id: "Transform" });
const Direction = z
  .enum(["input", "output", "inout"])
  .meta({ id: "Direction" });
const Parameters = z.record(z.string(), z.string());

const Instance = z.looseObject({
  id: z.string(),
  reference: z.string(),
  deviceClass: z.enum([
    "mos",
    "resistor",
    "capacitor",
    "inductor",
    "voltage-source",
    "current-source",
  ]),
  /** MOS channel polarity, from the drawn Symbol. */
  kind: z.enum(["nmos", "pmos"]).optional(),
  sourceTarget: z.string().nullable(),
  sourceInvocationKind: z.enum(["primitive", "subcircuit"]),
  sourcePosition: Point,
  sourceTransform: Transform,
  /** `pinName` is the class terminal (D/G/S/B, or P/N); `sourcePinName` the Canvas pin. */
  nodes: z
    .array(
      z.looseObject({
        sourcePinName: z.string(),
        pinName: z.string(),
        netName: z.string(),
      }),
    )
    .min(1),
  sourceParameters: Parameters,
  /** The unit of unsuffixed MOS lengths: SI metres, or micrometres for a reviewed PDK binding. */
  sourceLengthUnit: z.enum(["m", "um"]),
  sourceReviewedBinding: z.string().nullable(),
  /** Each class terminal's exact contact point. */
  sourcePinPositions: z.record(z.string(), Point),
});

const Port = z
  .looseObject({
    name: z.string(),
    netName: z.string(),
    sourceDirection: z.enum([
      "input",
      "output",
      "inout",
      "passive",
      "generated-supply",
    ]),
    direction: Direction,
  })
  .meta({ id: "Port" });

const Endpoint = z
  .union([
    z.looseObject({
      kind: z.literal("terminal"),
      instanceId: z.string(),
      pinName: z.string(),
      sourcePoint: Point,
    }),
    z.looseObject({
      kind: z.literal("junction"),
      junctionId: z.string(),
      sourcePoint: Point,
    }),
  ])
  .meta({ id: "Endpoint" });
const Bend = z.looseObject({
  kind: z.literal("bend"),
  bendId: z.string(),
  position: Point,
});

const SourceGeometry = z.looseObject({
  coordinateSystem: z.literal(
    "Analog Canvas source coordinates (x right, y down)",
  ),
  bounds: z.looseObject({
    minX: z.number(),
    minY: z.number(),
    maxX: z.number(),
    maxY: z.number(),
  }),
  portOccurrences: z.array(
    z.looseObject({
      occurrenceId: z.string(),
      name: z.string(),
      netName: z.string(),
      direction: Direction,
      sourceSymbolId: z.string(),
      sourcePosition: Point,
      sourceTransform: Transform,
      sourceAnnotationId: z.string().optional(),
      synthesized: z.literal(false),
    }),
  ),
  /** Supply markers on a net that is not a port of the Cell. */
  internalNetMarkers: z.array(
    z.looseObject({
      occurrenceId: z.string(),
      netName: z.string(),
      sourceSymbolId: z.string(),
      sourcePosition: Point,
    }),
  ),
  /** Markers on a net no device or port reaches. */
  omittedResidualMarkers: z.array(
    z.looseObject({
      occurrenceId: z.string(),
      netName: z.string().nullable(),
      sourceNetId: z.string().nullable(),
      reason: z.string(),
    }),
  ),
  /** Ports with no drawn marker or label. */
  logicalOnlyPorts: z.array(Port),
  routes: z.array(
    z.looseObject({
      id: z.string(),
      netName: z.string(),
      presentation: z.enum(["wire", "bulk-dashed", "power-rail"]),
      start: Endpoint,
      steps: z.array(z.union([Bend, Endpoint])).min(1),
    }),
  ),
  /** Endpoints that touch without a drawn wire. */
  contacts: z.array(
    z.looseObject({
      id: z.string(),
      netName: z.string(),
      endpoints: z.array(Endpoint).min(2),
    }),
  ),
  junctions: z.array(
    z.looseObject({
      id: z.string(),
      netName: z.string(),
      sourcePosition: Point,
      role: z.enum(["branch", "label-anchor", "route-anchor", "style-anchor"]),
    }),
  ),
  /** The lead from a wire to a port label drawn beside it. */
  annotationStubs: z.array(
    z.looseObject({
      annotationId: z.string(),
      netName: z.string(),
      anchorJunctionId: z.string().nullable(),
      start: Point,
      end: Point,
    }),
  ),
  /** Port labels drawn on a port marker, which already carries the port. */
  suppressedBoundPortAnnotations: z.array(
    z.looseObject({
      annotationId: z.string(),
      anchoredPortInstanceId: z.string(),
      sourceSymbolId: z.string(),
      name: z.string(),
      netName: z.string(),
    }),
  ),
  /** A MOS bulk on a supply port, drawn as a label at the bulk pin. */
  localBulkLabels: z.array(
    z.looseObject({
      reference: z.string(),
      pinName: z.literal("B"),
      name: z.string(),
      netName: z.string(),
      direction: Direction,
    }),
  ),
  /** A MOS bulk tied to its own source. */
  localBulkShorts: z.array(
    z.looseObject({
      reference: z.string(),
      bulkPinName: z.literal("B"),
      sourcePinName: z.literal("S"),
      netName: z.string(),
    }),
  ),
  /** Drawing with no electrical meaning that this format does not carry. */
  omittedDrawing: z.array(
    z.looseObject({
      objectId: z.string(),
      kind: z.enum([
        "net-label",
        "power-label",
        "route-marker",
        "drafting",
        "no-connect",
      ]),
      reason: z.string(),
    }),
  ),
  /** Connections the Cell makes without a drawn wire or contact. */
  logicalOnlyGroups: z.number().int().nonnegative(),
  sourceRouteCount: z.number().int().nonnegative(),
  retainedRouteCount: z.number().int().nonnegative(),
  targetDeviceCount: z.number().int().nonnegative(),
});

const Circuit = z.looseObject({
  cellName: z.string().min(1),
  sourceDocumentId: z.string(),
  instances: z.array(Instance),
  ports: z.array(Port),
  nets: z.array(z.string()).min(1),
  sourceGeometry: SourceGeometry,
  /** Nets drawn in the Cell that no device or port reaches. */
  omittedResidualNets: z.array(z.string()),
  /** The Cell's netlist warnings; a netlist error blocks the export. */
  extractionDiagnostics: z.array(
    z.looseObject({
      code: z.string(),
      severity: z.enum(["warning", "info"]),
      objectIds: z.array(z.string()),
      message: z.string(),
    }),
  ),
});

export const EdaSourceFileSchema = z
  .looseObject({
    schema: z.literal(EDA_SOURCE_SCHEMA),
    /** One Cell per file. */
    circuits: z.array(Circuit).length(1),
  })
  .meta({
    title: "Analog Canvas eda-source v1",
    description:
      "One Canvas Cell's devices, connectivity and drawing, resolved for another EDA tool. Readers ignore fields they do not know.",
  });

export type EdaSourceFile = z.infer<typeof EdaSourceFileSchema>;
export type EdaSourceCircuit = EdaSourceFile["circuits"][number];
export type EdaSourceInstance = EdaSourceCircuit["instances"][number];
export type EdaSourcePort = EdaSourceCircuit["ports"][number];
export type EdaSourceGeometry = EdaSourceCircuit["sourceGeometry"];
export type EdaSourceEndpoint = EdaSourceGeometry["routes"][number]["start"];
export type EdaSourceOmittedDrawing =
  EdaSourceGeometry["omittedDrawing"][number];

/** The JSON Schema plugins validate eda-source files with. */
export function edaSourceJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(EdaSourceFileSchema, {
    target: "draft-2020-12",
    io: "output",
  }) as Record<string, unknown>;
}
