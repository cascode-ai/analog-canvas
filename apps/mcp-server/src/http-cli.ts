import { toolMode } from "./tool-mode.js";
import type { OperationSession } from "./operation-session.js";
import { AgentSessionError } from "@icm/agent-client";
import { executeOperation, ToolFailure } from "./operations.js";
import { entryResult, incompleteEdit } from "./entry-result.js";
import { listToolDefinitions } from "./tool-discovery.js";
import { readResourceContent } from "./resources.js";

const UUID =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu;

/**
 * The line a failed command prints: the error's own message, and its code
 * when it has one, so the caller can act on it. No stack trace is printed,
 * and anything shaped like a credential (a Bearer value, the UUIDs session
 * secrets are made of) is masked, since a caller may be a model.
 */
export function httpCommandFailureMessage(error: unknown): string {
  if (error instanceof SyntaxError)
    return "HTTP client command failed: Invalid JSON input.";
  const message =
    error instanceof Error
      ? error.message
          .replace(/\bBearer\s+\S+/giu, "Bearer [redacted]")
          .replace(UUID, "[redacted]")
          .trim()
      : "";
  const code =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (typeof error.code === "string" || typeof error.code === "number")
      ? ` (${error.code})`
      : "";
  return message
    ? `HTTP client command failed: ${message}${code}`
    : "HTTP client command failed. Check the command, published schema, and connection status.";
}

/** No-argument commands must not wait for an open terminal/pipe to close. */
export function httpCommandReadsStdin(command: string): boolean {
  return command !== "list-tools" && command !== "batch";
}

/** A local executable adapter, not a second server or network protocol. */
export async function runHttpCommand(
  server: { toolSession: OperationSession },
  command: string,
  input: string,
  options: { reportStartup?: boolean } = {},
): Promise<unknown> {
  return (
    await executeCommand(
      server.toolSession,
      command,
      input,
      options.reportStartup ?? true,
    )
  ).output;
}

function refused(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (("ok" in value && value.ok === false) ||
      (!("ok" in value) && "error" in value && !!value.error))
  );
}

/** A paired session may still lack the Project read needed for the next edit. */
function stepFailed(value: unknown) {
  if (value instanceof ToolFailure || refused(value) || incompleteEdit(value))
    return true;
  if (!value || typeof value !== "object") return false;
  return (
    ("projectRead" in value && value.projectRead === "not-read") ||
    ("result" in value && refused(value.result)) ||
    ("results" in value &&
      Array.isArray(value.results) &&
      value.results.some(refused)) ||
    ("actionResults" in value &&
      Array.isArray(value.actionResults) &&
      value.actionResults.some(refused))
  );
}

async function executeCommand(
  session: OperationSession,
  command: string,
  input: string,
  reportStartup: boolean,
) {
  if (command === "list-tools")
    return { output: listToolDefinitions(toolMode(session)), failed: false };
  if (command === "resource")
    return {
      output: readResourceContent(input.trim(), toolMode(session)),
      failed: false,
    };
  const args: unknown = JSON.parse(input.trim() || "{}");
  if (command === "circuit") {
    try {
      const output = await session.client.request(args);
      return { output, failed: stepFailed(output) };
    } catch (error) {
      if (!(error instanceof AgentSessionError)) throw error;
      return { output: { ok: false, error: error.toJSON() }, failed: true };
    }
  }
  const result = await executeOperation(command, args, session, {
    inlineReceipts: true,
    reportStartup,
  });
  return { output: entryResult(command, result), failed: stepFailed(result) };
}

/**
 * `--http batch`: one tool call per JSON line, `{"tool": "...", "args":
 * {...}}`, each run as it arrives and answered by one result line, in
 * order (#1227). The whole batch shares one session: one connector resume
 * and one Snapshot cache, where one process per call paid both each time.
 * Only the first result reports the process's startup. After a failed line only
 * local discovery and read-only recovery continue. Count refused and skipped calls as failures.
 */
export async function runHttpBatch(
  server: { toolSession: OperationSession },
  lines: AsyncIterable<string>,
  write: (line: string) => void,
): Promise<number> {
  let failed = 0;
  let first = true;
  let pairingRefused = false;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let result: unknown;
    try {
      const entry = JSON.parse(line) as { tool?: unknown; args?: unknown };
      if (typeof entry.tool !== "string" || entry.tool === "batch")
        throw new Error('Each line is {"tool": "<tool name>", "args": {...}}');
      if (
        failed &&
        !["list-tools", "resource", "describe_tool"].includes(entry.tool) &&
        (pairingRefused || !["get_context", "inspect"].includes(entry.tool))
      ) {
        failed += 1;
        result = {
          ok: false,
          error: {
            code: "BATCH_STEP_SKIPPED",
            message:
              "An earlier step failed. Check its outcome before sending dependent calls.",
          },
        };
      } else {
        const step = await executeCommand(
          server.toolSession,
          entry.tool,
          entry.tool === "resource" && typeof entry.args === "string"
            ? entry.args
            : JSON.stringify(entry.args ?? {}),
          first,
        );
        result = step.output;
        if (step.failed) failed += 1;
        if (entry.tool === "connect" && "isError" in step.output)
          pairingRefused = true;
      }
      first = false;
    } catch (error) {
      failed += 1;
      result = {
        ok: false,
        error: {
          code: "INVALID_BATCH_LINE",
          message: httpCommandFailureMessage(error),
        },
      };
    }
    write(JSON.stringify(result));
  }
  return failed;
}
