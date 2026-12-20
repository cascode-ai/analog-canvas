// Write the Gallery's first-paint taxonomy view and its alias chunk from
// config/gallery-taxonomy.json. Run after every taxonomy change; `--check`
// fails when either is stale.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";
import {
  galleryTaxonomyAliases,
  galleryTaxonomyView,
} from "../apps/editor/src/gallery-concepts.ts";

const check = process.argv.includes("--check");
for (const [name, data] of [
  ["gallery-taxonomy-view.json", galleryTaxonomyView()],
  ["gallery-taxonomy-aliases.json", galleryTaxonomyAliases()],
]) {
  const target = fileURLToPath(
    new URL(`../apps/editor/src/${name}`, import.meta.url),
  );
  const text = await format(JSON.stringify(data), {
    ...(await resolveConfig(target)),
    filepath: target,
  });
  if (!check) await writeFile(target, text);
  else if ((await readFile(target, "utf8").catch(() => "")) !== text) {
    console.error(
      `apps/editor/src/${name} is stale. Run: node scripts/gallery-taxonomy-view.mjs`,
    );
    process.exitCode = 1;
  }
}
