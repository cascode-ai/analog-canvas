import { readFileSync } from "node:fs";
import { vi } from "vitest";
import type { CircuitProject } from "@icm/model";
import type { ArtifactRef } from "@icm/simulation-service/contract";
import { ArtifactDownloadError } from "@icm/simulation-service/files";
import { routeNgspiceSimulationRequest } from "@icm/simulation-service";
import { createSimulationEnvironmentMetadata } from "@icm/spice-run";
import hostedSky130Profile from "../../../../packages/devices/src/processes/installed/profiles/hosted-sky130-profile.json" with { type: "json" };
import { AgentArtifacts } from "../../../../worker/agent-artifacts";
import type { EditorDocumentController } from "../document/document-controller";
import type { BrowserAgentProjectHostOptions } from "./browser-agent-project-host";
import {
  liveAgentEditor,
  type LiveAgentEditorOptions,
} from "./live-agent-editor.test-support";
import { listWorkspaceProjects, workspaceResponses } from "./workspace-copy";

const ngspiceEnvironment = await createSimulationEnvironmentMetadata({
  executor: "browser-wasm",
  reproducibility: "pinned",
  profileId: hostedSky130Profile.id,
  platform: hostedSky130Profile.browser.platform,
  simulator: {
    name: "ngspice",
    version: hostedSky130Profile.simulator.version,
    binarySha256: hostedSky130Profile.browser.simulator.binarySha256,
  },
  models: {
    id: hostedSky130Profile.models.id,
    contentSha256: hostedSky130Profile.browser.models.contentSha256,
  },
  startupSha256: hostedSky130Profile.startup.contentSha256,
});

const dividerSource = [
  "* resistive divider, operating point",
  "V1 in 0 DC 1",
  "R1 in mid 1k",
  "R2 mid 0 1k",
  ".control",
  "set filetype=ascii",
  "op",
  "write divider_op.raw v(in) v(mid) i(v1)",
  ".endc",
  ".end",
  "",
].join("\n");
const dividerRawfile = readFileSync(
  new URL(
    "../../../../fixtures/ngspice-rawfile/divider-op.raw",
    import.meta.url,
  ),
  "utf8",
);

/** An ngspice divider operating point, as an Agent authors it. */
export function dividerFiles() {
  return [
    {
      path: "experiment.json",
      text: JSON.stringify({
        version: 2,
        environment: { profileId: ngspiceEnvironment.profileId },
      }),
    },
    { path: "run.cir", text: dividerSource },
  ];
}

/** The same divider saved in the Project as a simulation folder. */
export function dividerFolder(
  id: string,
  name: string,
): CircuitProject["simulationFolders"][number] {
  return {
    id,
    name,
    version: 4,
    input: {
      kind: "source",
      entry: "run.cir",
      configPath: "experiment.json",
      circuitBindings: [],
      files: dividerFiles(),
      dependencies: [],
    },
  };
}

/**
 * The executor's answer for one run, assembled from a captured ngspice divider
 * run, or, `failed`, from ngspice exiting on a source it could not run.
 */
function capturedDividerRun(
  body: { collection?: { rawfile: string | null } },
  failed = false,
  rawfile = dividerRawfile,
) {
  const rawfilePath = body.collection?.rawfile ?? null;
  return Response.json({
    exitCode: failed ? 1 : 0,
    stdout: failed ? "" : "Doing analysis at TEMP = 27.000000\n",
    stderr: failed ? "Error: unknown model 'rbad'.\n" : "",
    timedOut: false,
    durationMs: 1,
    ...(body.collection !== undefined ? { collection: body.collection } : {}),
    rawfileRequested: rawfilePath !== null,
    ...(!failed && rawfilePath !== null
      ? { rawfile, rawfileName: rawfilePath }
      : {}),
    environment: ngspiceEnvironment,
  });
}

/**
 * The hosted simulation service the editor calls over the network: the
 * Worker's own route, whose ngspice executor answers with a captured divider
 * run. Only this side is scripted; the editor's Simulation resource is real.
 */
export class HostedSimulationService {
  rawfile = dividerRawfile;
  executions = 0;
  maxActive = 0;
  private active = 0;
  private gate: Promise<void> = Promise.resolve();
  private open = () => {};
  private repliesLost = false;
  private failures = 0;

  /** The next execution fails as ngspice does on a source it cannot run. */
  failNext(): void {
    this.failures++;
  }

  /** Executions started from now on wait for release(). */
  hold(): void {
    this.gate = new Promise((resolve) => {
      this.open = resolve;
    });
  }

  release(): void {
    this.open();
  }

  /** From now on, an execution's reply never reaches the editor. */
  loseReplies(): void {
    this.repliesLost = true;
  }

  readonly fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const gate = this.gate;
    // Capability and cancel requests name an operation; executions do not.
    const execution = !(
      "operation" in (JSON.parse(String(init?.body)) as object)
    );
    const response = await routeNgspiceSimulationRequest(
      new Request(new URL(String(url), "http://localhost"), init),
      {
        fetch: async (target, run) => {
          const path = new URL(target).pathname;
          if (path === "/health")
            return Response.json({
              status: "ready",
              environment: ngspiceEnvironment,
              limits: { outputBytes: null },
              dependencies: [
                {
                  id: hostedSky130Profile.models.id,
                  sha256: hostedSky130Profile.models.contentSha256,
                },
                ...hostedSky130Profile.cellLibraries.map((library) => ({
                  id: library.id,
                  sha256: library.contentSha256,
                })),
              ],
            });
          if (path === "/cancel") return Response.json({ accepted: true });
          this.executions++;
          this.maxActive = Math.max(this.maxActive, ++this.active);
          const failed = this.failures > 0;
          if (failed) this.failures--;
          try {
            await gate;
            return capturedDividerRun(
              JSON.parse(String(run?.body)),
              failed,
              this.rawfile,
            );
          } finally {
            this.active--;
          }
        },
      },
      hostedSky130Profile,
    );
    if (execution && this.repliesLost) throw new TypeError("fetch failed");
    return response!;
  }) as typeof fetch;
}

const ARTIFACT_PATH =
  /^\/api\/agent\/sessions\/([^/]+)\/artifacts\/([a-zA-Z0-9_-]{1,128})$/u;

/**
 * The relay's artifact transfers, served by the Worker's own route over
 * in-memory storage: the editor uploads each file it offers, and an Agent's
 * authorized GET reads only what the editor uploaded.
 */
export class ArtifactRelay {
  /** File IDs whose upload the relay has stored. */
  readonly uploaded: string[] = [];
  /** File IDs whose bytes the relay sent to the Agent. */
  readonly served: string[] = [];
  private readonly values = new Map<string, unknown>();
  private readonly objects = new Map<
    string,
    { bytes: Uint8Array<ArrayBuffer>; contentType: string }
  >();
  private readonly route = new AgentArtifacts(
    {
      get: async <T>(key: string) =>
        structuredClone(this.values.get(key)) as T | undefined,
      put: async <T>(key: string, value: T) => {
        this.values.set(key, structuredClone(value));
      },
    },
    {
      put: async (key, body, options) => {
        this.objects.set(key, {
          bytes: new Uint8Array(await new Response(body).arrayBuffer()),
          contentType: options.httpMetadata.contentType,
        });
      },
      get: async (key, options) => {
        const object = this.objects.get(key);
        if (!object) return null;
        const range = options?.range;
        const bytes = range
          ? object.bytes.slice(range.offset, range.offset + range.length)
          : object.bytes;
        return {
          body: new Response(bytes).body!,
          size: object.bytes.byteLength,
          httpMetadata: { contentType: object.contentType },
        };
      },
      delete: async (keys) => {
        for (const key of [keys].flat()) this.objects.delete(key);
      },
    },
  );
  private held: (ref: ArtifactRef) => boolean = () => false;
  private gate: Promise<void> = Promise.resolve();
  private open = () => {};

  /** Matching uploads stay in flight until release(). */
  hold(held: (ref: ArtifactRef) => boolean): void {
    this.held = held;
    this.gate = new Promise((resolve) => {
      this.open = resolve;
    });
  }

  release(): void {
    this.held = () => false;
    this.open();
  }

  /** The editor's upload of one file, as the session hook sends it. */
  readonly publish = async (
    ref: ArtifactRef,
    text: string,
    options?: { protocol: 2; consumerId: string },
  ) => {
    if (this.held(ref)) await this.gate;
    const fileId = ref.fileId ?? ref.id;
    const path = `/api/agent/sessions/session-1/artifacts/${encodeURIComponent(fileId)}`;
    const body = new TextEncoder().encode(text);
    const response = await this.route.handle(
      new Request(`https://relay.test${path}`, {
        method: "PUT",
        headers: {
          "content-length": String(body.byteLength),
          "x-artifact-ref": encodeURIComponent(JSON.stringify(ref)),
          ...(options ? { "x-artifact-protocol": "2" } : {}),
        },
        body,
      }),
      "session-1",
      fileId,
    );
    if (!response.ok)
      throw new ArtifactDownloadError(
        "ARTIFACT_UPLOAD_FAILED",
        "retry-after",
        `Artifact transfer rejected (HTTP ${response.status})`,
      );
    this.uploaded.push(fileId);
    if (options) {
      const descriptor = (await response.json()) as {
        leaseId: string;
        expiresAt: number;
      };
      return {
        path,
        leaseId: descriptor.leaseId,
        expiresAt: descriptor.expiresAt,
      };
    }
    return path;
  };

  /** The network an Agent's HTTP client reaches for artifact bytes. */
  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (
      request.method === "GET" &&
      new URL(request.url).pathname.endsWith("/artifact-status")
    )
      return Response.json({ ok: true, usage: await this.route.usage() });
    const match = ARTIFACT_PATH.exec(new URL(request.url).pathname);
    if (!match || !["GET", "DELETE"].includes(request.method))
      throw new TypeError(`No route for ${request.method} ${request.url}`);
    const response = await this.route.handle(request, match[1]!, match[2]!);
    if (response.ok && request.method === "GET") this.served.push(match[2]!);
    return response;
  }) as typeof fetch;
}

/**
 * The live editor with the relay's artifact transfers attached, as the
 * session hook attaches them when a session starts.
 */
export function liveEditorWithRelay(
  options: LiveAgentEditorOptions = {},
  transfer: { leasedDownloads?: boolean } = {},
): ReturnType<typeof liveAgentEditor> & { relay: ArtifactRelay } {
  const relay = new ArtifactRelay();
  // The Agent's HTTP client takes the network it is built with.
  vi.stubGlobal("fetch", relay.fetch);
  const editor = liveAgentEditor(options);
  editor.fileHost.setArtifactPublisher(relay.publish, transfer);
  return { ...editor, relay };
}

export interface OpenTab {
  id: string;
  controller: EditorDocumentController;
  cloudProjectId?: string;
}

/** The editor's open Project tabs, listed for an Agent as the App lists them. */
export function openTabs(tabs: {
  active: string;
  open: OpenTab[];
}): NonNullable<BrowserAgentProjectHostOptions["workspace"]> {
  return async (envelope) => {
    if (envelope.request.action !== "list")
      throw new Error(`Tab ${envelope.request.action} is not exercised here`);
    return workspaceResponses(envelope.requestId).success({
      action: "list",
      activeWorkspaceId: tabs.active,
      projects: listWorkspaceProjects(
        tabs.open.map(({ id, controller, cloudProjectId }) => ({
          id,
          session: {
            controller,
            file: {
              cloudBinding: cloudProjectId ? { id: cloudProjectId } : null,
            },
            dirty: false,
          },
        })),
      ),
    });
  };
}
