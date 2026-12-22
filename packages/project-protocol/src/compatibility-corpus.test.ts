import { withProjectComponentDefinitions } from "@icm/symbols";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { CURRENT_MODEL_SCHEMA_VERSION } from "@icm/model";
import {
  parseProject,
  canonicalConnectionIndexes,
  serializeCompactProject,
  serializeProject,
  tryParseProjectWithMetadata,
} from "./index.js";

interface CompatibilityCorpus {
  readonly current: readonly string[];
  readonly migrated: readonly { path: string; sourceSchemaVersion: number }[];
  readonly rejected: readonly { path: string; error: string }[];
}

const repositoryRoot = process.cwd();
const corpus = JSON.parse(
  readFileSync(
    resolve(repositoryRoot, "fixtures/projects/compatibility-corpus.json"),
    "utf8",
  ),
) as CompatibilityCorpus;

function readProject(path: string): string {
  return readFileSync(resolve(repositoryRoot, path), "utf8");
}

function trackedProjectPaths(): string[] {
  return execFileSync(
    "git",
    ["ls-files", "--", "fixtures/projects", "fixtures/netlists"],
    {
      cwd: repositoryRoot,
      encoding: "utf8",
    },
  )
    .split("\n")
    .filter((path) =>
      /^(?:fixtures\/projects\/.+\/project|fixtures\/netlists\/.+)\.icproj\.json$/u.test(
        path,
      ),
    )
    .sort();
}

function assertCurrentForm(serialized: string): void {
  const project = parseProject(serialized);
  expect(project.schemaVersion).toBe(CURRENT_MODEL_SCHEMA_VERSION);
  expect(serializeProject(project)).toBe(serialized);
  const compact = serializeCompactProject(project);
  expect(compact.trimEnd()).not.toContain("\n");
  expect(serializeProject(parseProject(compact))).toBe(serialized);
  expect(serialized).not.toContain('"spice.');
  expect(serialized).not.toContain('"routeAttachment"');
}

describe("supported Project compatibility corpus", () => {
  it("lists every shipped fixture and saved circuit Project exactly once", () => {
    const listed = [
      ...corpus.current,
      ...corpus.migrated.map((entry) => entry.path),
      ...corpus.rejected.map((entry) => entry.path),
    ].sort();
    const discovered = trackedProjectPaths();

    expect(listed).toEqual(discovered);
  });

  it("keeps every accepted fixture in canonical current form", () => {
    for (const path of corpus.current) {
      assertCurrentForm(readProject(path));
    }
  });

  it("retains bracketed and comma-containing scalar interfaces on load and reopen", () => {
    const text = readProject(
      "fixtures/projects/legacy-scalar-signals/project.icproj.json",
    );
    const project = parseProject(text);
    expect(
      project.documents[0]!.netlist!.terminals.map((terminal) => ({
        name: terminal.name,
        signal: terminal.signal,
      })),
    ).toEqual([
      { name: "DATA<3:0>", signal: undefined },
      { name: "CLK,RESET", signal: undefined },
    ]);
    const saved = serializeProject(project);
    expect(serializeProject(parseProject(saved))).toBe(saved);
  });

  it("loads retained migration witnesses and saves canonical current Projects", () => {
    for (const entry of corpus.migrated) {
      const original = readProject(entry.path);
      const result = tryParseProjectWithMetadata(original);
      expect(result.ok, entry.path).toBe(true);
      if (!result.ok) continue;
      expect(result.sourceSchemaVersion).toBe(entry.sourceSchemaVersion);
      expect(result.migrated).toBe(true);
      const saved = serializeProject(result.project);
      assertCurrentForm(saved);
      expect(canonicalConnectionIndexes(parseProject(saved))).toEqual(
        canonicalConnectionIndexes(
          withProjectComponentDefinitions(result.project),
        ),
      );
    }
    // Every retained witness is loaded and saved: well under a second here,
    // five on a loaded CI runner.
  }, 30_000);

  it("retains invalid fixture cases as explicit rejected inputs", () => {
    for (const entry of corpus.rejected) {
      expect(() => parseProject(readProject(entry.path))).toThrow(entry.error);
    }
  });
});
