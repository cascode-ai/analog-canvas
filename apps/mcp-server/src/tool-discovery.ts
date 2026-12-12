import { unavailableReason, type ToolMode } from "./tool-mode.js";
import { operationDefinitions } from "./operations.js";
import {
  node,
  contractOperations,
  selectToolSchema,
  properties,
  tagDirectory,
  variants,
  type ContractTool,
  type Schema,
} from "./tool-contracts.js";
import { FOCUSED_TOOLS } from "./focused-tools.js";
import { declarationSchema } from "./declaration-schema.js";
import { inlineSchema } from "./inline-schema.js";
import { compactSchema } from "./compact-schema.js";

const exact = (tool: string, selector: string) =>
  `Exact fields: describe_tool {tool:"${tool}",${selector}}.`;

/**
 * Fields the listing names but leaves to describe_tool, which reads the same
 * registry: each would cost every listing tens of kB (#2697). The focused
 * tools list the common ones exactly; runtime validation is unchanged.
 * Each edits a fresh inlined copy of the tool's contract.
 */
const DEFERRED: Readonly<Record<string, (schema: Schema) => void>> = {
  apply_actions: (schema) => {
    const actions = node(properties(schema).actions);
    actions.items = tagDirectory(
      node(actions.items),
      `One action. The circuit_* tool taking its kind lists it. ${exact("apply_actions", "operations:[kind]")}`,
    );
  },
  advanced_transact: (schema) => {
    properties(schema).command = tagDirectory(
      node(properties(schema).command),
      `One authoring command. ${exact("advanced_transact", "operations:[kind]")}`,
    );
  },
  simulation: (schema) => {
    properties(schema).request = tagDirectory(
      node(properties(schema).request),
      `The simulation_* tool taking the operation lists it. ${exact("simulation", "operations:[operation]")}`,
    );
  },
  simulation_files: (schema) => {
    properties(schema).request = tagDirectory(
      node(properties(schema).request),
      `Select a file action. ${exact("simulation_files", "operations:[action]")}`,
    );
  },
  user_components: (schema) => {
    const request = node(properties(schema).request);
    const listing = tagDirectory(
      request,
      exact("user_components", "operations:[action]"),
    );
    for (const branch of variants(request)) {
      for (const field of ["query", "cursor", "componentId"]) {
        const value = properties(branch)[field];
        if (value) properties(listing)[field] = value;
      }
    }
    properties(schema).request = listing;
  },
};

const listings = new Map<ToolMode, ContractTool[]>();

export function listToolDefinitions(mode: ToolMode = "web"): ContractTool[] {
  const existing = listings.get(mode);
  if (existing) return existing;
  const tools = operationDefinitions(mode)
    .filter((t) => !unavailableReason(mode, t.name))
    .map((definition) => {
      let schema = definition.inputSchema;
      if (mode === "local") {
        const operations = contractOperations(schema);
        const available = operations.filter(
          (op) => !unavailableReason(mode, definition.name, op),
        );
        if (available.length !== operations.length)
          schema = selectToolSchema(schema, available);
      }
      if (FOCUSED_TOOLS.some((tool) => tool.name === definition.name))
        return {
          ...definition,
          inputSchema: declarationSchema(schema, definition.name),
        };
      const defer = DEFERRED[definition.name];
      if (defer) {
        schema = inlineSchema(schema);
        defer(schema);
      }
      if (
        [
          "simulation",
          "simulation_files",
          "simulation_folder",
          "connect",
        ].includes(definition.name)
      )
        return { ...definition, inputSchema: inlineSchema(schema) };
      if (definition.name === "simulation_output") {
        // The legacy depth-bounded expression tree is large even with refs.
        // Keep its full contract discoverable without loading it for native runs.
        schema = structuredClone(schema);
        for (const branch of (schema.oneOf ?? []) as Record<
          string,
          unknown
        >[]) {
          const properties = branch.properties as
            Record<string, unknown> | undefined;
          if (properties?.expression) {
            properties.expression = {
              type: "object",
              description:
                "Legacy output expression. Exact schema: analog-canvas://contract/tools/simulation_output. Runtime validates the complete expression.",
            };
          }
        }
      }
      const compact = compactSchema(schema);
      const advertised =
        JSON.stringify(compact).length < JSON.stringify(schema).length
          ? compact
          : schema;
      if (definition.name === "advanced_transact") {
        const properties = advertised.properties as Record<string, unknown>;
        properties.dryRun = (
          inlineSchema(schema).properties as Record<string, unknown>
        ).dryRun;
      }
      return {
        ...definition,
        inputSchema: advertised,
      };
    });
  listings.set(mode, tools);
  return tools;
}
