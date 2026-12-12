import { executeOperation } from "./operations.js";
import type { OperationSession } from "./operation-session.js";
import { entryResult, incompleteEdit } from "./entry-result.js";
import type { McpToolCallResult } from "./protocol.js";
import { countedToolCall } from "./tool-call-statistics.js";

export { listToolDefinitions } from "./tool-discovery.js";
export { ToolFailure } from "./operations.js";
/** @internal The tests read each tool's contract through this module. */
export {
  describeToolContract,
  toolGroups,
  toolInputSchema,
} from "./operations.js";
export type { OperationSession as ToolSessionState } from "./operation-session.js";

/** MCP adaptation only; CLI calls the same operation boundary directly. */
export async function callTool(
  name: string,
  args: unknown,
  session: OperationSession,
): Promise<McpToolCallResult> {
  return countedToolCall(args, async () => {
    const result = await executeOperation(name, args, session);
    if (
      typeof args === "object" &&
      args &&
      "structured" in args &&
      args.structured === true &&
      result &&
      typeof result === "object" &&
      ("outcome" in result || "historical" in result)
    ) {
      // An opt-in host gets the body once. Legacy hosts still receive JSON text.
      const body = result as Record<string, unknown>;
      const header = (body.receipt ?? body) as Record<string, unknown>;
      return {
        structuredContent: body,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ok: body.ok,
              outcome: header.outcome,
              requestId: header.requestId,
              revision: header.revision,
              historical: body.historical,
              details: "structuredContent",
            }),
          },
        ],
        ...(body.ok === false || incompleteEdit(body) ? { isError: true } : {}),
      };
    }
    return entryResult(name, result);
  });
}
