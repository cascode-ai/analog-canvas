import { z } from "zod";

/**
 * eda-source, the file another EDA tool reads a Canvas Cell from
 * (docs/specs/eda-source.md). Each field's `describe` text is its meaning in
 * the published JSON Schema. Readers ignore fields they do not know; a change
 * that removes a field or changes its meaning raises the version.
 */
export const EDA_SOURCE_SCHEMA = "analog-canvas-eda-source-v2";
/** The `eda-source` version `interfaces.json` publishes for plugins. */
export const EDA_SOURCE_VERSION = 2;
/** The device classes written with their class terminals. */
export const EDA_SOURCE_DEVICE_CLASSES = [
  "mos",
  "resistor",
  "capacitor",
  "inductor",
  "voltage-source",
  "current-source",
] as const;

const Point = z.looseObject({ x: z.number(), y: z.number() }).meta({
  id: "Point",
  description: "Canvas source coordinates, x right and y down.",
});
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
  .meta({
    id: "Transform",
    description:
      "The rotation in degrees and the mirror, as the Canvas Instance stores them.",
  });
const Direction = z
  .enum(["input", "output", "inout"])
  .meta({ id: "Direction" });
const Parameters = z.record(z.string(), z.string());
const count = (description: string) =>
  z.number().int().nonnegative().describe(description);

const terminals = z
  .array(z.string())
  .min(1)
  .describe("The subcircuit's terminals in its declaration order.");
const Subcircuit = z
  .discriminatedUnion("kind", [
    z.looseObject({
      kind: z.literal("external"),
      name: z.string().describe("The external subcircuit's name."),
      definitionId: z
        .string()
        .describe("The Project's external subcircuit definition."),
      terminals,
    }),
    z.looseObject({
      kind: z.literal("cell"),
      name: z
        .string()
        .describe("The called Cell's netlist name, its own file's cellName."),
      documentId: z
        .string()
        .describe(
          "The called Cell's id, its own file's sourceDocumentId; that file lists the same ports in the same order.",
        ),
      terminals,
    }),
  ])
  .meta({
    id: "Subcircuit",
    description:
      "What a subcircuit instance calls: an external subcircuit, or another Cell exported as its own file.",
  });

const Instance = z.looseObject({
  id: z.string().describe("The Canvas Instance id."),
  reference: z.string().describe("The Canvas designator, unique in the Cell."),
  deviceClass: z
    .enum([...EDA_SOURCE_DEVICE_CLASSES, "subcircuit"])
    .describe(
      "The device class, or subcircuit for a call of an external subcircuit or a Cell.",
    ),
  kind: z
    .enum(["nmos", "pmos"])
    .optional()
    .describe("MOS channel polarity, from the drawn Symbol."),
  sourceTarget: z
    .string()
    .nullable()
    .describe("The model or subcircuit the netlist calls; null for none."),
  sourceInvocationKind: z
    .enum(["primitive", "subcircuit"])
    .describe(
      "Whether the netlist writes a primitive card or a subcircuit call.",
    ),
  sourceSubcircuit: Subcircuit.optional().describe(
    "Present exactly on a subcircuit instance.",
  ),
  sourcePosition: Point.describe("The Instance's placement origin."),
  sourceTransform: Transform,
  nodes: z
    .array(
      z.looseObject({
        sourcePinName: z.string().describe("The Canvas pin."),
        pinName: z
          .string()
          .describe(
            "The class terminal: D, G, S and B, or P and N; a subcircuit's terminal.",
          ),
        netName: z.string(),
      }),
    )
    .min(1)
    .describe("A subcircuit instance lists its terminals in their order."),
  sourceParameters: Parameters.describe(
    "Parameter values as the netlist writes them, unevaluated.",
  ),
  sourceLengthUnit: z
    .enum(["m", "um"])
    .describe(
      "The unit of unsuffixed MOS lengths: SI metres, or micrometres for a reviewed PDK binding.",
    ),
  sourceReviewedBinding: z
    .string()
    .nullable()
    .describe("The reviewed PDK binding id, such as sky130-nfet-01v8."),
  sourcePinPositions: z
    .record(z.string(), Point)
    .describe("Each node's exact contact point, by pinName."),
});

const Port = z
  .looseObject({
    name: z.string(),
    netName: z.string(),
    sourceDirection: z
      .enum(["input", "output", "inout", "passive", "generated-supply"])
      .describe(
        "The Cell Pin's direction; generated-supply for a pin the netlist adds, such as ground.",
      ),
    direction: Direction.describe("passive and generated-supply become inout."),
  })
  .meta({ id: "Port", description: "A port of the Cell's subcircuit." });

const Endpoint = z
  .union([
    z.looseObject({
      kind: z.literal("terminal"),
      instanceId: z.string(),
      pinName: z.string().describe("The Canvas pin."),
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
  bounds: z
    .looseObject({
      minX: z.number(),
      minY: z.number(),
      maxX: z.number(),
      maxY: z.number(),
    })
    .describe(
      "The box of every placed Instance, junction, port occurrence and wire bend.",
    ),
  portOccurrences: z.array(
    z
      .looseObject({
        occurrenceId: z.string().describe("The marker Instance or label id."),
        name: z.string().describe("The port it draws."),
        netName: z.string(),
        direction: Direction,
        sourceSymbolId: z
          .string()
          .describe("The marker Symbol, or net-label / power-label."),
        sourcePosition: Point.describe("The marker's contact point."),
        sourceTransform: Transform,
        sourceAnnotationId: z.string().optional(),
        synthesized: z
          .literal(false)
          .describe("Always false: every occurrence is drawn."),
      })
      .describe("A drawn port marker or port label."),
  ),
  internalNetMarkers: z
    .array(
      z.looseObject({
        occurrenceId: z.string(),
        netName: z.string(),
        sourceSymbolId: z.string(),
        sourcePosition: Point,
      }),
    )
    .describe("Supply markers on a net that is not a port of the Cell."),
  omittedResidualMarkers: z
    .array(
      z.looseObject({
        occurrenceId: z.string(),
        netName: z.string().nullable(),
        sourceNetId: z.string().nullable(),
        reason: z.string().describe("Why the marker is left out."),
      }),
    )
    .describe("Markers on a net no device or port reaches."),
  logicalOnlyPorts: z
    .array(Port)
    .describe("Ports with no drawn marker or label."),
  routes: z.array(
    z.looseObject({
      id: z.string(),
      netName: z.string(),
      presentation: z
        .enum(["wire", "bulk-dashed", "power-rail"])
        .describe("How Canvas draws the wire."),
      start: Endpoint,
      steps: z
        .array(z.union([Bend, Endpoint]))
        .min(1)
        .describe("Straight segments from start through each step."),
    }),
  ),
  contacts: z
    .array(
      z.looseObject({
        id: z.string(),
        netName: z.string(),
        endpoints: z.array(Endpoint).min(2),
      }),
    )
    .describe("Endpoints that touch without a drawn wire."),
  junctions: z.array(
    z.looseObject({
      id: z.string(),
      netName: z.string(),
      sourcePosition: Point,
      role: z
        .enum(["branch", "label-anchor", "route-anchor", "style-anchor"])
        .describe(
          "branch joins wires; the others anchor a label, a wire or a style.",
        ),
    }),
  ),
  annotationStubs: z
    .array(
      z.looseObject({
        annotationId: z.string(),
        netName: z.string(),
        anchorJunctionId: z.string().nullable(),
        start: Point,
        end: Point,
      }),
    )
    .describe("The lead from a wire to a port label drawn beside it."),
  suppressedBoundPortAnnotations: z
    .array(
      z.looseObject({
        annotationId: z.string(),
        anchoredPortInstanceId: z.string(),
        sourceSymbolId: z.string(),
        name: z.string(),
        netName: z.string(),
      }),
    )
    .describe(
      "Port labels drawn on a port marker, which already carries the port.",
    ),
  localBulkLabels: z
    .array(
      z.looseObject({
        reference: z.string(),
        pinName: z.literal("B"),
        name: z.string().describe("The port the bulk sits on."),
        netName: z.string(),
        direction: Direction,
      }),
    )
    .describe("A MOS bulk with no wire, drawn as a label of its port."),
  localBulkShorts: z
    .array(
      z.looseObject({
        reference: z.string(),
        bulkPinName: z.literal("B"),
        sourcePinName: z.literal("S"),
        netName: z.string(),
      }),
    )
    .describe("A MOS bulk with no wire, drawn as a short to its own source."),
  omittedDrawing: z
    .array(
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
    )
    .describe(
      "Drawing with no electrical meaning that this format does not carry.",
    ),
  logicalOnlyGroups: count(
    "Connections the Cell makes without a drawn wire or contact.",
  ),
  sourceRouteCount: count("Wires drawn in the Cell."),
  retainedRouteCount: count("Wires in routes: those on a kept net."),
  targetDeviceCount: count("Devices in instances."),
});

const Circuit = z.looseObject({
  cellName: z.string().min(1).describe("The netlist's name for the Cell."),
  sourceDocumentId: z.string().describe("The Canvas Cell id."),
  instances: z.array(Instance),
  ports: z.array(Port),
  nets: z
    .array(z.string())
    .min(1)
    .describe("Every net a device or port reaches, by netlist name."),
  sourceGeometry: SourceGeometry,
  omittedResidualNets: z
    .array(z.string())
    .describe("Nets drawn in the Cell that no device or port reaches."),
  extractionDiagnostics: z
    .array(
      z.looseObject({
        code: z.string(),
        severity: z.enum(["warning", "info"]),
        objectIds: z.array(z.string()),
        message: z.string(),
      }),
    )
    .describe(
      "The Cell's netlist warnings; a netlist error blocks the export.",
    ),
});

export const EdaSourceFileSchema = z
  .looseObject({
    schema: z.literal(EDA_SOURCE_SCHEMA),
    circuits: z.array(Circuit).length(1).describe("One Cell per file."),
  })
  .meta({
    title: "Analog Canvas eda-source v2",
    description:
      "One Canvas Cell's devices, connectivity and drawing, resolved for another EDA tool. Readers ignore fields they do not know.",
  });

export type EdaSourceFile = z.infer<typeof EdaSourceFileSchema>;
export type EdaSourceCircuit = EdaSourceFile["circuits"][number];
export type EdaSourceInstance = EdaSourceCircuit["instances"][number];
export type EdaSourcePort = EdaSourceCircuit["ports"][number];
export type EdaSourceSubcircuit = NonNullable<
  EdaSourceInstance["sourceSubcircuit"]
>;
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
