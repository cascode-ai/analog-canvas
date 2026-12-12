/**
 * An action list that needs several transactions, committed as one: each
 * call the compiler names, in order, planned on the Document the call before
 * it left, inside one host history group. One Undo takes the whole list
 * back; a refused call puts the Project back as it was, so nothing changes.
 */
import type { CircuitProject, SchematicDocument } from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";

import { AuthoringActionSchema } from "./authoring-actions.js";
import type { ActionCall } from "./authoring-helper.js";
import type { ActionPlan } from "./authoring-plan.js";
import { diagnosticDeltaOf } from "./diagnostic-report.js";
import type { AgentOperationHost } from "./host.js";
import type {
  AgentActionResult,
  AgentCircuitRequest,
  AgentCircuitResponse,
  AgentDiagnostic,
} from "./schema.js";
import { terminalConnectivity } from "./terminal-connectivity.js";
import { placedInstances } from "./placed-instances.js";

type TransactRequest = Extract<AgentCircuitRequest, { operation: "transact" }>;
type TransactAnswer = Extract<
  AgentCircuitResponse,
  { operation: "transact"; ok: true }
>;
type Failure = Extract<AgentCircuitResponse, { ok: false }>;

type DiagnosticsFor = (
  project: CircuitProject | undefined,
  document: SchematicDocument,
  resolver: SymbolResolver,
) => AgentDiagnostic[];

export interface ActionCallsContext {
  request: TransactRequest & { actions: unknown[] };
  calls: readonly ActionCall[];
  initialRefusals?: Extract<ActionPlan, { kind: "split" }>["initialRefusals"];
  host: AgentOperationHost;
  /** The host's history group, which this needs. */
  atomically: NonNullable<AgentOperationHost["atomically"]>;
  /** The service itself: each call is planned and committed as one. */
  handle(input: unknown): AgentCircuitResponse;
  diagnosticsFor: DiagnosticsFor;
  before: {
    project: CircuitProject | undefined;
    document: SchematicDocument;
    resolver: SymbolResolver;
  };
}

/** Subcalls return planning events only. Equal codes (and even equal
 * messages) can describe different occurrences. Keep their original order. */
function planningEvents(actions: readonly unknown[]) {
  const notes: AgentDiagnostic[] = [];
  let wires = 0;
  const wireIndices = actions.map((action) =>
    rawActionKind(action) === "connect" ? wires++ : undefined,
  );
  function append(answer: TransactAnswer, indices: readonly number[]) {
    for (const note of answer.diagnostics) {
      const local = note.parameters?.actionIndex;
      const actionIndex =
        typeof local === "number"
          ? indices[local]
          : indices.length === 1
            ? indices[0]
            : undefined;
      const wireIndex =
        actionIndex !== undefined && note.parameters?.wireIndex !== undefined
          ? wireIndices[actionIndex]
          : undefined;
      notes.push({
        ...note,
        ...(wireIndex !== undefined
          ? {
              message: note.message.replace(
                /^Wire \d+:/u,
                "Wire " + (wireIndex + 1) + ":",
              ),
            }
          : {}),
        parameters: {
          ...note.parameters,
          eventIndex: notes.length,
          ...(actionIndex !== undefined ? { actionIndex } : {}),
          ...(wireIndex !== undefined ? { wireIndex } : {}),
        },
      });
    }
  }
  return { notes, append };
}

/** Renumber `actions[i]` in a call's text to the list's own indexes. */
function renumber(text: string, indices: readonly number[]): string {
  return text.replace(/actions\[(\d+)\]/gu, (whole, index: string) =>
    indices[Number(index)] === undefined
      ? whole
      : `actions[${indices[Number(index)]}]`,
  );
}

/** A call's refusal, named in the list's terms, with nothing changed. */
function listFailure(
  failure: Failure,
  indices: readonly number[],
  part: number,
  parts: number,
  revision: number,
): Failure {
  const at = (index: number | undefined) =>
    index === undefined ? undefined : (indices[index] ?? index);
  const { error } = failure;
  const message = renumber(error.message, indices);
  return {
    ...failure,
    revision,
    error: {
      ...error,
      message:
        part > 1
          ? `${message}${/[.!?]$/u.test(message) ? "" : "."} This list needed ${parts} transactions; transaction ${part} failed, so the ${part - 1} before it were taken back and nothing changed.`
          : message,
      ...(error.actionIndex === undefined
        ? {}
        : { actionIndex: at(error.actionIndex)! }),
      ...(error.issues
        ? {
            issues: error.issues.map((issue) => ({
              ...issue,
              actionIndex: at(issue.actionIndex)!,
              message: renumber(issue.message, indices),
              ...(issue.dependsOn === undefined
                ? {}
                : { dependsOn: at(issue.dependsOn)! }),
            })),
          }
        : {}),
    },
    diagnostics: failure.diagnostics.map((diagnostic) => {
      const actionIndex = diagnostic.parameters?.["actionIndex"];
      return typeof actionIndex === "number"
        ? {
            ...diagnostic,
            message: renumber(diagnostic.message, indices),
            parameters: {
              ...diagnostic.parameters,
              actionIndex: at(actionIndex)!,
            },
          }
        : diagnostic;
    }),
  };
}

/**
 * Run the calls as one history step and answer for the whole list: one
 * receipt from the state before to the state after, or the first refusal
 * with the Project as it was. A dry run runs them too, then takes them back.
 */
export function runActionCalls(
  context: ActionCallsContext,
): AgentCircuitResponse {
  const { request, host, before } = context;
  // The list's receipt names what all its calls placed.
  const { actions, includePlaced, actionMode: _actionMode, ...base } = request;
  const isFocus = (index: number) =>
    (actions[index] as { kind?: unknown } | null)?.kind === "focus";
  // A focus changes only the view: it follows the commit (#1517).
  const parts = context.calls
    .map((call) => call.actionIndices.filter((index) => !isFocus(index)))
    .filter((indices) => indices.length > 0);
  const focus = actions.flatMap((_, index) => (isFocus(index) ? [index] : []));
  const documentId = before.document.id;
  // The receipt compares the end with this start. Its first call reads it
  // too; kept here, it outlives the service's four recent reports however
  // many calls follow (#2697).
  const started = context.diagnosticsFor(
    before.project,
    before.document,
    before.resolver,
  );
  const current = () => ({
    project: host.getProject?.(),
    document: host.getDocument(documentId),
    resolver: host.getResolver(),
  });
  const send = (indices: readonly number[], suffix: string) => {
    const { project, document } = current();
    return context.handle({
      ...base,
      transactionId: `${request.transactionId}-${suffix}`.slice(0, 256),
      dryRun: false,
      expectedRevision: document?.revision ?? before.document.revision,
      ...(project && base.expectedStructureRevision !== undefined
        ? { expectedStructureRevision: project.structureRevision }
        : {}),
      actions: indices.map((index) => actions[index]),
    });
  };

  type Outcome =
    | { failure: Failure; indices: readonly number[]; part: number }
    | { answer: TransactAnswer };
  const { notes, append } = planningEvents(actions);
  const answers: Pick<
    TransactAnswer,
    "applied" | "diff" | "resolvedRoutes" | "projectStructure"
  >[] = [];
  const outcome = context.atomically(
    (): Outcome => {
      for (const [index, indices] of parts.entries()) {
        const answer = send(indices, `${index + 1}`);
        if (!answer.ok) return { failure: answer, indices, part: index + 1 };
        if (answer.operation !== "transact")
          throw new Error("A planned call answered with no transaction");
        const { applied, diff, resolvedRoutes, projectStructure } = answer;
        answers.push({ applied, diff, resolvedRoutes, projectStructure });
        const after = current();
        if (!after.document)
          return {
            failure: {
              apiVersion: request.apiVersion,
              requestId: request.requestId,
              operation: "transact",
              ok: false,
              error: {
                code: "DOCUMENT_NOT_FOUND",
                message: `Transaction ${index + 1} of this list removed Document ${documentId}, which the rest of it edits.`,
              },
              diagnostics: [],
            },
            indices,
            part: index + 1,
          };
        // While runningCalls is true, service.handle returns only the call's
        // own notes in diagnostics; standing diagnostics are read once at end.
        append(answer, indices);
      }
      return { answer: summary() };
    },
    (result) => "answer" in result && !request.dryRun,
  );
  if ("failure" in outcome) {
    if (
      outcome.part === 1 &&
      outcome.failure.error.code === "ACTION_COMPILE_FAILED"
    ) {
      const initial = context.initialRefusals?.();
      if (initial)
        return {
          ...outcome.failure,
          error: {
            ...outcome.failure.error,
            message: initial.message,
            actionIndex: initial.actionIndex,
            actionKind: initial.actionKind,
            issues: initial.issues,
          },
        };
    }
    return listFailure(
      outcome.failure,
      outcome.indices,
      outcome.part,
      parts.length,
      before.document.revision,
    );
  }
  if (request.dryRun)
    return {
      ...outcome.answer,
      applied: false,
      revision: before.document.revision,
    };
  if (!focus.length) return outcome.answer;
  const shown = send(focus, "focus");
  if (shown.ok && shown.operation === "transact")
    return {
      ...outcome.answer,
      ...(shown.semantic ? { semantic: shown.semantic } : {}),
    };
  // The edit stands; only the view did not follow it.
  const focusStep = shown.ok ? 0 : (shown.error.actionIndex ?? 0);
  const unshown: AgentDiagnostic = {
    parameters: { focusStep, actionIndex: focus[focusStep] ?? null },
    code: shown.ok ? "VIEW_STEP_SKIPPED" : shown.error.code,
    severity: "warning",
    message: `The edit committed; its focus was not shown${shown.ok ? "" : `: ${shown.error.message}`}`,
  };
  return {
    ...outcome.answer,
    diagnostics: [...outcome.answer.diagnostics, unshown],
    diagnosticDelta: {
      ...outcome.answer.diagnosticDelta!,
      added: [...outcome.answer.diagnosticDelta!.added, unshown],
    },
  };

  /** The whole list's receipt, read in the state its last call left. */
  function summary(): TransactAnswer {
    const after = current();
    const document = after.document ?? before.document;
    return summarizeBatchTransaction({
      request,
      documentId,
      before,
      after,
      document,
      started,
      answers,
      notes,
      transactionsTogetherCount: parts.length,
      includePlaced: Boolean(includePlaced),
      diagnosticsFor: context.diagnosticsFor,
    });
  }
}

type BatchSubAnswer = Pick<
  TransactAnswer,
  "applied" | "diff" | "resolvedRoutes" | "projectStructure"
>;

function summarizeBatchTransaction(input: {
  request: ActionCallsContext["request"];
  documentId: string;
  before: ActionCallsContext["before"];
  after: {
    project: CircuitProject | undefined;
    document: SchematicDocument | null | undefined;
    resolver: SymbolResolver;
  };
  document: SchematicDocument;
  started: readonly AgentDiagnostic[];
  answers: readonly BatchSubAnswer[];
  notes: readonly AgentDiagnostic[];
  transactionsTogetherCount: number;
  includePlaced: boolean;
  diagnosticsFor: ActionCallsContext["diagnosticsFor"];
  actionResults?: AgentActionResult[];
}): TransactAnswer {
  const {
    request,
    documentId,
    before,
    after,
    document,
    started,
    answers,
    notes,
    transactionsTogetherCount,
    includePlaced,
  } = input;
  const diagnostics = input.diagnosticsFor(
    after.project,
    document,
    after.resolver,
  );
  const anyApplied = answers.some((answer) => answer.applied);
  const added = [
    ...(transactionsTogetherCount > 1 && anyApplied
      ? [
          {
            code: "ACTIONS_COMMITTED_TOGETHER",
            severity: "info" as const,
            message: request.dryRun
              ? `These actions need ${transactionsTogetherCount} transactions; they would commit together as one Undo step.`
              : `These actions needed ${transactionsTogetherCount} transactions; they committed together as one Undo step.`,
            parameters: {
              transactions: transactionsTogetherCount,
              appliedTransactions: answers.filter((item) => item.applied)
                .length,
            },
          },
        ]
      : []),
    ...notes,
  ];
  // A Route later calls redrew answers with its last geometry.
  const routes = new Map<
    string,
    NonNullable<TransactAnswer["resolvedRoutes"]>[number]
  >();
  const kept = new Set(document.routes.map((route) => route.id));
  for (const answer of answers)
    for (const route of answer.resolvedRoutes ?? [])
      if (kept.has(route.routeId)) routes.set(route.routeId, route);
  const structure =
    after.project &&
    before.project &&
    after.project.structureRevision !== before.project.structureRevision
      ? {
          projectStructure: {
            fromRevision: before.project.structureRevision,
            toRevision: after.project.structureRevision,
            changedDocumentIds: [
              ...new Set(
                answers.flatMap(
                  (answer) => answer.projectStructure?.changedDocumentIds ?? [],
                ),
              ),
            ],
            documentIds: after.project.documents.map((item) => item.id),
            topDocumentId: after.project.topDocumentId,
          },
        }
      : {};
  return {
    apiVersion: request.apiVersion,
    requestId: request.requestId,
    operation: "transact",
    ok: true,
    applied: anyApplied,
    revision: document.revision,
    proposedRevision: document.revision,
    diff: {
      documentId,
      fromRevision: before.document.revision,
      toRevision: document.revision,
      editKinds: answers.flatMap((item) => item.diff.editKinds),
      changedObjectIds: [
        ...new Set(answers.flatMap((item) => item.diff.changedObjectIds)),
      ].sort(),
    },
    terminalConnectivityChanged:
      terminalConnectivity(before.document) !== terminalConnectivity(document),
    ...(includePlaced ? placedInstances(before.document, document) : {}),
    ...structure,
    diagnostics: [...added, ...diagnostics],
    diagnosticDelta: diagnosticDeltaOf(
      started,
      diagnostics,
      added,
      request.diagnosticDeltaDetail,
    ),
    ...(routes.size ? { resolvedRoutes: [...routes.values()] } : {}),
    ...(input.actionResults ? { actionResults: input.actionResults } : {}),
  };
}

export interface EachActionCallsContext extends Omit<
  ActionCallsContext,
  "calls" | "initialRefusals"
> {
  semanticControlPermitted: boolean;
}

function rawActionKind(action: unknown): string | undefined {
  if (typeof action !== "object" || action === null) return undefined;
  const kind = (action as { kind?: unknown }).kind;
  return typeof kind === "string" && kind.length > 0 ? kind : undefined;
}

/**
 * Best-effort `actionMode: "each"` (#2896): try every action in order inside
 * one Undo history group, keeping accepted ones so later actions see their
 * parts and wires, and returning per-action outcomes in `actionResults`.
 */
export function runEachActionCall(
  context: EachActionCallsContext,
): AgentCircuitResponse {
  const { request, host, before } = context;
  const { actions, includePlaced, actionMode: _actionMode, ...base } = request;
  const documentId = before.document.id;
  const started = context.diagnosticsFor(
    before.project,
    before.document,
    before.resolver,
  );
  const current = () => ({
    project: host.getProject?.(),
    document: host.getDocument(documentId),
    resolver: host.getResolver(),
  });
  const send = (indices: readonly number[], suffix: string) => {
    const { project, document } = current();
    return context.handle({
      ...base,
      transactionId: `${request.transactionId}-${suffix}`.slice(0, 256),
      dryRun: false,
      expectedRevision: document?.revision ?? before.document.revision,
      ...(project && base.expectedStructureRevision !== undefined
        ? { expectedStructureRevision: project.structureRevision }
        : {}),
      actions: indices.map((index) => actions[index]),
    });
  };

  const results: AgentActionResult[] = new Array(actions.length);
  const queuedFocus: number[] = [];
  const { notes, append } = planningEvents(actions);
  const answers: BatchSubAnswer[] = [];

  const outcome = context.atomically(
    () => {
      let documentRemoved = false;
      for (const [index, action] of actions.entries()) {
        const rawKind = rawActionKind(action);
        if (documentRemoved) {
          results[index] = {
            actionIndex: index,
            actionKind: rawKind ?? "schema",
            ok: false,
            code: "DOCUMENT_NOT_FOUND",
            message: `actions[${index}] (${rawKind ?? "schema"}): Document ${documentId} was removed by an earlier action in this list`,
          };
          continue;
        }
        if (rawKind === "focus") {
          const parsed = AuthoringActionSchema.safeParse(action);
          if (!parsed.success) {
            const issue = parsed.error.issues[0];
            results[index] = {
              actionIndex: index,
              actionKind: "focus",
              ok: false,
              code: "ACTION_COMPILE_FAILED",
              message: `actions[${index}] (focus): ${issue?.message ?? "Invalid action"}`,
            };
          } else if (!context.semanticControlPermitted) {
            results[index] = {
              actionIndex: index,
              actionKind: "focus",
              ok: false,
              code: "PERMISSION_DENIED",
              message: `actions[${index}] (focus): Semantic editor-control permission is not granted`,
            };
          } else if (request.dryRun) {
            results[index] =
              host.applySemanticIntent && host.semanticControlAvailable?.()
                ? { actionIndex: index, actionKind: "focus", ok: true }
                : {
                    actionIndex: index,
                    actionKind: "focus",
                    ok: false,
                    code: "VIEW_STEP_SKIPPED",
                    message: `actions[${index}] (focus): This Agent host does not provide a live editor control surface`,
                  };
          } else {
            queuedFocus.push(index);
          }
          continue;
        }
        if (rawKind === "undo" || rawKind === "redo") {
          results[index] = {
            actionIndex: index,
            actionKind: rawKind,
            ok: false,
            code: "EDIT_PRECONDITION",
            message: `actions[${index}] (${rawKind}): undo and redo must be sent alone, not in mode "each"`,
          };
          continue;
        }
        const answer = send([index], `${index + 1}`);
        if (!answer.ok) {
          results[index] = {
            actionIndex: index,
            actionKind: rawKind ?? answer.error.actionKind ?? "schema",
            ok: false,
            code: answer.error.code,
            message: renumber(answer.error.message, [index]),
          };
          continue;
        }
        if (answer.operation !== "transact")
          throw new Error("A planned call answered with no transaction");
        results[index] = {
          actionIndex: index,
          actionKind: rawKind ?? "action",
          ok: true,
        };
        const { applied, diff, resolvedRoutes, projectStructure } = answer;
        answers.push({ applied, diff, resolvedRoutes, projectStructure });
        append(answer, [index]);
        if (!current().document) documentRemoved = true;
      }

      const after = current();
      const document =
        after.document ??
        after.project?.documents.find(
          (item) => item.id === after.project?.topDocumentId,
        ) ??
        before.document;
      const anyApplied = answers.some((answer) => answer.applied);
      const appliedCount = answers.filter((answer) => answer.applied).length;
      const answer = summarizeBatchTransaction({
        request,
        documentId,
        before,
        after,
        document,
        started,
        answers,
        notes,
        transactionsTogetherCount: appliedCount,
        includePlaced: Boolean(includePlaced && anyApplied),
        diagnosticsFor: context.diagnosticsFor,
        actionResults: results,
      });
      return { answer, anyApplied };
    },
    (result) => result.anyApplied && !request.dryRun,
  );

  if (request.dryRun) {
    const { placed: _placed, ...rest } = outcome.answer;
    return {
      ...rest,
      applied: false,
      revision: before.document.revision,
    };
  }
  if (!queuedFocus.length) return outcome.answer;

  let semantic: TransactAnswer["semantic"];
  for (const index of queuedFocus) {
    const shown = send([index], `focus-${index + 1}`);
    if (shown.ok && shown.operation === "transact") {
      results[index] = { actionIndex: index, actionKind: "focus", ok: true };
      if (shown.semantic) semantic = shown.semantic;
    } else {
      results[index] = {
        actionIndex: index,
        actionKind: "focus",
        ok: false,
        code: shown.ok ? "VIEW_STEP_SKIPPED" : shown.error.code,
        message: shown.ok
          ? `actions[${index}] (focus): View step skipped`
          : renumber(shown.error.message, [index]),
      };
    }
  }
  return {
    ...outcome.answer,
    actionResults: results,
    ...(semantic ? { semantic } : {}),
  };
}
