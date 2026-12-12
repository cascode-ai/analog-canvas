import { describe, expect, it } from "vitest";

import {
  assessTestImpact,
  readTestImpactTrailers,
  testPathKind,
} from "./test-impact.mjs";

const updated = "feat: something\n\nTest-Impact: tests-updated";
const noChange =
  "style: reflow a comment\n\nTest-Impact: no-test-change — comment only";

describe("test-impact governance", () => {
  it("classifies co-located, browser, and script paths", () => {
    expect(testPathKind("packages/model/src/schema.ts")).toBe("implementation");
    expect(testPathKind("apps/editor/e2e/project-file.spec.ts")).toBe("test");
    expect(testPathKind("packages/model/src/schema.test.ts")).toBe("test");
    expect(testPathKind("scripts/check-test-impact.mjs")).toBe(
      "implementation",
    );
    expect(testPathKind("docs/specs/edit-engine.md")).toBe("other");
  });

  it("reads the decision from a commit trailer", () => {
    expect(readTestImpactTrailers(updated)).toEqual([
      { valid: true, decision: "tests-updated" },
    ]);
    expect(readTestImpactTrailers(noChange)).toEqual([
      { valid: true, decision: "no-test-change" },
    ]);
    expect(readTestImpactTrailers("chore: nothing declared")).toEqual([]);
  });

  it("rejects a bare no-test-change, which asserts without evidence", () => {
    expect(
      readTestImpactTrailers("fix: x\n\nTest-Impact: no-test-change"),
    ).toEqual([
      {
        valid: false,
        reason: "no-test-change requires evidence on the same line",
      },
    ]);
  });

  it("ignores changes that touch no implementation path", () => {
    expect(
      assessTestImpact(["docs/user/getting-started.md"], []),
    ).toMatchObject({ ok: true });
  });

  it("requires a declaration when production code changes", () => {
    const paths = ["packages/model/src/schema.ts"];
    expect(assessTestImpact(paths, [])).toMatchObject({ ok: false });
    expect(
      assessTestImpact(paths, readTestImpactTrailers(noChange)),
    ).toMatchObject({ ok: true });
  });

  it("cross-checks the declaration against the diff", () => {
    const withTests = [
      "packages/model/src/schema.ts",
      "packages/model/src/schema.test.ts",
    ];
    // Claiming tests-updated is only true when a test actually changed, and
    // claiming no-test-change is only honest when none did.
    expect(
      assessTestImpact(withTests, readTestImpactTrailers(updated)),
    ).toMatchObject({ ok: true });
    expect(
      assessTestImpact(withTests, readTestImpactTrailers(noChange)),
    ).toMatchObject({ ok: false });
    expect(
      assessTestImpact(
        ["packages/model/src/schema.ts"],
        readTestImpactTrailers(updated),
      ),
    ).toMatchObject({ ok: false });
  });
});

it("counts regional host Python implementations and their tests", () => {
  const code = "containers/canvas-cn/formal/maintenance.py";
  const test = "containers/canvas-cn/formal/maintenance.test.py";
  expect(assessTestImpact([code], []).ok).toBe(false);
  expect(
    assessTestImpact([code, test], readTestImpactTrailers(updated)).ok,
  ).toBe(true);
  expect(assessTestImpact([test], []).ok).toBe(true);
});

it.each([
  "Test-Impact: tests-updated",
  "Test-Impact: tests-updated\n\nA subject is not a trailer",
  "title\n\nExample follows\nTest-Impact: tests-updated",
  "title\n\nTest-Impact: tests-updated\n\nMore discussion",
])("ignores examples outside trailing metadata (%s)", (message) => {
  expect(readTestImpactTrailers(message)).toEqual([]);
});

it("keeps a declaration before a separate co-author paragraph", () => {
  const message = updated + "\n\nCo-Authored-By: Author <author@example.com>\n";
  expect(readTestImpactTrailers(message)).toEqual(
    readTestImpactTrailers(updated),
  );
});

it.each([
  "no-test-change-but-no",
  "no-test-change — -- .?!",
  "no-test-change: 🙃",
])("rejects missing evidence and malformed decisions (%s)", (decision) => {
  const message = "subject\n\nTest-Impact: " + decision;
  expect(
    assessTestImpact(["scripts/job.mjs"], readTestImpactTrailers(message)).ok,
  ).toBe(false);
});

it.each([
  "Test-Impact: tests-updated\nTest-Impact: tests-updated",
  "Test-Impact: tests-updated\n\nTest-Impact: no-test-change — comment only",
  "Test-Impact: unknown\nTest-Impact: tests-updated",
  "Test-Impact: tests-updated-but-no",
  "Test-Impact: tests-updated no-test-change",
])(
  "rejects duplicate, conflicting or unsupported declarations (%s)",
  (trailers) => {
    expect(
      assessTestImpact(
        ["apps/editor/analytics/Analytics.tsx", "scripts/example.test.mjs"],
        readTestImpactTrailers("subject\n\n" + trailers),
      ).ok,
    ).toBe(false);
  },
);
