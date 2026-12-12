import { inlineSchema } from "./inline-schema.js";
import {
  node,
  properties,
  tagDirectory,
  variants,
  type Schema,
} from "./tool-contracts.js";

/** Projection of generated Zod schemas for hosts lacking prefixItems. Canonical
 * resources and runtime validators remain unchanged. Zod emits fixed tuples
 * without items/minItems/maxItems; expose that runtime length explicitly. */
export function declarationSchema(input: Schema, tool?: string): Schema {
  const visit = (value: unknown): unknown => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return value;
    const schema = { ...(value as Schema) };
    // Circuit tools expose each action's fields in the listing. Field prose
    // is available on demand in describe_tool, including for nested targets.
    if (tool?.startsWith("circuit_")) delete schema.description;
    // A literal or a homogeneous enum already constrains its type. Circuit
    // declarations also carry numeric rotation and spacing choices.
    const type = schema.type;
    if (
      (type === "string" ||
        (type === "number" && tool?.startsWith("circuit_"))) &&
      (typeof schema.const === type ||
        (Array.isArray(schema.enum) &&
          schema.enum.every((item) => typeof item === type)))
    )
      delete schema.type;
    // Zod repeats JS safe-integer limits on every grid coordinate. Keep the
    // integer type and meaningful domain bounds; execution/exact contracts
    // still enforce these machine-representation limits.
    if (schema.type === "integer") {
      if (schema.minimum === Number.MIN_SAFE_INTEGER) delete schema.minimum;
      if (schema.maximum === Number.MAX_SAFE_INTEGER) delete schema.maximum;
    }
    // Non-empty identifiers/names remain typed strings; their exact lower
    // bound is runtime validation, not repeated discovery guidance.
    if (schema.type === "string" && schema.minLength === 1)
      delete schema.minLength;
    // Only the bounded recursive RichText payload is deferred. Keep every action,
    // wrapper, plain-string alternative, target and position directly callable.
    // The complete original remains in describe_tool and the contract resource.
    if (
      tool === "circuit_text" &&
      schema.type === "object" &&
      schema.properties &&
      Object.keys(schema.properties as object).length === 1 &&
      "runs" in (schema.properties as object)
    ) {
      return {
        type: "object",
        description: "RichText: describe_tool",
      };
    }
    if (
      Array.isArray(schema.prefixItems) &&
      schema.prefixItems.length > 0 &&
      (schema.items === false || schema.items === undefined)
    ) {
      const first = schema.prefixItems[0];
      if (
        schema.prefixItems.every(
          (item) => JSON.stringify(item) === JSON.stringify(first),
        )
      ) {
        schema.minItems ??= schema.prefixItems.length;
        schema.maxItems = Math.min(
          typeof schema.maxItems === "number" ? schema.maxItems : Infinity,
          schema.prefixItems.length,
        );
        schema.items = first;
        delete schema.prefixItems;
      }
    }
    for (const key of ["properties", "patternProperties", "dependentSchemas"])
      if (schema[key] && typeof schema[key] === "object")
        schema[key] = Object.fromEntries(
          Object.entries(schema[key] as object).map(([k, v]) => [k, visit(v)]),
        );
    for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"])
      if (Array.isArray(schema[key])) schema[key] = schema[key].map(visit);
    for (const key of [
      "items",
      "additionalProperties",
      "contains",
      "not",
      "if",
      "then",
      "else",
      "propertyNames",
    ])
      if (schema[key] !== undefined) schema[key] = visit(schema[key]);
    // Both required endpoints use the same full target contract. Pattern
    // validation applies it once to both declared fields, without references
    // or dropping any member/shape bound to meet the host's 5,000-byte budget.
    if (tool === "circuit_wire" && schema.properties) {
      const properties = schema.properties as Record<string, unknown>;
      const kind = properties.kind as Schema | undefined;
      if (
        kind?.const === "connect" &&
        properties.from &&
        JSON.stringify(properties.from) === JSON.stringify(properties.to)
      ) {
        schema.patternProperties = { "^(from|to)$": properties.from };
        const endpoint = {
          type: "object",
          properties: { kind: { type: "string" } },
        };
        schema.properties = { ...properties, from: endpoint, to: endpoint };
      }
    }
    return schema;
  };
  const result = visit(inlineSchema(input)) as Schema;
  // The MCP envelope already specifies JSON Schema. The standalone dialect
  // marker is useful in downloadable contracts, not repeated tool declarations.
  if (tool) delete result.$schema;
  if (tool === "circuit_transform") {
    const actions = node(properties(result).actions);
    const union = node(actions.items);
    // Hoist the shared object type and required discriminator. Hosts
    // ignoring oneOf can render the common fields, while JSON Schema
    // validators still check all ten correlated branches.
    union.type = "object";
    union.properties = {
      ...properties(tagDirectory(union, "")),
      target: {
        type: "object",
        properties: { kind: { type: "string" }, id: { type: "string" } },
      },
      position: { type: "object" },
      rotation: { type: "number" },
      axis: { type: "string" },
    };
    union.required = ["kind"];
    for (const branch of variants(union)) {
      delete branch.type;
      const required = (branch.required as string[]).filter(
        (field) => field !== "kind",
      );
      if (required.length) branch.required = required;
      else delete branch.required;
    }
  }
  return result;
}
