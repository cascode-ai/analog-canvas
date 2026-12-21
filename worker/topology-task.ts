import {
  projectElectricalGraph,
  compareTopologyCorrespondence,
} from "@icm/netlist";
import { parseProject } from "@icm/project-protocol";
import type { GalleryFeedEntry } from "../apps/editor/src/gallery-client";
import type { GalleryTopologyMatchReport } from "../apps/editor/src/gallery-topology-match";
import {
  closeTopologyMatches,
  countTopologyComparison,
} from "../apps/editor/src/gallery-topology-selection";
import { sessionUserOf, type SessionUser } from "./auth";
import type { GalleryEnv, GalleryNamespaceLike } from "./gallery-store";
import {
  jobPeerConfigured,
  receiveJobCommand,
  jobFailure,
  sendJobCommand,
  type RegionalJobEnv,
} from "./regional-job-peer";
import {
  topologyJobPeerPath,
  topologyRegion,
  topologyRegistryCommand,
} from "./regional-topology";

export type TopologyTaskEnv = GalleryEnv &
  RegionalJobEnv & {
    TOPOLOGY_TASK?: GalleryNamespaceLike;
  };
type TaskState = {
  storage: {
    sql: { exec<T>(query: string, ...values: unknown[]): { toArray(): T[] } };
    transactionSync<T>(action: () => T): T;
    setAlarm(time: number): Promise<void>;
    deleteAlarm(): Promise<void>;
  };
};
interface Job {
  id: string;
  createdAt: number;
  expiresAt: number;
  revision: number;
  running: boolean;
  dismissed: boolean;
  ids: string[] | null;
  failures: number;
  report: GalleryTopologyMatchReport;
}
const RETENTION = 7 * 24 * 60 * 60_000;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const RESULT_BYTES = 8 * 1024 * 1024;
const RESULT_LIMIT = 20;

/** One signed-in account owns one durable snapshot job.
 * Alarms, not client polling, drive work. Every completed candidate checkpoints. */
export class TopologyTaskDO {
  private mutations: Promise<void> = Promise.resolve();

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(operation);
    this.mutations = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  constructor(
    private state: TaskState,
    private env: Pick<GalleryEnv, "GALLERY">,
    private now = Date.now,
  ) {
    state.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS topology_job (part INTEGER PRIMARY KEY, text TEXT NOT NULL)",
    );
    state.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS topology_source (part INTEGER PRIMARY KEY, text TEXT NOT NULL)",
    );
    state.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS topology_region (id INTEGER PRIMARY KEY CHECK (id = 1), region TEXT NOT NULL)",
    );
  }
  private load(table: "topology_job" | "topology_source"): string {
    return this.state.storage.sql
      .exec<{ text: string }>(`SELECT text FROM ${table} ORDER BY part`)
      .toArray()
      .map((row) => row.text)
      .join("");
  }
  /** Replace a table's text, split below SQLite's row-size limit; callers own the transaction. */
  private store(table: "topology_job" | "topology_source", text: string) {
    this.state.storage.sql.exec(`DELETE FROM ${table}`);
    for (let offset = 0; offset < text.length;) {
      let end = Math.min(text.length, offset + 128_000);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
      this.state.storage.sql.exec(
        `INSERT INTO ${table}(part, text) VALUES (?, ?)`,
        offset,
        text.slice(offset, end),
      );
      offset = end;
    }
  }
  private read(): Job | null {
    const text = this.load("topology_job");
    if (!text) return null;
    const { projectText, ...job } = JSON.parse(text) as Job & {
      projectText?: string;
    };
    // A check saved before its source had rows of its own keeps its place.
    if (projectText !== undefined)
      this.state.storage.transactionSync(() => {
        this.store("topology_source", projectText);
        this.store("topology_job", JSON.stringify(job));
      });
    return job;
  }
  /** One transaction swaps the whole checkpoint; the source is written once. */
  private write(job: Job, projectText?: string) {
    job.revision++;
    this.state.storage.transactionSync(() => {
      if (projectText !== undefined) this.store("topology_source", projectText);
      this.store("topology_job", JSON.stringify(job));
    });
  }
  private clear() {
    this.state.storage.transactionSync(() => {
      this.store("topology_job", "");
      this.store("topology_source", "");
    });
  }
  private async gallery(operation: string, body: unknown) {
    return this.env.GALLERY.getByName("gallery").fetch(
      `https://gallery/${operation}`,
      { method: "POST", body: JSON.stringify(body) },
    );
  }
  private response(job: Job | null, url: URL): Response {
    if (!job) return Response.json({ job: null });
    if (
      url.searchParams.get("revision") === String(job.revision) &&
      url.searchParams.get("id") === job.id
    )
      return Response.json({ unchanged: true });
    return Response.json({
      job: {
        id: job.id,
        revision: job.revision,
        running: job.running,
        dismissed: job.dismissed,
        expiresAt: job.expiresAt,
        // Checks saved before drawings left the report still hold them.
        report: {
          ...job.report,
          matches: job.report.matches.map(
            ({ candidate: _drawing, ...match }) => match,
          ),
        },
        ...(url.searchParams.get("id") === job.id
          ? {}
          : { projectText: this.load("topology_source") }),
      },
    });
  }
  async fetch(request: Request): Promise<Response> {
    // Do not hold the account mutation queue while a caller uploads its body.
    const raw = request.method === "POST" ? await request.text() : "";
    return this.mutate(() => this.fetchSerial(request, raw));
  }
  private async fetchSerial(request: Request, raw: string): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/regional-owner") {
      if (request.method === "POST") {
        const body = JSON.parse(raw) as { region?: string };
        if (!["cn", "overseas"].includes(body.region ?? ""))
          return Response.json({ error: "invalid-region" }, { status: 400 });
        this.state.storage.sql.exec(
          "INSERT OR IGNORE INTO topology_region(id, region) VALUES (1, ?)",
          body.region,
        );
      } else if (request.method !== "GET")
        return new Response(null, { status: 405 });
      const row = this.state.storage.sql
        .exec<{ region: string }>(
          "SELECT region FROM topology_region WHERE id = 1",
        )
        .toArray()[0];
      return Response.json({ region: row?.region ?? null });
    }
    let job = this.read();
    if (job && job.expiresAt <= this.now()) {
      this.clear();
      job = null;
    }
    if (request.method === "GET") return this.response(job, url);
    if (request.method === "DELETE" || request.method === "PATCH") {
      if (!job || url.searchParams.get("id") !== job.id)
        return Response.json({ error: "job-changed" }, { status: 409 });
      if (request.method === "DELETE") {
        job.running = false;
        await this.state.storage.setAlarm(job.expiresAt);
      } else job.dismissed = true;
      this.write(job);
      return this.response(job, url);
    }
    if (request.method !== "POST")
      return Response.json({ error: "method-not-allowed" }, { status: 405 });
    if (new TextEncoder().encode(raw).length > MAX_SOURCE_BYTES + 16_384)
      return Response.json({ error: "source-too-large" }, { status: 413 });
    let body: { id?: string; projectText?: string };
    try {
      body = JSON.parse(raw);
    } catch {
      return Response.json({ error: "invalid-request" }, { status: 400 });
    }
    if (
      !body ||
      !/^[a-zA-Z0-9-]{8,80}$/.test(body.id ?? "") ||
      typeof body.projectText !== "string" ||
      new TextEncoder().encode(body.projectText).length > MAX_SOURCE_BYTES
    )
      return Response.json({ error: "invalid-source" }, { status: 400 });
    if (job?.id === body.id) return this.response(job, url); // lost acknowledgement
    if (job?.running)
      return Response.json({ error: "already-running" }, { status: 409 });
    if (job && this.now() - job.createdAt < 30_000)
      return Response.json(
        { error: "Please wait 30 seconds before starting another check." },
        { status: 429 },
      );
    let source;
    try {
      source = projectElectricalGraph(parseProject(body.projectText));
    } catch {
      return Response.json({ error: "invalid-project" }, { status: 400 });
    }
    const report: GalleryTopologyMatchReport = {
      scanned: 0,
      total: null,
      comparable: 0,
      matches: [],
      uncheckable: 0,
      complete: false,
      exactMatches: 0,
      limitedComparisons: 0,
      omittedMatches: 0,
    };
    if (source.status !== "ready" || source.graph.labels.length > 5000) {
      report.sourceError =
        source.status !== "ready"
          ? source.reason
          : "This circuit exceeds the background comparison size limit (5,000 graph vertices). Compare one Cell at a time.";
      report.complete = true;
    }
    job = {
      id: body.id!,
      createdAt: this.now(),
      expiresAt: this.now() + RETENTION,
      revision: 0,
      running: !report.complete,
      dismissed: false,
      ids: null,
      failures: 0,
      report,
    };
    await this.state.storage.setAlarm(
      job.running ? this.now() + 100 : job.expiresAt,
    );
    this.write(job, body.projectText);
    return this.response(job, url);
  }

  private checkpoint(job: Job): Promise<boolean> {
    return this.mutate(async () => {
      const current = this.read();
      if (!current || current.id !== job.id || !current.running) return false;
      job.dismissed = current.dismissed;
      job.revision = current.revision;
      await this.state.storage.setAlarm(
        job.running ? this.now() + 5_000 : job.expiresAt,
      );
      this.write(job);
      return true;
    });
  }

  async alarm(): Promise<void> {
    const job = await this.mutate(async () => {
      const current = this.read();
      if (!current) return null;
      if (current.expiresAt <= this.now()) {
        this.clear();
        return null;
      }
      // Install a retry before external reads. Network waits stay outside the
      // mutation queue, so cancellation does not wait for Gallery responses.
      await this.state.storage.setAlarm(
        current.running ? this.now() + 5_000 : current.expiresAt,
      );
      return current.running ? current : null;
    });
    if (!job) return;
    try {
      if (job.ids === null) {
        const response = await this.gallery("topology-inventory", {});
        if (!response.ok)
          throw new Error("Gallery inventory is temporarily unavailable");
        job.ids = ((await response.json()) as { ids: string[] }).ids;
        job.report.total = job.ids.length;
        if (!(await this.checkpoint(job))) return;
      }
      const source = projectElectricalGraph(
        parseProject(this.load("topology_source")),
      );
      if (source.status !== "ready") throw new Error(source.reason);
      for (
        let step = 0;
        step < 3 && job.report.scanned < job.ids.length;
        step++
      ) {
        const id = job.ids[job.report.scanned]!;
        const response = await this.gallery("entry", { id });
        // Cancellation/replacement can land while awaiting a Gallery read.
        const current = this.read();
        if (!current || current.id !== job.id || !current.running) return;
        job.dismissed = current.dismissed;
        if (response.status >= 500 || response.status === 429)
          throw new Error("Gallery temporarily unavailable; scan will retry");
        try {
          if (!response.ok) throw new Error("No longer public");
          const detail = (await response.json()) as {
            entry: GalleryFeedEntry;
            projectText: string;
            status: string;
          };
          if (detail.status !== "public") throw new Error("No longer public");
          const project = parseProject(detail.projectText);
          const candidate = projectElectricalGraph(project);
          if (
            candidate.status !== "ready" ||
            candidate.graph.labels.length > 5000
          )
            throw new Error("Candidate exceeds comparison limits");
          const comparison = compareTopologyCorrespondence(
            source.graph,
            candidate.graph,
            200_000,
          );
          countTopologyComparison(job.report, comparison);
          // A match names its circuit and the version compared, never the
          // drawing itself: opening it to compare spends a daily open.
          const ranked = [
            ...job.report.matches,
            {
              ...comparison,
              entry: {
                id: detail.entry.id,
                name: detail.entry.name,
                author: detail.entry.author,
                description: detail.entry.description,
                createdAt: detail.entry.createdAt,
                schemaVersion: detail.entry.schemaVersion,
                ...(detail.entry.previewRevision
                  ? { previewRevision: detail.entry.previewRevision }
                  : {}),
              },
            },
          ];
          // The browser check's ranking and selection, then the stored
          // result's bounds.
          const shown = closeTopologyMatches(ranked);
          let bytes = 0;
          job.report.matches = shown.matches.filter((match, index) => {
            bytes += new TextEncoder().encode(JSON.stringify(match)).length;
            return index < RESULT_LIMIT && bytes <= RESULT_BYTES;
          });
          // Only kept matches carry over, so each entry adds what it leaves out.
          job.report.omittedMatches =
            (job.report.omittedMatches ?? 0) +
            shown.omitted +
            shown.matches.length -
            job.report.matches.length;
        } catch {
          job.report.uncheckable++;
        }
        job.report.scanned++;
        job.failures = 0;
        if (job.report.scanned === job.ids.length) {
          job.report.complete = true;
          job.running = false;
        }
        if (!(await this.checkpoint(job))) return;
      }
      if (!job.ids.length) {
        job.report.complete = true;
        job.running = false;
        if (!(await this.checkpoint(job))) return;
      }
      await this.mutate(async () => {
        const current = this.read();
        if (!current || current.id !== job.id) return;
        await this.state.storage.setAlarm(
          current.running ? this.now() + 100 : current.expiresAt,
        );
      });
    } catch (error) {
      await this.mutate(async () => {
        const current = this.read();
        if (!current || current.id !== job.id || !current.running) return;
        current.failures++;
        if (current.failures >= 5) {
          current.running = false;
          current.report.error =
            error instanceof Error
              ? error.message
              : "Could not finish comparison. Try again.";
        }
        await this.state.storage.setAlarm(
          current.running
            ? this.now() + Math.min(60_000, 2 ** current.failures * 1_000)
            : current.expiresAt,
        );
        this.write(current);
      });
    }
  }
}

/** Source drawings never enter Gallery. The signed-in account selects the
 * private object; arbitrary client job ids grant no access. Signed out, a
 * check is Gallery content like any other: none can start, and a read finds
 * no job, so a waiting page does not keep retrying. */
export async function routeTopologyTaskRequest(
  request: Request,
  env: TopologyTaskEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === topologyJobPeerPath)
    return receiveJobCommand(request, env, async (command, user) => {
      if (command.action !== "local")
        return topologyRegistryCommand(command, user, env);
      if (!/^\/api\/topology-task(?:\?.*)?$/.test(command.path))
        return jobFailure("invalid-command", 400);
      return localTopology(
        new Request(url.origin + command.path, {
          method: command.method,
          ...(command.body === null ? {} : { body: command.body }),
        }),
        env,
        user,
      );
    });
  if (url.pathname !== "/api/topology-task") return null;
  if (!env.TOPOLOGY_TASK)
    return Response.json(
      { error: "durable-topology-unavailable" },
      { status: 503 },
    );
  if (!["GET", "POST", "PATCH", "DELETE"].includes(request.method))
    return new Response(null, { status: 405 });
  if (request.method !== "GET" && request.headers.get("origin") !== url.origin)
    return Response.json({ error: "forbidden" }, { status: 403 });
  const user = await sessionUserOf(request, env);
  const noStore = { "cache-control": "private, no-store" };
  if (!user)
    return request.method === "GET"
      ? Response.json({ job: null }, { headers: noStore })
      : Response.json(
          { error: "sign-in-required" },
          { status: 401, headers: noStore },
        );
  if (jobPeerConfigured(env)) {
    const region = await topologyRegion(request, env, user, (request) =>
      localTopology(request, env, user),
    );
    if (region instanceof Response) return region;
    if (region !== env.RESOURCE_REGION)
      return sendJobCommand(request, env, topologyJobPeerPath, {
        action: "local",
        method: request.method,
        path: url.pathname + url.search,
        body: request.method === "POST" ? await request.text() : null,
      });
  }
  if (env.RESOURCE_REGION && !jobPeerConfigured(env)) return jobFailure();
  return localTopology(request, env, user);
}

async function localTopology(
  request: Request,
  env: TopologyTaskEnv,
  user: SessionUser,
): Promise<Response> {
  const url = new URL(request.url);
  if (!env.TOPOLOGY_TASK) return jobFailure();
  const response = await env.TOPOLOGY_TASK.getByName(`user:${user.id}`).fetch(
    `https://topology/job${url.search}`,
    {
      method: request.method,
      ...(request.method === "POST" ? { body: await request.text() } : {}),
    },
  );
  const headers = new Headers(response.headers);
  headers.set("cache-control", "private, no-store");
  return new Response(response.body, { status: response.status, headers });
}
