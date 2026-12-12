import { createHash } from "node:crypto";
import type { ApplyActionsReport } from "@icm/agent-client";
import { z } from "zod";

const ordinal = z.number().int().positive();
export const ReceiptTarget = z.strictObject({
  kind: z.literal("receipt"),
  ref: z.string().min(1),
  actionIndices: z.array(z.number().int().nonnegative()).min(1).optional(),
  wireOrdinals: z.array(ordinal).min(1).optional(),
  objectIds: z.array(z.string().min(1)).min(1).optional(),
  objectOrdinals: z.array(ordinal).min(1).optional(),
  diagnosticGroups: z
    .array(z.enum(["diagnostics", "added", "removed"]))
    .min(1)
    .optional(),
  diagnosticCodes: z.array(z.string().min(1)).min(1).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  cursor: z.string().min(1).max(160).optional(),
});

type Target = z.infer<typeof ReceiptTarget>;

/** One pass over each original sequence. A union never repeats an item
 * matched twice and never coalesces equal items at different positions. */
export function receiptView(report: ApplyActionsReport, target: Target) {
  const { cursor, limit: requested, kind: _kind, ref, ...select } = target;
  const filtered = Object.keys(select).length > 0;
  const [start, size] = cursor?.split(".") ?? [];
  const offset = Number(start ?? 0);
  const limit = requested ?? Number(size ?? Infinity);
  const continuation = (at: number) => {
    const binding = JSON.stringify([
      ref,
      report.requestId,
      report.revision,
      select,
      limit,
      at,
    ]);
    return [
      at,
      limit,
      createHash("sha256").update(binding).digest("base64url"),
    ].join(".");
  };
  if (
    cursor &&
    (!Number.isSafeInteger(offset) ||
      offset < 1 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1000 ||
      cursor !== continuation(offset))
  )
    return {
      ok: false,
      code: "RECEIPT_CURSOR_MISMATCH",
      message: "Keep the original receipt, selection, and page size.",
    };

  const actions = new Set(select.actionIndices);
  const ids = new Set(select.objectIds);
  for (const n of select.objectOrdinals ?? []) {
    const id = report.changedObjectIds?.[n - 1];
    if (id) ids.add(id);
  }
  const wires = new Set(select.wireOrdinals);
  let wire = 0;
  report.actions?.forEach((action, i) => {
    const item = action as { kind?: string; id?: string } | null;
    if (item?.kind === "connect" && wires.has(++wire)) actions.add(i);
    if (item?.id && ids.has(item.id)) actions.add(i);
  });
  const routes = new Set(ids);
  for (const item of report.diagnostics ?? report.contextDiagnostics ?? []) {
    const { actionIndex, wireIndex, routeId } = item.parameters ?? {};
    if (
      typeof routeId === "string" &&
      ((typeof actionIndex === "number" && actions.has(actionIndex)) ||
        (typeof wireIndex === "number" && wires.has(wireIndex + 1)))
    )
      routes.add(routeId);
  }
  const codes = new Set(select.diagnosticCodes);
  let total = 0,
    matched = 0,
    returned = 0;
  const counts: Record<string, number> = {};
  const actionIndices: number[] = [];
  const take = (name: string, items: readonly unknown[]) => {
    counts[name] = items.length;
    total += items.length;
    return items.filter((value, index) => {
      if (filtered && !matches(name, value, index)) return false;
      if (matched++ < offset || returned >= limit) return false;
      returned++;
      if (name === "actions") actionIndices.push(index);
      return true;
    });
  };
  function matches(name: string, value: unknown, index: number) {
    if (name === "actions") return actions.has(index);
    if (name === "changedObjectIds") return ids.has(value as string);
    if (name === "editKinds" || name === "removedIds")
      return (
        name === "removedIds" && select.diagnosticGroups?.includes("removed")
      );
    const item = value as {
      id?: string;
      routeId?: string;
      code?: string;
      objectIds?: string[];
      actionIndex?: number;
      parameters?: Record<string, unknown>;
    };
    const actionIndex = item.actionIndex ?? item.parameters?.actionIndex;
    const wireIndex = item.parameters?.wireIndex;
    const routeId = item.routeId ?? item.parameters?.routeId;
    return (
      (name === "contextDiagnostics" &&
        select.diagnosticGroups?.includes("diagnostics")) ||
      ((name === "added" || name === "removed" || name === "diagnostics") &&
        select.diagnosticGroups?.includes(name)) ||
      (typeof actionIndex === "number" && actions.has(actionIndex)) ||
      (typeof wireIndex === "number" && wires.has(wireIndex + 1)) ||
      (typeof routeId === "string" && routes.has(routeId)) ||
      (item.id && ids.has(item.id)) ||
      item.objectIds?.some((id) => ids.has(id)) ||
      (item.code && codes.has(item.code))
    );
  }
  // Scalars and the outcome header stay on every page. Only the original
  // arrays are sliced, so concatenating like-named lists is lossless.
  const project = (record: object) =>
    Object.fromEntries(
      Object.entries(record).map(([key, value]) => [
        key,
        Array.isArray(value) ? take(key, value) : value,
      ]),
    );
  const receipt = project(report);
  if (report.diagnosticDelta)
    receipt.diagnosticDelta = project(report.diagnosticDelta);
  const complete = offset + returned >= matched;
  return {
    ok: true,
    historical: true,
    receipt,
    coverage: {
      counts,
      total,
      matched,
      returned,
      complete,
      ...(filtered ? { actionIndices } : {}),
      ...(!complete
        ? { omitted: "page" }
        : filtered
          ? { omitted: "selection" }
          : {}),
    },
    ...(!complete ? { nextCursor: continuation(offset + returned) } : {}),
  };
}
