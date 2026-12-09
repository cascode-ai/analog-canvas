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
4. `pnpm agent-docs:check` (also in `ci:static`) fails on stale output without
   writing. Commit source, registry and generated output together.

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

`config/agent-mcp-distribution.json` owns the immutable release identity.
`pnpm mcp:release:bump -- --version <version>` updates it and the workspace
package and clears the old digest and signature, so distribution validation
stays red until a signed digest is recorded. Only **Publish MCP** signs
([MCP distribution](../specs/mcp-distribution.md)): dispatch it on the
candidate branch with `package_only=true` (its `publish` job builds the
archive, `SHA256SUMS.txt` and `mcp-bootstrap-release.json`; its `sign` job
signs, stamps, checks and uploads them with `mcp-release-signature.json` as
`mcp-candidate-<sha>`, without publishing), download it
(`gh run download <run> --dir <dir>`) and run
`pnpm mcp:release:bump -- --from-ci-artifact <dir>/mcp-candidate-<sha>` on any
platform once the tarball matches its sums. A local Linux
`pnpm mcp:release:bump -- --stamp` gives only an unsigned candidate.

The Owner holds the signing key; an Agent never generates, reads or stores
it. To create or rotate it, on the Owner's machine:

1. `openssl genpkey -algorithm ed25519 -out mcp-release-signing.pem`, then
   `openssl pkey -in mcp-release-signing.pem -pubout`.
2. In the repository settings, create the environment `mcp-release-signing`
   (no required reviewer: Publish MCP is dispatch-only, and branches stay
   unrestricted because candidates run from release branches), and store the
   whole private PEM as its secret `MCP_RELEASE_SIGNING_KEY`. Keep or destroy
   the file offline.
3. Add the public PEM to `config/mcp-release-keys.json` as
   `{keyId, publicKey}`; the distribution check prints the `keyId` it
   expects. A rotation adds the new key in a release signed by the old one.

Normal publication verifies the committed digest and signature and never
restamps. Publish
the GitHub Release before deploying it. Production verifies the declared
archive's SHA-256 and includes those bytes in the deployment. Its live manifest
points to the archive on the same origin. After deploying, verify the manifest
and download the archive it names to check the digest; pipe the manifest
into `node <bundle> --verify-release` to check its signature with the
bundle's keys. When installing or
upgrading, fetch a fresh manifest; a later deploy may retire a site archive.
