// Read-only. One row per revision and material. A separately reviewed pin
// authorizes a batch, never a row's self-declared owner or visibility.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import registry from "../config/gallery-sources.json" with { type: "json" };

export const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const key = (r) => JSON.stringify([r.entry, r.revision, r.scope]);
export function binding(r) {
  return hash([
    r.entry,
    r.revision,
    r.scope,
    r.digest,
    r.source,
    r.originalAuthor,
    r.holders,
    r.priorTerms,
    r.contributors,
  ]);
}
export function preview(rows, batches, pin) {
  if (hash(batches) !== pin) throw Error("Untrusted evidence manifest");
  const counts = {
    total: rows.length,
    entries: new Set(rows.map((r) => r.entry)).size,
    revisions: new Set(rows.map((r) => JSON.stringify([r.entry, r.revision])))
      .size,
  };
  const frequency = new Map();
  for (const row of rows)
    frequency.set(key(row), (frequency.get(key(row)) ?? 0) + 1);
  const decisions = rows.map((r) => {
    const result = (status) => {
      counts[status] = (counts[status] ?? 0) + 1;
      return { status, binding: binding(r) };
    };
    if (frequency.get(key(r)) !== 1) return result("conflict");
    if (
      typeof r.entry !== "string" ||
      !r.entry ||
      typeof r.originalAuthor !== "string"
    )
      return result("unresolved");
    if (r.visibility !== "public") return result("offline");
    if (
      registry.sources.some(
        (s) => r.entry.startsWith(s.prefix + "-") || r.source === s.key,
      ) ||
      r.dataset
    )
      return result("dataset");
    if (
      r.source !== "community" ||
      !["drawing", "details", "testbenches"].includes(r.scope) ||
      !r.entry ||
      !r.revision ||
      !r.originalAuthor ||
      !Array.isArray(r.contributors) ||
      !Array.isArray(r.holders) ||
      !r.holders.length ||
      !r.priorTerms ||
      !/^[a-f0-9]{64}$/u.test(r.digest)
    )
      return result("unresolved");
    const matches = batches.filter((b) => b.items.includes(binding(r)));
    if (!r.holders.every((h) => h && matches.some((b) => b.holder === h)))
      return result("unresolved");
    if (
      matches.length !== r.holders.length ||
      matches.some(
        (b) =>
          !b.evidence ||
          !b.date ||
          b.grant !== "CC0-1.0" ||
          !["existing-cc0", "holder-batch", "controlled-work"].includes(
            b.authority,
          ),
      )
    )
      return result("conflict");
    const grant = {
      license: "CC0-1.0",
      binding: binding(r),
      evidence: matches.map((b) => b.evidence),
      date: matches
        .map((b) => b.date)
        .sort()
        .at(-1),
    };
    if (r.grant)
      return result(hash(grant) === hash(r.grant) ? "unchanged" : "conflict");
    return { ...result("eligible"), grant };
  });
  return { snapshot: hash(rows), counts, decisions };
}
// In-memory rehearsal only. Rollback restores metadata, never revokes rights.
export function rehearse(rows, plan) {
  if (hash(rows) !== plan.snapshot) throw Error("Snapshot changed");
  const after = rows.map((r, i) =>
    plan.decisions[i].status === "eligible"
      ? { ...r, grant: plan.decisions[i].grant }
      : r,
  );
  const expected = hash(after);
  return {
    after: structuredClone(after),
    // Use the store column shape. No SQL or network access. Evidence and
    // private identities stay inside this operator-only snapshot.
    ledgers: [
      ...new Set(after.map((r) => JSON.stringify([r.entry, r.revision]))),
    ].flatMap((key) => {
      const [entry, revision] = JSON.parse(key);
      const materials = after.filter(
        (r) => r.entry === entry && r.revision === revision,
      );
      const eligible = materials.filter(
        (r) =>
          r.grant &&
          r.grant.binding === binding(r) &&
          plan.decisions.some(
            (d) =>
              d.binding === r.grant.binding &&
              ["eligible", "unchanged"].includes(d.status),
          ),
      );
      if (
        !eligible.length ||
        new Set(materials.map((r) => r.originalAuthor)).size !== 1
      )
        return [];
      const original = eligible[0].originalAuthor;
      const separate = materials
        .filter((r) => !eligible.includes(r) && r.visibility === "public")
        .map((r) => {
          const dataset = registry.sources.find(
            (s) => r.source === s.key || r.entry.startsWith(s.prefix + "-"),
          );
          return {
            scope: r.scope,
            source: dataset?.key ?? "legacy",
            terms: [
              ...new Set([
                ...(dataset ? [dataset.license] : []),
                ...[r.priorTerms]
                  .flat()
                  .filter(
                    (term) => typeof term === "string" && !term.includes("@"),
                  ),
              ]),
            ],
            ...(dataset
              ? { credit: dataset.byline, url: dataset.homepage }
              : {}),
          };
        });
      const history = eligible.map((r) => ({
        revision: binding(r),
        byline: original,
        received: r.grant.date,
        terms: "historical-evidence-v1",
        scope: [r.scope],
        content: r.digest,
        license: r.grant.license,
        evidence: r.grant.evidence,
        sourceRevision: revision,
        priorTerms: r.priorTerms,
        contributors: r.contributors,
      }));
      const drawing =
        history.find((g) => g.scope.includes("drawing"))?.revision ?? null;
      const current =
        history.find((g) => g.scope.includes("details"))?.revision ??
        drawing ??
        history[0].revision;
      return [
        {
          entry,
          revision,
          open_circuit: JSON.stringify({
            original,
            current,
            drawing,
            testbenches:
              history.find((g) => g.scope.includes("testbenches"))?.revision ??
              null,
            history,
            separate,
          }),
        },
      ];
    }),
    restore(current) {
      if (hash(current) !== expected || hash(rows) !== plan.snapshot)
        throw Error("Restore conflict");
      return structuredClone(rows);
    },
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [, , snapshot, evidence, pin] = process.argv;
  const read = (file) => JSON.parse(readFileSync(file, "utf8"));
  console.log(
    JSON.stringify(preview(read(snapshot), read(evidence), pin), null, 2),
  );
}
