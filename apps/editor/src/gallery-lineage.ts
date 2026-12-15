import { createId, type CircuitProject } from "@icm/model";
import { branchPublicProject, parseProject } from "@icm/project-protocol";

// Keep credentials out of Project Code, exports, the clipboard and public responses.
// Imported Projects cannot recover a receipt by reusing an editable Project id.
type Credit = { kind: "branch" | "cell"; expires: number };
const copies = new WeakMap<CircuitProject, Map<string, Credit>>();
const lifetime = 30 * 24 * 60 * 60 * 1000;
type CloudSave = { id: string; revision: number; saveToken?: string };
const creditKey = (id: string) => "icm.cloud-copy.v1." + id;

// Only a Cloud binding may locate these private hints. Project Code cannot.
// The Gallery still checks the receipt, issuing region, account and expiry.
export function saveCopyCredit(project: CircuitProject, saved: CloudSave) {
  const entries = copies.get(project);
  if (!entries) return;
  try {
    localStorage.setItem(
      creditKey(saved.id),
      JSON.stringify({
        version: saved.saveToken ?? saved.revision,
        entries: [...entries].filter(([, value]) => value.expires > Date.now()),
      }),
    );
  } catch {
    /* Private browsing or a full cache must not block a Cloud save. */
  }
}
export function forgetCopyCredit(id: string) {
  try {
    localStorage.removeItem(creditKey(id));
  } catch {
    /* Storage disabled. */
  }
}
export function restoreCopyCredit(
  project: CircuitProject,
  saved?: CloudSave | null,
) {
  if (!saved || copies.has(project)) return;
  try {
    const data = JSON.parse(
      localStorage.getItem(creditKey(saved.id)) ?? "null",
    );
    if (
      data?.version !== (saved.saveToken ?? saved.revision) ||
      !Array.isArray(data.entries)
    )
      return;
    const valid = new Map<string, Credit>();
    for (const [receipt, value] of data.entries) {
      if (
        typeof receipt === "string" &&
        (value?.kind === "branch" || value?.kind === "cell") &&
        Number.isFinite(value.expires) &&
        value.expires > Date.now()
      )
        valid.set(receipt, value);
    }
    if (valid.size) copies.set(project, valid);
    else forgetCopyCredit(saved.id);
  } catch {
    /* A missing cache never prevents opening the drawing. */
  }
}
export function inheritCopies(previous: CircuitProject, next: CircuitProject) {
  const receipts = copies.get(previous);
  if (receipts) copies.set(next, new Map(receipts));
}
export function rememberCopy(
  project: CircuitProject,
  receipt: string,
  kind: "branch" | "cell" = "cell",
) {
  const receipts = copies.get(project) ?? new Map<string, Credit>();
  receipts.set(receipt, { kind, expires: Date.now() + lifetime });
  copies.set(project, receipts);
}
export function sourceReceipts(project: CircuitProject, update = false) {
  const receipts = Array.from(copies.get(project) ?? [])
    .filter(
      ([, { kind, expires }]) =>
        expires > Date.now() && (!update || kind === "cell"),
    )
    .map(([receipt]) => receipt);
  return receipts.length ? receipts : undefined;
}
export async function copyGalleryEntry(
  entryId: string,
  revisionId: string,
  kind: "branch" | "cell",
  fetchLike: typeof fetch = fetch,
  versionId?: string,
) {
  const response = await fetchLike(
    `/api/gallery/${encodeURIComponent(entryId)}/copy`,
    {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind, revisionId, versionId }),
    },
  );
  if (!response.ok)
    throw new Error(
      response.status === 401
        ? "Sign in to Branch with confirmed credit."
        : "Source revision unavailable",
    );
  const result = (await response.json()) as {
    entry?: Parameters<typeof branchPublicProject>[3];
    receipt: string;
    projectText: string;
  };
  if (
    typeof result.receipt !== "string" ||
    typeof result.projectText !== "string"
  )
    throw new Error("Invalid Gallery copy");
  return result;
}
export async function cellReceipt(
  entryId: string,
  revisionId?: string,
  fetchLike: typeof fetch = fetch,
) {
  if (!revisionId) return undefined;
  return copyGalleryEntry(entryId, revisionId, "cell", fetchLike)
    .then((copy) => copy.receipt)
    .catch(() => undefined);
}
export function independentBranch(project: CircuitProject) {
  return {
    ...project,
    id: createId("project"),
    structureRevision: 0,
    name: project.name + " · branch",
  };
}
export async function loadBranch(
  entryId: string,
  revisionId: string,
  fetchLike: typeof fetch = fetch,
) {
  const { receipt, projectText, entry } = await copyGalleryEntry(
    entryId,
    revisionId,
    "branch",
    fetchLike,
  );
  const project = parseProject(projectText);
  const branch = branchPublicProject(
    project,
    createId("project"),
    entryId,
    entry,
  );
  branch.name += " · branch";
  rememberCopy(branch, receipt, "branch");
  return branch;
}

export const placementReceipts = new WeakMap<object, string>();
