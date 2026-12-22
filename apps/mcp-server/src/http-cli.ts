import { toolMode } from "./tool-mode.js";
import type { OperationSession } from "./operation-session.js";
import { AgentSessionError } from "@icm/agent-client";
import { executeOperation, hasOperation, ToolFailure } from "./operations.js";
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
  return (
    hasOperation(command) || command === "circuit" || command === "resource"
  );
}

export interface HttpCliArguments {
  readonly command: string;
  readonly continueOnError: boolean;
}

/** Parse the arguments after `--http`: `<tool>` or `batch [--continue-on-error]`. */
export function parseHttpCliArguments(
  args: readonly string[],
): HttpCliArguments {
  const [first, ...rest] = args;
  if (first !== undefined && first.startsWith("--")) {
    throw new Error(`Expected a tool name after --http, got ${first}`);
  }
  const command = first ?? "connection_status";
  let continueOnError = false;
  for (const flag of rest) {
    if (flag === "--continue-on-error") {
      if (command !== "batch") {
        throw new Error("--continue-on-error is only valid with --http batch");
      }
      continueOnError = true;
    } else {
      throw new Error(`Unknown option ${flag}`);
    }
  }
  return { command, continueOnError };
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

function isProjectUnread(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "projectRead" in value &&
    value.projectRead === "not-read"
  );
}

/** A paired session may still lack the Project read needed for the next edit. */
function stepFailed(value: unknown) {
  if (value instanceof ToolFailure || refused(value) || incompleteEdit(value))
    return true;
  if (!value || typeof value !== "object") return false;
  return (
    isProjectUnread(value) ||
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
    return {
      output: listToolDefinitions(toolMode(session)),
      failed: false,
      projectUnread: false,
    };
  if (command === "resource")
    return {
      output: readResourceContent(input.trim(), toolMode(session)),
      failed: false,
      projectUnread: false,
    };
  const args: unknown = JSON.parse(input.trim() || "{}");
  if (command === "circuit") {
    try {
      const output = await session.client.request(args);
      return { output, failed: stepFailed(output), projectUnread: false };
    } catch (error) {
      if (!(error instanceof AgentSessionError)) throw error;
      return {
        output: { ok: false, error: error.toJSON() },
        failed: true,
        projectUnread: false,
      };
    }
  }
  const result = await executeOperation(command, args, session, {
    inlineReceipts: true,
    reportStartup,
  });
  return {
    output: entryResult(command, result),
    failed: stepFailed(result),
    projectUnread: isProjectUnread(result),
  };
}

/**
 * Write one newline-terminated JSON response and await backpressure drain on
 * piped stdout (#2939). Returns `false` when the downstream reader has closed
 * its pipe (`EPIPE` / destroyed stream) so batch execution stops promptly.
 */
export function writeHttpLine(
  output: NodeJS.WritableStream,
  line: string,
): Promise<boolean> {
  const stream = output as NodeJS.WritableStream & {
    destroyed?: boolean;
    writableEnded?: boolean;
  };
  if (stream.destroyed || stream.writableEnded) return Promise.resolve(false);
  return new Promise<boolean>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      output.off("drain", onDrain);
      output.off("error", onError);
      output.off("close", onClose);
    };
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ok);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onDrain = () => finish(true);
    const onClose = () => finish(false);
    const onError = (error: NodeJS.ErrnoException) => {
      if (
        error.code === "EPIPE" ||
        error.code === "ERR_STREAM_DESTROYED" ||
        error.code === "ERR_STREAM_WRITE_AFTER_END"
      ) {
        finish(false);
        return;
      }
      fail(error);
    };
    output.on("error", onError);
    output.on("close", onClose);
    try {
      const flushed = output.write(`${line}\n`);
      if (flushed) {
        // Defer one tick only if a synchronous error listener has not settled it;
        // if write() returned true synchronously without error, detach immediately.
        finish(true);
      } else {
        output.once("drain", onDrain);
      }
    } catch (error) {
      onError(error as NodeJS.ErrnoException);
    }
  });
}

/**
 * `--http batch`: one tool call per JSON line, `{"tool": "...", "args":
 * {...}}`, each run as it arrives and answered by one result line, in
 * order (#1227). The whole batch shares one session: one connector resume
 * and one Snapshot cache, where one process per call paid both each time.
 * Only the first result reports the process's startup. After a failed line only
 * local discovery and read-only recovery continue until `get_context` succeeds,
 * unless `continueOnError` is enabled (#2990). Count refused and skipped calls as failures.
 */
export async function runHttpBatch(
  server: { toolSession: OperationSession },
  lines: AsyncIterable<string>,
  write: (line: string) => unknown,
  options: { continueOnError?: boolean | undefined } = {},
): Promise<number> {
  const continueOnError = options.continueOnError ?? false;
  let failed = 0;
  let stepBlocked = false;
  let projectUnread = false;
  let first = true;
  let pairingRefused = false;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let result: unknown;
    try {
      const entry = JSON.parse(line) as { tool?: unknown; args?: unknown };
      if (typeof entry.tool !== "string" || entry.tool === "batch")
        throw new Error('Each line is {"tool": "<tool name>", "args": {...}}');
      const isLocalDiscovery = [
        "list-tools",
        "resource",
        "describe_tool",
      ].includes(entry.tool);
      const isReadRecovery = ["get_context", "inspect"].includes(entry.tool);
      if (
        !isLocalDiscovery &&
        (pairingRefused || ((projectUnread || stepBlocked) && !isReadRecovery))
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
        if (step.projectUnread) projectUnread = true;
        if (step.failed) {
          failed += 1;
          if (!continueOnError) stepBlocked = true;
        } else if (entry.tool === "get_context") {
          projectUnread = false;
          stepBlocked = false;
        }
        if (entry.tool === "connect" && "isError" in step.output)
          pairingRefused = true;
      }
      first = false;
    } catch (error) {
      failed += 1;
      if (!continueOnError) stepBlocked = true;
      result = {
        ok: false,
        error: {
          code: "INVALID_BATCH_LINE",
          message: httpCommandFailureMessage(error),
        },
      };
    }
    const continued = await write(JSON.stringify(result));
    if (continued === false) {
      failed += 1;
      break;
    }
  }
  return failed;
}
