import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  generateKeyPairSync,
  verify,
  type KeyPairKeyObjectResult,
} from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  DEVICE_TOKEN_CHALLENGE_PATH,
  DEVICE_TOKEN_PATH,
  deviceTokenProofText,
} from "@icm/agent-adapter/browser-launch";
import { deviceTokenCommand } from "./device-token.js";
import { createOperationSession } from "./operation-session.js";
import { assembleServer } from "./server.js";
import {
  httpCommandFailureMessage,
  httpCommandReadsStdin,
  parseHttpCliArguments,
  runHttpBatch,
  runHttpCommand,
  writeHttpLine,
} from "./http-cli.js";
import { executeOperation, operationDefinitions } from "./operations.js";

// The first tool listing builds every tool's contract: about a second
// alone, and past the 5 s a test gets beside the full suite on a CI runner.
// Each worker builds them once, here, outside any one test's time.
beforeAll(() => void operationDefinitions(), 30_000);

describe("HTTP executable adapter", () => {
  it("does not wait for stdin on argument-less discovery", () => {
    expect(httpCommandReadsStdin("list-tools")).toBe(false);
    expect(httpCommandReadsStdin("resource")).toBe(true);
    expect(httpCommandReadsStdin("circuit_place")).toBe(true);
    // A mistyped tool is refused at once, not when its input ends (#3180).
    expect(httpCommandReadsStdin("nosuch")).toBe(false);
  });
  it("gives an installed CLI the MCP server's tools, Web task launch included, and its offline reference", async () => {
    const cli = {
      toolSession: createOperationSession(
        { apiBaseUrl: "https://relay.test", connectorPath: "unused.json" },
        { shortLived: true },
      ),
    };
    const tools = (await runHttpCommand(cli, "list-tools", "")) as {
      name: string;
    }[];
    const mcp = assembleServer({
      apiBaseUrl: "https://relay.test",
      connectorPath: "unused.json",
    });
    expect(tools).toEqual(mcp.handler.listTools());
    expect(tools.map((t) => t.name)).toContain("open_canvas");
    expect(JSON.stringify(tools)).toContain('"taskRef"');
    const answer = (await runHttpCommand(
      cli,
      "describe_tool",
      '{"tool":"open_canvas"}',
    )) as { content: { text: string }[] };
    const contract = JSON.parse(answer.content[0]!.text);
    expect(contract).not.toHaveProperty("available");
    expect(contract.inputSchema.properties).toHaveProperty("newTask");
    expect(
      await runHttpCommand(
        cli,
        "resource",
        "analog-canvas://contract/tools/open_canvas",
      ),
    ).toHaveProperty("text");
  });
  it("keeps one operation inventory and the same structured failures for both adapters", async () => {
    const server = assembleServer({
      apiBaseUrl: "https://relay.test",
      connectorPath: "unused.json",
    });
    expect(server.handler.listTools().map((t) => t.name)).toEqual(
      operationDefinitions().map((t) => t.name),
    );
    for (const [name, args] of [
      [
        "describe_tool",
        {
          tool: "simulation_edit",
          operations: ["update"],
          field: "/request/patches",
        },
      ],
      [
        "simulation_plot",
        {
          request: {
            action: "prepare-plot",
            runId: "run",
            name: "test",
            panels: [
              {
                analysisIndex: 0,
                signals: [{ signal: "v(out)" }],
                xRange: [1, 2, 3],
              },
            ],
          },
        },
      ],
      ["circuit_wire", { actions: [{ kind: "connect" }] }],
      ["missing-tool", {}],
      ["simulation_source", { operation: "list", refresh: "wrong-type" }],
      ["simulation_run", { action: "read", runId: "r", waitMs: 20_001 }],
      [
        "simulation_run",
        { action: "read", operation: "start", requestId: "r" },
      ],
    ] as const) {
      const plain = await executeOperation(name, args, server.toolSession);
      const mcp = await server.handler.callTool(name, args);
      const cli = await runHttpCommand(server, name, JSON.stringify(args));
      expect(cli).toEqual(mcp);
      expect(JSON.parse(mcp.content[0]!.text!)).toEqual(plain);
    }
  });
  it("executes shared operations without calling the MCP handler", async () => {
    const server = assembleServer({
      apiBaseUrl: "https://relay.test",
      connectorPath: "unused.json",
    });
    const mcpCall = vi.spyOn(server.handler, "callTool");
    const call = vi
      .spyOn(server.toolSession.client, "connect")
      .mockRejectedValue(new Error("sentinel"));
    await runHttpCommand(server, "connect", '{"claimCode":"one-time"}');
    expect(call).toHaveBeenCalledWith("one-time");
    expect(mcpCall).not.toHaveBeenCalled();
    expect(await runHttpCommand(server, "list-tools", "")).toEqual(
      server.handler.listTools(),
    );
    expect(
      await runHttpCommand(
        server,
        "resource",
        "analog-canvas://reference/quickstart",
      ),
    ).toEqual(
      server.handler.readResource("analog-canvas://reference/quickstart"),
    );
  });
  it("prints what went wrong, masking anything shaped like a credential", async () => {
    const server = assembleServer({
      apiBaseUrl: "https://relay.test",
      connectorPath: "unused.json",
    });
    const failure = async (command: string, input: string) => {
      try {
        await runHttpCommand(server, command, input);
      } catch (error) {
        return httpCommandFailureMessage(error);
      }
      throw new Error("The command did not fail");
    };
    // `vdd` is no symbol; the ID is `vdd-port`.
    expect(
      await failure(
        "resource",
        "analog-canvas://catalog/builtins?symbols=nmos,vdd",
      ),
    ).toBe(
      'HTTP client command failed: Unknown symbol ID "vdd"; inspect the full catalog to discover symbols (-32602)',
    );
    expect(await failure("circuit_place", "{ not json")).toMatch(
      /^HTTP client command failed: .*JSON/u,
    );
    expect(await failure("connect", "secret-claim")).not.toContain(
      "secret-claim",
    );
    const secret = "00000000-0000-4000-8000-000000000001";
    expect(
      httpCommandFailureMessage(
        Object.assign(
          new Error(`Rejected Bearer ${secret} for session ${secret}`),
          { code: "UNAUTHORIZED" },
        ),
      ),
    ).toBe(
      "HTTP client command failed: Rejected Bearer [redacted] for session [redacted] (UNAUTHORIZED)",
    );
    expect(httpCommandFailureMessage("thrown text")).toBe(
      "HTTP client command failed. Check the command, published schema, and connection status.",
    );
  });

  it("passes canonical requests unchanged to the shared client", async () => {
    const server = assembleServer({
      apiBaseUrl: "https://relay.test",
      connectorPath: "unused.json",
    });
    const request = vi
      .spyOn(server.toolSession.client, "request")
      .mockRejectedValue(new Error("test sentinel"));
    const input = {
      apiVersion: "3.0",
      operation: "snapshot",
      documentId: "main",
      requestId: "stable-id",
    };
    await expect(
      runHttpCommand(server, "circuit", JSON.stringify(input)),
    ).rejects.toThrow("test sentinel");
    expect(request).toHaveBeenCalledWith(input);
  });
});

describe("--http batch (#1227)", () => {
  async function* lines(...values: string[]) {
    for (const value of values) yield value;
  }
  it("blocks a queued write after a failed step and still allows discovery", async () => {
    const server = assembleServer({
      apiBaseUrl: "https://relay.test",
      connectorPath: "unused.json",
    });
    const written: unknown[] = [];
    const failed = await runHttpBatch(
      server,
      lines(
        JSON.stringify({
          tool: "describe_tool",
          args: { tool: "missing-tool" },
        }),
        JSON.stringify({ tool: "circuit_place", args: { actions: [] } }),
        JSON.stringify({
          tool: "describe_tool",
          args: { tool: "circuit_place" },
        }),
      ),
      (line) => written.push(JSON.parse(line)),
    );
    expect(written[1]).toMatchObject({
      ok: false,
      error: { code: "BATCH_STEP_SKIPPED" },
    });
    expect(written[2]).not.toMatchObject({ isError: true });
    expect(failed).toBe(2);
  });

  it("parses --continue-on-error only for batch and keeps a refused pairing limited to local discovery (#2990)", async () => {
    expect(parseHttpCliArguments([])).toEqual({
      command: "connection_status",
      continueOnError: false,
    });
    expect(parseHttpCliArguments(["batch"])).toEqual({
      command: "batch",
      continueOnError: false,
    });
    expect(parseHttpCliArguments(["batch", "--continue-on-error"])).toEqual({
      command: "batch",
      continueOnError: true,
    });
    expect(() =>
      parseHttpCliArguments(["get_context", "--continue-on-error"]),
    ).toThrow("--continue-on-error");
    expect(() => parseHttpCliArguments(["batch", "--unknown"])).toThrow(
      "Unknown option --unknown",
    );

    const server = assembleServer({
      apiBaseUrl: "https://relay.test",
      connectorPath: "unused.json",
    });
    const written: unknown[] = [];
    const failed = await runHttpBatch(
      server,
      lines(
        JSON.stringify({ tool: "connect", args: { claimCode: "invalid" } }),
        JSON.stringify({ tool: "get_context", args: {} }),
        JSON.stringify({
          tool: "describe_tool",
          args: { tool: "circuit_place" },
        }),
      ),
      (line) => written.push(JSON.parse(line)),
      { continueOnError: true },
    );
    expect(written[0]).toMatchObject({ isError: true });
    expect(written[1]).toMatchObject({
      ok: false,
      error: { code: "BATCH_STEP_SKIPPED" },
    });
    expect(written[2]).not.toMatchObject({ isError: true });
    expect(failed).toBe(2);
  });

  it("answers each JSON line in order on one session, and counts failures", async () => {
    const server = assembleServer({
      apiBaseUrl: "https://relay.test",
      connectorPath: "unused.json",
    });
    const written: unknown[] = [];
    const failed = await runHttpBatch(
      server,
      lines(
        JSON.stringify({
          tool: "describe_tool",
          args: { tool: "circuit_place" },
        }),
        "",
        "not json",
        JSON.stringify({ tool: "batch" }),
        JSON.stringify({
          tool: "describe_tool",
          args: { tool: "missing-tool" },
        }),
      ),
      (line) => written.push(JSON.parse(line)),
    );
    expect(written).toHaveLength(4);
    expect(written[0]).not.toMatchObject({ ok: false });
    expect(written[1]).toMatchObject({
      ok: false,
      error: { code: "INVALID_BATCH_LINE" },
    });
    expect(written[2]).toMatchObject({
      ok: false,
      error: { code: "INVALID_BATCH_LINE" },
    });
    // A tool's own failure keeps its usual shape.
    expect(written[3]).toMatchObject({ isError: true });
    expect(failed).toBe(3);
    expect(httpCommandReadsStdin("batch")).toBe(false);
  });

  it("awaits stdout backpressure between large batch responses and stops cleanly on EPIPE (#2939)", async () => {
    const server = assembleServer({
      apiBaseUrl: "https://relay.test",
      connectorPath: "unused.json",
    });
    const events: string[] = [];
    let releaseFirstDrain: (() => void) | undefined;
    const firstDrain = new Promise<void>((resolve) => {
      releaseFirstDrain = resolve;
    });
    let callCount = 0;
    async function* trackedLines() {
      events.push("yield-1");
      yield JSON.stringify({
        tool: "describe_tool",
        args: { tool: "circuit_place" },
      });
      events.push("yield-2");
      yield JSON.stringify({
        tool: "describe_tool",
        args: { tool: "circuit_wire" },
      });
    }
    const batchPromise = runHttpBatch(server, trackedLines(), async () => {
      callCount += 1;
      events.push(`write-${callCount}-start`);
      if (callCount === 1) await firstDrain;
      events.push(`write-${callCount}-end`);
      return true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Line 2 must not be pulled while line 1's output is still draining.
    expect(events).toEqual(["yield-1", "write-1-start"]);
    releaseFirstDrain?.();
    await batchPromise;
    expect(events).toEqual([
      "yield-1",
      "write-1-start",
      "write-1-end",
      "yield-2",
      "write-2-start",
      "write-2-end",
    ]);

    // Real stream backpressure (> highWaterMark) waits for drain, and EPIPE returns false.
    const stream = new PassThrough({ highWaterMark: 16 });
    let drained = false;
    const writePromise = writeHttpLine(stream, "x".repeat(256)).then((ok) => {
      drained = true;
      return ok;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(drained).toBe(false);
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    expect(await writePromise).toBe(true);
    expect(Buffer.concat(chunks).toString("utf8")).toBe(`${"x".repeat(256)}\n`);

    const broken = new PassThrough();
    broken.write = (() => {
      const err = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      process.nextTick(() => broken.emit("error", err));
      return false;
    }) as typeof broken.write;
    expect(await writeHttpLine(broken, "after-close")).toBe(false);

    // When write returns false (closed reader pipe), it counts a failure and skips remaining batch lines.
    let executedAfterPipeClose = 0;
    const pipeFailures = await runHttpBatch(
      server,
      lines(
        JSON.stringify({
          tool: "describe_tool",
          args: { tool: "circuit_place" },
        }),
        JSON.stringify({
          tool: "describe_tool",
          args: { tool: "circuit_wire" },
        }),
      ),
      () => {
        executedAfterPipeClose += 1;
        return false;
      },
    );
    expect(executedAfterPipeClose).toBe(1);
    expect(pipeFailures).toBe(1);
  });
});

describe("--run and --whoami (#2832)", () => {
  const SITE = "https://canvas.test";
  const TOKEN = "acot_device-secret";
  const ACCOUNT = { id: "user-1", displayName: "Ada", isOwner: true };
  // Shaped as the relay issues them: 32 random bytes, base64url.
  const CHALLENGE = "tq3vVYrJ0r5r9bZx3k2h1mGQ7fP6wD8sL4nC0aE5uIo";

  /** An installation whose device key sits beside its connector file. */
  async function installation(withKey = true) {
    const directory = await mkdtemp(join(tmpdir(), "device-token-"));
    const connector = join(directory, "connector.json");
    const key = generateKeyPairSync("ed25519");
    if (withKey)
      await writeFile(
        `${connector}.device.pem`,
        key.privateKey.export({ format: "pem", type: "pkcs8" }),
      );
    return {
      key,
      env: {
        ...process.env,
        ANALOG_CANVAS_TOKEN: undefined,
        ANALOG_CANVAS_API_URL: SITE,
        ANALOG_CANVAS_MCP_CONNECTOR: connector,
      },
      cleanup: () => rm(directory, { recursive: true, force: true }),
    };
  }

  /** A relay that checks the device's signature, then answers as told. */
  function relay(
    key: KeyPairKeyObjectResult,
    answer: (body: Record<string, unknown>) => Response,
  ) {
    const requests: { path: string; body: Record<string, unknown> }[] = [];
    const fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push({ path: url.pathname, body });
      if (url.pathname === DEVICE_TOKEN_CHALLENGE_PATH)
        return Response.json({
          challenge: CHALLENGE,
          expiresAt: Date.now() + 60_000,
        });
      const signed = verify(
        null,
        Buffer.from(deviceTokenProofText(url.origin, String(body.challenge))),
        key.publicKey,
        Buffer.from(String(body.signature), "base64url"),
      );
      if (
        url.pathname !== DEVICE_TOKEN_PATH ||
        !signed ||
        body.publicKey !== key.publicKey.export({ format: "jwk" }).x
      )
        return Response.json({ error: "proof-invalid" }, { status: 401 });
      return answer(body);
    });
    return { fetch: fetch as unknown as typeof globalThis.fetch, requests };
  }

  async function run(
    argv: string[],
    env: Record<string, string | undefined>,
    fetch: typeof globalThis.fetch,
  ) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    let err = "";
    stdout.on("data", (chunk) => (out += chunk));
    stderr.on("data", (chunk) => (err += chunk));
    const code = await deviceTokenCommand(argv, {
      env,
      fetch,
      stdout,
      stderr,
    });
    return { code, out, err };
  }

  const issued = () =>
    Response.json({
      token: TOKEN,
      expiresAt: "2026-12-10T01:00:00.000Z",
      account: ACCOUNT,
      origin: SITE,
    });

  it("runs the command with the token only in its ANALOG_CANVAS_TOKEN, passing its output and exit code", async () => {
    const { key, env, cleanup } = await installation();
    try {
      const { fetch, requests } = relay(key, issued);
      const child = [
        "const seen = process.env.ANALOG_CANVAS_TOKEN === " +
          JSON.stringify(TOKEN) +
          ";",
        "process.stdout.write(seen ? 'child saw its token\\n' : 'no token\\n');",
        "process.stderr.write('child warning\\n');",
        "process.exit(7);",
      ].join(" ");
      const result = await run(
        ["--run", "--", process.execPath, "-e", child],
        env,
        fetch,
      );
      expect(result).toEqual({
        code: 7,
        out: "child saw its token\n",
        err: "child warning\n",
      });
      expect(requests).toEqual([
        {
          path: DEVICE_TOKEN_CHALLENGE_PATH,
          body: { publicKey: key.publicKey.export({ format: "jwk" }).x },
        },
        {
          path: DEVICE_TOKEN_PATH,
          body: {
            publicKey: key.publicKey.export({ format: "jwk" }).x,
            challenge: CHALLENGE,
            signature: expect.any(String),
          },
        },
      ]);
    } finally {
      await cleanup();
    }
  });

  // Windows starts a .cmd file such as pnpm only through cmd.exe.
  it.runIf(process.platform === "win32")(
    "runs a .cmd command on Windows with its arguments intact",
    async () => {
      const { key, env, cleanup } = await installation();
      const bin = await mkdtemp(join(tmpdir(), "device-token-bin-"));
      try {
        await writeFile(
          join(bin, "echo.js"),
          "process.stdout.write(JSON.stringify({token: process.env.ANALOG_CANVAS_TOKEN, args: process.argv.slice(2)})); process.exit(5);",
        );
        await writeFile(
          join(bin, "canvas-echo.cmd"),
          `@"${process.execPath}" "%~dp0echo.js" %*\r\n`,
        );
        const args = [
          "two words",
          'say "hi"',
          "a&b|c",
          "100%",
          "back\\slash\\",
        ];
        const { fetch } = relay(key, issued);
        const result = await run(
          ["--run", "--", "canvas-echo", ...args],
          {
            ...env,
            PATH: undefined,
            Path: `${bin};${process.env.Path ?? process.env.PATH}`,
          },
          fetch,
        );
        expect(result.code).toBe(5);
        expect(JSON.parse(result.out)).toEqual({ token: TOKEN, args });
      } finally {
        await cleanup();
        await rm(bin, { recursive: true, force: true });
      }
    },
  );

  it("names an account with --account, and --whoami reports the account and site without a token", async () => {
    const { key, env, cleanup } = await installation();
    try {
      const { fetch, requests } = relay(key, (body) =>
        body.issue === false
          ? Response.json({ origin: SITE, accounts: [ACCOUNT] })
          : issued(),
      );
      const whoami = await run(["--whoami"], env, fetch);
      expect(whoami.code).toBe(0);
      expect(JSON.parse(whoami.out)).toEqual({
        origin: SITE,
        accounts: [ACCOUNT],
      });
      expect(whoami.out + whoami.err).not.toContain(TOKEN);
      expect(requests[1]?.body).toMatchObject({ issue: false });

      const chosen = await run(
        ["--run", "--account", "Ada", "--", process.execPath, "-e", ""],
        env,
        fetch,
      );
      expect(chosen).toEqual({ code: 0, out: "", err: "" });
      expect(requests[3]?.body).toMatchObject({ account: "Ada" });
    } finally {
      await cleanup();
    }
  });

  it("says what to do when no key, no account or several accounts stand behind the device", async () => {
    const missing = await installation(false);
    try {
      const { fetch } = relay(missing.key, issued);
      const result = await run(
        ["--run", "--", process.execPath, "-e", ""],
        missing.env,
        fetch,
      );
      expect(result.code).toBe(1);
      expect(result.err).toContain("Allow and remember this device");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await missing.cleanup();
    }

    const { key, env, cleanup } = await installation();
    try {
      const forgotten = relay(key, () =>
        Response.json(
          {
            error: "not-remembered",
            message: "No account remembers this device.",
          },
          { status: 403 },
        ),
      );
      expect(
        await run(
          [
            "--run",
            "--",
            process.execPath,
            "-e",
            "process.stdout.write('ran')",
          ],
          env,
          forgotten.fetch,
        ),
      ).toEqual({
        code: 1,
        out: "",
        err: expect.stringContaining("No account remembers this device."),
      });

      const several = relay(key, () =>
        Response.json(
          {
            error: "account-required",
            message: "Several accounts remember this device; pass --account.",
            accounts: [ACCOUNT, { id: "user-2", displayName: "Bo" }],
          },
          { status: 409 },
        ),
      );
      const ambiguous = await run(
        ["--run", "--", process.execPath, "-e", ""],
        env,
        several.fetch,
      );
      expect(ambiguous.code).toBe(1);
      expect(ambiguous.err).toContain("--account");
      expect(ambiguous.err).toContain("Ada (user-1)");
      expect(ambiguous.err).toContain("Bo (user-2)");

      for (const argv of [["--run"], ["--run", "--account"], ["--whoami", "x"]])
        expect((await run(argv, env, several.fetch)).code).toBe(1);
    } finally {
      await cleanup();
    }
  });
});

it("reads identical device evidence from MCP and CLI without pairing", async () => {
  const server = assembleServer({
    apiBaseUrl: "https://relay.test",
    connectorPath: "unused.json",
  });
  const base = "analog-canvas://catalog/devices?master=";
  for (const [master, execution, version = "1.0.0"] of [
    ["sky130_fd_pr__res_generic_po", "observed", "1.0.2"],
    ["sky130_fd_pr__nfet_20v0", "observed", "1.0.2"],
    ["sky130_fd_pr__ind_03_90", "observed", "1.0.2"],
    ["sky130_fd_pr__cap_var_lvt", "unavailable", "1.0.2"],
    ["NTAP1", "observed", "1.0.1"],
    ["diodevdd_2kv", "observed", "1.0.1"],
    ["sg13_hv_svaricap", "unavailable", "1.0.1"],
    ["nplus_u_m1", "unavailable"],
  ]) {
    const uri = base + master;
    const resource = server.handler.readResource(uri);
    expect(await runHttpCommand(server, "resource", uri)).toEqual(resource);
    expect(JSON.parse(resource.text).processes).toMatchObject([
      {
        packageVersion: version,
        masters: [{ master: master!.toLowerCase(), execution }],
      },
    ]);
  }
  for (const selector of [
    "missing",
    "ntap1&master=ptap1",
    "ntap1&corner=ff",
    "",
  ]) {
    expect(() => server.handler.readResource(base + selector)).toThrow();
    await expect(
      runHttpCommand(server, "resource", base + selector),
    ).rejects.toThrow();
  }
});
