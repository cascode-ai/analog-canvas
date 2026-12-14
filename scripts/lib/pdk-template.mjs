import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { idPattern, sha256 } from "./pdk-archive.mjs";
import {
  electricalInterfaces,
  referenceDigest,
} from "../../packages/model/scripts/process-packages.mjs";

const application = fileURLToPath(new URL("../../", import.meta.url));

/** An intentionally synthetic foundry-independent example suitable for a local qualification. */
export async function createProcessTemplate(directory, id) {
  if (!idPattern.test(id) || basename(directory) !== id)
    throw Error("Use a stable process ID as the new package directory name");
  const libraryId = id + "_pr";
  const master = id + "_resistor";
  const entry = id + ".lib.spice";
  const native = "fixtures/process-references/" + id + ".sp";
  const expected = "fixtures/process-references/" + id + ".json";
  const circuit = "XR p 0 " + master;
  const stimulus = "VBIAS p 0 1\n.control\nop\nwrite out.raw i(vbias)\n.endc";
  const model =
    ".lib nominal\n.subckt " +
    master +
    " 1 2\nR1 1 2 1k\n.ends\n.endl nominal\n";
  const binarySha256 = sha256(
    readFileSync(
      join(
        application,
        "apps/editor/src/features/simulation/browser-ngspice/vendor/ngspice.wasm",
      ),
    ),
  );
  const startupSha256 = sha256(
    readFileSync(join(application, "containers/ngspice/hosted.spiceinit")),
  );
  const modelSha256 = sha256(
    Buffer.from(
      JSON.stringify(entry) +
        "\0" +
        Buffer.byteLength(model) +
        "\0" +
        model +
        "\0",
    ),
  );
  const profile = {
    schemaVersion: 1,
    id: id + "-ngspice46-v1",
    displayName: id + " synthetic example",
    platform: "emscripten/wasm32",
    simulator: { name: "ngspice", version: "ngspice-46", binarySha256 },
    models: {
      libraryId,
      id: id + "-example",
      contentSha256: modelSha256,
      library: {
        directive: "lib",
        runtimePath: "/opt/" + id + "/" + entry,
        sections: ["nominal"],
      },
    },
    cellLibraries: [],
    startup: { filetype: "ascii", contentSha256: startupSha256 },
    browser: {
      platform: "emscripten/wasm32",
      simulator: { binarySha256 },
      models: { root: "/opt/" + id, contentSha256: modelSha256 },
      references: [
        {
          master,
          analyses: ["op"],
          corners: ["nominal"],
          fixture: native,
          conditions: "1 V across 1 kΩ at nominal",
          tolerance: "1 pA absolute",
        },
      ],
    },
    qualifiedScope: {
      devices: [master],
      sections: ["nominal"],
      analyses: ["op"],
    },
  };
  const devices = {
    devices: [
      {
        id: id + "-resistor",
        libraryId,
        masterName: master,
        invocationKind: "external-subcircuit",
        symbolId: "resistor",
        deviceClass: "resistor",
        nativeSource: entry,
        terminals: ["1", "2"].map((pin) => ({
          targetName: pin,
          pinName: pin,
          interaction: "canvas",
        })),
        parameters: [],
      },
    ],
  };
  const manifest = {
    contractVersion: 1,
    id,
    label: id,
    order: 100,
    libraryId,
    revision: modelSha256,
    source: "https://github.com/cascode-ai/analog-canvas-pdks",
    license: "CC0-1.0",
    targets: { resistor: master },
    profile: id + "/profile.json",
    directory: id,
    engine: "builtin",
    evidence: {
      model: modelSha256,
      simulator: binarySha256,
      startup: startupSha256,
      references: "",
      inputs: [expected],
    },
  };
  const put = (path, content) =>
    writeFile(join(directory, path), content, { flag: "wx" });
  const json = (path, content) =>
    put(path, JSON.stringify(content, null, 2) + "\n");
  await mkdir(directory);
  for (const child of [
    "models",
    "licenses",
    "qualification/fixtures/process-references",
  ])
    await mkdir(join(directory, child), { recursive: true });
  await put("models/" + entry, model);
  await put(
    "licenses/NOTICE",
    "This synthetic example is dedicated to the public domain under CC0 1.0.\nhttps://creativecommons.org/publicdomain/zero/1.0/\n",
  );
  await put(
    "qualification/" + native,
    "Independent native reference\nRREF p 0 1k\n" + stimulus + "\n.end\n",
  );
  await json("qualification/" + expected, [
    {
      master,
      profileId: profile.id,
      section: "nominal",
      circuit,
      stimulus,
      expected: [
        {
          probe: "i(vbias)",
          value: -0.001,
          absoluteTolerance: 1e-12,
          relativeTolerance: 0,
        },
      ],
    },
  ]);
  manifest.evidence.references = referenceDigest(
    manifest,
    profile,
    join(directory, "qualification"),
  );
  await json("manifest.json", manifest);
  await json("profile.json", profile);
  await json("devices.json", devices);
  await json("interfaces.json", electricalInterfaces(devices.devices));
}
