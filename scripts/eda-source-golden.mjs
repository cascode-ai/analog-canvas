// The eda-source files an MCP release publishes for plugins
// (docs/specs/eda-source.md): the format's JSON Schema, a golden Project and
// the eda-source its Cells `ota_5t` and `comparator` export. Packaging writes
// them from the code; the committed copies show a change in review.
//
//   pnpm eda-source:golden          rewrite the schema and the golden exports
//   pnpm eda-source:golden:check    fail when a committed copy differs from the code
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { parseProject } from "@icm/project-protocol";
import {
  createEdaSourceExport,
  createEdaSourceV3Export,
  edaSourceJsonSchema,
  edaSourceV3JsonSchema,
} from "@icm/project-protocol/eda-source";

export const EDA_SOURCE_FOLDER = resolve(
  import.meta.dirname,
  "../fixtures/eda-source",
);
/** Release asset names; the committed copies use the same names. */
export const EDA_SOURCE_ASSETS = {
  schema: "eda-source-v2.schema.json",
  project: "eda-source-v2-golden.icproj.json",
  ota: "eda-source-v2-golden.json",
  comparator: "eda-source-v2-golden-comparator.json",
  v3Schema: "eda-source-v3.schema.json",
  v3Project: "eda-source-v3-golden.icproj.json",
  v3Child: "eda-source-v3-golden-child.json",
  v3Parent: "eda-source-v3-golden-parent.json",
};
/** Each golden export, by the Cell of the golden Project it is of. */
export const EDA_SOURCE_GOLDEN_CELLS = {
  "document-ota-5t": EDA_SOURCE_ASSETS.ota,
  // Calls the OTA Cell and two SKY130 standard cells.
  "document-comparator": EDA_SOURCE_ASSETS.comparator,
};

export const EDA_SOURCE_GOLDEN_FORMATS = [
  {
    artifact: "eda-source",
    versionField: "oldestRead",
    project: EDA_SOURCE_ASSETS.project,
    schema: EDA_SOURCE_ASSETS.schema,
    cells: EDA_SOURCE_GOLDEN_CELLS,
    exportCell: createEdaSourceExport,
    jsonSchema: edaSourceJsonSchema,
  },
  {
    artifact: "eda-source-v3",
    versionField: "writes",
    project: EDA_SOURCE_ASSETS.v3Project,
    schema: EDA_SOURCE_ASSETS.v3Schema,
    cells: {
      child: EDA_SOURCE_ASSETS.v3Child,
      parent: EDA_SOURCE_ASSETS.v3Parent,
    },
    exportCell: createEdaSourceV3Export,
    jsonSchema: edaSourceV3JsonSchema,
  },
];

/** Each asset's text, regenerated from the committed Project for its format. */
export async function edaSourceAssetTexts(folder = EDA_SOURCE_FOLDER) {
  const texts = {};
  for (const format of EDA_SOURCE_GOLDEN_FORMATS) {
    const projectText = await readFile(join(folder, format.project), "utf8");
    const project = parseProject(projectText);
    texts[format.project] = projectText;
    texts[format.schema] = JSON.stringify(format.jsonSchema(), null, 2) + "\n";
    for (const [cell, name] of Object.entries(format.cells)) {
      const exported = format.exportCell(project, cell);
      if (exported.status !== "ready")
        throw new Error(
          "The golden Cell " +
            cell +
            " no longer exports: " +
            exported.diagnostics.map((item) => item.message).join("; "),
        );
      texts[name] = exported.file.text;
    }
  }
  return texts;
}

/** Rewrite the derived copies, or with `check` fail when one is stale. */
export async function syncEdaSourceAssets({
  folder = EDA_SOURCE_FOLDER,
  check = false,
} = {}) {
  const texts = await edaSourceAssetTexts(folder);
  const projectFiles = new Set(
    EDA_SOURCE_GOLDEN_FORMATS.map((format) => format.project),
  );
  for (const name of Object.keys(texts)) {
    if (projectFiles.has(name)) continue;
    const path = join(folder, name);
    if (!check) {
      await writeFile(path, texts[name], "utf8");
      continue;
    }
    const current = await readFile(path, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    if (current !== texts[name])
      throw new Error(
        `${path} is stale: the eda-source export changed. Run pnpm eda-source:golden and commit it.`,
      );
  }
  return texts;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const check = process.argv.includes("--check");
  await syncEdaSourceAssets({ check });
  console.log(`${check ? "Validated" : "Wrote"} the eda-source release files`);
}
