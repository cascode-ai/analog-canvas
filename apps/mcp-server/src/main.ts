#!/usr/bin/env node
import { McpStdioServer } from "./protocol.js";
import { assembleServer } from "./server.js";
import { createInterface } from "node:readline";
import {
  httpCommandFailureMessage,
  httpCommandReadsStdin,
  parseHttpCliArguments,
  runHttpBatch,
  runHttpCommand,
  writeHttpLine,
  type HttpCliArguments,
} from "./http-cli.js";
import { updateCommand } from "./adapter-updates.js";
import { deviceTokenCommand } from "./device-token.js";
import { installMcp } from "./install.js";
import { installationFailureAt } from "./installation-diagnostics.js";
import {
  createOperationSession,
  type OperationSession,
} from "./operation-session.js";
import {
  openLocalMode,
  parseLocalArguments,
  releaseOnExit,
  type LocalArguments,
  type LocalMode,
} from "./local-mode.js";
import { z } from "zod";

/**
 * Startup checks passed: from here on the launcher (#2813) no longer hands
 * the host to the previous version when this one fails, so a command never
 * runs twice.
 */
function started(): void {
  (
    globalThis as { analogCanvasLauncher?: { started(): void } }
  ).analogCanvasLauncher?.started();
}

// zod declares itself free of side effects, so the release bundle dropped its
// English messages and most input errors read only "Invalid input" (#1525).
z.config(z.locales.en());

if (process.argv[2] === "--install") {
  started();
  try {
    process.stdout.write(
      `${JSON.stringify(await installMcp(process.argv.slice(3)), null, 2)}\n`,
    );
  } catch (error) {
    const { diagnostic } = installationFailureAt("arguments", error);
    process.stdout.write(`${JSON.stringify(diagnostic)}\n`);
    process.stderr.write(`MCP installation failed: ${diagnostic.message}\n`);
    process.exitCode = 1;
  }
} else if (process.argv[2] === "--update") {
  // `<launcher> --update` (#2814): one update round for this origin.
  started();
  const { exitCode, result } = await updateCommand(process.env);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = exitCode;
} else if (process.argv[2] === "--run" || process.argv[2] === "--whoami") {
  // A remembered device's token for one local command (#2832).
  started();
  process.exitCode = await deviceTokenCommand(process.argv.slice(2));
} else if (process.argv[2] === "--local") {
  await runLocal(process.argv.slice(3));
} else if (process.argv[2] === "--http") {
  await runHttpFromArgs(
    () => createOperationSession(undefined, { shortLived: true }),
    process.argv.slice(3),
  );
} else {
  await serve(assembleServer());
}

async function runHttpFromArgs(
  toolSession: () => OperationSession,
  args: readonly string[],
): Promise<void> {
  let parsed: ReturnType<typeof parseHttpCliArguments>;
  try {
    parsed = parseHttpCliArguments(args);
  } catch (error) {
    started();
    process.stderr.write(`${httpCommandFailureMessage(error)}\n`);
    process.exitCode = 1;
    return;
  }
  await runHttp(toolSession, parsed);
}

/** `--http batch`, or one `--http <command>` with its arguments on stdin. */
async function runHttp(
  toolSession: () => OperationSession,
  { command, continueOnError }: HttpCliArguments,
): Promise<void> {
  started();
  let session: OperationSession | undefined;
  const getSession = () => (session ??= toolSession());
  if (command === "batch") {
    const lines = createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    });
    let stdoutFailure: unknown;
    const onStdoutError = (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") stdoutFailure = error;
      else process.exitCode = 1;
      lines.close();
    };
    process.stdout.on("error", onStdoutError);
    try {
      const failed = await runHttpBatch(
        { toolSession: getSession() },
        lines,
        (line) => writeHttpLine(process.stdout, line),
        { continueOnError },
      );
      if (stdoutFailure !== undefined) throw stdoutFailure;
      if (failed) process.exitCode = 1;
    } catch (error) {
      process.stderr.write(`${httpCommandFailureMessage(error)}\n`);
      process.exitCode = 1;
    } finally {
      process.stdout.off("error", onStdoutError);
      lines.close();
      process.stdin.pause();
      session?.updates?.stop();
    }
    return;
  }
  try {
    let input = "";
    if (httpCommandReadsStdin(command)) {
      process.stdin.setEncoding("utf8");
      for await (const chunk of process.stdin) {
        input += chunk;
        if (Buffer.byteLength(input) > 32_000_000)
          throw new Error("Input too large");
      }
    }
    const result = await runHttpCommand(
      {
        get toolSession() {
          return getSession();
        },
      },
      command,
      input,
    );
    const wrote = await writeHttpLine(process.stdout, JSON.stringify(result));
    if (
      !wrote ||
      (typeof result === "object" &&
        result !== null &&
        (("isError" in result && result.isError) ||
          ("ok" in result && result.ok === false)))
    )
      process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`${httpCommandFailureMessage(error)}\n`);
    process.exitCode = 1;
  } finally {
    process.stdin.pause();
    session?.updates?.stop();
  }
}

async function serve({
  handler,
  serverInfo,
  toolSession,
}: ReturnType<typeof assembleServer>): Promise<void> {
  started();
  const server = new McpStdioServer(handler, {
    serverInfo,
    log: (message) => {
      process.stderr.write(`[analog-canvas-mcp] ${message}\n`);
    },
  });
  try {
    await server.run();
  } finally {
    toolSession.updates?.stop();
    process.stdin.pause();
  }
}

/**
 * `--local <dir> …` (#1498): the stdio server, or one `--http` command, on
 * a workspace's Project file, whose lock this process holds until it ends.
 */
async function runLocal(args: readonly string[]): Promise<void> {
  const failed = (error: unknown) => {
    process.stderr.write(
      `Local workspace: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  };
  let options: LocalArguments;
  let mode: LocalMode;
  try {
    options = parseLocalArguments(args);
    mode = await openLocalMode(options);
  } catch (error) {
    failed(error);
    return;
  }
  const undo = releaseOnExit(mode);
  try {
    if (options.http)
      await runHttp(() => mode.session, {
        command: options.http,
        continueOnError: options.httpContinueOnError ?? false,
      });
    else await serve(assembleServer(undefined, mode.session));
  } finally {
    await mode.close().catch(failed);
    undo();
  }
}
