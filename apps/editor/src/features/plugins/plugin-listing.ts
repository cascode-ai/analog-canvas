/**
 * The plugins Canvas lists: read from the plugins repository's index (its
 * committed copy is config/plugins-index.json) once, here, for both the
 * site's plugin page and the Canvas MCP resource analog-canvas://catalog/plugins,
 * so the two list the same entries (docs/specs/plugins.md). Imports nothing,
 * so the Agent docs generator runs it under Node as it is.
 */

export const PLUGINS_REPOSITORY_URL =
  "https://github.com/cascode-ai/analog-canvas-plugins";

/** Where the plugins repository publishes the index the copy refreshes from. */
export const PLUGINS_INDEX_URL =
  "https://cascode-ai.github.io/analog-canvas-plugins/index.json";

/** The plugin kinds, in the order the page groups them. */
export const PLUGIN_KINDS = ["eda", "agent", "tool"] as const;
export type PluginKind = (typeof PLUGIN_KINDS)[number];

/** How to install a plugin, as the index gives it. */
export type PluginInstall =
  /** A registered plugin's one install command. */
  | { type: "command"; command: string }
  /** A registered plugin's install page. */
  | { type: "link"; url: string }
  /** A hosted plugin's latest release, with the digests file beside it. */
  | {
      type: "release";
      version: string;
      download: string;
      sha256: string | null;
      sums: string;
    }
  /** A hosted plugin with no release yet: its folder's README says how. */
  | { type: "readme"; url: string };

/** One interface a plugin uses, and the Canvas step it meets Canvas at. */
export interface PluginPairing {
  interface: string;
  version: string;
  step: string;
}

export interface PluginEntry {
  id: string;
  name: string;
  description: string;
  kind: PluginKind;
  runsIn: string;
  install: PluginInstall;
  pairsWith: PluginPairing[];
  maintainers: string[];
  status: "active" | "needs-maintainer";
  source: string;
}

export interface PluginListing {
  listingVersion: 1;
  contributing: string;
  plugins: PluginEntry[];
}

/** The Canvas step each `worksWith` key pairs with; other keys name themselves. */
const STEPS: Readonly<Record<string, string>> = {
  rnl: "RNL import and export",
  "project-file": "Project File import and export",
  "agent-api": "Agent and MCP",
};

const STATUSES = ["active", "needs-maintainer"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A web address a page may link to: `https:` only. */
function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || /\s/u.test(value)) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * The listing of a plugins index (`indexVersion` 1). Throws on anything it
 * cannot read, naming the plugin and field, so a refresh or a build stops
 * instead of listing part of the index.
 */
export function pluginListing(index: unknown): PluginListing {
  if (!isRecord(index) || !Array.isArray(index.plugins))
    throw new Error("Plugins index: expected { indexVersion, plugins }");
  if (index.indexVersion !== 1)
    throw new Error(
      `Plugins index: indexVersion ${String(index.indexVersion)} is not 1`,
    );
  const ids = new Set<string>();
  const plugins = index.plugins.map((value: unknown, at: number) => {
    const entry = pluginEntry(value, at);
    if (ids.has(entry.id))
      throw new Error(`Plugins index: Duplicate plugin ${entry.id}`);
    ids.add(entry.id);
    return entry;
  });
  return {
    listingVersion: 1,
    contributing: `${PLUGINS_REPOSITORY_URL}/blob/main/CONTRIBUTING.md`,
    plugins,
  };
}

function pluginEntry(value: unknown, at: number): PluginEntry {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id)
    throw new Error(`Plugins index: plugin ${at} has no id`);
  const { id } = value;
  const fail = (field: string): never => {
    throw new Error(`Plugins index: ${id}: ${field} is missing or invalid`);
  };
  const text = (field: string): string => {
    const item = value[field];
    return typeof item === "string" && item.trim() ? item : fail(field);
  };
  const kind = PLUGIN_KINDS.find((item) => item === value.kind) ?? fail("kind");
  const status =
    value.status === undefined
      ? "active"
      : (STATUSES.find((item) => item === value.status) ?? fail("status"));
  const worksWith = isRecord(value.worksWith)
    ? value.worksWith
    : fail("worksWith");
  const pairsWith = Object.entries(worksWith).map(([key, version]) =>
    typeof version === "string"
      ? { interface: key, version, step: STEPS[key] ?? key }
      : fail("worksWith"),
  );
  const maintainers =
    Array.isArray(value.maintainers) &&
    value.maintainers.every((login) => typeof login === "string")
      ? (value.maintainers as string[])
      : fail("maintainers");
  const source = isHttpsUrl(value.source) ? value.source : fail("source");
  let install: PluginInstall;
  if (value.hosting === "registered") {
    const line = text("install");
    install = isHttpsUrl(line)
      ? { type: "link", url: line }
      : { type: "command", command: line };
  } else if (value.hosting === "hosted") {
    const latest = value.latest;
    if (latest === null) install = { type: "readme", url: source };
    else if (
      isRecord(latest) &&
      typeof latest.version === "string" &&
      isHttpsUrl(latest.download) &&
      (latest.sha256 === null || typeof latest.sha256 === "string")
    )
      install = {
        type: "release",
        version: latest.version,
        download: latest.download,
        sha256: latest.sha256,
        // The release's digests sit beside its archive.
        sums: new URL("SHA256SUMS.txt", latest.download).href,
      };
    else return fail("latest");
  } else return fail("hosting");
  return {
    id,
    name: text("name"),
    description: text("description"),
    kind,
    runsIn: text("runsIn"),
    install,
    pairsWith,
    maintainers,
    status,
    source,
  };
}
