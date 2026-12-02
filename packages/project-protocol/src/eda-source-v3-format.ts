import { z } from "zod";
import { EDA_SOURCE_DEVICE_CLASSES } from "./eda-source-format.js";

export const EDA_SOURCE_V3_VERSION = 3;
export const EDA_SOURCE_V3_SCHEMA = "analog-canvas-eda-source-v3";

const id = z.string().min(1);
const point = z.strictObject({ x: z.number(), y: z.number() });
const transform = z.strictObject({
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
});
const scope = z.enum(["local", "global"]);
const direction = z.enum(["input", "output", "inout"]);
const endpoint = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("terminal"),
    instanceId: id,
    pinName: id,
    memberId: id.optional(),
    sourcePoint: point.nullable(),
  }),
  z.strictObject({
    kind: z.literal("port"),
    occurrenceId: id.describe(
      "References a port occurrence or internal Net marker in sourceGeometry.",
    ),
    memberId: id.optional(),
    sourcePoint: point,
  }),
  z.strictObject({
    kind: z.literal("junction"),
    junctionId: id,
    memberId: id.optional(),
    sourcePoint: point,
  }),
]);
const bend = z.strictObject({
  kind: z.literal("bend"),
  bendId: id,
  position: point,
});
const lane = z.strictObject({
  id,
  netId: id,
  startMemberId: id,
  endMemberId: id,
});
const junction = {
  id,
  sourcePoint: point,
  role: z.enum(["branch", "label-anchor", "route-anchor", "style-anchor"]),
};
const route = {
  id,
  presentation: z.enum(["wire", "bulk-dashed", "power-rail"]),
  start: endpoint,
  steps: z.array(z.union([bend, endpoint])).min(1),
};
const namedGroup = z.strictObject({
  netId: id,
  endpoints: z.array(endpoint).min(2),
});
const marker = {
  occurrenceId: id,
  sourceSymbolId: id,
  sourcePoint: point,
  sourceTransform: transform,
};
const port = z.strictObject({
  id,
  name: id,
  direction,
  sourceDirection: z.enum([
    "input",
    "output",
    "inout",
    "passive",
    "generated-supply",
  ]),
  members: z.array(z.strictObject({ id, name: id, netId: id })).min(1),
});
const node = z.strictObject({
  pinName: id,
  sourcePinName: id,
  netId: id,
  sourcePoint: point.nullable(),
  terminal: z.strictObject({ id, name: id, memberId: id }).optional(),
});
const instance = z.strictObject({
  id,
  reference: id,
  deviceClass: z.enum([...EDA_SOURCE_DEVICE_CLASSES, "subcircuit"]),
  kind: z.enum(["nmos", "pmos"]).optional(),
  sourceTarget: z.string().nullable(),
  sourceInvocationKind: z.enum(["primitive", "subcircuit"]),
  sourceSubcircuit: z
    .discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("external"),
        name: id,
        definitionId: id,
      }),
      z.strictObject({ kind: z.literal("cell"), name: id, documentId: id }),
    ])
    .optional(),
  sourcePosition: point.nullable(),
  sourceTransform: transform.nullable(),
  nodes: z.array(node).min(1),
  sourceParameters: z.record(z.string(), z.string()),
  sourceLengthUnit: z.enum(["m", "um"]),
  sourceReviewedBinding: z.string().nullable(),
});
const geometry = z.strictObject({
  coordinateSystem: z.literal(
    "Analog Canvas source coordinates (x right, y down)",
  ),
  bounds: z.strictObject({
    minX: z.number(),
    minY: z.number(),
    maxX: z.number(),
    maxY: z.number(),
  }),
  portOccurrences: z.array(z.strictObject({ ...marker, portId: id })),
  internalNetMarkers: z.array(z.strictObject({ ...marker, netId: id })),
  junctions: z.array(
    z.union([
      z.strictObject({ ...junction, netId: id, members: z.never().optional() }),
      z.strictObject({
        ...junction,
        netId: z.never().optional(),
        members: z.array(z.strictObject({ id, netId: id })).min(2),
      }),
    ]),
  ),
  routes: z.array(
    z.union([
      z.strictObject({ ...route, netId: id, members: z.never().optional() }),
      z.strictObject({
        ...route,
        netId: z.never().optional(),
        members: z.array(lane).min(2),
      }),
    ]),
  ),
  contacts: z.array(namedGroup.extend({ id })),
  unrouted: z.array(namedGroup),
  omittedDrawing: z.array(
    z.strictObject({
      objectId: id,
      kind: id,
      reason: id,
    }),
  ),
});
const circuit = z.strictObject({
  cellName: id,
  sourceDocumentId: id,
  nets: z.array(
    z.strictObject({
      id,
      name: id,
      netlistName: id,
      scope,
      aliases: z.array(z.strictObject({ name: id, scope })),
    }),
  ),
  ports: z.array(port),
  instances: z.array(instance),
  instanceGroups: z.array(
    z.strictObject({
      id,
      leaderId: id,
      memberIds: z.array(id).min(2),
      collapsed: z.boolean(),
      referencePrefix: id.optional(),
    }),
  ),
  sourceGeometry: geometry,
  extractionDiagnostics: z.array(
    z.strictObject({
      code: id,
      severity: z.enum(["warning", "info"]),
      objectIds: z.array(id),
      message: id,
    }),
  ),
});

export const EdaSourceV3FileSchema = z
  .strictObject({
    schema: z.literal(EDA_SOURCE_V3_SCHEMA),
    circuits: z.array(circuit).length(1),
  })
  .meta({
    title: "Analog Canvas EDA Source v3",
    description:
      "One Cell with stable terminal, signal-member and logical Net identities.",
  });

export type EdaSourceV3File = z.infer<typeof EdaSourceV3FileSchema>;
export type EdaSourceV3Circuit = z.infer<typeof circuit>;
export type EdaSourceV3Endpoint = z.infer<typeof endpoint>;
export type EdaSourceV3Geometry = z.infer<typeof geometry>;
export type EdaSourceV3Port = z.infer<typeof port>;
export type EdaSourceV3Instance = z.infer<typeof instance>;

export function edaSourceV3JsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(EdaSourceV3FileSchema, {
    target: "draft-2020-12",
    io: "output",
    reused: "ref",
    // Validate the writer strictly and let readers accept additive fields.
    override: ({ jsonSchema }) => {
      if (jsonSchema.additionalProperties === false)
        delete jsonSchema.additionalProperties;
    },
  }) as Record<string, unknown>;
}
