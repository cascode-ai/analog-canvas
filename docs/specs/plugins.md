# Plugins

Status: `proposed`

Primary owner: `scripts/package-mcp.mjs` (release assets), with
`scripts/mcp-release-interfaces.mjs` (`interfaces.json`) and
`apps/editor/src/features/plugins/plugin-listing.ts` (the listing)

A plugin runs outside Canvas and uses only published interfaces and released
Canvas artifacts. Plugins live in
[cascode-ai/analog-canvas-plugins](https://github.com/cascode-ai/analog-canvas-plugins),
which owns their manifests, builds, releases, index and weekly compatibility
check ([#2686](https://github.com/cascode-ai/analog-canvas/issues/2686)). This
spec owns what Canvas publishes for them and how Canvas lists them. Each
interface keeps its own contract: [Project file](project-file-format.md),
[RNL](rnl-interchange.md) and the [Agent API](agent-api.md).

## Rules

- Each Canvas MCP release `mcp-v<version>` publishes for plugins:
  - `analog-canvas-mcp-server-<version>.tgz`;
  - `analog-canvas-headless-<version>.mjs`;
  - `interfaces.json`;
  - the [eda-source](eda-source.md) JSON Schema and golden files,
    `eda-source-v2.schema.json`, `eda-source-v2-golden.icproj.json`,
    `eda-source-v2-golden.json` and `eda-source-v2-golden-comparator.json` for v2,
    plus the v3 schema and goldens listed in the [EDA Source contract](eda-source.md);
  - `SHA256SUMS.txt`, which lists the files above with their SHA-256.
- Release assets are immutable, so a new interface version reaches plugins
  only in a new MCP release.
- Packaging derives `interfaces.json` from the version constants in code. CI
  fails while the committed copy,
  [`apps/mcp-server/interfaces.json`](../../apps/mcp-server/interfaces.json),
  differs from them, so every interface change shows in review.
- Canvas lists plugins from a committed copy of the plugins repository's
  index, [`config/plugins-index.json`](../../config/plugins-index.json),
  stored as published, so the plugins repository's weekly check can compare
  it. Builds and deploys read only the copy.
- `pnpm plugins:index:fetch` refreshes the copy from the published index.
  The refresh lands as a pull request with no MCP release of its own: the
  page changes at the next deploy, the MCP resource at the next MCP release.
  Between the two the resource can trail the page.
- One listing reads the copy for both the plugin page and the MCP resource,
  so an MCP release and the page built from the same copy list the same
  entries. An index the listing cannot read in full (another `indexVersion`,
  an unknown `kind` or `status`, an address that is not `https:`) fails the
  refresh and the build; nothing lists part of it.
- The plugin page `/plugins` is the same page on both sites. It groups cards
  by `kind`, links to the plugins repository's CONTRIBUTING and renders every
  field as text: an author's markup stays characters, and links come only
  from the listing's `https:` addresses.
- The MCP resource `analog-canvas://catalog/plugins` serves the listing.
  Agents may recommend a plugin and quote its install; no MCP tool installs a
  plugin.
- Canvas links to the page from the README's "Start here", the Gallery header
  and the end of File › Import and File › Export. The desktop app opens the
  site's page in the system browser; a build without external links omits
  the link. The editor has no other plugin surface.

## Contract

`interfaces.json` is
`{ "schemaVersion": 1, "interfaces": { <key>: { "writes", "oldestRead" } } }`:
for each interface key, the version the release writes and the oldest version
it still reads. The committed copy holds the current values.

| Key            | Version                           | `writes`                          | `oldestRead`                                                                 |
| -------------- | --------------------------------- | --------------------------------- | ---------------------------------------------------------------------------- |
| `project-file` | Project `schemaVersion` (integer) | The schema every save writes      | The oldest schema an import upgrades                                         |
| `rnl`          | RNL language (`"major.minor"`)    | The language every export writes  | The oldest language whose drawing is read; older circuits come in without it |
| `agent-api`    | `apiVersion` (`"major.minor"`)    | The version of every response     | The oldest request version accepted; others get the version diagnostic       |
| `eda-source`   | eda-source version (integer)      | Highest selectable output version | Oldest selectable output version for this writer-only interface              |

- Version 1 keeps these keys and fields. A new interface adds a key.

The MCP resource serves the listing as JSON, `listingVersion` 1, with the
entries in index order;
[`plugin-listing.ts`](../../apps/editor/src/features/plugins/plugin-listing.ts)
defines its fields. Each entry keeps the index's fields and derives three:

- `status`: `active` when the index gives none.
- `install`: a registered plugin's command or link; a hosted plugin's latest
  release with its `SHA256SUMS.txt`, or its folder's README while it has
  only pre-releases.
- `pairsWith`: the Canvas step for each `worksWith` key. `rnl` pairs with RNL
  import and export, `project-file` with Project File import and export,
  `agent-api` with the Agent and MCP; another key names itself.

## Acceptance criteria

- Changing an interface version in code without regenerating the committed
  copy fails the check
  ([test](../../scripts/mcp-release-interfaces.test.mjs)).
- The packaged release lists `interfaces.json` in `SHA256SUMS.txt`, and its
  local mode writes the Project schema and RNL language that
  `interfaces.json` names ([`mcp-release-smoke.mjs`](../../scripts/mcp-release-smoke.mjs)).
- Publish MCP uploads `interfaces.json` and the eda-source files with the
  other assets ([test](../../scripts/mcp-release-workflow.test.mjs)).
- The MCP resource and the page data built from one copy are the same
  listing, an entry removed from the copy leaves both, and an author's markup
  reaches Agents as written
  ([test](../../scripts/generate-agent-docs.test.mjs)).
- A refresh keeps the copy when the index cannot be fetched or read
  ([test](../../scripts/plugins-index.test.mjs)), and the listing refuses an
  index it cannot read in full
  ([test](../../apps/editor/src/features/plugins/plugin-listing.test.ts)).
- File › Import opens the page, which shows every plugin in the committed
  copy; cards of a fixture index are grouped by `kind` and show markup as
  text ([e2e](../../apps/editor/e2e/plugins-page.spec.ts),
  [cards](../../apps/editor/src/features/plugins/plugin-catalog.test.tsx)).
