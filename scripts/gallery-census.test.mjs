import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  blockingFindings,
  compareReports,
  reusableReport,
  summarizeReport,
} from "./lib/gallery-census-report.mjs";

import {
  galleryOutputDirectory,
  galleryOutputPath,
} from "./lib/gallery-private-output.mjs";

import {
  readCollection,
  selectCensusDrawings,
} from "./lib/gallery-census-inputs.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");

function report(entries, overrides = {}) {
  return {
    format: "analog-canvas/gallery-census",
    version: 3,
    commit: "abc1234",
    tree: "tree-1",
    harness: hash("synthetic harness"),
    runtime: "synthetic runtime",
    snapshotHash: hash("synthetic snapshot"),
    complete: true,
    scope: "representative",
    source: "community",
    collectionVersion: "v1",
    membershipDigest: hash(
      JSON.stringify(entries.map((entry) => entry.id).sort()),
    ),
    expectedCount: entries.length,
    publicCount: 5,
    statuses: ["public"],
    checkGroups: ["load"],
    target: "fresh-project-grid10-offset0-v1",
    elapsedMs: 100,
    entries,
    ...overrides,
  };
}

function run(args, env = {}) {
  return spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./gallery-census.mjs", import.meta.url)), ...args],
    { encoding: "utf8", env: { ...process.env, CI: "", ...env } },
  );
}

function privateInput(test) {
  const directory = mkdtempSync(join(tmpdir(), "gallery-census-test-"));
  try {
    test(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const drawing = {
  id: "synthetic-a",
  name: "Synthetic Example",
  checks: { load: "ok" },
};

describe("Gallery census evidence", () => {
  it("refuses a CI invocation before opening a snapshot", () => {
    const result = run(["--backup", "does-not-exist.sqlite"], { CI: "true" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("local only");
  }, 20_000);

  it("returns distinct CLI statuses for unchanged, regressed and incompatible comparisons", () => {
    privateInput((directory) => {
      const base = report([drawing]);
      const basePath = join(directory, "base.json");
      const headPath = join(directory, "head.json");
      writeFileSync(basePath, JSON.stringify(base));
      function compare(candidate) {
        writeFileSync(headPath, JSON.stringify(candidate));
        return run(["--compare", basePath, headPath]);
      }
      expect(compare(base)).toMatchObject({
        status: 0,
        stdout: expect.stringContaining("No drawing behaves differently"),
      });
      const failed = compare(
        report([{ ...drawing, checks: { load: "malformed drawing" } }]),
      );
      expect(failed).toMatchObject({
        status: 1,
        stdout: expect.stringContaining("Newly failing: 1"),
      });
      expect(failed.stdout).not.toMatch(
        /synthetic-a|Synthetic Example|malformed drawing/u,
      );
      expect(compare({ ...base, collectionVersion: "v2" })).toMatchObject({
        status: 2,
        stderr: expect.stringContaining("different collectionVersion"),
      });
    });
  }, 60_000);

  it("refuses reports that cannot prove the same complete measurement", () => {
    const base = report([drawing]);
    expect(blockingFindings(compareReports(base, base))).toBe(0);
    for (const change of [
      { version: 2 },
      { complete: false },
      { scope: "full", collectionVersion: null, publicCount: 1 },
      { snapshotHash: hash("different snapshot") },
      { harness: hash("different harness") },
      { runtime: "different runtime" },
      { target: "different target" },
      { statuses: ["all"] },
      { checkGroups: ["netlist"] },
    ]) {
      expect(() => compareReports(base, { ...base, ...change })).toThrow(
        /not comparable/u,
      );
    }
  });

  it("rejects incomplete or substituted membership even when both reports claim the same scope", () => {
    const entries = [drawing, { ...drawing, id: "synthetic-b" }];
    const base = report(entries);
    for (const altered of [
      { ...base, entries: [] },
      { ...base, entries: [drawing, drawing] },
      { ...base, entries: [drawing], expectedCount: 1 },
      { ...base, entries: [drawing, { ...drawing, id: "synthetic-c" }] },
      { ...base, entries: [drawing, { ...entries[1], checks: {} }] },
    ]) {
      expect(() => compareReports(altered, altered)).toThrow(/not comparable/u);
    }
    expect(() => compareReports(base, report([drawing]))).toThrow(
      /different membershipDigest/u,
    );
  });

  it("reuses only a validated report with identical inputs and tree", () => {
    const base = report([drawing]);
    expect(reusableReport([base], base)).toBe(base);
    for (const change of [
      { tree: "new tree" },
      { tree: null },
      { complete: false },
      { membershipDigest: hash("new members") },
      { collectionVersion: "v2" },
      { source: "dataset:other" },
      { scope: "full" },
      { runtime: "different runtime" },
      { snapshotHash: hash("new capture") },
      { checkGroups: ["insert"] },
    ])
      expect(reusableReport([base], { ...base, ...change })).toBeNull();
    expect(reusableReport([{ ...base, entries: [] }], base)).toBeNull();
  });

  it("blocks unexpected netlist text and mark changes under the current rule version", () => {
    function netlist(text, mark, netlistMarkRuleVersion) {
      return report(
        [
          {
            ...drawing,
            checks: { load: "ok", netlist: "ok", netlistMark: "ok" },
            netlistHash: hash(text),
            netlistMark: mark,
          },
        ],
        { checkGroups: ["netlist"], netlistMarkRuleVersion },
      );
    }
    const base = netlist("R1 in 0 1k", true, 22);
    const changes = compareReports(base, netlist("R1 in 0 2k", false, 22));
    expect(changes.netlistChanged).toHaveLength(1);
    expect(changes.marksChanged).toHaveLength(1);
    expect(blockingFindings(changes)).toBe(2);
    expect(
      blockingFindings(compareReports(base, netlist("R1 in 0 1k", false, 23))),
    ).toBe(0);
    expect(
      blockingFindings(compareReports(base, netlist("R1 in 0 1k", false, 21))),
    ).toBe(1);
    expect(() =>
      compareReports(base, {
        ...base,
        entries: [{ ...base.entries[0], netlistHash: undefined }],
      }),
    ).toThrow(/netlist measurements/u);
    expect(() =>
      compareReports(base, {
        ...base,
        entries: [{ ...base.entries[0], netlistMark: undefined }],
      }),
    ).toThrow(/netlist measurements/u);
  });

  it("preserves historical failures and reports supported insert fallbacks separately", () => {
    const insert = (open, status, insertOutcome) =>
      report(
        [
          {
            ...drawing,
            checks: { open, insert: status },
            insertOutcome,
          },
        ],
        { checkGroups: ["insert"] },
      );
    const base = insert("ok", "ok", "inserted");
    const fallback = insert("ok", "ok", "new-tab");
    const failed = insert("failed to open", "failed to place", "failed");
    const outcomeChange = compareReports(base, fallback);
    expect(outcomeChange.insertOutcomesChanged).toMatchObject([
      { before: "inserted", after: "new-tab" },
    ]);
    expect(blockingFindings(outcomeChange)).toBe(0);
    expect(
      compareReports(base, failed).newlyFailing.map(({ check }) => check),
    ).toEqual(["open", "insert"]);
    expect(blockingFindings(compareReports(failed, failed))).toBe(0);
    expect(() => compareReports(base, insert("ok", "ok", "failed"))).toThrow(
      /insertion outcome/u,
    );
    const summary = summarizeReport(failed);
    expect(summary).toContain("failed: 1");
    expect(summary).not.toMatch(
      /synthetic-a|Synthetic Example|failed to place/u,
    );
  });

  it("resolves the entire versioned membership even when the Gallery grows", () => {
    privateInput((directory) => {
      const backup = join(directory, "gallery.sqlite");
      const collection = join(directory, "collection.json");
      const database = new DatabaseSync(backup);
      try {
        database.exec(
          "CREATE TABLE gallery_entries (id TEXT PRIMARY KEY, status TEXT)",
        );
        const insert = database.prepare(
          "INSERT INTO gallery_entries VALUES (?, ?)",
        );
        insert.run("selected-b", "public");
        insert.run("selected-c", "public");
        writeFileSync(
          collection,
          JSON.stringify({
            format: "analog-canvas/gallery-regression-collection",
            source: "community",
            version: "v1",
            entryIds: ["selected-c", "selected-b"],
          }),
        );
        const args = [
          "--backup",
          backup,
          "--source",
          "community",
          "--collection",
          collection,
          "--checks",
          "insert",
          "--plan",
        ];
        expect(run(args)).toMatchObject({
          status: 0,
          stdout: expect.stringContaining(
            "(representative v1, community): 2/2 selected drawings, checks insert",
          ),
        });
        const approved = readCollection(collection);
        const request = {
          scope: "representative",
          status: "public",
          collection: approved,
        };
        insert.run("new-first", "public");
        expect(selectCensusDrawings(backup, request)).toMatchObject({
          ids: ["selected-b", "selected-c"],
          complete: true,
          publicCount: 3,
          expectedCount: 2,
        });
        expect(
          selectCensusDrawings(backup, { scope: "full", status: "public" }),
        ).toMatchObject({
          ids: ["new-first", "selected-b", "selected-c"],
          expectedCount: 3,
        });
        expect(
          selectCensusDrawings(backup, { ...request, limit: 1 }),
        ).toMatchObject({
          ids: ["selected-b"],
          complete: false,
          expectedCount: 2,
        });
        database
          .prepare(
            "UPDATE gallery_entries SET status = 'recycled' WHERE id = ?",
          )
          .run("selected-b");
        expect(() => selectCensusDrawings(backup, request)).toThrow(
          /missing 1 public drawings/u,
        );
      } finally {
        database.close();
      }
    });
  }, 60_000);

  it("rejects cross-status duplicate identities in a supplied snapshot", () => {
    privateInput((directory) => {
      const backup = join(directory, "gallery.sqlite");
      const collection = join(directory, "collection.json");
      const database = new DatabaseSync(backup);
      try {
        database.exec("CREATE TABLE gallery_entries (id TEXT, status TEXT)");
        database.exec(
          "INSERT INTO gallery_entries VALUES ('duplicate', 'public'), ('duplicate', 'recycled')",
        );
      } finally {
        database.close();
      }
      writeFileSync(
        collection,
        JSON.stringify({
          format: "analog-canvas/gallery-regression-collection",
          source: "community",
          version: "v1",
          entryIds: ["duplicate"],
        }),
      );
      for (const request of [
        {
          scope: "representative",
          status: "public",
          collection: readCollection(collection),
        },
        { scope: "full", status: "public" },
      ]) {
        expect(() => selectCensusDrawings(backup, request)).toThrow(
          /duplicate drawing identities/u,
        );
      }
    });
  }, 60_000);

  it("rejects a linked output directory and refuses reports outside private storage", () => {
    privateInput((root) => {
      const outside = join(root, "outside");
      const linkedPlan = join(root, "plan");
      mkdirSync(outside);
      symlinkSync(outside, linkedPlan, "junction");
      expect(() => galleryOutputDirectory(root)).toThrow(
        /directory without links/u,
      );
      expect(() =>
        galleryOutputPath(outside, join(root, "report.json")),
      ).toThrow(/plan\/gallery/u);
      expect(galleryOutputPath(outside, join(outside, "report.json"))).toBe(
        join(outside, "report.json"),
      );
    });
  });

  it("refuses to compare an ad hoc limit at the CLI", () => {
    expect(run(["--base", "HEAD", "--limit", "1"])).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("diagnostic reports"),
    });
  }, 20_000);
});
