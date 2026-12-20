import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import {
  createServer,
  get,
  type IncomingMessage,
  type Server,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  agentMcpServerName,
  AGENT_MCP_VERSION,
  agentSiteSessionId,
  agentTransportErrorMessage,
  agentTransportErrorStatus,
  AgentSessionScopeSchema,
  type AgentTransportErrorCode,
} from "@icm/agent-adapter";
import { BROWSER_LAUNCH_PENDING_PROJECT } from "@icm/agent-adapter/browser-launch";
import { liveAgentEditor } from "../../editor/src/agent/live-agent-editor.test-support";
import { runHttpCommand } from "./http-cli.js";
import { createOperationSession } from "./operation-session.js";
import { assembleServer } from "./server.js";

/** One browser launch as the relay keeps it. */
interface RelaySession {
  sessionId: string;
  claimCode: string;
  agentToken: string;
  connectorToken: string;
  /** Whether the relay still accepts the launch: its page is open and renewing. */
  launch: "open" | "lapsed";
  /** Approved, with the editor's Project bound by its heartbeat. */
  bound: boolean;
  editor: "attached" | "detached";
  /** The page reported leaving before its socket closed. */
  left: boolean;
  /** The person paused the Agent in the editor. */
  paused?: boolean;
  /** A reload can interrupt a Project read after the socket reattaches. */
  interruptRead?: boolean;
  ended?: "SESSION_REVOKED" | "SESSION_EXPIRED" | "SESSION_TAKEN_OVER";
}

/** The step the relay names when it refuses an adapter as too old (#2825). */
const UPDATE_STEP =
  'Update the adapter: call connection_status({"update":true}), then connect from a new Agent conversation.';

/** A launch page as the system browser's fresh tab fetches it. */
function launchPage(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    get(
      url,
      {
        headers: {
          "sec-fetch-site": "none",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
      },
      (response) => {
        let html = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (html += chunk));
        response.on("end", () => resolve(html));
      },
    ).on("error", reject);
  });
}

/**
 * The relay's side of browser launches, over loopback HTTP. It keeps each
 * session's launch, editor socket and lifecycle as the relay reports them;
 * the editor's answers to circuit requests are the real editor's.
 */
class FakeRelay {
  readonly sessions: RelaySession[] = [];
  readonly reports: unknown[] = [];
  /** The site's minimum adapter version is newer than this one (#2825). */
  adapterOutdated = false;
  /** Refuses new launches with this limit's message (#2830). */
  sessionLimit: string | null = null;
  private readonly editor = liveAgentEditor();
  private readonly server: Server = createServer((request, response) => {
    void this.answer(request).then(({ status, body }) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    });
  });
  origin = "";

  async start() {
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("No port");
    this.origin = `http://127.0.0.1:${address.port}`;
  }

  async stop() {
    this.server.closeAllConnections();
    this.server.close();
  }

  get latest(): RelaySession {
    return this.sessions.at(-1)!;
  }

  /** The person approves the page, which opens the editor on its Project. */
  approve(session = this.latest) {
    session.bound = true;
    session.editor = "attached";
  }

  private async answer(
    request: IncomingMessage,
  ): Promise<{ status: number; body?: unknown }> {
    const report = request.headers["x-agent-adapter-state"];
    if (typeof report === "string") this.reports.push(JSON.parse(report));
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    const path = new URL(request.url!, this.origin).pathname;
    if (path === "/api/agent/mcp-manifest.json" && this.adapterOutdated)
      return {
        status: 200,
        body: {
          format: "analog-canvas-mcp-bootstrap-v1",
          version: "9.0.0",
          minimumVersion: "9.0.0",
          requirements: { node: ">=24.0.0" },
          distribution: {
            sha256: "b".repeat(64),
            downloadUrl:
              this.origin + "/downloads/mcp/analog-canvas-mcp-server-9.0.0.tgz",
          },
        },
      };
    const fail = (code: AgentTransportErrorCode) => ({
      status: agentTransportErrorStatus(code),
      body: {
        ok: false,
        error: { code, message: agentTransportErrorMessage(code) },
      },
    });
    const credential = (session: RelaySession) => {
      session.agentToken = randomUUID();
      session.connectorToken = randomUUID();
      return {
        status: 200,
        body: {
          ok: true,
          sessionId: session.sessionId,
          agentToken: session.agentToken,
          tokenExpiresAt: Date.now() + 3_600_000,
          connectorToken: session.connectorToken,
          connectorExpiresAt: Date.now() + 1_800_000,
          scopes: AgentSessionScopeSchema.options,
          projectId: session.bound
            ? this.editor.controller.project.id
            : BROWSER_LAUNCH_PENDING_PROJECT,
          documentIds: session.bound ? ["main"] : [],
        },
      };
    };
    if (request.method === "POST" && path === "/api/agent/sessions") {
      if (this.sessionLimit)
        return {
          status: agentTransportErrorStatus("AGENT_SESSION_LIMIT"),
          body: {
            ok: false,
            error: { code: "AGENT_SESSION_LIMIT", message: this.sessionLimit },
          },
        };
      const sessionId = agentSiteSessionId(this.origin, randomUUID());
      const session: RelaySession = {
        sessionId,
        claimCode: `${sessionId}.${randomUUID()}`,
        agentToken: "",
        connectorToken: "",
        launch: "open",
        bound: false,
        editor: "detached",
        left: false,
      };
      this.sessions.push(session);
      return {
        status: 200,
        body: {
          ok: true,
          session: {
            sessionId,
            launchGrant: `launch-${randomUUID()}`,
            claimCode: session.claimCode,
          },
        },
      };
    }
    if (request.method === "POST" && path === "/api/agent/claims") {
      if (this.adapterOutdated)
        return {
          status: agentTransportErrorStatus("ADAPTER_UPDATE_REQUIRED"),
          body: {
            ok: false,
            error: {
              code: "ADAPTER_UPDATE_REQUIRED",
              message: agentTransportErrorMessage("ADAPTER_UPDATE_REQUIRED"),
              nextAction: UPDATE_STEP,
            },
          },
        };
      const session = this.sessions.find(
        (item) => item.claimCode === body.claimCode,
      );
      return session ? credential(session) : fail("CLAIM_INVALID");
    }
    if (request.method === "POST" && path === "/api/agent/connectors/resume") {
      const session = this.sessions.find(
        (item) => item.sessionId === body.sessionId,
      );
      if (!session || session.connectorToken !== body.connectorToken)
        return fail("CONNECTOR_INVALID");
      return session.ended ? fail(session.ended) : credential(session);
    }
    const match = /^\/api\/agent\/sessions\/([^/]+)(?:\/(.+))?$/u.exec(path);
    const session = this.sessions.find((item) => item.sessionId === match?.[1]);
    if (!session) return fail("SESSION_NOT_FOUND");
    if (request.headers.authorization !== `Bearer ${session.agentToken}`)
      return fail("TOKEN_INVALID");
    if (session.ended) return fail(session.ended);
    const resource = match?.[2];
    if (request.method === "GET" && resource === "status")
      return {
        status: 200,
        body: {
          ok: true,
          sessionId: session.sessionId,
          ...(session.bound
            ? {
                projectId: this.editor.controller.project.id,
                contextRevision: "context-1",
                documentIds: ["main"],
              }
            : { projectId: BROWSER_LAUNCH_PENDING_PROJECT, documentIds: [] }),
          authorization: "active",
          editor: session.editor,
          observedAt: Date.now(),
          expiresAt: Date.now() + 1_800_000,
        },
      };
    if (request.method === "DELETE" && resource === "detached-editor") {
      // A dropped socket or a launch page still open keeps the session.
      if (
        session.editor === "attached" ||
        (!session.left && (session.bound || session.launch === "open"))
      )
        return { status: 409 };
      session.ended = "SESSION_REVOKED";
      return { status: 204 };
    }
    if (request.method === "DELETE" && resource === undefined) {
      session.ended = "SESSION_REVOKED";
      return { status: 204 };
    }
    if (request.method === "POST" && resource === "circuit") {
      if (session.interruptRead) {
        session.interruptRead = false;
        vi.advanceTimersByTime(4_000);
        return fail("EDITOR_DISCONNECTED");
      }
      return session.paused
        ? fail("SESSION_PAUSED")
        : { status: 200, body: this.editor.service.handle(body) };
    }
    return { status: 404, body: { error: "Not found" } };
  }
}

let relay: FakeRelay;
let directory: string;
let ticking: ReturnType<typeof setInterval>;

beforeEach(async () => {
  relay = new FakeRelay();
  await relay.start();
  directory = await mkdtemp(join(tmpdir(), "analog-tasks-"));
  // Each wait for the browser passes in a fraction of its real time.
  vi.useFakeTimers({ toFake: ["performance"] });
  ticking = setInterval(() => vi.advanceTimersByTime(1_000), 10);
});

afterEach(async () => {
  clearInterval(ticking);
  vi.useRealTimers();
  await relay.stop();
  await rm(directory, { recursive: true, force: true });
});

/**
 * One MCP process of this origin. A trusted device's page approves itself;
 * otherwise the test approves it as the person would.
 */
function mcpProcess(options: { trusted?: boolean; host?: string } = {}) {
  const pages: string[] = [];
  /** Whether each page carried this device's proof, which trust needs. */
  const proofs: boolean[] = [];
  const server = assembleServer({
    apiBaseUrl: relay.origin,
    connectorPath: join(directory, "connector.json"),
    openBrowser: async (url) => {
      pages.push(url);
      proofs.push((await launchPage(url)).includes('name="deviceProof"'));
      if (options.trusted) relay.approve();
    },
  });
  server.handler.onInitialize?.(options.host);
  const call = async (name: string, args: object) => {
    const result = await server.handler.callTool(name, args);
    const block = result.content[0];
    if (block?.type !== "text" || !block.text)
      throw new Error("Expected a tool receipt");
    return JSON.parse(block.text) as Record<string, any>;
  };
  return { pages, proofs, call };
}

const taskFiles = async () =>
  (await readdir(join(directory, "connector.json.tasks")).catch(() => []))
    .filter((name) => !name.endsWith(".tmp"))
    .sort();

/** A process other than this one, alive until stopped. */
async function otherProcess() {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
  await once(child, "spawn");
  return {
    pid: child.pid!,
    async exit() {
      child.kill();
      await once(child, "exit");
    },
  };
}

/** Hand every task lease in the directory to `pid`, as if it held them. */
async function holdTasks(pid: number) {
  const tasks = join(directory, "connector.json.tasks");
  for (const name of await readdir(tasks))
    if (name.endsWith(".lease"))
      await writeFile(join(tasks, name), JSON.stringify({ pid }));
}

it("keeps process status and explicit updates available across Web tasks", async () => {
  const agent = mcpProcess();
  const before = await agent.call("connection_status", { refresh: false });
  const { processId, auto } = before.runtime.update;
  const check = async (args: object) => {
    const status = await agent.call("connection_status", {
      refresh: false,
      ...args,
    });
    expect(status).toMatchObject({
      runtime: { apiOrigin: relay.origin, update: { launcher: false } },
    });
    expect(status).not.toHaveProperty("update");
    expect(
      await agent.call("connection_status", { ...args, update: true }),
    ).toMatchObject({
      update: { code: "LAUNCHER_ABSENT" },
      runtime: { apiOrigin: relay.origin, update: { launcher: false } },
    });
  };
  await check({});
  const { taskRef } = await agent.call("open_canvas", {});
  await check({ taskRef });
  relay.approve();
  expect(await agent.call("open_canvas", { taskRef })).toMatchObject({
    ok: true,
  });
  const second = await agent.call("open_canvas", { newTask: true });
  await check({});
  await check({ taskRef });
  await check({ taskRef: second.taskRef });
  expect(await agent.call("get_context", {})).toMatchObject({
    error: { code: "CANVAS_TASK_REQUIRED" },
  });
  expect(await agent.call("get_context", { taskRef })).toMatchObject({
    projectId: "project-1",
  });
  expect(relay.sessions).toHaveLength(2);
  expect(relay.latest.bound).toBe(false);
  relay.sessions[0]!.editor = "detached";
  expect(await agent.call("connection_status", { taskRef })).toMatchObject({
    taskState: "detached",
  });
  relay.sessions[0]!.ended = "SESSION_TAKEN_OVER";
  expect(await agent.call("connection_status", { taskRef })).toMatchObject({
    taskState: "ended",
  });
  relay.sessions[0]!.ended = "SESSION_REVOKED";
  expect(
    await agent.call("connection_status", { taskRef, update: true }),
  ).toMatchObject({
    taskState: "ended",
    lastErrorCode: "SESSION_REVOKED",
    update: { code: "LAUNCHER_ABSENT" },
  });
  expect(
    await agent.call("connection_status", { taskRef: randomUUID() }),
  ).toMatchObject({
    taskState: "unavailable",
    runtime: { update: { processId } },
  });
  expect(relay.reports).toEqual([
    { processId, auto },
    { processId, auto },
  ]);
});

it("waits for the original approval page while the relay accepts its launch, and opens another only once it lapsed", async () => {
  const agent = mcpProcess();
  const pending = await agent.call("open_canvas", {});
  expect(pending).toMatchObject({
    ok: false,
    task: "new",
    error: { code: "CANVAS_APPROVAL_PENDING" },
  });
  const { taskRef } = pending;
  // A retry well past the old 90 s grant keeps waiting for the same page.
  expect(await agent.call("open_canvas", { taskRef })).toMatchObject({
    ok: false,
    error: { code: "CANVAS_APPROVAL_PENDING" },
  });
  expect(agent.pages).toHaveLength(1);
  const retry = agent.call("open_canvas", { taskRef });
  relay.approve(relay.sessions[0]);
  expect(await retry).toMatchObject({
    ok: true,
    taskRef,
    sessionId: relay.sessions[0]!.sessionId,
  });
  expect(agent.pages).toHaveLength(1);

  // The page of another task closed before approval: its launch lapsed.
  const unapproved = await agent.call("open_canvas", { newTask: true });
  expect(agent.pages).toHaveLength(2);
  relay.latest.launch = "lapsed";
  const reopening = agent.call("open_canvas", {
    taskRef: unapproved.taskRef,
  });
  await vi.waitFor(() => expect(agent.pages).toHaveLength(3));
  relay.approve();
  expect(await reopening).toMatchObject({
    ok: true,
    taskRef: unapproved.taskRef,
    sessionId: relay.latest.sessionId,
  });
});

it("passes the relay's update step on when the site refuses this adapter", async () => {
  relay.adapterOutdated = true;
  const serverName = agentMcpServerName(relay.origin);
  const site = join(directory, "origins", serverName);
  const store = join(directory, "store", "9.0.0-" + "b".repeat(12));
  await mkdir(site, { recursive: true });
  await mkdir(store, { recursive: true });
  await writeFile(join(store, "analog-canvas-mcp.mjs"), "");
  await writeFile(
    join(site, "current.json"),
    JSON.stringify({ version: "9.0.0", sha256: "b".repeat(64) }),
  );
  vi.stubGlobal("analogCanvasLauncher", {
    root: directory,
    serverName,
    origin: relay.origin,
    loaded: {
      pointer: "current",
      version: AGENT_MCP_VERSION,
      sha256: "a".repeat(64),
    },
  });
  try {
    const agent = mcpProcess({ trusted: true });
    const refused = await agent.call("open_canvas", {});
    expect(refused).toMatchObject({
      ok: false,
      error: {
        code: "ADAPTER_UPDATE_REQUIRED",
        message: agentTransportErrorMessage("ADAPTER_UPDATE_REQUIRED"),
        category: "request-rejected",
        nextAction: UPDATE_STEP,
      },
    });
    expect(refused.error.message).not.toContain("Retry with the same taskRef");
    const result = await agent.call("connection_status", {
      update: true,
      taskRef: refused.taskRef,
      refresh: false,
    });
    expect(result.update).toMatchObject({ code: "UP_TO_DATE" });
    expect(result.runtime.update).toMatchObject({
      running: { version: AGENT_MCP_VERSION },
      next: { version: "9.0.0" },
      minimumVersion: "9.0.0",
      remedy: "new-conversation",
    });
    expect(relay.sessions).toHaveLength(1);
    expect(relay.latest.agentToken).toBe("");
    expect(relay.reports).toEqual([
      expect.objectContaining({ processId: result.runtime.update.processId }),
    ]);
    expect(agent.pages).toHaveLength(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("says which session limit refused a new task and how to free a slot (#2830)", async () => {
  relay.sessionLimit =
    "This network already has 10 Canvas tasks waiting for approval. Approve or close one of their browser pages, or wait: an unapproved task lapses within 30 minutes.";
  const agent = mcpProcess({ trusted: true });
  const refused = await agent.call("open_canvas", {});
  expect(refused).toMatchObject({
    ok: false,
    error: { code: "AGENT_SESSION_LIMIT", message: relay.sessionLimit },
  });
  expect(agent.pages).toHaveLength(0);
});

it("keeps a reloaded task through a slow interrupted Project read", async () => {
  const agent = mcpProcess({ trusted: true });
  const opened = await agent.call("open_canvas", {});
  clearInterval(ticking);
  relay.latest.interruptRead = true;
  const resumed = await agent.call("open_canvas", { taskRef: opened.taskRef });
  expect(resumed).toMatchObject({
    ok: true,
    taskRef: opened.taskRef,
    sessionId: opened.sessionId,
    browser: "reused",
    projectRead: "ready",
  });
  expect(agent.pages).toHaveLength(1);
  expect(relay.sessions).toHaveLength(1);
});

it("asks to retry a paused task once the user resumes the Agent", async () => {
  const agent = mcpProcess({ trusted: true });
  const opened = await agent.call("open_canvas", {});
  relay.latest.paused = true;
  const paused = await agent.call("open_canvas", { taskRef: opened.taskRef });
  expect(paused).toMatchObject({
    ok: false,
    authorization: "paused",
    error: { code: "SESSION_PAUSED", category: "request-rejected" },
  });
  expect(paused.error.message).toContain(
    "Retry with the same taskRef once the user resumes the Agent.",
  );
  relay.latest.paused = false;
  expect(
    await agent.call("open_canvas", { taskRef: opened.taskRef }),
  ).toMatchObject({ ok: true, taskRef: opened.taskRef });
});

it("reuses this process's task, and resumes it in a new process once its holder exited, saying which host left it", async () => {
  const first = mcpProcess({ trusted: true, host: "codex-mcp-client\n" });
  const opened = await first.call("open_canvas", {});
  expect(opened).toMatchObject({
    ok: true,
    task: "new",
    browser: "opened",
    projectRead: "ready",
  });
  expect(opened).not.toHaveProperty("resumedFrom");
  const reused = await first.call("open_canvas", {});
  expect(reused).toMatchObject({
    ok: true,
    task: "reused",
    taskRef: opened.taskRef,
    sessionId: opened.sessionId,
    context: { projectId: "project-1", revision: expect.any(Number) },
  });
  expect(reused).not.toHaveProperty("resumedFrom");
  expect(first.pages).toHaveLength(1);

  const holder = await otherProcess();
  await holdTasks(holder.pid);
  await holder.exit();
  const next = mcpProcess({ trusted: true, host: "claude-code" });
  const resumed = await next.call("open_canvas", {});
  expect(resumed).toMatchObject({
    ok: true,
    task: "resumed",
    taskRef: opened.taskRef,
    sessionId: opened.sessionId,
    context: { projectId: "project-1", revision: expect.any(Number) },
    resumedFrom: { host: "codex-mcp-client" },
  });
  expect(Date.parse(resumed.resumedFrom.lastUsedAt)).not.toBeNaN();
  const observation = await next.call("connection_status", {
    taskRef: opened.taskRef,
    update: true,
  });
  expect(observation).toMatchObject({
    sessionId: resumed.sessionId,
    taskState: "ready",
    update: { code: "LAUNCHER_ABSENT" },
  });
  expect(relay.reports.at(-1)).toMatchObject({
    processId: observation.runtime.update.processId,
  });
  expect(next.pages).toHaveLength(0);
  expect(
    await next.call("get_context", { taskRef: opened.taskRef }),
  ).toMatchObject({ projectId: "project-1" });
});

it("lets a just-installed CLI open a Canvas task in one command and work in it from the next", async () => {
  const pages: string[] = [];
  /** One `--http` command: a short-lived process of its own. */
  const command = async (name: string, args: object) => {
    const session = createOperationSession(
      {
        apiBaseUrl: relay.origin,
        connectorPath: join(directory, "connector.json"),
        openBrowser: async (url) => {
          pages.push(url);
          await launchPage(url);
        },
      },
      { shortLived: true },
    );
    try {
      const result = (await runHttpCommand(
        { toolSession: session },
        name,
        JSON.stringify(args),
      )) as { content: { text: string }[] };
      return JSON.parse(result.content[0]!.text) as Record<string, any>;
    } finally {
      // The command's process exits, and its task lease with it.
      session.webTasks?.releaseSync();
      session.updates?.stop();
    }
  };
  const pending = await command("open_canvas", {});
  expect(pending).toMatchObject({
    ok: false,
    task: "new",
    error: { code: "CANVAS_APPROVAL_PENDING" },
  });
  expect(pages).toHaveLength(1);
  relay.approve();
  expect(
    await command("open_canvas", { taskRef: pending.taskRef }),
  ).toMatchObject({
    ok: true,
    task: "resumed",
    taskRef: pending.taskRef,
    context: { projectId: "project-1" },
  });
  expect(
    await command("get_context", { taskRef: pending.taskRef }),
  ).toMatchObject({ projectId: "project-1" });
  expect(pages).toHaveLength(1);
});

it("answers a task a running process holds as held, opens this process's own instead, and a new task on request", async () => {
  const first = mcpProcess({ trusted: true });
  const opened = await first.call("open_canvas", {});
  const holder = await otherProcess();
  try {
    await holdTasks(holder.pid);
    const second = mcpProcess({ trusted: true });
    const held = await second.call("open_canvas", { taskRef: opened.taskRef });
    expect(held).toMatchObject({
      ok: false,
      error: {
        code: "CANVAS_TASK_HELD",
        message: expect.stringContaining(`pid ${holder.pid}`),
      },
    });
    expect(held.error.message).toContain("open_canvas({})");
    expect(held.error.message).toContain("only for independent work");
    expect(
      await second.call("get_context", { taskRef: opened.taskRef }),
    ).toMatchObject({ ok: false, error: { code: "CANVAS_TASK_HELD" } });
    const own = await second.call("open_canvas", {});
    expect(own).toMatchObject({ ok: true, task: "new" });
    expect(own.taskRef).not.toBe(opened.taskRef);
    expect(second.pages).toHaveLength(1);
    expect(
      await second.call("open_canvas", { taskRef: randomUUID() }),
    ).toMatchObject({ ok: false, error: { code: "CANVAS_TASK_NOT_FOUND" } });
  } finally {
    await holder.exit();
  }
  const fresh = await first.call("open_canvas", { newTask: true });
  expect(fresh).toMatchObject({ ok: true, task: "new" });
  expect(fresh.taskRef).not.toBe(opened.taskRef);
  expect(first.pages).toHaveLength(2);
  // An older adapter's approval:"once" asks for a new task, as newTask does,
  // with this device's proof, so a trusted device is not asked again.
  const legacy = await first.call("open_canvas", { approval: "once" });
  expect(legacy).toMatchObject({ ok: true, task: "new" });
  expect([opened.taskRef, fresh.taskRef]).not.toContain(legacy.taskRef);
  expect(first.pages).toHaveLength(3);
  expect(first.proofs).toEqual([true, true, true]);
});

it("keeps the tab through a dropped socket and opens another only once the relay confirms it left", async () => {
  const agent = mcpProcess({ trusted: true });
  const opened = await agent.call("open_canvas", {});
  relay.latest.editor = "detached";
  expect(await agent.call("open_canvas", {})).toMatchObject({
    ok: false,
    task: "reused",
    error: { code: "EDITOR_OFFLINE" },
  });
  expect(agent.pages).toHaveLength(1);
  relay.latest.left = true;
  const reopened = await agent.call("open_canvas", {});
  expect(reopened).toMatchObject({
    ok: true,
    task: "reused",
    taskRef: opened.taskRef,
    browser: "opened",
    recovery: "previous-project-unconfirmed",
  });
  expect(reopened.sessionId).not.toBe(opened.sessionId);
  expect(agent.pages).toHaveLength(2);
});

it("forgets the record of a task whose session was revoked or expired", async () => {
  const agent = mcpProcess({ trusted: true });
  const revoked = await agent.call("open_canvas", {});
  expect(await taskFiles()).toEqual(
    [".connector.json", ".connector.json.lease", ".task.json"].map(
      (suffix) => revoked.taskRef + suffix,
    ),
  );
  relay.latest.ended = "SESSION_REVOKED";
  expect(
    await agent.call("open_canvas", { taskRef: revoked.taskRef }),
  ).toMatchObject({ ok: false, error: { code: "SESSION_REVOKED" } });
  expect(await taskFiles()).toEqual([]);

  const expired = await agent.call("open_canvas", { newTask: true });
  const holder = await otherProcess();
  await holdTasks(holder.pid);
  await holder.exit();
  relay.latest.ended = "SESSION_EXPIRED";
  const next = mcpProcess({ trusted: true });
  const own = await next.call("open_canvas", {});
  expect(own).toMatchObject({ ok: true, task: "new" });
  expect(await taskFiles()).not.toContain(`${expired.taskRef}.task.json`);
});
