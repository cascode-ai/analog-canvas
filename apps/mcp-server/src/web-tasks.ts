import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  AGENT_MCP_VERSION,
  AgentSessionScopeSchema,
  AgentTransportErrorResponseSchema,
  agentSiteSessionId,
  agentTransportErrorMessage,
} from "@icm/agent-adapter";
import {
  BROWSER_LAUNCH_GRANT_PREFIX,
  BROWSER_LAUNCH_PENDING_PROJECT,
} from "@icm/agent-adapter/browser-launch";
import {
  AgentHttpClient,
  AgentSessionClient,
  AgentSessionError,
} from "@icm/agent-client";
import {
  handOffToBrowser,
  openSystemBrowser,
  type BrowserOpener,
} from "./browser-launch.js";
import type { OperationSession } from "./operation-session.js";
import { browserDeviceProof } from "./browser-device.js";
import type { TaskRecords } from "./task-records.js";
import { currentToolCall } from "./tool-call-statistics.js";

/** A fresh observation can supersede the last open without changing its binding. */
export function observedTaskState(
  task: ReturnType<WebTasks["observation"]> | undefined,
  status: { state: string; lastErrorCode: string | null } | undefined,
) {
  if (!task?.client || !status) return task?.state ?? "unavailable";
  if (
    status.state === "revoked" ||
    [
      "SESSION_REVOKED",
      "SESSION_EXPIRED",
      "SESSION_TAKEN_OVER",
      "SESSION_NOT_FOUND",
    ].includes(status.lastErrorCode ?? "")
  )
    return "ended";
  if (status.state === "paused" || status.state === "unknown")
    return status.state;
  if (task.state === "pending") return "pending";
  if (status.state === "editor-offline") return "detached";
  return status.state === "attached" ? "ready" : task.state;
}

const CreatedSession = z.object({
  ok: z.literal(true),
  session: z.object({
    sessionId: z.string().regex(/^[0-9a-f]{8}_[0-9a-f-]{36}$/u),
    launchGrant: z
      .string()
      .startsWith(BROWSER_LAUNCH_GRANT_PREFIX)
      .regex(/^launch-[0-9a-f-]{36}$/u),
    claimCode: z.string().min(1),
  }),
});

type EditorReadiness = "attached" | "detached" | "no-project" | "expired";
/** Opened by this call, this process's own, or taken over from another. */
type TaskUse = "new" | "reused" | "resumed";
type LaunchReceipt = {
  taskRef: string;
  origin: string;
  task: TaskUse;
  browser: "not-requested" | "requested" | "opened" | "reused";
  authorization:
    | "pending"
    | "active"
    | "paused"
    | "revoked"
    | "expired"
    | "ended"
    | "unknown";
  projectRead: "not-read" | "ready" | "failed";
  sessionId?: string;
  recovery?: "previous-project-unconfirmed";
  /** A trusted device opened the task. */
  trusted?: true;
  /**
   * A task another process left: the MCP host that last used it, when it
   * said, and when. Its Project may hold that conversation's work.
   */
  resumedFrom?: { host?: string; lastUsedAt: string };
};

type Binding = {
  sessionId: string;
  operation: OperationSession;
  openedAt: number;
  ready: boolean;
  paused: boolean;
  /** A trusted device approved the task. */
  trusted: boolean;
};

type Task = {
  binding?: Binding;
  opening?: Promise<unknown>;
  used: boolean;
  /** When an open or a call last used the task, to reuse the latest. */
  usedAt: number;
  ended?: CanvasTaskError;
  inFlight: number;
  /** The record another process left, for the receipt of the takeover. */
  left?: { host?: string; lastUsedAt: number };
};

/** An initialize clientInfo.name, as one short line of plain text. */
function hostName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .trim()
    .slice(0, 64);
  return name || undefined;
}

/** Codes after which the task's session is over for every process. */
const ENDED = ["SESSION_REVOKED", "SESSION_TAKEN_OVER", "CANVAS_SESSION_ENDED"];

function failed(result: unknown): boolean {
  return (
    !!result &&
    typeof result === "object" &&
    (result as { ok?: unknown }).ok === false
  );
}

export class CanvasTaskError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** The relay's refusal it reports, whose category and step it keeps. */
    readonly relay?: AgentSessionError,
  ) {
    super(message);
  }

  toJSON(): {
    code: string;
    message: string;
    category?: string;
    nextAction?: string;
  } {
    return { ...this.relay?.toJSON(), code: this.code, message: this.message };
  }
}

const OPEN_CALL_WAIT_MS = 18_000;
const RECONNECT_GRACE_MS = 3_500;

/**
 * The relay says how a trusted-device task ended and whether its device is
 * still trusted; any other task gets the generic advice.
 */
function revoked(relayMessage?: string): CanvasTaskError {
  return new CanvasTaskError(
    "SESSION_REVOKED",
    relayMessage &&
      relayMessage !== agentTransportErrorMessage("SESSION_REVOKED")
      ? relayMessage
      : "The user ended this Canvas task in the browser. Ask before reconnecting: open_canvas({newTask:true}) starts a new task, which the user approves in the browser unless they trust this device.",
  );
}

/** The relay's own revocation message, when the failed call carried one. */
function revocationMessage(result: unknown): string | undefined {
  const error = (
    result as { error?: { code?: unknown; message?: unknown } } | null
  )?.error;
  return error?.code === "SESSION_REVOKED" && typeof error.message === "string"
    ? error.message
    : undefined;
}

/**
 * Each task owns a browser session, client, and its own operation state. A
 * task's record lets another process of this origin take it over once this
 * one exits (#2829).
 */
export class WebTasks {
  private readonly tasks = new Map<string, Task>();
  /** Takeovers in progress, so concurrent calls take a task over once. */
  private readonly adopting = new Map<string, Promise<Task>>();
  private readonly origin: string;
  /** This process's MCP host, as initialize named it; records keep it. */
  private host: string | undefined;

  constructor(
    apiBaseUrl: string,
    private readonly settings: Pick<
      OperationSession,
      "apiBaseUrlDefaulted" | "workspaceRoot" | "taskDirectory" | "updates"
    >,
    private readonly records: TaskRecords,
    private readonly openBrowser: BrowserOpener = openSystemBrowser,
    private readonly deviceKeyPath?: string,
    /** A one-command CLI process waits for its hand-off page to be taken. */
    private readonly holdHandOff = false,
  ) {
    this.origin = new URL(apiBaseUrl).origin;
  }

  /** Initialize's clientInfo.name: a task this process leaves names it. */
  setHost(clientName: unknown): void {
    this.host = hostName(clientName);
  }

  get hasTasks(): boolean {
    return [...this.tasks.values()].some(
      (task) => !!task.binding || !!task.opening || task.used,
    );
  }

  /** Give every task's lease back as the process ends. */
  releaseSync(): void {
    this.records.releaseSync();
  }

  async reportAdapter() {
    await Promise.all(
      [...this.tasks.values()].map((task) =>
        task.ended ? undefined : task.binding?.operation.client.reportAdapter(),
      ),
    );
  }

  /** Observation never adopts a saved task, renews its lease or changes which task opens next. */
  observation(taskRef: string) {
    const task = this.tasks.get(taskRef);
    const binding = task?.binding;
    if (!binding || task.ended)
      return { state: task?.ended ? "ended" : "unavailable" } as const;
    return {
      state: binding.paused ? "paused" : binding.ready ? "ready" : "pending",
      client: binding.operation.client,
    } as const;
  }

  async withSession<T>(
    taskRef: string,
    operation: (session: OperationSession) => Promise<T>,
    disconnect = false,
  ): Promise<T> {
    const task = await this.task(taskRef);
    if (task.ended) throw task.ended;
    if (task.opening || (disconnect && task.inFlight))
      throw new CanvasTaskError(
        "CANVAS_TASK_BUSY",
        "The Canvas task has a call in flight.",
      );
    if (!task.binding?.ready)
      throw new CanvasTaskError(
        "CANVAS_TASK_NOT_READY",
        "Call open_canvas with this taskRef and confirm the Project is ready.",
      );
    if (disconnect)
      task.ended = new CanvasTaskError(
        "SESSION_REVOKED",
        "This Canvas task was disconnected.",
      );
    task.inFlight++;
    try {
      const result = await operation(task.binding.operation);
      // A call that met the browser's revocation leaves the client revoked;
      // one that failed before reaching the relay asks it. The task ends with
      // the revocation, whatever the call's own error said.
      if (!task.ended) {
        const status = await task.binding.operation.client
          .status(failed(result) ? { refresh: true } : {})
          .catch(() => null);
        if (status?.state === "revoked")
          task.ended = revoked(revocationMessage(result));
      }
      if (task.ended) await this.records.forget(taskRef);
      else {
        task.usedAt = Date.now();
        await this.remember(taskRef, task.binding);
      }
      if (task.ended && !disconnect && failed(result)) throw task.ended;
      return result;
    } finally {
      task.inFlight--;
    }
  }

  /**
   * Without a taskRef, reuse this process's task, else take over the most
   * recently used one another process left with its editor online, else
   * open a new task. `newTask` always opens one.
   */
  async open(
    options: {
      taskRef?: string | undefined;
      newTask?: boolean | undefined;
    } = {},
  ): Promise<unknown> {
    const { taskRef } = options;
    if (taskRef) {
      const own = this.tasks.has(taskRef);
      const task = await this.task(taskRef);
      return this.run(taskRef, task, own ? "reused" : "resumed");
    }
    if (!options.newTask) {
      const own = this.latestTask();
      if (own) return this.run(own[0], own[1], "reused");
      const resumed = await this.resumeLatest();
      if (resumed) return resumed;
    }
    const created = randomUUID();
    const task: Task = {
      used: false,
      usedAt: Date.now(),
      inFlight: 0,
    };
    this.tasks.set(created, task);
    return this.run(created, task, "new");
  }

  private async run(taskRef: string, task: Task, use: TaskUse) {
    if (task.opening) return task.opening;
    if (task.inFlight)
      throw new CanvasTaskError(
        "CANVAS_TASK_BUSY",
        "The Canvas task has a call in flight.",
      );
    const opening = this.openTask(taskRef, task, use);
    task.opening = opening;
    try {
      return await opening;
    } finally {
      delete task.opening;
    }
  }

  /** This process's task to reuse: a ready one first, then the latest. */
  private latestTask(): [string, Task] | undefined {
    return [...this.tasks]
      .filter(([, task]) => task.binding && !task.ended)
      .sort(
        ([, left], [, right]) =>
          Number(!!right.binding?.ready) - Number(!!left.binding?.ready) ||
          right.usedAt - left.usedAt,
      )[0];
  }

  /**
   * The most recently used task another process left whose session is live
   * and whose editor is online. A record whose session ended goes.
   */
  private async resumeLatest(): Promise<unknown> {
    for (const { taskRef } of await this.records.list()) {
      if (this.tasks.has(taskRef)) continue;
      const task = await this.task(taskRef).catch(() => undefined);
      if (!task?.binding) continue;
      const readiness = await this.status(task.binding).catch(
        (error: unknown) => error,
      );
      if (readiness === "attached" || readiness === "no-project")
        return this.run(taskRef, task, "resumed");
      this.tasks.delete(taskRef);
      if (
        readiness === "expired" ||
        (readiness instanceof CanvasTaskError && ENDED.includes(readiness.code))
      )
        await this.records.forget(taskRef);
      else this.records.release(taskRef);
    }
    return undefined;
  }

  private async task(taskRef: string): Promise<Task> {
    const task = this.tasks.get(taskRef);
    if (task) return task;
    let adopting = this.adopting.get(taskRef);
    if (!adopting) {
      adopting = this.adopt(taskRef).finally(() =>
        this.adopting.delete(taskRef),
      );
      this.adopting.set(taskRef, adopting);
    }
    return adopting;
  }

  /**
   * Take over a task another process of this origin left. A live holder
   * keeps it; one that exited never blocks. Taking over needs no approval:
   * the task's connector resumes its session.
   */
  private async adopt(taskRef: string): Promise<Task> {
    const notFound = new CanvasTaskError(
      "CANVAS_TASK_NOT_FOUND",
      "This taskRef belongs to no Canvas task of this MCP server's site.",
    );
    const record = await this.records.read(taskRef);
    if (!record) throw notFound;
    const store = this.records.connector(taskRef);
    if (!(await store.load())) {
      const holder = store.heldBy;
      this.records.release(taskRef);
      if (holder === null) {
        await this.records.forget(taskRef);
        throw notFound;
      }
      throw new CanvasTaskError(
        "CANVAS_TASK_HELD",
        `Another running MCP process (pid ${holder}) holds this Canvas task. Wait for its holder. Use open_canvas({}) only for independent work.`,
      );
    }
    const client = this.client(taskRef);
    const observation = (
      await client.status({ refresh: true }).catch(() => null)
    )?.observation;
    // A task whose Project the relay ever bound was approved: its tab may
    // only be offline. Before that, its approval page may still be open.
    const ready =
      observation?.sessionId === record.sessionId &&
      observation.projectId !== BROWSER_LAUNCH_PENDING_PROJECT;
    const task: Task = {
      binding: {
        sessionId: record.sessionId,
        operation: { ...this.settings, client, taskRef },
        openedAt: performance.now(),
        ready,
        paused: false,
        trusted: record.trusted,
      },
      used: ready,
      usedAt: record.lastUsedAt,
      inFlight: 0,
      left: {
        ...(record.host ? { host: record.host } : {}),
        lastUsedAt: record.lastUsedAt,
      },
    };
    this.tasks.set(taskRef, task);
    return task;
  }

  private client(taskRef: string): AgentSessionClient {
    const { updates } = this.settings;
    return new AgentSessionClient({
      http: new AgentHttpClient({
        baseUrl: this.origin,
        adapterVersion: AGENT_MCP_VERSION,
        ...(updates ? { adapterState: () => updates.installation() } : {}),
        currentToolCall,
      }),
      connectorStore: this.records.connector(taskRef),
    });
  }

  private remember(taskRef: string, binding: Binding): Promise<void> {
    return this.records.save({
      taskRef,
      sessionId: binding.sessionId,
      trusted: binding.trusted,
      lastUsedAt: Date.now(),
      ...(this.host ? { host: this.host } : {}),
    });
  }

  private async openTask(taskRef: string, task: Task, use: TaskUse) {
    const startedAt = performance.now();
    const receipt: LaunchReceipt = {
      taskRef,
      origin: this.origin,
      task: use,
      browser: "not-requested",
      authorization: "pending",
      projectRead: "not-read",
      ...(use === "resumed" && task.left
        ? {
            resumedFrom: {
              ...(task.left.host ? { host: task.left.host } : {}),
              lastUsedAt: new Date(task.left.lastUsedAt).toISOString(),
            },
          }
        : {}),
    };
    const result = () => ({
      ...receipt,
      elapsedMs: Math.round(performance.now() - startedAt),
    });

    try {
      if (task.ended) throw task.ended;
      let binding = task.binding;
      let readiness: EditorReadiness = "detached";
      if (binding) {
        receipt.sessionId = binding.sessionId;
        receipt.browser = binding.ready ? "reused" : "requested";
        readiness = await this.status(binding);
        if (binding.ready && readiness === "detached") {
          const retryUntil = performance.now() + RECONNECT_GRACE_MS;
          while (readiness === "detached" && performance.now() < retryUntil) {
            await delay(500);
            readiness = await this.status(binding);
          }
        }
        // Only the relay knows whether the tab left or its launch lapsed: a
        // dropped socket keeps the tab, and an approval page still open
        // keeps its launch. It checks atomically, in case the tab reattached
        // or the user paused it after the last status response.
        if (readiness === "detached") {
          if (await binding.operation.client.retireDetached()) {
            delete task.binding;
            binding = undefined;
          } else if (binding.ready) {
            readiness = await this.status(binding);
            if (readiness === "detached")
              throw new CanvasTaskError(
                "EDITOR_OFFLINE",
                "The tab has not confirmed that it closed. Retry with this taskRef after it reconnects, or authorize a new task if you closed it while offline.",
              );
          }
        }
        if (readiness === "expired") {
          delete task.binding;
          binding = undefined;
        }
      }
      if (!binding) {
        binding = await this.start(taskRef);
        task.binding = binding;
        receipt.sessionId = binding.sessionId;
        receipt.browser = "requested";
        await this.remember(taskRef, binding);
        readiness = await this.status(binding);
      }
      if (task.used && !binding.ready)
        receipt.recovery = "previous-project-unconfirmed";
      while (
        (readiness === "detached" ||
          (!binding.ready && readiness === "no-project")) &&
        performance.now() - startedAt < OPEN_CALL_WAIT_MS
      ) {
        await delay(600);
        readiness = await this.status(binding);
      }
      if (readiness === "expired")
        throw new CanvasTaskError(
          "SESSION_EXPIRED",
          "The Canvas launch expired. Call open_canvas again with this taskRef.",
        );
      if (readiness === "detached")
        throw new CanvasTaskError(
          "CANVAS_APPROVAL_PENDING",
          "Confirm access in the browser, then call open_canvas with this taskRef: it waits for the same page while that page stays open.",
        );

      if (receipt.browser === "requested") receipt.browser = "opened";
      receipt.authorization = "active";
      receipt.projectRead = "failed";
      if (readiness === "no-project")
        throw new CanvasTaskError(
          "NO_ACTIVE_PROJECT",
          "The authorized Canvas tab has no active Project.",
        );
      const connection = await this.readProject(binding, startedAt);
      receipt.projectRead = "ready";
      if (binding.trusted) receipt.trusted = true;
      binding.ready = true;
      task.used = true;
      task.usedAt = Date.now();
      await this.remember(taskRef, binding);
      return {
        ok: true,
        ...result(),
        context: connection.context,
        scopes: connection.scopes,
      };
    } catch (error) {
      // The relay's own word, such as ADAPTER_UPDATE_REQUIRED's update step,
      // reaches the Agent with its category; a retry is suggested only where
      // one can help.
      const failure =
        error instanceof CanvasTaskError
          ? error
          : error instanceof AgentSessionError
            ? new CanvasTaskError(
                error.code,
                ["network", "retryable", "editor-offline"].includes(
                  error.category,
                )
                  ? `${error.message} Retry with the same taskRef.`
                  : error.code === "SESSION_PAUSED"
                    ? `${error.message} Retry with the same taskRef once the user resumes the Agent.`
                    : error.message,
                error,
              )
            : new CanvasTaskError(
                "CANVAS_LAUNCH_FAILED",
                "The Canvas connection could not be verified. Retry with the same taskRef.",
              );
      if (ENDED.includes(failure.code)) {
        task.ended = failure;
        await this.records.forget(taskRef);
        receipt.authorization =
          failure.code === "CANVAS_SESSION_ENDED" ? "ended" : "revoked";
      } else if (failure.code === "SESSION_PAUSED") {
        receipt.authorization = "paused";
      } else if (failure.code === "SESSION_EXPIRED") {
        receipt.authorization = "expired";
      } else if (
        failure.code !== "CANVAS_APPROVAL_PENDING" &&
        receipt.authorization === "pending"
      ) {
        receipt.authorization = "unknown";
      }
      return { ok: false, ...result(), error: failure.toJSON() };
    }
  }

  private async start(taskRef: string): Promise<Binding> {
    const url = new URL(this.origin);
    if (
      url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      )
    )
      throw new CanvasTaskError(
        "CANVAS_ORIGIN_UNSAFE",
        "Canvas must use HTTPS or a loopback development origin.",
      );
    const openedAt = performance.now();
    const response = await fetch(new URL("/api/agent/sessions", this.origin), {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        browserLaunch: true,
        projectId: BROWSER_LAUNCH_PENDING_PROJECT,
        projectSessionId: randomUUID(),
        documentIds: [],
        scopes: AgentSessionScopeSchema.options,
      }),
    }).catch(() => {
      throw new CanvasTaskError(
        "CANVAS_RELAY_UNREACHABLE",
        "The configured Canvas relay did not answer.",
      );
    });
    const body: unknown = await response.json().catch(() => null);
    // Too many tasks wait for approval or are open (#2830): the relay names
    // the limit and how to free a slot.
    const refusal = AgentTransportErrorResponseSchema.safeParse(body);
    if (refusal.success && refusal.data.error.code === "AGENT_SESSION_LIMIT")
      throw new CanvasTaskError(
        "AGENT_SESSION_LIMIT",
        refusal.data.error.message,
      );
    const parsed = CreatedSession.safeParse(body);
    if (!response.ok || !parsed.success)
      throw new CanvasTaskError(
        "CANVAS_LAUNCH_UNAVAILABLE",
        "The configured Canvas site did not provide a compatible browser launch.",
      );
    const launch = parsed.data.session;
    if (
      agentSiteSessionId(this.origin, launch.sessionId.slice(9)) !==
      launch.sessionId
    )
      throw new CanvasTaskError(
        "CANVAS_ORIGIN_MISMATCH",
        "The launch session was issued for a different site.",
      );
    const client = this.client(taskRef);
    // This bearer has no editor attached and the grant has no editor authority.
    await client.redeem(launch.claimCode);
    try {
      // A trusted device's proof approves the task at once; without one the
      // browser asks the user, who may trust this device as they approve.
      const device = this.deviceKeyPath
        ? await browserDeviceProof(
            this.deviceKeyPath,
            this.origin,
            launch,
          ).catch(() => undefined)
        : undefined;
      await handOffToBrowser(
        this.origin,
        launch,
        this.openBrowser,
        device,
        this.holdHandOff,
      );
    } catch {
      await client.retireDetached().catch(() => undefined);
      throw new CanvasTaskError(
        "CANVAS_BROWSER_FAILED",
        "The system browser could not be started.",
      );
    }
    return {
      sessionId: launch.sessionId,
      operation: { ...this.settings, client, taskRef },
      openedAt,
      ready: false,
      paused: false,
      trusted: false,
    };
  }

  private async readProject(binding: Binding, startedAt: number) {
    // A reload can attach the socket before the new context heartbeat is
    // acknowledged. Retry only the read, against the same browser session.
    // A previously ready task may spend most of the open call reloading.
    // Use the remaining budget for reads without repeating the launch or edit.
    const retryUntil = binding.ready
      ? startedAt + OPEN_CALL_WAIT_MS
      : performance.now() + RECONNECT_GRACE_MS;
    for (const wait of [0, 300, 700, 1_500, 3_000, 5_000, 5_000]) {
      if (wait && performance.now() + wait >= retryUntil) break;
      if (wait) await delay(wait);
      try {
        const result = await binding.operation.client.connect();
        if (
          result.context &&
          result.context.projectId !== BROWSER_LAUNCH_PENDING_PROJECT
        )
          return result;
      } catch (error) {
        if (
          !(error instanceof AgentSessionError) ||
          ![
            "PROJECT_CONTEXT_STALE",
            "NO_ACTIVE_PROJECT",
            "EDITOR_OFFLINE",
            "EDITOR_DISCONNECTED",
          ].includes(error.code)
        )
          throw error;
      }
    }
    throw new CanvasTaskError(
      "CANVAS_PROJECT_UNREADABLE",
      "The authorized Canvas did not return a Project.",
    );
  }

  private async status(binding: Binding): Promise<EditorReadiness> {
    const { observation, lastErrorCode, state } =
      await binding.operation.client.status({ refresh: true });
    if (
      state === "revoked" ||
      lastErrorCode === "SESSION_REVOKED" ||
      lastErrorCode === "SESSION_TAKEN_OVER"
    )
      throw revoked();
    if (
      lastErrorCode === "SESSION_NOT_FOUND" ||
      (lastErrorCode === "SESSION_EXPIRED" && binding.paused)
    )
      throw new CanvasTaskError(
        "CANVAS_SESSION_ENDED",
        "This session ended. Start a new Canvas task to authorize another tab.",
      );
    if (lastErrorCode === "SESSION_EXPIRED") return "expired";
    if (
      state === "unknown" ||
      !observation ||
      observation.sessionId !== binding.sessionId
    )
      throw new CanvasTaskError(
        "CANVAS_STATUS_UNAVAILABLE",
        "The Canvas relay could not verify this task's binding.",
      );
    binding.paused = observation.authorization === "paused";
    binding.trusted = observation.scopes !== undefined;
    if (binding.paused)
      throw new CanvasTaskError(
        "SESSION_PAUSED",
        "Resume this task in the browser's Agent panel.",
      );
    if (observation.editor === "detached") return "detached";
    return observation.contextRevision && observation.documentIds.length
      ? "attached"
      : "no-project";
  }
}
