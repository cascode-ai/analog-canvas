import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { gf180MosDevices } from "../../packages/devices/src/processes/gf180mcu/mos.ts";
import {
  electricalInterfaces,
  referenceDigest,
} from "../../packages/model/scripts/process-packages.mjs";
import { format } from "prettier";
import { dirname, join } from "node:path";

const path = (relative) => new URL("../../" + relative, import.meta.url);
const manifestFile = path(
  "packages/devices/src/processes/gf180mcu/manifest.json",
);
const interfacesFile = path(
  "packages/devices/src/processes/gf180mcu/interfaces.json",
);
const profileFile = path("containers/ngspice/gf180mcu/profile.json");
const assets = "apps/editor/src/features/simulation/browser-ngspice/gf180mcu/";
const suite =
  "apps/editor/src/features/simulation/browser-ngspice/gf180mcu-mos-family.test.ts";
const fixture = "netlists/gf180mcu/mos-family-native.py";
const nativeFile = "netlists/gf180mcu/mos-family-native.json";
const mode = process.argv[2];
const observedFile = process.argv[3];

function readJSON(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

async function saveJSON(file, data) {
  writeFileSync(file, await format(JSON.stringify(data), { parser: "json" }));
}

const manifest = readJSON(manifestFile);
const profile = readJSON(profileFile);
const interfaces = readJSON(interfacesFile);
const mos = gf180MosDevices.map((device) => device.masterName);
const [nmos33, pmos33] = mos;
for (const [id, value] of Object.entries(
  electricalInterfaces(gf180MosDevices),
)) {
  if (interfaces[id] && interfaces[id] !== value)
    throw Error("Existing electrical interface changed: " + id);
  interfaces[id] = value;
}

const hash = createHash("sha256");
for (const name of readdirSync(path(assets))
  .filter((name) => name.endsWith(".spice"))
  .sort()) {
  const bytes = readFileSync(path(assets + name));
  hash
    .update(JSON.stringify(name) + "\0" + bytes.length + "\0")
    .update(bytes)
    .update("\0");
}
const modelSha = hash.digest("hex");
manifest.evidence.model = modelSha;
profile.models.contentSha256 = modelSha;
profile.browser.models.contentSha256 = modelSha;
profile.displayName = "GF180MCU · ngspice 46";
profile.qualifiedScope.devices = [
  ...mos,
  ...profile.qualifiedScope.devices.filter((name) => !mos.includes(name)),
];
const additional = profile.browser.references.filter(
  (ref) => ref.fixture !== fixture,
);
const baseline = additional.filter(
  (ref) => ref.master === nmos33 || ref.master === pmos33,
);
const other = additional.filter((ref) => !baseline.includes(ref));

if (mode === "--prepare" && !observedFile) {
  // Admit the device calls for scratch experiments without granting reference status.
  profile.browser.references = [...baseline, ...other];
} else if (mode === "--seal" && observedFile) {
  const nativeBytes = readFileSync(path(nativeFile));
  const native = JSON.parse(nativeBytes.toString());
  const observed = readJSON(observedFile);
  const sha = createHash("sha256").update(nativeBytes).digest("hex");
  const corners = ["typical", "ff", "ss", "fs", "sf"];
  if (
    observed.nativeReferenceSha256 !== sha ||
    observed.browserFixtureSha256 !==
      createHash("sha256")
        .update(readFileSync(path(suite)))
        .digest("hex") ||
    observed.environments.length !== corners.length ||
    observed.environments.some(
      (row) =>
        row?.models?.contentSha256 !== modelSha ||
        row?.simulator?.binarySha256 !==
          profile.browser.simulator.binarySha256 ||
        row?.startupSha256 !== profile.startup.contentSha256,
    )
  )
    throw Error(
      "Stale MOS observations for the current model bundle or runtime",
    );
  const expected = new Map();
  for (const corner of corners) {
    for (const observable of ["gate", "drain", "body", "gm", "op"]) {
      for (const [column, channel] of native.channels.entries()) {
        const vector = native.corners[corner][observable];
        for (const [point, sweep] of vector.sweep.entries()) {
          expected.set(
            JSON.stringify([
              corner,
              observable,
              channel.master,
              channel.case,
              Number(sweep.toFixed(12)),
            ]),
            {
              value: vector.values[column][point],
              unit: observable === "gm" ? "S" : "A",
            },
          );
        }
      }
    }
  }
  if (
    expected.size !== 4550 ||
    mos.some(
      (master) => !native.channels.some((channel) => channel.master === master),
    )
  )
    throw Error("Incomplete or duplicate native MOS census");
  for (const {
    corner,
    observable,
    master,
    case: label,
    sweep,
    pass,
    observed: value,
    reference,
    unit,
  } of observed.evidence) {
    const key = JSON.stringify([
      corner,
      observable,
      master,
      label,
      Number(sweep.toFixed(12)),
    ]);
    const nativePoint = expected.get(key);
    const accepted =
      nativePoint?.unit === unit &&
      nativePoint.value === reference &&
      expected.delete(key) &&
      pass &&
      Number.isFinite(value) &&
      Number.isFinite(reference) &&
      Math.abs(value - reference) <=
        native.tolerances[unit] +
          native.tolerances.relative * Math.abs(reference);
    if (!accepted)
      throw Error("Duplicate, unexpected or failed MOS measurement " + key);
  }
  if (expected.size) throw Error("Missing MOS measurements: " + expected.size);
  const index = [
    "# GF180MCU MOS acceptance",
    "",
    "Pinned native revision: " + native.revision,
    "Model bundle SHA-256: " + modelSha,
    "",
    "| Native master | Deterministic corners | Compared points | Result |",
    "| --- | --- | ---: | --- |",
    ...mos.map((master) => {
      const rows = observed.evidence.filter((row) => row.master === master);
      return (
        "| \`" +
        master +
        "\` | " +
        corners.join(", ") +
        " | " +
        rows.length +
        " | Pass |"
      );
    }),
    "",
    "See mos-observed.json for signed values, units, tolerances and errors.",
    "See the browser replay report for the served worker, model hash and release SHA.",
    "",
  ];
  writeFileSync(join(dirname(observedFile), "mos-index.md"), index.join("\n"));
  profile.browser.references = [
    ...baseline,
    ...mos.map((master) => ({
      master,
      analyses: ["op", "dc", "ac"],
      corners,
      fixture,
      conditions:
        "27 °C. Signed operating current, gate, drain and body sweeps and short-circuit gm at 1 Hz. Native omission, a second geometry with two fingers, m=2, two parallel devices and reversed D/S.",
      tolerance: "Against ngspice 42, 30 ppm plus 10 pA or 0.1 nS.",
    })),
    ...other,
  ];
  manifest.evidence.inputs = [
    ...new Set([...manifest.evidence.inputs, nativeFile]),
  ];
} else {
  throw Error("Run with --prepare or --seal <mos-observed.json>");
}
manifest.evidence.inputs = [
  ...new Set([...manifest.evidence.inputs, fixture, suite]),
];
manifest.evidence.references = referenceDigest(manifest, profile);
await saveJSON(interfacesFile, interfaces);
await saveJSON(profileFile, profile);
await saveJSON(manifestFile, manifest);
