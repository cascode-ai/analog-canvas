import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { attachReplays } from "./pdk-replays.mjs";
import replays from "../../../config/pdk-replays.json" with { type: "json" };
import observations from "../../../config/pdk-observations.json" with { type: "json" };
import { PROCESS_PACKAGES } from "@icm/model";
import { pdkDeviceCoverage } from "./pdk-device-coverage.mjs";

function classify({
  master,
  libraryId,
  bindings,
  loadedSections,
  missingOsdi,
}) {
  if (bindings.length) return { classification: "bound" };
  if (libraryId === "gf180mcu_fd_pr" && /^[np]plus_u_m[12]$/u.test(master))
    return {
      classification: "internal helper",
      reason: "Diffusion resistor used inside sm141064.spice wrappers.",
    };
  if (libraryId === "sky130_fd_pr") {
    if (/__model__parasitic__|__[np]fet_g5v0d16v0_base$/u.test(master))
      return {
        classification: "internal helper",
        reason: "Parasitic or base subcircuit in the continuous models.",
      };
    if (/__(?:diode_|photodiode)/u.test(master))
      return {
        classification: "excluded",
        reason: "Outside the reviewed SKY130 junction set.",
      };
  }
  if (!loadedSections.length)
    return {
      classification: "excluded",
      reason: "No installed Profile section loads this declaration.",
    };
  if (missingOsdi.length)
    return {
      classification: "unresolved",
      reason: "No binding or required OSDI module.",
    };
  return {
    classification: "candidate",
    reason: "Reachable declaration awaiting interface and drawing review.",
  };
}

function capabilities(row) {
  const {
    master,
    implementation,
    loadedSections,
    missingOsdi,
    bindings,
    measurements,
    profileListsMaster,
  } = row;
  const classification = classify(row);
  const blocked =
    classification.reason ??
    (!implementation.length
      ? "Missing wrapper."
      : missingOsdi.length
        ? "Missing OSDI module."
        : !loadedSections.length
          ? "No reachable section."
          : !profileListsMaster
            ? "Outside the Profile device list."
            : bindings.some((b) => b.interface === "differs")
              ? "Native terminal mismatch."
              : null);
  return {
    master,
    ...classification,
    implementation: implementation.map((s) => s.split("/installed/models/")[1]),
    loadedSections,
    missingOsdi,
    profileListsMaster,
    bindings: bindings.map(
      ({ id, legacy, symbol, invocation, terminals, interface: match }) => ({
        id,
        symbol,
        invocation,
        terminals,
        interface: match,
        drawing: legacy ? "legacy" : "selectable",
        structuralExport: "registered",
      }),
    ),
    references: measurements,
    execution: blocked ? "unavailable" : "unverified",
    agreement: "unverified",
    observations: [],
    replays: [],
    reason: blocked ?? "No recorded run for this combination.",
  };
}

// Only experiments with a corresponding replay in browser-ngspice.test.ts
// are admitted. The independent deck fixes instance, nodes, model and parameters.
function checkTap(observation, row) {
  const { binding, referenceDeck, calls, measuredA, expectedA, toleranceA } =
    observation;
  if (
    row.observations.length ||
    binding !== "sg13g2-ntap1" ||
    observation.corner !== "nominal" ||
    observation.analysis !== "op" ||
    observation.fixture !== "netlists/sg13g2-ntap1/testbench.spice" ||
    observation.check !==
      "apps/editor/src/features/simulation/browser-ngspice/browser-ngspice.test.ts" ||
    referenceDeck !== "netlists/sg13g2-ntap1/reference.sp" ||
    row.master !== "ntap1"
  )
    throw Error("No replay for " + binding);
  const deck = readFileSync(
    new URL(
      "../../devices/src/processes/installed/qualification/" + referenceDeck,
      import.meta.url,
    ),
    "utf8",
  );
  const expectedCalls = deck
    .split(/\r?\n/u)
    .filter((line) => /^X/iu.test(line));
  if (!expectedCalls.length || !isDeepStrictEqual(calls, expectedCalls))
    throw Error("Generated call differs from " + referenceDeck);
  if (
    toleranceA !== 1e-8 ||
    !isDeepStrictEqual(expectedA, { "i(va)": -1 / 262.8, "i(vb)": -2 / 400 }) ||
    !isDeepStrictEqual(
      Object.keys(measuredA).sort(),
      Object.keys(expectedA).sort(),
    ) ||
    Object.entries(expectedA).some(
      ([name, value]) =>
        !Number.isFinite(measuredA[name]) ||
        !(Math.abs(measuredA[name] - value) < toleranceA),
    )
  )
    throw Error("Missing or out-of-tolerance current for " + binding);
}

export function deviceMatrix(records = observations, evidence = replays) {
  const rows = pdkDeviceCoverage();
  const processes = PROCESS_PACKAGES.map(
    ({
      id,
      label,
      libraryId,
      packageVersion,
      packageSha256,
      revision,
      evidence,
    }) => {
      const entries = rows.filter((r) => r.libraryId === libraryId);
      return {
        id,
        label,
        libraryId,
        packageVersion,
        packageSha256,
        revision,
        dependency: entries[0].dependency,
        startupSha256: evidence.startup,
        referencesSha256: evidence.references,
        masters: entries.map(capabilities),
      };
    },
  );
  for (const observation of records) {
    const process = processes.find(
      (p) => p.packageSha256 === observation.packageSha256,
    );
    const row = process?.masters.find((m) =>
      m.bindings.some((b) => b.id === observation.binding),
    );
    const ref = row?.references.find(
      (r) =>
        r.fixture === observation.fixture &&
        r.analyses.includes(observation.analysis) &&
        r.corners.includes(observation.corner),
    );
    if (
      !ref ||
      row.execution === "unavailable" ||
      !row.loadedSections.includes(observation.corner)
    )
      throw Error("Stale observation for " + observation.binding);
    checkTap(observation, row);
    row.observations.push({ ...observation, conditions: ref.conditions });
  }
  for (const process of processes) {
    attachReplays(process, evidence[process.id]);
    for (const row of process.masters) {
      if (
        row.observations.length ||
        row.replays.some((r) => r.path === "prepared")
      ) {
        row.execution = "observed";
        row.agreement = "qualified";
        row.reason = "Other combinations remain unverified.";
      }
    }
  }
  // Seal the reviewed host receipts, including OSDI binaries, independent
  // inputs and values. Re-pin only after replaying both sides of the comparison.
  const receipt = createHash("sha256")
    .update(JSON.stringify(evidence))
    .digest("hex");
  if (
    receipt !==
    "d06c50f3d9e859942783249284b3afc932498fdff12c69b95ac0735a0c07c845"
  )
    throw Error(
      "Device replay receipts changed. Requalify the host and Worker.",
    );
  return { format: 1, processes };
}

if (import.meta.main) {
  const matrix = deviceMatrix();
  const args = process.argv.slice(2).filter((a) => a !== "--");
  if (args.length === 1 && args[0] === "--write") {
    // Keep each master on one line so release diffs localize changed evidence.
    const report = JSON.stringify(matrix).replaceAll(
      '{"master":',
      '\n{"master":',
    );
    writeFileSync(
      new URL("../../../config/pdk-matrix.generated.json", import.meta.url),
      report + "\n",
    );
  } else {
    if (args.length) {
      const wanted = new Set(args.map((a) => a.toLowerCase()));
      for (const p of matrix.processes)
        p.masters = p.masters.filter((m) => wanted.has(m.master.toLowerCase()));
      matrix.processes = matrix.processes.filter((p) => p.masters.length);
      for (const p of matrix.processes)
        for (const row of p.masters) wanted.delete(row.master.toLowerCase());
      if (wanted.size) process.exitCode = 1;
    }
    process.stdout.write(JSON.stringify(matrix, null, 2) + "\n");
  }
}
