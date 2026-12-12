# Agent documentation maintenance

Maintainer-only. Check the [consumer matrix](README.md) before adding a
document or changing its audience.

Optional host Skills live under `skills/` and are listed in the registry's
`skills`: their files, the documents and sections they read (generation fails
when one is missing) and the first release whose installer serves each host.
`scripts/package-mcp.mjs` packages the listed files. A Skill links to MCP
resources for workflow guidance; the runtime registry owns those resources.

## Edit and distribute

1. Edit a source or entry template here. Register its consumers, task, load,
   required dependencies and URI/Kit destination in `distribution.json`.
   Required dependencies must reach every consumer of the requiring document;
   ordinary links may be cyclic.
2. Run `pnpm agent-docs:generate`. It reads sources directly, including the
   code-generated symbol catalog and request schema; no adapter build is needed.
3. Inspect `distribution.generated.json` for hashes and destinations. Run
   `pnpm test:local scripts/generate-agent-docs.test.mjs` and affected Kit,
   resources, CLI and connection-panel tests.
4. Commit the sources, registry and outputs together. A registered input or
   distribution manifest alone selects static generation, consumer tests and
   packaged smoke. HTTP help also selects the queue's OpenAPI check. Packaging
   checks each resolved bundle input against CI selection. After changing
   Headless imports, refresh the editor paths with
   `node scripts/package-mcp.mjs --write-editor-inputs` after building, then
   run packaging again to verify coverage.

Markdown links become resource URIs or relative Kit paths; every local link in
a runtime document must resolve inside its own distribution, or generation
fails. Repository-only helper internals stay in repository-only documents.
Runtime schemas and symbol facts stay code-owned. Tool descriptions live in
`mcp/tool-help.json` and HTTP operation descriptions in `http-kit/api-help.json`
(generated into OpenAPI; run `pnpm agent-api:artifacts`); argument schema
descriptions stay with the schema; new tools must use registered help. A tool
description is at most 900 characters (`apps/mcp-server/src/tools.test.ts`);
policy text and long workflows go in a reference it links.

The browser connection template accepts only origin, serialized claim,
manifest URL and Kit URL placeholders; the update template only origin and
manifest URL. Both are replaced in one callback pass, never evaluated. Never
add tokens, private Project data, machine paths or example live claims.

Remove old files rather than keep compatibility copies, but keep existing
public resource URIs and Kit entry paths valid (alias registry entries may
share a source). A released package is immutable: local generation publishes
nothing and updates no installed host; delivery and release need separate
authorization.

## MCP package release

Record the delivery decision in the PR. A bundled client, launcher, Skill,
resource or Headless change reaches installations through a release. The
Kit, OpenAPI, handoff and relay ship with the site. A shared change can need
both. Repository guidance alone needs neither.

1. On a branch, run `pnpm mcp:release:bump -- --version <higher-version>`.
   Review the minimum and npm policy. Commit the version inputs with the
   digest empty. Dispatch **Publish MCP** with `package_only=true` and release
   notes covering tools, guidance, minimum, migration and recovery. A local
   `--stamp` is for inspection only.
2. Download the successful run with `gh run download <run> --dir <dir>`.
   Review `mcp-candidate.json`, including the source, tool versions, interfaces,
   digests and guidance changes. Compare the shipped client and Skill with
   the candidate and the live Kit and OpenAPI with the proposed site.
   Categories and excerpts aid review. Use the paths and digests to inspect
   full changes. Reject unexplained defaults, permission or recovery changes.
3. Run `pnpm mcp:release:bump -- --from-ci-artifact <artifact-directory>`.
   Submit the stamps with the candidate inputs through the main queue.
   Only the archive and evidence hashes and a separately verified signature
   may differ from the candidate tree. Rebuild on any other input change.
4. After acceptance dispatch **Publish MCP** from protected main with
   `package_only=false`, `candidate_run` and the accepted main SHA. Require an
   active tag ruleset forbidding updates and deletions of `mcp-v*`. Keep
   creation restricted to authorized maintainers. A preview uses its own
   `mcp-preview-v` tag, never Latest or npm. Stable npm needs
   `npmPublished`, `publish_npm` and publish credentials.
5. Resume an interrupted publication with the same run and accepted SHA.
   A conflicting target, channel, asset or published inventory stops promotion.
   Never replace assets or move tags. Use a higher patch for corrections.
6. Follow [site delivery](../deployment.md#deploy-verify-recover). If the
   automatic deploy reached the asset gate before publication, rerun it
   against the accepted SHA after promotion. Check each origin's manifest,
   minimum, same-origin archive and interfaces. Record the site run and
   result separately from [client adoption](../specs/mcp-distribution.md#release-compatibility).
