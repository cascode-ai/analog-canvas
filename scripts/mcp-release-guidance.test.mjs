import { expect, it } from "vitest";
import { compareGuidance, siteBaseline } from "./lib/mcp-guidance.mjs";

const authoring = "analog-canvas://reference/authoring";
const old = "IDEAL_OPAMP_SUPPLY_AMBIGUOUS";
const current = "MISSING_BLOCK_SUPPLY";
const shipped = {
  version: "0.17.161",
  documents: { [authoring]: old, skill: "Review", session: "default on" },
};
const candidate = {
  version: "0.17.162",
  documents: { [authoring]: current, skill: "Review", session: "default off" },
};
const site = { "references/authoring-contract.md": current };
it("detects drift across self-consistent generations and scopes the exception to the shipped consumer", () => {
  const report = compareGuidance(shipped, candidate, site);
  expect(report.exceptions).toEqual([
    expect.objectContaining({ version: "0.17.161", code: old }),
  ]);
  expect(report.changes).toContainEqual(
    expect.objectContaining({
      path: "session",
      categories: expect.arrayContaining(["defaults"]),
    }),
  );
  expect(() =>
    compareGuidance({ ...shipped, version: "0.17.162" }, candidate, site),
  ).toThrow(/supply/iu);
  expect(() => compareGuidance(shipped, shipped, site)).toThrow(/supply/iu);
  expect(() =>
    compareGuidance(shipped, candidate, {
      "references/authoring-contract.md": old,
    }),
  ).toThrow(/supply/iu);
});
it("rejects missing legacy links and reports permission, visibility and recovery changes", () => {
  const before = {
    ...shipped,
    documents: {
      ...shipped.documents,
      "analog-canvas://legacy": "permission denied",
    },
  };
  expect(() => compareGuidance(before, candidate, site)).toThrow(/legacy/u);
  const after = {
    ...candidate,
    documents: {
      ...candidate.documents,
      "analog-canvas://legacy": "public scope retry",
    },
  };
  expect(compareGuidance(before, after, site).changes).toContainEqual(
    expect.objectContaining({
      path: "analog-canvas://legacy",
      categories: expect.arrayContaining([
        "authorization",
        "visibility",
        "recovery",
        "scope",
      ]),
    }),
  );
});

it("finds the last accepted offer after a failed promotion or rollback", () => {
  const previous = { version: "0.17.161", release: { sha256: "a" } };
  const pending = { version: "0.17.162", release: { sha256: "b" } };
  const offered = { version: previous.version, distribution: { sha256: "a" } };
  expect(siteBaseline(offered, [pending, previous])).toBe(previous);
  expect(() => siteBaseline(offered, [pending])).toThrow(/accepted/u);
  offered.distribution.sha256 = "b";
  expect(() => siteBaseline(offered, [pending, previous])).toThrow(/accepted/u);
});
