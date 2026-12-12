// The workspace Agent provider as the editor uses it, with the Agent
// runtime's chunk load as the one scripted boundary (#1673). The runtime
// itself is the real one; the relay's answers are scripted at fetch, and
// React runs against a minimal stand-in for the page's DOM.
import { act, useMemo } from "react";
import type { Root } from "react-dom/client";
import { createEmptyProject } from "@icm/model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorDocumentController } from "../document/document-controller";
import { loadAgentRuntime, type AgentRuntime } from "./agent-runtime-loader";
import * as runtimeFixture from "./agent-runtime";
import { AGENT_SESSION_RECOVERY_STORAGE_KEY } from "./session-recovery-presence";
import type { UseAgentSessionResult } from "./use-agent-session";
import { copyWorkspaceCell, workspaceResponses } from "./workspace-copy";
import {
  useEditorAgentSession,
  useWorkspaceAgentRuntime,
  WorkspaceAgentProvider,
} from "./workspace-agent";

vi.mock("./agent-runtime-loader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-runtime-loader")>()),
  loadAgentRuntime: vi.fn(),
  loadedAgentRuntime: () => null,
}));

// Compile the real fixture before test timing starts. The scripted loader
// below still controls whether and when the provider receives the runtime.
const realRuntime = async () => runtimeFixture;
const project = createEmptyProject("project-main", "Main");
const backgroundProject = createEmptyProject("project-background", "Other");

/** A sessionStorage the test can read back. */
class MemoryStorage {
  readonly values = new Map<string, string>();
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
}

/** A relay socket that never opens: the tests stop at the claim. */
class ClosedSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 0;
  addEventListener(_type: string, _listener: (event: unknown) => void) {}
  removeEventListener() {}
  send(_data: string) {}
  close() {
    this.readyState = 3;
  }
}

/** A relay socket the test opens and speaks through. */
class ScriptedSocket extends ClosedSocket {
  static readonly opened: ScriptedSocket[] = [];
  private readonly listeners = new Map<
    string,
    Array<(event: unknown) => void>
  >();
  /** Each message the editor sent, parsed. */
  readonly sent: Array<Record<string, unknown>> = [];
  constructor() {
    super();
    ScriptedSocket.opened.push(this);
  }
  override send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  override addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event: unknown = {}) {
    if (type === "open") this.readyState = 1;
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

let storage: MemoryStorage;
let sessionCreations: number;
let root: Root | null;
let seen: {
  session: UseAgentSessionResult | null;
  /** The active and background working copies, once the runtime is there. */
  controllers?: {
    main: EditorDocumentController;
    behind: EditorDocumentController;
  };
};
/** The browser's account as `/api/auth/me` reads it; undefined is unreadable. */
let signedIn: string | null | undefined;
/** Fire an event on the page, as the browser does. */
let dispatchPageEvent: (type: string) => void;

function relay(input: RequestInfo | URL, init?: RequestInit) {
  const url = String(input);
  if (url === "/api/agent/sessions" && init?.method === "POST") {
    sessionCreations += 1;
    return Promise.resolve(
      new Response(
        JSON.stringify({
          ok: true,
          session: {
            sessionId: `session-${sessionCreations}`,
            editorSecret: "editor-secret",
            claimCode: `CLAIM-${sessionCreations}`,
            claimExpiresAt: Date.now() + 600_000,
            expiresAt: Date.now() + 3_600_000,
          },
        }),
        { status: 201, headers: { date: new Date().toUTCString() } },
      ),
    );
  }
  return Promise.resolve(new Response("{}", { status: 503 }));
}

beforeEach(() => {
  storage = new MemoryStorage();
  sessionCreations = 0;
  seen = { session: null };
  signedIn = "ada";
  root = null;
  const listeners = new Map<string, Set<() => void>>();
  dispatchPageEvent = (type) => {
    for (const listener of listeners.get(type) ?? []) listener();
  };
  const page = {
    location: { href: "http://127.0.0.1/editor", search: "" },
    sessionStorage: storage,
    HTMLIFrameElement: class {},
    addEventListener(type: string, listener: () => void) {
      listeners.set(type, new Set([...(listeners.get(type) ?? []), listener]));
    },
    removeEventListener(type: string, listener: () => void) {
      listeners.get(type)?.delete(listener);
    },
    setInterval,
    clearInterval,
  };
  const document = {
    nodeType: 9,
    activeElement: null,
    visibilityState: "visible",
    defaultView: page,
    addEventListener() {},
    removeEventListener() {},
  };
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", document);
  vi.stubGlobal("HTMLIFrameElement", page.HTMLIFrameElement);
  vi.stubGlobal("WebSocket", ClosedSocket);
  vi.stubGlobal("fetch", vi.fn(relay));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // The chunk failure is logged for diagnosis; the test reads the panel.
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(loadAgentRuntime).mockReset();
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * The editor's part: build hosts once the runtime is there, and bind them.
 * A second working copy, `background`, stays open behind the active tab.
 */
function Editor() {
  const runtime = useWorkspaceAgentRuntime();
  const hosts = useMemo(() => {
    if (!runtime) return null;
    const controller = new EditorDocumentController(project);
    const host = new runtime.BrowserAgentHost(controller);
    const behind = new EditorDocumentController(backgroundProject);
    seen.controllers = { main: controller, behind };
    const projectHost = new runtime.BrowserAgentProjectHost({
      // Copies from the active tab into the one behind it.
      workspace: async (request) => {
        const { fail, success } = workspaceResponses(request.requestId);
        if (request.request.action !== "copy")
          return success({
            action: "list",
            activeWorkspaceId: "tab-1",
            projects: [],
          });
        const copied = copyWorkspaceCell(
          request.request,
          controller,
          behind,
          await import("../features/clipboard/project-copy"),
        );
        return "error" in copied
          ? fail(copied.error.code, copied.error.message)
          : success(copied.result);
      },
      getProjectSessionId: () => controller.projectSessionId,
      getProject: () => controller.project,
      getActiveDocumentId: () => controller.document.id,
      commitProjectStructure: (next, active) =>
        host.commitProjectStructure(next, active),
      dispatchProjectTransaction: (request) =>
        host.dispatchProjectTransaction(request),
    });
    const background = new runtime.BrowserAgentHost(behind);
    return { host, projectHost, background };
  }, [runtime]);
  seen.session = useEditorAgentSession(
    hosts
      ? {
          enabled: true,
          recover: true,
          project,
          projectSessionId: "tab-1",
          host: hosts.host,
          projectHost: hosts.projectHost,
          resolveWorkspace: (workspaceId) =>
            workspaceId === "background" ? { host: hosts.background } : null,
          signedInAccount: async () => signedIn,
          workspaceProjectId: (workspaceId) =>
            workspaceId === "background" ? backgroundProject.id : null,
        }
      : null,
  );
  return null;
}

async function openEditor() {
  const container = {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
    removeEventListener() {},
  };
  const { createRoot } = await import("react-dom/client");
  root = createRoot(container as unknown as Element);
  await act(async () =>
    root!.render(
      <WorkspaceAgentProvider enabled>
        <Editor />
      </WorkspaceAgentProvider>,
    ),
  );
}

/** What the Connect Agent control does on a session that is not connected. */
async function clickConnect() {
  await act(async () => void seen.session!.newConnection());
}

/** Let loads, effects and the relay's answers run. */
async function settle(until: () => void) {
  await vi.waitFor(async () => {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    until();
  });
}

function deferredRuntime() {
  let release!: () => Promise<void>;
  vi.mocked(loadAgentRuntime).mockImplementationOnce(
    () =>
      new Promise<AgentRuntime>((resolve) => {
        release = async () => resolve(await realRuntime());
      }),
  );
  return () => release();
}

describe("workspace Agent provider (#1673)", () => {
  it("loads nothing for an editor that is not connecting", async () => {
    await openEditor();
    expect(seen.session).toMatchObject({
      status: "idle",
      pendingOperation: null,
      error: null,
    });
    expect(loadAgentRuntime).not.toHaveBeenCalled();
  });

  it("loads the runtime on Connect Agent and connects once the editor binds", async () => {
    const release = deferredRuntime();
    await openEditor();
    await clickConnect();
    // Preparing, as the moment Connect started a connection before.
    expect(seen.session).toMatchObject({
      status: "creating",
      pendingOperation: "creating",
    });
    expect(loadAgentRuntime).toHaveBeenCalledOnce();
    await act(release);
    await settle(() => expect(seen.session!.claimCode).toBe("CLAIM-1"));
    expect(sessionCreations).toBe(1);
    expect(seen.session!.status).not.toBe("idle");
  });

  it("stops showing the Claim once an Agent redeemed it", async () => {
    vi.stubGlobal("WebSocket", ScriptedSocket);
    ScriptedSocket.opened.length = 0;
    vi.mocked(loadAgentRuntime).mockImplementationOnce(realRuntime);
    await openEditor();
    await clickConnect();
    await settle(() => expect(seen.session!.claimCode).toBe("CLAIM-1"));
    await settle(() => expect(ScriptedSocket.opened).toHaveLength(1));
    const socket = ScriptedSocket.opened[0]!;
    await act(async () => socket.emit("open"));
    await act(async () =>
      socket.emit("message", {
        data: JSON.stringify({
          protocolVersion: "1.0",
          sessionId: "session-1",
          messageId: "ready-1",
          requestId: "event-ready-1",
          sentAt: new Date().toISOString(),
          kind: "event",
          payload: { type: "session.ready", sessionId: "session-1" },
        }),
      }),
    );
    await settle(() =>
      expect(seen.session).toMatchObject({
        claimCode: null,
        claimExpiresAt: null,
      }),
    );
    expect(seen.session!.status).not.toBe("waiting-for-agent");
  });

  it("shows the adapter release the relay refused until a release pairs (#2812)", async () => {
    vi.stubGlobal("WebSocket", ScriptedSocket);
    ScriptedSocket.opened.length = 0;
    vi.mocked(loadAgentRuntime).mockImplementationOnce(realRuntime);
    await openEditor();
    await clickConnect();
    await settle(() => expect(ScriptedSocket.opened).toHaveLength(1));
    const socket = ScriptedSocket.opened[0]!;
    await act(async () => socket.emit("open"));
    const adapterEvent = async (id: string, payload: object) =>
      act(async () =>
        socket.emit("message", {
          data: JSON.stringify({
            protocolVersion: "1.0",
            sessionId: "session-1",
            messageId: id,
            requestId: `event-${id}`,
            sentAt: new Date().toISOString(),
            kind: "event",
            payload: {
              type: "agent.adapter",
              sessionId: "session-1",
              ...payload,
            },
          }),
        }),
      );
    await adapterEvent("refused", { version: "0.17.90", required: "0.17.120" });
    await settle(() =>
      expect(seen.session).toMatchObject({
        claimCode: "CLAIM-1",
        adapterRefusal: { version: "0.17.90", required: "0.17.120" },
        // Nothing paired: Publish advice still sees no adapter.
        adapterVersion: null,
      }),
    );
    await adapterEvent("paired", { version: "0.17.138" });
    await settle(() =>
      expect(seen.session).toMatchObject({
        adapterRefusal: null,
        adapterVersion: "0.17.138",
      }),
    );
  });

  it("tells the relay which Project an Agent request changed, again on a same-ID retry (#2793)", async () => {
    vi.stubGlobal("WebSocket", ScriptedSocket);
    ScriptedSocket.opened.length = 0;
    vi.mocked(loadAgentRuntime).mockImplementationOnce(realRuntime);
    await openEditor();
    await clickConnect();
    await settle(() => expect(ScriptedSocket.opened).toHaveLength(1));
    const socket = ScriptedSocket.opened[0]!;
    await act(async () => socket.emit("open"));
    await settle(() =>
      expect(socket.sent.some((message) => message.contextRevision)).toBe(true),
    );
    const contextRevision = socket.sent.find(
      (message) => message.contextRevision,
    )!.contextRevision;
    /** The relay forwards a request; the editor's replies to it so far. */
    const forward = async (
      kind: "circuit-request" | "project-request",
      payload: { requestId: string } & Record<string, unknown>,
      workspaceId?: string,
    ) => {
      const replies = () =>
        socket.sent.filter(
          (message) =>
            message.requestId === payload.requestId &&
            String(message.kind).endsWith("-response"),
        );
      const before = replies().length;
      await act(async () =>
        socket.emit("message", {
          data: JSON.stringify({
            protocolVersion: "1.0",
            sessionId: "session-1",
            messageId: crypto.randomUUID(),
            requestId: payload.requestId,
            sentAt: new Date().toISOString(),
            kind,
            ...(workspaceId ? { workspaceId } : { contextRevision }),
            payload: { apiVersion: "3.0", ...payload },
          }),
        }),
      );
      await settle(() => expect(replies()).toHaveLength(before + 1));
      return replies().at(-1)! as {
        edit?: unknown;
        payload: Record<string, unknown>;
      };
    };
    const place = (requestId: string, documentId: string) => ({
      requestId,
      operation: "transact",
      documentId,
      transactionId: `tx-${requestId}`,
      expectedRevision: 0,
      edits: [
        {
          kind: "add_instance",
          instance: {
            id: "r1",
            reference: "R1",
            symbolId: "resistor",
            placement: {
              position: { x: 100, y: 100 },
              rotation: 0,
              mirror: "none",
            },
            netlist: { parameters: { value: "1k" } },
          },
        },
      ],
    });

    const read = await forward("circuit-request", {
      requestId: "read",
      operation: "snapshot",
      documentId: project.topDocumentId,
    });
    expect(read.payload).toMatchObject({ ok: true });
    expect(read).not.toHaveProperty("edit");
    const placed = await forward(
      "circuit-request",
      place("place", project.topDocumentId),
    );
    expect(placed.payload).toMatchObject({ ok: true, applied: true });
    expect(placed.edit).toEqual({ projectId: "project-main" });
    // The reply was lost; the relay sends the same request again.
    const retried = await forward(
      "circuit-request",
      place("place", project.topDocumentId),
    );
    expect(retried.payload).toEqual(placed.payload);
    expect(retried.edit).toEqual({ projectId: "project-main" });
    // A request on the working copy behind the active tab names that copy.
    const behind = await forward(
      "circuit-request",
      place("behind", backgroundProject.topDocumentId),
      "background",
    );
    expect(behind.payload).toMatchObject({ ok: true, applied: true });
    expect(behind.edit).toEqual({ projectId: "project-background" });

    const code = await forward("project-request", {
      requestId: "read-code",
      operation: "read-project-code",
    });
    const projectCode = JSON.parse(String(code.payload.projectCode));
    projectCode.documents[0].name = "Bias";
    const replace = {
      requestId: "replace-code",
      operation: "replace-project-code",
      expectedStructureRevision: code.payload.structureRevision,
      projectCode: JSON.stringify(projectCode),
    };
    vi.stubGlobal("confirm", () => true);
    const replaced = await forward("project-request", replace);
    expect(replaced.payload).toMatchObject({ ok: true, applied: true });
    expect(replaced.edit).toEqual({ projectId: "project-main" });
    // A Project write keeps no result, only the report.
    const again = await forward("project-request", replace);
    expect(again.payload).toMatchObject({
      ok: false,
      error: { code: "REQUEST_RESULT_UNAVAILABLE" },
    });
    expect(again.edit).toEqual({ projectId: "project-main" });

    // A copy between open Projects names the Project it copied into.
    const listed = await forward("project-request", {
      requestId: "list",
      operation: "workspace",
      request: { action: "list" },
    });
    expect(listed.payload).toMatchObject({ ok: true });
    expect(listed).not.toHaveProperty("edit");
    const { main: source, behind: target } = seen.controllers!;
    const copied = await forward("project-request", {
      requestId: "copy",
      operation: "workspace",
      request: {
        action: "copy",
        sourceWorkspaceId: "tab-1",
        sourceDocumentId: project.topDocumentId,
        sourceRevision: source.document.revision,
        sourceStructureRevision: source.project.structureRevision,
        targetWorkspaceId: "background",
        targetDocumentId: backgroundProject.topDocumentId,
        expectedStructureRevision: target.project.structureRevision,
        expectedRevision: target.document.revision,
        offset: { x: 50, y: 0 },
      },
    });
    expect(copied.payload).toMatchObject({
      ok: true,
      result: { action: "copy" },
    });
    expect(copied.edit).toEqual({ projectId: "project-background" });
  });

  it("shows a runtime that could not load, then retries on the next click", async () => {
    vi.mocked(loadAgentRuntime).mockRejectedValueOnce(
      new TypeError("Failed to fetch dynamically imported module"),
    );
    await openEditor();
    await clickConnect();
    await settle(() =>
      expect(seen.session).toMatchObject({
        status: "idle",
        pendingOperation: null,
        error: expect.stringContaining("The Agent connection could not load"),
      }),
    );
    expect(sessionCreations).toBe(0);

    vi.mocked(loadAgentRuntime).mockImplementationOnce(realRuntime);
    await clickConnect();
    expect(seen.session).toMatchObject({ status: "creating", error: null });
    await settle(() => expect(seen.session!.claimCode).toBe("CLAIM-1"));
    expect(sessionCreations).toBe(1);
  });

  it("starts no connection when cancelled while preparing", async () => {
    const release = deferredRuntime();
    await openEditor();
    await clickConnect();
    expect(seen.session!.status).toBe("creating");
    // Cancel connection.
    await act(async () => void seen.session!.revoke());
    expect(seen.session).toMatchObject({
      status: "idle",
      pendingOperation: null,
    });
    await act(release);
    await settle(() => expect(seen.session!.status).toBe("idle"));
    expect(sessionCreations).toBe(0);
  });

  it("resumes a saved session rather than replacing it when Connect loads the runtime", async () => {
    const saved = {
      version: 1,
      sessionId: "saved-session",
      editorSecret: "editor-secret",
      projectId: "project-main",
      projectSessionId: "tab-1",
      scopes: ["circuit.snapshot"],
      expiresAt: Date.now() + 3_600_000,
    };
    storage.setItem(AGENT_SESSION_RECOVERY_STORAGE_KEY, JSON.stringify(saved));
    // The load the saved session starts as the page opens fails.
    vi.mocked(loadAgentRuntime).mockRejectedValueOnce(
      new TypeError("Failed to fetch dynamically imported module"),
    );
    await openEditor();
    await settle(() =>
      expect(seen.session!.error).toContain(
        "The Agent connection could not load",
      ),
    );

    vi.mocked(loadAgentRuntime).mockImplementationOnce(realRuntime);
    await clickConnect();
    await settle(() => expect(seen.session!.status).toBe("reconnecting"));
    // Let the bound editor's effects and the resume run their course.
    for (let tick = 0; tick < 5; tick++) await settle(() => {});
    expect(seen.session!.status).toBe("reconnecting");
    expect(sessionCreations).toBe(0);
    expect(
      JSON.parse(storage.getItem(AGENT_SESSION_RECOVERY_STORAGE_KEY)!),
    ).toMatchObject({ sessionId: "saved-session" });
  });

  /** A saved task the tab resumes, its relay answering every control. */
  async function resumeTask(trustedAccount?: string) {
    storage.setItem(
      AGENT_SESSION_RECOVERY_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        sessionId: "saved-session",
        editorSecret: "editor-secret",
        projectId: "project-main",
        projectSessionId: "tab-1",
        scopes: ["circuit.snapshot", "project.import"],
        expiresAt: Date.now() + 3_600_000,
        ...(trustedAccount ? { trustedAccount } : {}),
      }),
    );
    const fetchRelay = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === "/api/agent/sessions/saved-session/control"
        ? Promise.resolve(Response.json({ ok: true, status: "revoked" }))
        : relay(input, init),
    );
    vi.stubGlobal("fetch", fetchRelay);
    vi.stubGlobal("WebSocket", ScriptedSocket);
    ScriptedSocket.opened.length = 0;
    vi.mocked(loadAgentRuntime).mockImplementationOnce(realRuntime);
    await openEditor();
    await settle(() => expect(ScriptedSocket.opened).toHaveLength(1));
    const socket = ScriptedSocket.opened[0]!;
    await act(async () => socket.emit("open"));
    await settle(() =>
      expect(socket.sent.some((message) => message.contextRevision)).toBe(true),
    );
    const contextRevision = socket.sent.find(
      (message) => message.contextRevision,
    )!.contextRevision;
    /** The relay forwards a Project request; the editor's reply, if any. */
    const listProjects = async (requestId: string) => {
      await act(async () =>
        socket.emit("message", {
          data: JSON.stringify({
            protocolVersion: "1.0",
            sessionId: "saved-session",
            messageId: crypto.randomUUID(),
            requestId,
            sentAt: new Date().toISOString(),
            kind: "project-request",
            contextRevision,
            payload: {
              apiVersion: "3.0",
              requestId,
              operation: "workspace",
              request: { action: "list" },
            },
          }),
        }),
      );
      for (let tick = 0; tick < 3; tick++) await settle(() => {});
      return socket.sent.find(
        (message) =>
          message.requestId === requestId &&
          message.kind === "project-response",
      ) as { payload: Record<string, unknown> } | undefined;
    };
    const controls = () =>
      fetchRelay.mock.calls
        .filter(([input]) => String(input).endsWith("/control"))
        .map(([, init]) => JSON.parse(String(init?.body)).action as string);
    return { listProjects, controls };
  }

  it.each([
    ["a trusted", "ada"],
    ["a once-approved", undefined],
  ] as const)(
    "keeps %s task working with the account, then ends only a trusted one when another account signs in (#2827)",
    async (_kind, trustedAccount) => {
      const task = await resumeTask(trustedAccount);
      // Account operations run while the browser keeps the trusting account.
      expect((await task.listProjects("before"))?.payload).toMatchObject({
        ok: true,
      });
      expect(seen.session!.status).not.toBe("revoked");

      // Another account signs in, here or in another tab.
      signedIn = "grace";
      await act(async () => dispatchPageEvent("focus"));
      if (trustedAccount) {
        await settle(() => expect(seen.session!.status).toBe("revoked"));
        expect(task.controls()).toEqual(["account-changed"]);
        expect(seen.session!.error).toContain("still trusted");
        expect(storage.getItem(AGENT_SESSION_RECOVERY_STORAGE_KEY)).toBeNull();
      } else {
        for (let tick = 0; tick < 3; tick++) await settle(() => {});
        expect(seen.session!.status).not.toBe("revoked");
        expect(task.controls()).toEqual([]);
        expect((await task.listProjects("after"))?.payload).toMatchObject({
          ok: true,
        });
      }
    },
  );

  it("ends a trusted task whose browser signed out before an account request runs (#2827)", async () => {
    const task = await resumeTask("ada");
    signedIn = null;
    // The Agent's request finds the account gone and never runs.
    expect(await task.listProjects("signed-out")).toBeUndefined();
    await settle(() => expect(seen.session!.status).toBe("revoked"));
    expect(task.controls()).toEqual(["account-changed"]);
  });

  it("keeps a trusted task while the signed-in account cannot be read (#2827)", async () => {
    const task = await resumeTask("ada");
    signedIn = undefined;
    // A failed read does not establish that the account changed.
    expect((await task.listProjects("unreadable"))?.payload).toMatchObject({
      ok: true,
    });
    expect(seen.session!.status).not.toBe("revoked");
    expect(task.controls()).toEqual([]);
  });

  it("stops trusting the device from its trusted tab, which ends the task", async () => {
    storage.setItem(
      AGENT_SESSION_RECOVERY_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        sessionId: "saved-session",
        editorSecret: `proof-${crypto.randomUUID()}`,
        projectId: "project-main",
        projectSessionId: "tab-1",
        scopes: ["circuit.snapshot"],
        expiresAt: Date.now() + 3_600_000,
        trustedAccount: "ada",
      }),
    );
    let refuse = true;
    const fetchRelay = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === "/api/agent/sessions/saved-session/control"
        ? Promise.resolve(
            refuse
              ? new Response(null, { status: 503 })
              : Response.json({ ok: true, status: "revoked" }),
          )
        : relay(input, init),
    );
    vi.stubGlobal("fetch", fetchRelay);
    vi.stubGlobal("WebSocket", ScriptedSocket);
    ScriptedSocket.opened.length = 0;
    vi.mocked(loadAgentRuntime).mockImplementationOnce(realRuntime);
    await openEditor();
    await settle(() => expect(ScriptedSocket.opened).toHaveLength(1));
    await act(async () => ScriptedSocket.opened[0]!.emit("open"));
    expect(seen.session!.trustedDevice).toBe(true);

    // A relay that cannot change the trust leaves the task running.
    await act(async () => seen.session!.untrustDevice());
    expect(seen.session!.error).toContain("Settings › Agent access");
    expect(seen.session!.status).not.toBe("revoked");
    refuse = false;
    await act(async () => seen.session!.untrustDevice());
    expect(fetchRelay).toHaveBeenCalledWith(
      "/api/agent/sessions/saved-session/control",
      expect.objectContaining({ body: '{"action":"untrust-device"}' }),
    );
    expect(seen.session!.status).toBe("revoked");
    expect(seen.session!.error).toBeNull();
    expect(storage.getItem(AGENT_SESSION_RECOVERY_STORAGE_KEY)).toBeNull();
  });
});
