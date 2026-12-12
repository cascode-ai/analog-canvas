import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

/** Isolated, unpaired stdio/CLI client. Keep only cost counters, never
 * requests, responses, generated IDs, prompts, credentials or file paths. */
export async function withEvaluationHost({ entry, headless, mode }, run) {
  const dir = await mkdtemp(join(tmpdir(), "canvas-discovery-"));
  const cli = mode.endsWith("cli");
  const args = [resolve(entry)];
  if (mode.startsWith("local"))
    args.push("--local", join(dir, "workspace"), "--new", "--name", "Bench");
  if (cli) args.push("--http", "batch");
  const start = performance.now();
  const child = spawn(process.execPath, args, {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: dir,
      USERPROFILE: dir,
      TEMP: dir,
      TMP: dir,
      ANALOG_CANVAS_MCP_AUTO_UPDATE: "off",
      ANALOG_CANVAS_MCP_CONNECTOR: join(dir, "connector"),
      ANALOG_CANVAS_TASK_DIR: join(dir, "tasks"),
      ANALOG_CANVAS_API_URL: "http://127.0.0.1:1",
      ANALOG_CANVAS_HEADLESS: resolve(headless),
    },
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  const metrics = [];
  let id = 0;
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    const key = cli ? pending.keys().next().value : message.id;
    if (!pending.has(key)) return;
    const { done, time, label, bytes } = pending.get(key);
    pending.delete(key);
    const value = cli ? message : (message.result ?? message.error);
    const blocks = value.content ?? value.contents ?? [value];
    metrics.push({
      label,
      ms: Math.round((performance.now() - time) * 100) / 100,
      elapsed: Math.round(performance.now() - start),
      sent: bytes,
      received: Buffer.byteLength(line),
      text: blocks.reduce((n, b) => n + Buffer.byteLength(b.text ?? ""), 0),
      image: blocks.reduce((n, b) => n + Buffer.byteLength(b.data ?? ""), 0),
    });
    done(value);
  });
  const request = (method, params = {}) =>
    new Promise((done, reject) => {
      const key = ++id;
      const line = JSON.stringify(
        cli
          ? { tool: params.name, args: params.arguments }
          : { jsonrpc: "2.0", id: key, method, params },
      );
      pending.set(key, {
        done,
        reject,
        time: performance.now(),
        label: params.name ?? method,
        bytes: Buffer.byteLength(line),
      });
      child.stdin.write(line + "\n");
    });
  const fail = () => {
    for (const { reject } of pending.values())
      reject(new Error("Adapter closed before reply"));
  };
  closed.then(fail, fail);
  child.stdin.on("error", fail);
  const timeout = setTimeout(() => child.kill(), 300000);
  try {
    const hello = cli
      ? null
      : await request("initialize", {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "discovery-eval", version: "1" },
        });
    if (!cli)
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }) + "\n",
      );
    const call = async (name, args = {}) => {
      const result = await request("tools/call", { name, arguments: args });
      return result.content?.[0]?.text
        ? JSON.parse(result.content[0].text)
        : result;
    };
    return await run({ request, call, hello, metrics });
  } finally {
    child.stdin.end();
    await closed;
    clearTimeout(timeout);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

// A deliberately limited host. Render only ordinary fields, simple unions
// and tags. No patternProperties, references or large unions. The adapter
// still supplies exact schemas in tool results when requested.
function render(schema) {
  if (schema === true) return "string";
  if (!schema || typeof schema !== "object") return "unknown";
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum;
  if (schema.properties)
    return Object.fromEntries(
      Object.entries(schema.properties).map(([key, x]) => [
        key + (schema.required?.includes(key) ? "" : "?"),
        render(x),
      ]),
    );
  if (schema.items) return [render(schema.items)];
  const union = schema.oneOf ?? schema.anyOf;
  if (union) return union.length > 8 ? "unknown" : union.map(render);
  return schema.type ?? "unknown";
}

// The operator sends one JSON line {tool, args} at a time. Give the blind
// participant stdout only. Keep stderr counters with the independent grader.
export async function serveTrial({ request, call, hello }, resources) {
  const { tools } = await request("tools/list");
  const allowed = new Set([
    "connect",
    "get_context",
    "inspect",
    "search",
    "circuit_place",
    "circuit_transform",
    "circuit_wire",
    "describe_tool",
    "apply_actions",
    "verify",
  ]);
  const input = createInterface({ input: process.stdin });
  const start = performance.now();
  try {
    for await (const line of input) {
      const { tool, args = {} } = JSON.parse(line);
      let result;
      if (tool === "list")
        result = {
          instructions: hello.instructions,
          tools: tools.map((t) => t.name),
        };
      else if (tool === "schema")
        result = tools
          .filter((t) => args.names.includes(t.name))
          .map((t) => ({
            name: t.name,
            description: t.description,
            arguments: resources ? t.inputSchema : render(t.inputSchema),
          }));
      else if (tool === "end") break;
      else if (resources && tool === "resource")
        result = await request("resources/read", { uri: args.uri });
      else if (resources && tool === "resources")
        result = await request("resources/list");
      else if (!allowed.has(tool)) {
        console.log(JSON.stringify({ error: "Not allowed in this trial" }));
        continue;
      } else result = await call(tool, args);
      const reply = JSON.stringify(result);
      console.log(reply);
      console.error(
        JSON.stringify({
          tool,
          elapsed: Math.round(performance.now() - start),
          input: Buffer.byteLength(line),
          output: Buffer.byteLength(reply),
          error: result.error?.code,
          revision: result.revision ?? result.context?.revision,
        }),
      );
    }
  } finally {
    input.close();
  }
}
