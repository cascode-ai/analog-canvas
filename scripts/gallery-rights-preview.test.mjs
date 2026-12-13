import { rightsOf, restoreLedger } from "../worker/open-circuit.ts";
import { it, expect } from "vitest";
import { binding, hash, preview, rehearse } from "./gallery-rights-preview.mjs";
it("separates scope and authority across public versions without republishing or overwriting grants", () => {
  const base = {
    entry: "demo",
    revision: "1",
    scope: "drawing",
    digest: hash("drawing"),
    visibility: "public",
    source: "community",
    priorTerms: ["legacy"],
    originalAuthor: "Author",
    contributors: ["A"],
    holders: ["A"],
  };
  const rows = [
    base,
    { ...base, revision: "2" },
    { ...base, scope: "details", source: "analoggenie", dataset: true },
    { ...base, entry: "ag-42" },
    { ...base, entry: "other", holders: ["A", "B"] },
    ...["private", "withdrawn", "deleted"].map((visibility) => ({
      ...base,
      entry: visibility,
      visibility,
    })),
  ];
  const batches = [
    {
      holder: "A",
      grant: "CC0-1.0",
      date: "2026-12-13",
      authority: "holder-batch",
      evidence: "fixture-only",
      items: rows.map(binding),
    },
  ];
  const run = (snapshot) => preview(snapshot, batches, hash(batches));
  const scopes = ["drawing", "details", "testbenches"].map((scope) => ({
    ...base,
    scope,
  }));
  const evidence = [{ ...batches[0], items: scopes.map(binding) }];
  const result = (items) =>
    rightsOf(
      rehearse(items, preview(items, evidence, hash(evidence))).ledgers[0]
        .open_circuit,
    );
  expect(result(scopes).scope.sort()).toEqual([
    "details",
    "drawing",
    "testbenches",
  ]);
  expect(
    result([{ ...base, priorTerms: ["MIT"] }, scopes[1]]).separate[0].terms,
  ).toEqual(["MIT"]);
  const plan = run(rows);
  expect(plan.counts).toEqual({
    total: 8,
    entries: 6,
    revisions: 7,
    eligible: 2,
    dataset: 2,
    offline: 3,
    unresolved: 1,
  });
  const { after, restore, ledgers } = rehearse(rows, plan);
  expect(ledgers).toHaveLength(2);
  const restored = restoreLedger(ledgers[1], ledgers[0].open_circuit);
  expect(rightsOf(restored)).toMatchObject({
    sourceRevision: "1",
    license: "CC0-1.0",
    separate: [{ scope: "details", source: "analoggenie" }],
  });
  expect(rightsOf(restored).contributions).toHaveLength(2);
  expect(rightsOf(ledgers[0].open_circuit)).toMatchObject({
    originalAuthor: "Author",
    license: "CC0-1.0",
    scope: ["drawing"],
    content: base.digest,
  });
  expect(run([{ ...base, entry: undefined }]).counts.unresolved).toBe(1);
  expect(after[0]).toMatchObject({ ...base, grant: { license: "CC0-1.0" } });
  expect(after.slice(2)).toEqual(rows.slice(2));
  expect(run(after).counts.unchanged).toBe(2);
  expect(restore(after)).toEqual(rows);
  expect(() => restore([])).toThrow();
  expect(() => rehearse(after, plan)).toThrow();
  expect(() => preview(rows, batches, "wrong")).toThrow();
  expect(run([base, base]).counts.conflict).toBe(2);
  expect(run([{ ...base, digest: hash("changed") }]).counts.unresolved).toBe(1);
  expect(run([{ ...base, grant: { license: "other" } }]).counts.conflict).toBe(
    1,
  );
});
