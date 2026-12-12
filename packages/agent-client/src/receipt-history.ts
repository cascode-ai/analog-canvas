import type { ApplyActionsReport } from "./session-receipts.js";

interface Owner {
  sessionId: string | undefined;
  projectId: string;
  workspaceId: string | null;
  contextRevision: string | null;
}

const maxEntries = 32;
const maxBytes = 32 * 1024 * 1024;
const lifetimeMs = 30 * 60_000;

function sameTarget(a: Owner, b: Owner) {
  return (
    a.sessionId === b.sessionId &&
    a.projectId === b.projectId &&
    a.workspaceId === b.workspaceId &&
    a.contextRevision === b.contextRevision
  );
}

/** Each client belongs to one origin and task. This short-lived history has
 * no role in mutation identity, dispatch or retry. */
export class ReceiptHistory {
  private readonly records = new Map<
    string,
    {
      owner: Owner;
      report: ApplyActionsReport;
      bytes: number;
      expiresAt: number;
    }
  >();
  private bytes = 0;
  // Keep a bounded reason after dropping the private result.
  private readonly discarded = new Map<
    string,
    "RECEIPT_EXPIRED" | "RECEIPT_EVICTED"
  >();

  get size() {
    return this.records.size;
  }

  clear() {
    this.records.clear();
    this.discarded.clear();
    this.bytes = 0;
  }

  store(
    report: ApplyActionsReport,
    owner: Owner,
    now: number,
  ): ApplyActionsReport {
    for (const entry of this.records.values()) {
      if (
        now < entry.expiresAt &&
        entry.report.requestId === report.requestId &&
        sameTarget(entry.owner, owner)
      )
        return structuredClone(entry.report);
    }
    // A deleted target can never pass the subsequent roster check.
    if (
      report.applied &&
      report.documentId &&
      report.projectStructure?.documentIds &&
      !report.projectStructure.documentIds.includes(report.documentId)
    )
      return {
        ...report,
        retention: { scope: "inline", reason: "target Document removed" },
      };
    const bytes = Buffer.byteLength(JSON.stringify(report));
    if (bytes > maxBytes)
      return {
        ...report,
        retention: {
          scope: "inline",
          reason: "receipt exceeds process storage limit",
        },
      };
    const receiptRef = crypto.randomUUID();
    const expiresAt = now + lifetimeMs;
    const stored: ApplyActionsReport = {
      ...report,
      receiptRef,
      retention: { scope: "process", expiresAt, maxEntries, maxBytes },
    };
    this.records.set(receiptRef, {
      owner,
      report: structuredClone(stored),
      bytes,
      expiresAt,
    });
    this.bytes += bytes;
    for (const [ref, entry] of this.records) {
      if (
        this.bytes <= maxBytes &&
        this.records.size <= maxEntries &&
        now < entry.expiresAt
      )
        break;
      this.records.delete(ref);
      this.discarded.set(
        ref,
        now >= entry.expiresAt ? "RECEIPT_EXPIRED" : "RECEIPT_EVICTED",
      );
      if (this.discarded.size > maxEntries) {
        const oldest = this.discarded.keys().next().value;
        if (oldest !== undefined) this.discarded.delete(oldest);
      }
      this.bytes -= entry.bytes;
    }
    return stored;
  }

  list(owner: Owner, documents: string[], now: number) {
    return [...this.records.values()]
      .filter(
        (item) =>
          now < item.expiresAt &&
          sameTarget(item.owner, owner) &&
          item.report.documentId !== undefined &&
          documents.includes(item.report.documentId),
      )
      .map((item) => structuredClone(item.report));
  }

  read(
    ref: string,
    owner: Owner,
    documents: string[],
    now: number,
    documentId?: string,
  ) {
    const entry = this.records.get(ref);
    if (!entry)
      return {
        ok: false as const,
        code: this.discarded.get(ref) ?? "RECEIPT_UNAVAILABLE",
        message: "No longer retained by this client. Do not repeat the edit.",
      };
    if (
      !sameTarget(entry.owner, owner) ||
      entry.report.documentId === undefined ||
      !documents.includes(entry.report.documentId) ||
      (documentId && documentId !== entry.report.documentId)
    )
      return {
        ok: false as const,
        code: "RECEIPT_TARGET_MISMATCH",
        message: "The authorized target changed.",
      };
    if (now >= entry.expiresAt)
      return {
        ok: false as const,
        code: "RECEIPT_EXPIRED",
        message: "This receipt expired. Do not repeat the edit.",
      };
    return {
      ok: true as const,
      historical: true,
      receipt: structuredClone(entry.report),
    };
  }
}
