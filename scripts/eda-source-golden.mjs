// The eda-source files an MCP release publishes for plugins
// (docs/specs/eda-source.md): the format's JSON Schema, a golden Project and
// the eda-source its Cell `ota_5t` exports. Packaging writes them from the
// code; the committed copies show a change in review.
//
//   pnpm eda-source:golden          rewrite the schema and the golden export
//   pnpm eda-source:golden:check    fail when a committed copy differs from the code
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { parseProject } from "@icm/project-protocol";
import {
  createEdaSourceExport,
  edaSourceJsonSchema,
} from "@icm/project-protocol/eda-source";

export const EDA_SOURCE_FOLDER = resolve(
  import.meta.dirname,
  "../fixtures/eda-source",
);
/** Release asset names; the committed copies use the same names. */
export const EDA_SOURCE_ASSETS = {
  schema: "eda-source-v1.schema.json",
  project: "eda-source-v1-golden.icproj.json",
  golden: "eda-source-v1-golden.json",
};
/** The Cell of the golden Project the golden export is of. */
export const EDA_SOURCE_GOLDEN_CELL = "document-ota-5t";

/** Each asset's text, the golden export made from the committed Project. */
export async function edaSourceAssetTexts(folder = EDA_SOURCE_FOLDER) {
  const projectText = await readFile(
    join(folder, EDA_SOURCE_ASSETS.project),
    "utf8",
  );
  const exported = createEdaSourceExport(
    parseProject(projectText),
    EDA_SOURCE_GOLDEN_CELL,
  );
  if (exported.status !== "ready")
    throw new Error(
      `The golden Cell no longer exports: ${exported.diagnostics.map((item) => item.message).join("; ")}`,
    );
  return {
    [EDA_SOURCE_ASSETS.schema]: `${JSON.stringify(edaSourceJsonSchema(), null, 2)}\n`,
    [EDA_SOURCE_ASSETS.project]: projectText,
    [EDA_SOURCE_ASSETS.golden]: exported.file.text,
  };
}

/** Rewrite the derived copies, or with `check` fail when one is stale. */
export async function syncEdaSourceAssets({
  folder = EDA_SOURCE_FOLDER,
  check = false,
} = {}) {
  const texts = await edaSourceAssetTexts(folder);
  for (const name of [EDA_SOURCE_ASSETS.schema, EDA_SOURCE_ASSETS.golden]) {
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
