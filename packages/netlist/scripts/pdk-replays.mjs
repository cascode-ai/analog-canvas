import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";

// Scalar C2 fixtures only. Keep every positional token and every explicit
// argument. The raw Worker harness grounds the export's VSS with Vreturn.
function tokens(call, raw = false) {
  const fields = call.toLowerCase().split(/\s+/u);
  return [
    ...fields
      .filter((f) => !f.includes("="))
      .map((f) => (raw && f === "vss" ? "0" : f)),
    ...fields.filter((f) => f.includes("=")).sort(),
  ];
}

function verifyMeasurement(sample, process) {
  const {
    id,
    master,
    call,
    deck,
    section,
    temperature,
    stimulus,
    analysis,
    probe,
    unit,
    absolute,
    relative,
    native,
    browser,
  } = sample;
  const ac = master.startsWith("sky130_fd_pr__ind_")
    ? analysis === "ac lin 1 1000000 1000000" ||
      analysis === "ac lin 1 100000000 100000000"
    : analysis === "ac lin 1 1Meg 1Meg";
  const reference = deck.split("\n")[2];
  const expected = [
    "Independent " + id,
    `.lib "${process}/${process}.lib.spice" ${section}`,
    reference,
    stimulus,
    ".temp " + temperature,
    ".control",
    "set numdgt=16",
    analysis,
    "wrdata data.txt " + probe,
    "quit",
    ".endc",
    ".end",
    "",
  ].join("\n");
  if (
    deck !== expected ||
    tokens(reference)
      .filter((f) => !f.includes("="))
      .at(-1) !== master.toLowerCase() ||
    !equal(tokens(reference), tokens(call, sample.path === "export-only"))
  )
    throw Error("Independent deck or emitted call differs for " + id);
  if (
    (!ac && analysis !== "op") ||
    unit !== "A" ||
    probe !== "i(vd)" ||
    absolute !== (ac ? 1e-17 : 1e-12) ||
    relative !== 1e-5 ||
    native.length !== (ac ? 2 : 1) ||
    browser.length !== native.length ||
    native.some(
      (value, i) =>
        !Number.isFinite(value) ||
        !Number.isFinite(browser[i]) ||
        Math.abs(value - browser[i]) > absolute + relative * Math.abs(value),
    )
  )
    throw Error("Invalid or out-of-tolerance measurement for " + id);
}

// The package commit whose cases and model files gave each stored replay.
const REPLAYED_AT = {
  sky130: "5f2733ec8b4ebc7e96a6ae188e08737cd7af29ae",
  sg13g2: "f2d3dce370705e3249dedd1a0bd68342badee063",
  gf180mcu: "5f2733ec8b4ebc7e96a6ae188e08737cd7af29ae",
};

// The matrix groups samples by master, so compute the receipt in that order.
// Only the reviewed input seal in deviceMatrix authorizes new measurements.
export function replayReceipt(process) {
  const {
    id,
    packageVersion,
    packageSha256,
    revision,
    dependency,
    startupSha256,
    replaySource,
    masters,
  } = process;
  const { sdk, reproduction, host, fingerprint } = replaySource;
  return createHash("sha256")
    .update(
      JSON.stringify({
        id,
        packageVersion,
        packageSha256,
        revision,
        dependency,
        startupSha256,
        sdk,
        reproduction,
        host,
        fingerprint,
        samples: masters.flatMap((row) => row.replays),
      }),
    )
    .digest("hex");
}

export function attachReplays(process, evidence) {
  const {
    id,
    dependency,
    packageVersion,
    packageSha256,
    revision,
    startupSha256,
  } = process;
  const { environment, host, samples } = evidence;
  const facts = {
    executor: "browser-wasm",
    reproducibility: "pinned",
    profileId: dependency.profileId,
    platform: dependency.platform,
    simulator: {
      name: "ngspice",
      version: dependency.simulator,
      binarySha256: dependency.binarySha256,
    },
    models: { id: dependency.id, contentSha256: dependency.browserModelSha256 },
    processRelease: {
      id,
      version: packageVersion,
      revision,
      sha256: packageSha256,
    },
    startupSha256,
  };
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(facts))
    .digest("hex");
  if (!equal(environment, { ...facts, fingerprint }))
    throw Error("Stale replay environment for " + id);
  process.replaySource = {
    reproduction:
      "https://github.com/cascode-ai/analog-canvas-pdks/tree/" +
      REPLAYED_AT[id] +
      "/tools/native",
    sdk: "1153537b18863b5f585cbfb726317500c209ec65",
    fingerprint,
    host,
  };
  const interfaces = JSON.parse(
    readFileSync(
      new URL(
        "../../devices/src/processes/installed/devices/" +
          id +
          "/interfaces.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const seen = new Set();
  for (const sample of samples) {
    const row = process.masters.find((m) => m.master === sample.master);
    const raw = sample.path === "export-only";
    if (
      !row ||
      seen.has(sample.id) ||
      !row.bindings.some((b) => b.id === sample.binding) ||
      !interfaces[sample.binding] ||
      interfaces[sample.binding] !== sample.interfaceSha256 ||
      !row.loadedSections.includes(sample.section) ||
      (raw
        ? row.profileListsMaster ||
          !row.implementation.length ||
          row.missingOsdi.length > 0
        : sample.path !== "prepared" || row.execution === "unavailable")
    )
      throw Error("Stale device replay " + sample.id);
    seen.add(sample.id);
    verifyMeasurement(sample, id);
    row.replays.push(sample);
  }
  process.replaySource.receiptSha256 = replayReceipt(process);
}
