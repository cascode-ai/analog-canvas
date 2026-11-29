import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PLUGINS_INDEX_URL,
  pluginListing,
} from "../apps/editor/src/features/plugins/plugin-listing.ts";

/** The committed copy the plugin page and the MCP resource are built from. */
const copy = fileURLToPath(
  new URL("../config/plugins-index.json", import.meta.url),
);

/**
 * Replace the copy with the index the plugins repository publishes, as it
 * publishes it, once Canvas can list every entry; otherwise keep the copy.
 * Returns the number of plugins and whether the copy changed.
 */
export async function refreshPluginsIndex({
  request = fetch,
  file = copy,
} = {}) {
  const response = await request(PLUGINS_INDEX_URL);
  if (!response.ok) throw new Error(`Plugins index HTTP ${response.status}`);
  const index = await response.json();
  const { plugins } = pluginListing(index);
  const text = `${JSON.stringify(index, null, 2)}\n`;
  const changed = (await readFile(file, "utf8").catch(() => null)) !== text;
  if (changed) await writeFile(file, text);
  return { plugins: plugins.length, changed };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const { plugins, changed } = await refreshPluginsIndex();
    console.log(
      `Plugins index: ${plugins} plugins in config/plugins-index.json` +
        (changed
          ? "; the MCP resource changes with it, so the pull request also bumps the MCP release (docs/agent/maintenance.md)"
          : ", unchanged"),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
