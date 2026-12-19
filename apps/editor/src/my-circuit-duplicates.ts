import type { CircuitProject } from "@icm/model";
import {
  compareElectricalGraphs,
  compareTopologyCorrespondence,
  projectElectricalGraph,
  type ElectricalGraph,
  type TopologyCorrespondence,
} from "@icm/netlist";
import { parseProject } from "@icm/project-protocol";
import type { CloudProjectSummary } from "./features/editor-shell/cloud-projects";
import type { MineEntry } from "./components/my-submissions";
import { requestGalleryScan } from "./gallery-scan-request";
import {
  closeTopologyMatches,
  countTopologyComparison,
} from "./gallery-topology-selection";

interface MyCircuitItemBase {
  readonly key: string;
  readonly id: string;
  readonly name: string;
  readonly date: string;
}

export interface MyShelfCircuitItem extends MyCircuitItemBase {
  readonly kind: "shelf";
  readonly revision: number;
  /** Published Gallery entry linked to this saved shelf Project, when any. */
  readonly publishedEntryId?: string;
}

export interface MyPublishedCircuitItem extends MyCircuitItemBase {
  readonly kind: "published";
  readonly status: string;
  readonly revisionId?: string;
  readonly previewRevision?: string;
}

/** One circuit belonging to the signed-in account: either on My shelf or published. */
export type MyCircuitItem = MyShelfCircuitItem | MyPublishedCircuitItem;

// Only identifiers and revisions may travel with the history entry.
// Names and links are reconstructed from the signed-in account's current lists.
export interface DuplicateReturn {
  account: string;
  expires: number;
  groups: string[][];
  focus?: string;
}

export interface MyCircuitDuplicateReport {
  resume?: DuplicateReturn;
  restored?: "previous" | "changed";
  scanned: number;
  total: number | null;
  comparable: number;
  groups: MyCircuitItem[][];
  uncheckable: Array<{ item: MyCircuitItem; reason: string }>;
  complete: boolean;
  error?: string;
}

export interface MyCircuitTopologyMatch extends TopologyCorrespondence {
  entry: MyCircuitItem;
}

export interface MyCircuitTopologyMatchReport {
  scanned: number;
  total: number | null;
  comparable: number;
  matches: MyCircuitTopologyMatch[];
  uncheckable: number;
  complete: boolean;
  exactMatches?: number;
  limitedComparisons?: number;
  omittedMatches?: number;
  sourceError?: string;
  error?: string;
}

export interface MyCircuitTopologyOptions {
  readonly excludeProjectId?: string | null | undefined;
  readonly excludeGalleryEntryId?: string | null | undefined;
}

const ACTIVE_GALLERY_STATUSES = new Set(["public", "pending"]);

function isUnauthorized(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    error.status === 401
  );
}

function scanErrorMessage(error: unknown): string {
  if (isUnauthorized(error)) {
    return "Sign in to check your circuits for duplicates.";
  }
  return error instanceof Error ? error.message : "Scan interrupted";
}

/**
 * List only the signed-in account's own circuits: saved Cloud Projects on My
 * shelf plus unlinked active Gallery entries from `/api/gallery/mine`. A saved
 * Project linked via `galleryEntryId` to a published Gallery entry stays one
 * logical circuit so publishing a saved drawing never flags it as a duplicate
 * of itself (#2742).
 */
async function loadMyCircuitItems(
  request: (url: string) => Promise<unknown>,
  options: MyCircuitTopologyOptions = {},
): Promise<MyCircuitItem[]> {
  const [projectsPayload, minePayload] = (await Promise.all([
    request("/api/projects"),
    request("/api/gallery/mine"),
  ])) as [{ projects?: CloudProjectSummary[] }, { entries?: MineEntry[] }];
  if (
    !Array.isArray(projectsPayload?.projects) ||
    !Array.isArray(minePayload?.entries)
  ) {
    throw new Error("Could not read your circuits.");
  }

  const activePublished = minePayload.entries.filter((entry) =>
    ACTIVE_GALLERY_STATUSES.has(entry.status),
  );
  const publishedById = new Map(
    activePublished.map((entry) => [entry.id, entry] as const),
  );
  const linkedGalleryIds = new Set<string>();
  const items: MyCircuitItem[] = [];

  for (const project of projectsPayload.projects) {
    const linked = project.galleryEntryId
      ? publishedById.get(project.galleryEntryId)
      : undefined;
    if (linked) linkedGalleryIds.add(linked.id);
    if (
      (options.excludeProjectId && project.id === options.excludeProjectId) ||
      (options.excludeGalleryEntryId &&
        project.galleryEntryId === options.excludeGalleryEntryId)
    ) {
      continue;
    }
    items.push({
      key: `shelf:${project.id}`,
      kind: "shelf",
      id: project.id,
      name: project.name,
      date: project.updatedAt,
      revision: project.revision,
      ...(linked ? { publishedEntryId: linked.id } : {}),
    });
  }

  for (const entry of activePublished) {
    if (linkedGalleryIds.has(entry.id)) continue;
    if (
      options.excludeGalleryEntryId &&
      entry.id === options.excludeGalleryEntryId
    ) {
      continue;
    }
    items.push({
      key: `published:${entry.id}`,
      kind: "published",
      id: entry.id,
      name: entry.name,
      date: entry.createdAt,
      ...(entry.revisionId ? { revisionId: entry.revisionId } : {}),
      ...(entry.previewRevision
        ? { previewRevision: entry.previewRevision }
        : {}),
      status: entry.status,
    });
  }

  return items;
}

async function fetchItemProjectText(
  item: MyCircuitItem,
  request: (url: string) => Promise<unknown>,
): Promise<string> {
  if (item.kind === "shelf") {
    const detail = (await request(
      `/api/projects/${encodeURIComponent(item.id)}`,
    )) as {
      project?: { revision?: number; projectText?: string };
    };
    if (typeof detail?.project?.projectText !== "string") {
      throw new Error("Circuit is no longer on your shelf");
    }
    if (detail.project.revision !== item.revision) {
      throw new Error("Circuit changed during scanning; scan again");
    }
    return detail.project.projectText;
  }

  const detail = (await request(
    `/api/gallery/${encodeURIComponent(item.id)}`,
  )) as {
    status?: string;
    projectText?: string;
    entry?: { previewRevision?: string; revisionId?: string };
  };
  if (
    !detail?.status ||
    !ACTIVE_GALLERY_STATUSES.has(detail.status) ||
    typeof detail.projectText !== "string"
  ) {
    throw new Error("Circuit is no longer available");
  }
  if (
    (item.revisionId && detail.entry?.revisionId !== item.revisionId) ||
    (item.previewRevision &&
      detail.entry?.previewRevision !== item.previewRevision)
  ) {
    throw new Error("Circuit changed during scanning; scan again");
  }
  return detail.projectText;
}

/**
 * Shared batch-of-3 reader for personal duplicate and topology scans: loads
 * the signed-in account's own circuits with `credentials: "same-origin"`,
 * extracts each electrical graph, and aborts immediately on cancellation or 401.
 */
async function scanMyCircuitGraphs(
  fetchLike: typeof fetch,
  signal: AbortSignal | undefined,
  options: MyCircuitTopologyOptions,
  handlers: {
    onTotal: (total: number) => void;
    onScanned: () => void;
    onGraph: (item: MyCircuitItem, graph: ElectricalGraph) => void;
    onUncheckable: (item: MyCircuitItem, error: unknown) => void;
    onBatchEnd: () => void;
  },
): Promise<void> {
  const request = (url: string) =>
    requestGalleryScan(url, fetchLike, signal, "same-origin", "your circuits");
  signal?.throwIfAborted();
  const items = await loadMyCircuitItems(request, options);
  handlers.onTotal(items.length);
  handlers.onBatchEnd();

  for (let offset = 0; offset < items.length; offset += 3) {
    const batch = items.slice(offset, offset + 3);
    const payloads = await Promise.allSettled(
      batch.map((item) => fetchItemProjectText(item, request)),
    );
    for (const [index, item] of batch.entries()) {
      signal?.throwIfAborted();
      handlers.onScanned();
      try {
        const payload = payloads[index]!;
        if (payload.status === "rejected") throw payload.reason;
        const result = projectElectricalGraph(parseProject(payload.value));
        if (result.status !== "ready") throw new Error(result.reason);
        handlers.onGraph(item, result.graph);
      } catch (error) {
        if (signal?.aborted || isUnauthorized(error)) throw error;
        handlers.onUncheckable(item, error);
      }
    }
    handlers.onBatchEnd();
  }
}

function scanIdentity(item: MyCircuitItem) {
  return JSON.stringify(
    item.kind === "published"
      ? [item.key, item.revisionId, item.previewRevision, item.status]
      : [item.key, item.revision, item.publishedEntryId],
  );
}

export async function resumeDuplicates(
  saved: DuplicateReturn,
  account: string,
  fetchLike: typeof fetch = fetch,
): Promise<MyCircuitDuplicateReport> {
  const unavailable = "Check your circuits again.";
  if (saved.account !== account || !(saved.expires > Date.now()))
    throw new Error(unavailable);
  const items = await loadMyCircuitItems((url) =>
    requestGalleryScan(
      url,
      fetchLike,
      undefined,
      "same-origin",
      "your circuits",
    ),
  );
  if (saved.expires <= Date.now()) throw new Error(unavailable);
  const current = new Map(items.map((item) => [scanIdentity(item), item]));
  const groups = saved.groups
    .map((group) => group.flatMap((id) => current.get(id) ?? []))
    .filter((group) => group.length > 1);
  if (!groups.length) throw new Error("Your circuits changed. Check again.");
  const retained = groups.flat();
  const changed = retained.length !== saved.groups.flat().length;
  const focus =
    retained.find((item) => item.key === saved.focus) ?? retained[0]!;
  return {
    complete: true,
    total: items.length,
    scanned: 0,
    comparable: 0,
    groups,
    uncheckable: [],
    restored: changed ? "changed" : "previous",
    resume: {
      ...saved,
      groups: groups.map((group) => group.map(scanIdentity)),
      focus: focus.key,
    },
  };
}

/**
 * Compare netlists across ONLY the signed-in user's own circuits (My shelf +
 * active published Gallery entries) to find exact electrical duplicates (#2742).
 */
export async function scanMyCircuitDuplicates(
  onProgress: (report: MyCircuitDuplicateReport) => void,
  fetchLike: typeof fetch = fetch,
  signal?: AbortSignal,
  account?: string,
): Promise<MyCircuitDuplicateReport> {
  const report: MyCircuitDuplicateReport = {
    scanned: 0,
    total: null,
    comparable: 0,
    groups: [],
    uncheckable: [],
    complete: false,
  };
  const buckets = new Map<
    string,
    Array<{ graph: ElectricalGraph; items: MyCircuitItem[] }>
  >();
  const publish = () => {
    report.groups = [...buckets.values()].flatMap((bucket) =>
      bucket
        .filter((entry) => entry.items.length > 1)
        .map((entry) => entry.items),
    );
    onProgress(structuredClone(report));
  };

  try {
    await scanMyCircuitGraphs(
      fetchLike,
      signal,
      {},
      {
        onTotal: (total) => {
          report.total = total;
        },
        onScanned: () => {
          report.scanned++;
        },
        onGraph: (item, graph) => {
          const bucket = buckets.get(graph.bucket) ?? [];
          let match: (typeof bucket)[number] | undefined;
          for (const candidate of bucket) {
            const comparison = compareElectricalGraphs(graph, candidate.graph);
            if (comparison === "unknown") {
              throw new Error("Comparison limit reached; needs manual review");
            }
            if (comparison === "equal") {
              match = candidate;
              break;
            }
          }
          if (match) match.items.push(item);
          else bucket.push({ graph, items: [item] });
          buckets.set(graph.bucket, bucket);
          report.comparable++;
        },
        onUncheckable: (item, error) => {
          report.uncheckable.push({
            item,
            reason:
              error instanceof Error
                ? error.message
                : "Could not compare this circuit",
          });
        },
        onBatchEnd: publish,
      },
    );
    report.complete = true;
    if (account && report.groups.length) {
      report.resume = {
        account,
        expires: Date.now() + 15 * 60_000,
        groups: report.groups.map((group) => group.map(scanIdentity)),
      };
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    report.error = scanErrorMessage(error);
  }
  publish();
  return report;
}

/**
 * Compare one live Cell against ONLY the signed-in user's other circuits
 * (My shelf + active published Gallery entries), skipping the edited circuit (#2742).
 */
export async function scanMyCircuitTopologyMatches(
  project: CircuitProject,
  onProgress: (report: MyCircuitTopologyMatchReport) => void,
  options: MyCircuitTopologyOptions = {},
  fetchLike: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<MyCircuitTopologyMatchReport> {
  const source = projectElectricalGraph(project);
  const report: MyCircuitTopologyMatchReport = {
    scanned: 0,
    total: null,
    comparable: 0,
    matches: [],
    uncheckable: 0,
    complete: false,
  };
  if (source.status !== "ready") {
    report.sourceError = source.reason;
    report.complete = true;
    onProgress(structuredClone(report));
    return report;
  }

  const candidates: MyCircuitTopologyMatch[] = [];
  const publish = () => {
    const selected = closeTopologyMatches(candidates);
    report.matches = selected.matches;
    if (selected.omitted) report.omittedMatches = selected.omitted;
    else delete report.omittedMatches;
    onProgress(structuredClone(report));
  };

  try {
    await scanMyCircuitGraphs(fetchLike, signal, options, {
      onTotal: (total) => {
        report.total = total;
      },
      onScanned: () => {
        report.scanned++;
      },
      onGraph: (item, graph) => {
        const match = compareTopologyCorrespondence(source.graph, graph);
        countTopologyComparison(report, match);
        candidates.push({ entry: item, ...match });
      },
      onUncheckable: () => {
        report.uncheckable++;
      },
      onBatchEnd: publish,
    });
    report.complete = true;
  } catch (error) {
    if (signal?.aborted) throw error;
    report.error = scanErrorMessage(error);
  }
  publish();
  return report;
}
