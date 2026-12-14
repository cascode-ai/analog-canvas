import {
  COLLECTION_VERSION,
  membershipDigest,
} from "./gallery-census-inputs.mjs";

export const CHECK_GROUPS = ["load", "netlist", "insert"];
export const INSERT_TARGET = "fresh-project-grid10-offset0-v1";
export const REPORT_FORMAT = "analog-canvas/gallery-census";
export const REPORT_VERSION = 3;

const INSERT_OUTCOMES = ["inserted", "new-tab", "opened-empty", "failed"];
const DIGEST = /^[a-f0-9]{64}$/u;

const comparisonFields = [
  "scope",
  "source",
  "collectionVersion",
  "membershipDigest",
  "expectedCount",
  "publicCount",
  "snapshotHash",
  "harness",
  "runtime",
  "target",
  "statuses",
  "checkGroups",
];

function incompatible(reason) {
  throw new Error(
    "Gallery reports are not comparable: " +
      reason +
      ". Run both refs with the same declared scope, snapshot and harness.",
  );
}

function requireChecks(entry, groups) {
  const checks = [];
  if (groups.includes("load") || groups.includes("netlist"))
    checks.push("load");
  if (groups.includes("netlist") && entry.checks?.load === "ok")
    checks.push("netlist", "netlistMark");
  if (groups.includes("insert")) checks.push("open", "insert");

  if (
    Object.keys(entry.checks ?? {}).length !== checks.length ||
    checks.some(
      (key) => typeof entry.checks[key] !== "string" || !entry.checks[key],
    )
  )
    incompatible("unmeasured or unexpected checks");

  if (
    (entry.checks.netlist === "ok") !==
      (typeof entry.netlistHash === "string" &&
        DIGEST.test(entry.netlistHash)) ||
    (entry.checks.netlistMark === "ok") !==
      (typeof entry.netlistMark === "boolean")
  )
    incompatible("missing or inconsistent netlist measurements");

  if (groups.includes("insert")) {
    if (
      !INSERT_OUTCOMES.includes(entry.insertOutcome) ||
      (entry.checks.insert === "ok") !== (entry.insertOutcome !== "failed")
    )
      incompatible("missing or inconsistent insertion outcome");
  } else if (entry.insertOutcome !== undefined) {
    incompatible("unexpected insertion outcome");
  }
}

export function validateCensusReport(report) {
  if (report?.format !== REPORT_FORMAT || report.version !== REPORT_VERSION)
    incompatible("unsupported report version");
  if (report.complete !== true) incompatible("diagnostic or incomplete report");
  if (
    !["representative", "full"].includes(report.scope) ||
    typeof report.source !== "string" ||
    !report.source ||
    !Array.isArray(report.statuses) ||
    report.statuses.length !== 1 ||
    !["public", "all"].includes(report.statuses[0]) ||
    (report.scope === "representative"
      ? report.source !== "community" ||
        report.statuses[0] !== "public" ||
        typeof report.collectionVersion !== "string" ||
        !COLLECTION_VERSION.test(report.collectionVersion)
      : report.collectionVersion !== null)
  )
    incompatible("missing or inconsistent scope");
  if (
    !Array.isArray(report.checkGroups) ||
    !report.checkGroups.length ||
    report.checkGroups.some((check) => !CHECK_GROUPS.includes(check)) ||
    new Set(report.checkGroups).size !== report.checkGroups.length ||
    (report.checkGroups.includes("netlist") &&
      (!Number.isInteger(report.netlistMarkRuleVersion) ||
        report.netlistMarkRuleVersion < 0))
  )
    incompatible("missing or unknown check groups or netlist rule version");
  if (
    ![report.membershipDigest, report.snapshotHash, report.harness].every(
      (hash) => typeof hash === "string" && DIGEST.test(hash),
    ) ||
    typeof report.runtime !== "string" ||
    !report.runtime ||
    typeof report.target !== "string" ||
    !report.target
  )
    incompatible("missing measurement identity");
  if (
    !Array.isArray(report.entries) ||
    !Number.isInteger(report.expectedCount) ||
    report.expectedCount < 1 ||
    report.entries.length !== report.expectedCount ||
    (report.statuses[0] === "public"
      ? !Number.isInteger(report.publicCount) ||
        report.expectedCount > report.publicCount ||
        (report.scope === "full" && report.expectedCount !== report.publicCount)
      : report.publicCount !== null)
  )
    incompatible("incomplete drawing coverage");

  const ids = new Set();
  for (const entry of report.entries) {
    if (
      !entry ||
      typeof entry.id !== "string" ||
      !entry.id ||
      ids.has(entry.id)
    )
      incompatible("missing or duplicate drawing identity");
    ids.add(entry.id);
    requireChecks(entry, report.checkGroups);
  }
  if (membershipDigest(ids) !== report.membershipDigest)
    incompatible(
      "drawing coverage differs from the declared membership digest",
    );
}

function identity(report, field) {
  const value = report[field];
  return Array.isArray(value) ? JSON.stringify([...value].sort()) : value;
}

export function reusableReport(reports, wanted) {
  if (!wanted.tree || !wanted.complete) return null;
  return (
    reports.find((report) => {
      if (
        report.tree !== wanted.tree ||
        comparisonFields.some(
          (field) => identity(report, field) !== identity(wanted, field),
        )
      )
        return false;
      try {
        validateCensusReport(report);
        return true;
      } catch {
        return false;
      }
    }) ?? null
  );
}

export function compareReports(base, head) {
  validateCensusReport(base);
  validateCensusReport(head);
  for (const field of comparisonFields) {
    if (identity(base, field) !== identity(head, field))
      incompatible("different " + field);
  }

  const before = new Map(base.entries.map((entry) => [entry.id, entry]));
  const findings = {
    newlyFailing: [],
    newlyPassing: [],
    changed: [],
    netlistChanged: [],
    marksChanged: [],
    insertOutcomesChanged: [],
    markRuleBumped: head.netlistMarkRuleVersion > base.netlistMarkRuleVersion,
  };
  for (const entry of head.entries) {
    const previous = before.get(entry.id);
    for (const [check, value] of Object.entries(entry.checks)) {
      const old = previous.checks[check];
      if (old === undefined || old === value) continue;
      const finding = {
        id: entry.id,
        name: entry.name,
        check,
        before: old,
        after: value,
      };
      if (old === "ok") findings.newlyFailing.push(finding);
      else if (value === "ok") findings.newlyPassing.push(finding);
      else findings.changed.push(finding);
    }
    const drawing = { id: entry.id, name: entry.name };
    if (
      previous.netlistHash &&
      entry.netlistHash &&
      previous.netlistHash !== entry.netlistHash
    )
      findings.netlistChanged.push(drawing);
    if (
      typeof previous.netlistMark === "boolean" &&
      typeof entry.netlistMark === "boolean" &&
      previous.netlistMark !== entry.netlistMark
    )
      findings.marksChanged.push({
        ...drawing,
        before: previous.netlistMark,
        after: entry.netlistMark,
      });
    if (previous.insertOutcome !== entry.insertOutcome)
      findings.insertOutcomesChanged.push({
        ...drawing,
        before: previous.insertOutcome,
        after: entry.insertOutcome,
      });
  }
  return findings;
}

export function blockingFindings(findings) {
  return (
    findings.newlyFailing.length +
    findings.netlistChanged.length +
    (findings.markRuleBumped ? 0 : findings.marksChanged.length)
  );
}

export function formatComparison(findings) {
  const counts = [
    ["Newly failing", findings.newlyFailing],
    ["Netlist text changed", findings.netlistChanged],
    [
      findings.markRuleBumped
        ? "Netlist marks changed (rule version bumped)"
        : "Netlist marks changed without a rule version bump",
      findings.marksChanged,
    ],
    ["Insert outcomes changed", findings.insertOutcomesChanged],
    ["Newly passing", findings.newlyPassing],
    ["Failing differently", findings.changed],
  ];
  const lines = counts.flatMap(([label, items]) =>
    items.length ? [label + ": " + items.length] : [],
  );
  return lines.length ? lines.join("\n") : "No drawing behaves differently.";
}

export function summarizeReport(report) {
  const lines = [
    "Gallery census (" +
      report.scope +
      (report.collectionVersion ? " " + report.collectionVersion : "") +
      ", " +
      report.source +
      "): " +
      report.entries.length +
      "/" +
      report.expectedCount +
      " drawings, checks " +
      report.checkGroups.join(", ") +
      (report.complete ? "" : " (diagnostic)"),
    "Snapshot SHA-256 " +
      report.snapshotHash +
      (report.capturedAt ? ", captured " + report.capturedAt : ""),
    "Revision " +
      report.commit +
      ", measurement " +
      (report.elapsedMs / 1000).toFixed(1) +
      " s",
  ];
  const checks = new Map();
  const outcomes = new Map();
  for (const entry of report.entries) {
    for (const [check, value] of Object.entries(entry.checks)) {
      const tally = checks.get(check) ?? { ok: 0, failed: 0 };
      if (value === "ok") tally.ok += 1;
      else tally.failed += 1;
      checks.set(check, tally);
    }
    if (entry.insertOutcome)
      outcomes.set(
        entry.insertOutcome,
        (outcomes.get(entry.insertOutcome) ?? 0) + 1,
      );
  }
  for (const [check, tally] of checks)
    lines.push(
      "  " + check + ": " + tally.ok + " passed, " + tally.failed + " failed",
    );
  for (const outcome of INSERT_OUTCOMES)
    if (outcomes.has(outcome))
      lines.push("  " + outcome + ": " + outcomes.get(outcome));
  return lines.join("\n");
}
