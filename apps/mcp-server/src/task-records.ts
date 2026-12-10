import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { ConnectorStore, writeAtomically } from "@icm/agent-client";

/** What another MCP process of this origin needs to take a task over. */
export interface TaskRecord {
  taskRef: string;
  sessionId: string;
  /** A trusted device opened the task. */
  trusted: boolean;
  lastUsedAt: number;
  /** The MCP host that last used it, when initialize named one. */
  host?: string;
}

const TASK_FILE = ".task.json";
const CONNECTOR_FILE = ".connector.json";

/**
 * This origin's Canvas tasks, kept in the MCP's private directory beside the
 * connector and device key so that a new conversation, process or subagent
 * can take a task over (#2829). Each task's own connector is a connector file
 * held by a lease, as the origin's default connector is: the holder is looked
 * at on every use, and one that exited never blocks.
 */
export class TaskRecords {
  private readonly stores = new Map<string, ConnectorStore>();

  constructor(readonly directory: string) {}

  /** The task's connector; this process holds it once it saves or loads it. */
  connector(taskRef: string): ConnectorStore {
    let store = this.stores.get(taskRef);
    if (!store) {
      store = new ConnectorStore(
        join(this.directory, taskRef + CONNECTOR_FILE),
        {
          lease: true,
        },
      );
      this.stores.set(taskRef, store);
    }
    return store;
  }

  /** Records are a convenience: a task works on when one cannot be written. */
  async save(record: TaskRecord): Promise<void> {
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await writeAtomically(
        join(this.directory, record.taskRef + TASK_FILE),
        `${JSON.stringify({ version: 1, ...record })}\n`,
      );
    } catch {
      // The task keeps its connector in memory.
    }
  }

  async read(taskRef: string): Promise<TaskRecord | null> {
    try {
      const value = JSON.parse(
        await readFile(join(this.directory, taskRef + TASK_FILE), "utf8"),
      ) as Partial<TaskRecord> & { version?: unknown };
      return value.version === 1 &&
        value.taskRef === taskRef &&
        typeof value.sessionId === "string" &&
        typeof value.trusted === "boolean" &&
        typeof value.lastUsedAt === "number"
        ? {
            taskRef,
            sessionId: value.sessionId,
            trusted: value.trusted,
            lastUsedAt: value.lastUsedAt,
            // Older versions write none and ignore it.
            ...(typeof value.host === "string" ? { host: value.host } : {}),
          }
        : null;
    } catch {
      return null;
    }
  }

  /** Every readable record, most recently used first. */
  async list(): Promise<TaskRecord[]> {
    const names = await readdir(this.directory).catch(() => []);
    const records = await Promise.all(
      names
        .filter((name) => name.endsWith(TASK_FILE))
        .map((name) => this.read(name.slice(0, -TASK_FILE.length))),
    );
    return records
      .filter((record) => record !== null)
      .sort((left, right) => right.lastUsedAt - left.lastUsedAt);
  }

  /** Give a task's lease back without forgetting it, for another to take. */
  release(taskRef: string): void {
    this.stores.get(taskRef)?.releaseSync();
    this.stores.delete(taskRef);
  }

  /** The task's session ended: nothing is left to take over. */
  async forget(taskRef: string): Promise<void> {
    await Promise.all(
      [taskRef + TASK_FILE, taskRef + CONNECTOR_FILE].map((name) =>
        rm(join(this.directory, name), { force: true }),
      ),
    );
    this.release(taskRef);
  }

  /** Give every lease back as the process ends. */
  releaseSync(): void {
    for (const store of this.stores.values()) store.releaseSync();
  }
}
