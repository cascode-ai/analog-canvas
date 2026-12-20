// Write the Gallery's first-paint taxonomy view from config/gallery-taxonomy.json.
// Run after every taxonomy change; `--check` fails when the view is stale.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";
import { galleryTaxonomyView } from "../apps/editor/src/gallery-concepts.ts";

const target = fileURLToPath(
  new URL("../apps/editor/src/gallery-taxonomy-view.json", import.meta.url),
);
const text = await format(JSON.stringify(galleryTaxonomyView()), {
  ...(await resolveConfig(target)),
  filepath: target,
});
if (process.argv.includes("--check")) {
  const current = await readFile(target, "utf8").catch(() => "");
  if (current !== text) {
    console.error(
      "apps/editor/src/gallery-taxonomy-view.json is stale. Run: node scripts/gallery-taxonomy-view.mjs",
    );
    process.exit(1);
  }
} else await writeFile(target, text);
