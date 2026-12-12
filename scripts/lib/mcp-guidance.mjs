import assert from "node:assert/strict";
import { digest, legacyMcp } from "./mcp-candidate.mjs";

const categories = {
  defaults: /default|implicit/iu,
  refusal: /[A-Z]+_[A-Z_]+/u,
  authorization: /permission|grant|authoriz|claim/iu,
  scope: /scope/iu,
  visibility: /public|private|visibility/iu,
  evidence: /evidence|receipt|diagnostic/iu,
  compatibility: /legacy|compatib|version/iu,
  migration: /install|upgrad|migrat/iu,
  recovery: /recover|retry|resum|replay/iu,
};
const authoring = "analog-canvas://reference/authoring";
const old = "IDEAL_OPAMP_SUPPLY_AMBIGUOUS";
const current = "MISSING_BLOCK_SUPPLY";

export function compareGuidance(shipped, candidate, kit) {
  const exceptions = [];
  for (const text of [
    candidate.documents[authoring],
    kit["references/authoring-contract.md"],
  ])
    assert(
      text?.includes(current) && !text.includes(old),
      "Candidate and Kit must explain the blocking supply diagnostic",
    );
  if (shipped.documents[authoring]?.includes(old)) {
    assert(
      shipped.version === legacyMcp.version,
      "Unreviewed supply behavior for " + shipped.version,
    );
    exceptions.push({
      version: shipped.version,
      code: old,
      reason:
        "Shipped Headless warns. Current Headless blocks with " +
        current +
        ". Bind the supply explicitly.",
    });
  }
  const changes = [];
  for (const path of new Set([
    ...Object.keys(shipped.documents),
    ...Object.keys(candidate.documents),
  ])) {
    const before = shipped.documents[path],
      after = candidate.documents[path];
    if (path.startsWith("analog-canvas://") || path.startsWith("kit/"))
      assert(after, "Missing legacy link " + path);
    if (before === after) continue;
    const lines = (text) => new Set((text ?? "").split("\n"));
    const a = lines(before),
      b = lines(after);
    const removed = [...a].filter((line) => !b.has(line));
    const added = [...b].filter((line) => !a.has(line));
    const text = [...removed, ...added].join("\n");
    changes.push({
      path,
      before: before && digest(before),
      after: after && digest(after),
      categories: Object.keys(categories).filter((key) =>
        categories[key].test(text),
      ),
      removed: removed.join("\n").slice(0, 400),
      added: added.join("\n").slice(0, 400),
    });
  }
  return {
    shipped: shipped.version,
    candidate: candidate.version,
    exceptions,
    changes,
  };
}

export function siteBaseline(manifest, accepted) {
  for (const declaration of accepted)
    if (
      declaration.version === manifest.version &&
      declaration.release.sha256 === manifest.distribution.sha256
    )
      return declaration;
  throw Error("Site archive has no matching accepted declaration");
}
