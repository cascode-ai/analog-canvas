/**
 * What an action list or transaction reports back (its receipt), and the
 * pure helpers that fill one in.
 */
import type { AgentTransactSuccessResponseSchema } from "@icm/agent-adapter";
import type { ActionCall, ActionIssue } from "@icm/agent-adapter/authoring";
import type { z } from "zod";

type AgentTransactResponse = z.infer<typeof AgentTransactSuccessResponseSchema>;

export interface ApplyActionsReport {
  receiptRef?: string;
  apiVersion?: string;
  operation?: string;
  transactionId?: string;
  toRevision?: number;
  /** Findings for the unchanged Cell accompanying a structure-only result. */
  contextDiagnostics?: AgentTransactResponse["diagnostics"];
  refusalCode?: string;
  refusalRevision?: number;
  actions?: readonly unknown[];
  retention?:
    | {
        scope: "process";
        expiresAt: number;
        maxEntries: number;
        maxBytes: number;
      }
    | { scope: "inline"; reason: string };
  outcome?:
    "committed" | "partial" | "refused" | "preview" | "unchanged" | "view";
  mode?: "all" | "each";
  fromRevision?: number;
  committedTransactions?: number;
  undoSteps?: number;
  actionSummary?: {
    accepted: number[];
    rejected: number[];
    unattempted: number[];
    counts: { accepted: number; rejected: number; unattempted: number };
  };
  projectId?: string;
  workspaceId?: string | null;
  documentId?: string;
  requestId?: string;
  applied?: boolean;
  proposedRevision?: number;
  editKinds?: string[];
  diagnostics?: AgentTransactResponse["diagnostics"];
  diagnosticDelta?: AgentTransactResponse["diagnosticDelta"];
  projectStructure?: AgentTransactResponse["projectStructure"];
  semantic?: AgentTransactResponse["semantic"];
  resolvedRoutes?: AgentTransactResponse["resolvedRoutes"];
  terminalConnectivityChanged?: boolean;
  ok: boolean;
  stage: "compile" | "commit" | "done";
  /** Machine code for a failure (`STATE_CHANGED`, engine code, ...). */
  code?: string;
  message?: string;
  actionIndex?: number;
  actionKind?: string;
  /** ACTION_COMPILE_FAILED: every action the list refuses, in order. */
  issues?: ActionIssue[];
  revision?: number;
  transactions?: number;
  /** ACTION_BATCH_NOT_ATOMIC: the calls to send instead, in order. */
  calls?: ActionCall[];
  changedObjectIds?: string[];
  /**
   * The parts the transaction placed, new or put back, in Document order,
   * with the ID each got and its Reference (or Cell Pin name), so wiring
   * needs no read to learn them (#1525, #2697). A ground has no name.
   */
  placed?: PlacedPart[];
  /** Per-action outcomes in input order when `mode: "each"` ran (#2896). */
  results?: AgentTransactResponse["actionResults"];
  errors?: number;
  /** How many of `errors` are pins not wired yet (MISSING_PIN_NET). */
  unwiredPins?: number;
  warnings?: number;
  dryRun?: boolean;
}

/** ok describes the envelope. Outcome describes the actions and their actual effect. */
export function editOutcome(
  report: ApplyActionsReport,
  actions: readonly unknown[] | undefined,
  mode: "all" | "each" = "all",
): ApplyActionsReport {
  const accepted: number[] = [],
    rejected: number[] = [],
    unattempted: number[] = [];
  const evidence = report.diagnostics ?? report.contextDiagnostics;
  const failedFocus = evidence?.find(
    (d) => d.parameters?.focusStep !== undefined,
  )?.parameters?.actionIndex;
  const refused = new Set([
    failedFocus,
    report.actionIndex,
    ...(report.issues ?? [])
      .filter((issue) => issue.dependsOn === undefined)
      .map((issue) => issue.actionIndex),
  ]);
  for (const [index, action] of (actions ?? []).entries()) {
    const item = report.results?.[index];
    const skippedFocus =
      typeof failedFocus === "number" &&
      index > failedFocus &&
      (action as { kind?: string } | null)?.kind === "focus";
    if (refused.has(index)) rejected.push(index);
    else if (skippedFocus) unattempted.push(index);
    else if (item?.ok || (report.ok && mode === "all")) accepted.push(index);
    else if (item && item.code !== "DOCUMENT_NOT_FOUND") rejected.push(index);
    else unattempted.push(index);
  }
  const incomplete = rejected.length + unattempted.length > 0;
  const combined = evidence?.find(
    (d) => d.code === "ACTIONS_COMMITTED_TOGETHER",
  )?.parameters;
  const committedTransactions = report.applied
    ? Number(combined?.appliedTransactions ?? combined?.transactions ?? 1)
    : 0;
  const history =
    report.editKinds?.some((kind) => kind === "undo" || kind === "redo") ||
    actions?.some(
      (action) =>
        ["undo", "redo"].includes(
          (action as { kind?: string } | null)?.kind ?? "",
        ) && mode === "all",
    );
  return {
    ...report,
    outcome:
      !report.ok || (incomplete && !accepted.length)
        ? "refused"
        : incomplete
          ? "partial"
          : report.dryRun
            ? "preview"
            : report.applied
              ? "committed"
              : report.semantic
                ? "view"
                : "unchanged",
    applied: report.applied ?? false,
    committedTransactions,
    undoSteps: report.applied && !history ? 1 : 0,
    ...(actions
      ? {
          mode,
          actionSummary: {
            accepted,
            rejected,
            unattempted,
            counts: {
              accepted: accepted.length,
              rejected: rejected.length,
              unattempted: unattempted.length,
            },
          },
        }
      : {}),
  };
}

export interface PlacedPart {
  id: string;
  reference?: string;
  symbol: string;
}

/** The action an editor's refusal of an action list names, if it does. */
export function refusedAction(error: {
  actionIndex?: number | undefined;
  actionKind?: string | undefined;
}): { actionIndex?: number; actionKind?: string } {
  return error.actionIndex === undefined
    ? {}
    : {
        actionIndex: error.actionIndex,
        ...(error.actionKind ? { actionKind: error.actionKind } : {}),
      };
}

/**
 * A refused report that names the action it refused, by index and kind
 * (#1231), when `indexOf` can tell which one it was.
 */
/** A schema refusal that names the field, as `structureEdits[0].edits[1].kind: …`. */
export function schemaIssueText(issue: z.core.$ZodIssue | undefined): string {
  if (!issue) return "Invalid transaction";
  const path = issue.path
    .map((part, index) =>
      typeof part === "number"
        ? `[${part}]`
        : `${index === 0 ? "" : "."}${String(part)}`,
    )
    .join("");
  return path ? `${path}: ${issue.message}` : issue.message;
}
