import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { userWorkspaceRoot } from "./workspace-location.js";
import { AGENT_MCP_VERSION } from "@icm/agent-adapter";
import {
  AgentHttpClient,
  AgentSessionClient,
  ConnectorStore,
  defaultConnectorFilePath,
  WorkspaceBindingStore,
} from "@icm/agent-client";
import { TaskRecords } from "./task-records.js";
import { WebTasks } from "./web-tasks.js";
import type { BrowserOpener } from "./browser-launch.js";
import { currentToolCall } from "./tool-call-statistics.js";
import { processUpdates, type AdapterUpdates } from "./adapter-updates.js";

export interface OperationSession {
  client: AgentSessionClient;
  webTasks?: WebTasks;
  localMode?: true;
  inlineReceipts?: boolean;
  /** Local mode: whether this process created its workspace (#2344). */
  localWorkspaceCreated?: boolean;
  taskRef?: string;
  /** ANALOG_CANVAS_API_URL was unset, so the client took the default site. */
  apiBaseUrlDefaulted?: boolean;
  workspaceBase?: string;
  workspaceBases?: Map<string, string>;
  workspaceRoot?: string;
  taskDirectory?: string;
  /** The timing warning the last call reported; the next does not repeat it. */
  timingWarning?: string | undefined;
  /** Background and one-click updates (#2814). */
  updates?: AdapterUpdates;
}

export interface RuntimeConfig {
  apiBaseUrl: string;
  openBrowser?: BrowserOpener;
  /** ANALOG_CANVAS_API_URL was unset; reported, never silent. */
  apiBaseUrlDefaulted?: boolean;
  connectorPath: string;
  /**
   * The default per-origin connector file, which a long-lived MCP process
   * holds by a lease (#1522). An explicit ANALOG_CANVAS_MCP_CONNECTOR path
   * is the caller's choice, shared or not, and takes none.
   */
  connectorLease?: boolean;
  workspaceRoot?: string;
  taskDirectory?: string;
}

export function resolveConfig(
  env: Record<string, string | undefined> = process.env,
): RuntimeConfig {
  const apiBaseUrl =
    env.ANALOG_CANVAS_API_URL ?? "https://analog-canvas.tokenzhang.com";
  return {
    apiBaseUrl,
    ...(env.ANALOG_CANVAS_API_URL ? {} : { apiBaseUrlDefaulted: true }),
    connectorPath: defaultConnectorFilePath(homedir(), env, apiBaseUrl),
    connectorLease: !env.ANALOG_CANVAS_MCP_CONNECTOR?.trim(),
    workspaceRoot: userWorkspaceRoot(env),
    ...(env.ANALOG_CANVAS_TASK_DIR
      ? { taskDirectory: env.ANALOG_CANVAS_TASK_DIR }
      : {}),
  };
}

/**
 * The one site this process serves: Claims and connectors from another site
 * are refused, so connect, connection_status and the instructions name it.
 */
export function siteBinding(
  session: Pick<
    OperationSession,
    "client" | "apiBaseUrlDefaulted" | "localMode"
  >,
): {
  apiOrigin: string | null;
  apiOriginSource: "configured" | "default" | "local";
  note?: string;
} {
  // A local workspace has no site: its file URL's origin is the text "null".
  if (session.localMode) return { apiOrigin: null, apiOriginSource: "local" };
  const apiOrigin = new URL(session.client.apiBaseUrl).origin;
  return session.apiBaseUrlDefaulted
    ? {
        apiOrigin,
        apiOriginSource: "default",
        note: `ANALOG_CANVAS_API_URL is unset, so this MCP server uses the default site ${apiOrigin}. For another site, register its own MCP server from that address's /api/agent/mcp-manifest.json.`,
      }
    : { apiOrigin, apiOriginSource: "configured" };
}

/** One client state machine; neither entry point needs the other's handler. */
export function createOperationSession(
  config: RuntimeConfig = resolveConfig(),
  options: { shortLived?: boolean } = {},
): OperationSession {
  if (config.taskDirectory && !isAbsolute(config.taskDirectory))
    throw new Error(
      "ANALOG_CANVAS_TASK_DIR must be an absolute writable task directory",
    );
  // One CLI command is one short process: it holds no connector lease, and
  // its Canvas tasks' leases end with it, so the next command or the host's
  // MCP takes those tasks over (#2829).
  const lease = (config.connectorLease ?? false) && !options.shortLived;
  const connectorStore = new ConnectorStore(config.connectorPath, { lease });
  const updates = processUpdates(process.env, {
    mayDownload: !options.shortLived,
  });
  const settings = {
    updates,
    ...(config.apiBaseUrlDefaulted ? { apiBaseUrlDefaulted: true } : {}),
    ...(config.workspaceRoot ? { workspaceRoot: config.workspaceRoot } : {}),
    ...(config.taskDirectory ? { taskDirectory: config.taskDirectory } : {}),
  };
  // Tasks keep their records beside the connector and device key (#2829).
  const webTasks = new WebTasks(
    config.apiBaseUrl,
    settings,
    new TaskRecords(`${config.connectorPath}.tasks`),
    config.openBrowser,
    `${config.connectorPath}.device.pem`,
    options.shortLived ?? false,
  );
  if (lease || options.shortLived)
    releaseLeasesOnExit(() => {
      if (lease) connectorStore.releaseSync();
      webTasks.releaseSync();
    });
  const client = new AgentSessionClient({
    http: new AgentHttpClient({
      baseUrl: config.apiBaseUrl,
      adapterVersion: AGENT_MCP_VERSION,
      adapterState: () => updates.installation(),
      currentToolCall,
    }),
    connectorStore,
    ...(config.taskDirectory
      ? {
          workspaceBindingStore: new WorkspaceBindingStore(
            join(
              config.taskDirectory,
              ".analog-canvas",
              "targets",
              `${encodeURIComponent(new URL(config.apiBaseUrl).origin)}.json`,
            ),
          ),
        }
      : {}),
    requireDurableWorkspaceBinding: options.shortLived ?? false,
  });
  updates.onUpdated = async () => {
    await Promise.all([client.reportAdapter(), webTasks.reportAdapter()]);
  };
  return { ...settings, client, webTasks };
}

/** Give the leases back however the process ends, short of a crash. */
function releaseLeasesOnExit(release: () => void): void {
  process.once("exit", release);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.once(signal, () => {
      release();
      // Ended as the signal would have ended it.
      process.kill(process.pid, signal);
    });
}
