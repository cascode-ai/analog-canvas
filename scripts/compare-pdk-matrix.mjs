import { replayReceipt } from "../packages/netlist/scripts/pdk-replays.mjs";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual as equal } from "node:util";
import { createHash } from "node:crypto";

function retains(items, previous) {
  return items.some((item) => equal(item, previous));
}

export function compareMatrices(previous, candidate) {
  if (previous.format !== 1 || candidate.format !== 1)
    throw Error("Unsupported capability matrix");
  const changes = [];
  const stale = [];
  for (const before of previous.processes) {
    const after = candidate.processes.find(
      (p) => p.id === before.id && p.libraryId === before.libraryId,
    );
    if (!after) {
      changes.push(before.id + " lost process");
      continue;
    }
    const changedRuntime =
      !equal(before.dependency, after.dependency) ||
      before.startupSha256 !== after.startupSha256;
    const freshReceipt =
      after.replaySource &&
      after.replaySource.receiptSha256 !== before.replaySource?.receiptSha256 &&
      after.replaySource.receiptSha256 === replayReceipt(after);
    for (const old of before.masters) {
      const row = after.masters.find(
        (m) => m.master.toLowerCase() === old.master.toLowerCase(),
      );
      const key = before.id + "/" + old.master;
      if (!row) {
        changes.push(key + " lost master");
        continue;
      }
      for (const b of old.bindings)
        if (!retains(row.bindings, b))
          changes.push(key + " changed or lost binding " + b.id);
      if (old.profileListsMaster && !row.profileListsMaster)
        changes.push(key + " left Profile");
      if (
        old.loadedSections.some(
          (section) => !row.loadedSections.includes(section),
        )
      )
        changes.push(key + " lost sections");
      if (old.execution !== "unavailable" && row.execution === "unavailable")
        changes.push(key + " lost runtime access");
      for (const r of old.references)
        if (!retains(row.references, r))
          changes.push(key + " changed or lost reference " + r.fixture);
      for (const replay of old.replays ?? []) {
        if (
          !retains(row.replays ?? [], replay) ||
          row.execution !== old.execution ||
          row.agreement !== old.agreement
        )
          changes.push(key + " changed or lost replay " + replay.id);
        else if (
          !freshReceipt &&
          (changedRuntime ||
            before.packageSha256 !== after.packageSha256 ||
            !equal(before.replaySource, after.replaySource))
        )
          stale.push(key + " stale replay " + replay.id);
      }
      for (const o of old.observations) {
        const retained = retains(row.observations, o);
        if (
          retained &&
          (changedRuntime ||
            o.packageSha256 !== after.packageSha256 ||
            before.referencesSha256 !== after.referencesSha256)
        )
          stale.push(key + " stale observation for " + o.binding);
        if (
          !retained ||
          row.execution !== old.execution ||
          row.agreement !== old.agreement
        )
          changes.push(
            [
              key,
              "changed or lost observation",
              o.binding,
              o.corner,
              o.analysis,
              o.fixture,
            ].join(" "),
          );
      }
    }
  }
  return { losses: changes, stale };
}

if (import.meta.main) {
  const [previous, current, notes] = process.argv
    .slice(2)
    .filter((a) => a !== "--");
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  const before = read(previous),
    after = read(current);
  const { losses, stale } = compareMatrices(before, after);
  if (stale.length) {
    console.error(JSON.stringify({ stale }, null, 2));
    process.exitCode = 1;
  } else if (losses.length) {
    const hash = (m) =>
      createHash("sha256").update(JSON.stringify(m)).digest("hex");
    const change = { from: hash(before), to: hash(after), losses };
    const review = notes ? read(notes) : null;
    if (!review?.reason?.trim() || !equal(change, review.change)) {
      console.error(JSON.stringify({ change, reason: "" }, null, 2));
      process.exitCode = 1;
    } else console.log("Intentional capability changes:", review.reason);
  } else console.log("No device capability losses.");
}
