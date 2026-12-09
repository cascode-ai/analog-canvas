import { operationDefinitions } from "./operations.js";
import {
  node,
  operationTags,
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
      `The simulation_* tool taking the operation lists it. ${exact("simulation_files", "operations:[action]")}`,
    );
  },
  user_components: (schema) => {
    const update = variants(node(properties(schema).request)).find((branch) =>
      operationTags(branch)?.values.includes("authoring-update"),
    )!;
    const own = node(properties(update).candidate).description;
    const lookup = exact(
      "user_components",
      'operations:["authoring-update"],field:"/request/candidate"',
    );
    properties(update).candidate = {
      type: "object",
      description: own ? `${String(own)} ${lookup}` : lookup,
    };
  },
};

let cachedToolDefinitions: ContractTool[] | undefined;

export function listToolDefinitions(): ContractTool[] {
  if (cachedToolDefinitions) return cachedToolDefinitions;
  cachedToolDefinitions = operationDefinitions().map((definition) => {
    let schema = definition.inputSchema;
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
      for (const branch of (schema.oneOf ?? []) as Record<string, unknown>[]) {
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
  return cachedToolDefinitions;
}
