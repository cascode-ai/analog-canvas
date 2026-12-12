// The required check must run even when a prerequisite failed or was skipped.
// Only a successful documentation plan is allowed to skip it in the workflow.
const needs = JSON.parse(process.env.CORE_NEEDS ?? "{}");

for (const job of ["changes", "core_static"]) {
  if (needs[job]?.result !== "success") {
    throw new Error(`${job}: expected success, received ${needs[job]?.result}`);
  }
}

const outputs = needs.changes.outputs ?? {};
if (outputs.heavy !== "true") {
  throw new Error("changes: missing implementation plan");
}

const releases = [
  "release_desktop",
  "release_editor",
  "release_golden",
  "release_agent_artifacts",
  "release_mcp",
];
const optionalJobs = [
  ["core_build", "build"],
  ["core_unit_built", "unit_built"],
  ["core_performance", "performance"],
  ["core_release", "release"],
];
for (const flag of [
  ...optionalJobs.map(([, flag]) => flag),
  "regional_python",
  "unit_strict",
  "browser",
  "browser_needs_mcp",
  ...releases,
]) {
  if (outputs[flag] !== "true" && outputs[flag] !== "false") {
    throw new Error(`changes: missing boolean output ${flag}`);
  }
}

if (
  !["full", "focused", "fallback", "non-browser"].includes(outputs.mode) ||
  (outputs.browser === "true") !== (outputs.mode !== "non-browser") ||
  (outputs.mode === "full" && outputs.browser_needs_mcp !== "true") ||
  (outputs.browser === "false" && outputs.browser_needs_mcp === "true")
) {
  throw new Error("changes: inconsistent browser plan");
}
if (
  (outputs.release === "true") !==
  releases.some((flag) => outputs[flag] === "true")
) {
  throw new Error("changes: inconsistent release plan");
}

const unitMode = outputs.unit_mode;
if (!["full", "affected", "none"].includes(unitMode)) {
  throw new Error(`changes: invalid unit_mode (${unitMode})`);
}
const hasUnitInputs = Boolean(outputs.unit_args?.trim());
if (
  (unitMode === "affected") !== hasUnitInputs ||
  (unitMode !== "affected" && outputs.unit_strict === "true")
) {
  throw new Error("changes: inconsistent unit plan");
}
const expectedUnit = unitMode === "none" ? "skipped" : "success";
if (needs.core_unit?.result !== expectedUnit) {
  throw new Error(
    `core_unit: expected ${expectedUnit} for unit_mode=${unitMode}, received ${needs.core_unit?.result}`,
  );
}

for (const [job, flag] of optionalJobs) {
  const enabled = outputs[flag];
  const expected = enabled === "true" ? "success" : "skipped";
  if (needs[job]?.result !== expected) {
    throw new Error(
      `${job}: expected ${expected} (${flag}=${enabled}), received ${needs[job]?.result}`,
    );
  }
}

if (
  outputs.build === "false" &&
  (outputs.unit_built === "true" ||
    outputs.performance === "true" ||
    outputs.release === "true")
) {
  throw new Error("changes: build=false contradicts enabled build consumer");
}

console.log("core_static success");
console.log(`core_unit ${expectedUnit} (unit_mode=${unitMode})`);
for (const [job, flag] of optionalJobs)
  console.log(`${job} ${needs[job].result} (${flag}=${outputs[flag]})`);
for (const flag of ["regional_python", ...releases])
  console.log(
    `${flag} ${outputs[flag] === "true" ? "selected" : "skipped (outside planned scope)"}`,
  );
console.log("All Core contracts passed.");
