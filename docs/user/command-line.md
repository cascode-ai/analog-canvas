# Command line

Draw a schematic and export its PNG, SVG and netlist with no browser, from a
script or an Agent. A workspace is one directory holding one Project file,
`project.icproj.json`, which the web editor opens too.

The command line follows each MCP release and changes often. Scripts that must
keep working pin a release with `--version` (or `ANALOG_CANVAS_VERSION`).

## Setup

Needs Node.js 24 or newer. Download the one-file tool:

```sh
curl -LO https://raw.githubusercontent.com/cascode-ai/analog-canvas/main/scripts/canvas-local.mjs
```

Its first run downloads the current MCP release from GitHub into
`~/.analog-canvas` and checks it against the release's `SHA256SUMS.txt`;
`node canvas-local.mjs setup` does that alone. `node canvas-local.mjs help`
lists every command.

## Draw one circuit

You write the drawing as action files, each `{"actions": [...]}`, and apply
them in order. The [common-source example](examples/common-source/) draws an
NMOS stage: parts ([place.json](examples/common-source/place.json)), wires
([wire.json](examples/common-source/wire.json)), then the textbook labels
([labels.json](examples/common-source/labels.json)).

```sh
node canvas-local.mjs new cs --name "Common-source amplifier"
node canvas-local.mjs apply cs place.json wire.json labels.json
node canvas-local.mjs png cs
node canvas-local.mjs netlist cs
```

`apply` prints one line per file: `ok` with any warnings, or why it was
refused. A refused file changes nothing, and `apply` stops there. `png`
writes `cs/schematic.png`, `svg` writes `cs/schematic.svg`, `netlist` writes
`cs/netlist.sp`; give a path to write elsewhere. `netlist --format spectre`
writes Spectre; `--process abstract|sky130|sg13g2|ics55|gpdk045` writes that Process
without changing the Project. A blocked netlist lists each reason and writes
nothing. PDF needs the web editor.

## Draw a sub-circuit (Cell)

A Cell is a sub-circuit with its own sheet. `--cell <id or name>` makes
`apply`, `png`, `svg`, `netlist` and `call` work on it instead of the top
Cell. The [divider-cell example](examples/divider-cell/) draws a divider in a
Cell `half` and uses it in the top Cell:

```sh
node canvas-local.mjs new dv
node canvas-local.mjs apply dv 1-cell.json
node canvas-local.mjs apply dv 2-half-parts.json 3-half-wires.json --cell half
node canvas-local.mjs apply dv 4-top-cell.json 5-top-ports.json 6-top-wires.json
node canvas-local.mjs cells dv
node canvas-local.mjs png dv --all
node canvas-local.mjs netlist dv
```

`1-cell.json` creates the Cell (`create-cell`); its ports become the Cell's
pins. `4-top-cell.json` places it (`place-cell`). `cells` lists each Cell's
id and name. `png --all` writes one PNG per Cell (`schematic-half.png`
beside `schematic.png`); `netlist` writes every subcircuit the top Cell uses.

## Writing actions

- Part names, pin names and pin positions: `node canvas-local.mjs catalog cs
nmos,resistor`.
- Exact fields of an action: `node canvas-local.mjs help-action cs
place-component,connect`.
- Place parts in one file and wire them in the next; a file that mixes steps
  needing separate calls is refused with the order to send them in.
- Positions sit on a 10-unit grid; a tap on a wire (`wire-at`) on a 2-unit
  grid.
- `call <dir> <tool> <json>` (or `@file.json`) runs any tool of the
  [MCP adapter](../agent/README.md) and prints its whole JSON reply, e.g.
  `call cs inspect '{"detail":"parts","target":{"kind":"document"}}'` lists
  the parts, and `verify` compares the drawing with an expected netlist.

## Check the example offline

The supported standalone check uses Node 24 and the released MCP 0.17.164
headless module. It needs no account, installed MCP server or package
manager. Use an authenticated Canvas source archive containing this guide
and keep its exact commit ID. From the unpacked root on Linux, provision
once while connected. The example comes from the repository's divider
Testbench. See [licensing](../licensing.md) for the embedded definitions
and [schedule](../licensing-schedule.md) for the library scope. Keep
runtime permissions and notices separate from design permissions.

```sh
set -eu
HEADLESS=analog-canvas-headless-0.17.164.mjs
curl -fLsS "https://github.com/cascode-ai/analog-canvas/releases/download/mcp-v0.17.164/$HEADLESS" -o "$HEADLESS"
echo "627e3b59b7444e51cd982c98306b2a2e9d983f322ce9cb54c20cebc87f8c7aab  $HEADLESS" | sha256sum -c -
umask 077
mkdir Canvas
mkdir Canvas/lib Canvas/runtime
cp scripts/canvas-local.mjs scripts/canvas-check-wasm.mjs LICENSE.md Canvas/
cp scripts/lib/canvas-check.mjs Canvas/lib/
cp -R scripts/offline-divider Canvas/divider
cp -R apps/editor/public/third-party Canvas/
cp scripts/build-ngspice-wasm.sh scripts/ngspice-46-musl-strtod.patch Canvas/
src=apps/editor/src/features/simulation/browser-ngspice
cp "$src/vendor/ngspice.mjs" "$src/vendor/ngspice.wasm" "$src/vendor/spinit" Canvas/runtime/
node scripts/provision-offline-divider.mjs Canvas/runtime
cp "$HEADLESS" Canvas/runtime/headless.mjs
```

Move just the new Canvas directory to a disconnected machine. From inside
that directory run the following command.

```sh
node canvas-local.mjs check divider --version 0.17.164 --runtime divider/runtime.json --json
```

The saved Testbench sweeps V1 from 0 to 1 V in 0.5 V steps. Two equal
resistors give 0.5 V at MID at the last point. Expect exit 0 and a passing
`vmid` Spec between 0.45 and 0.55 V. Preserve the exact input bytes. For
your own Project, copy the runtime manifest separately, point its relative
paths at your trusted runtime and set `projectSha256` from your reviewed
Project. Do not regenerate runtime pins to silence a mismatch. Restore
missing or modified assets from the same authenticated versions. For exits
1 and 3 inspect the measured value and matching Spec name before editing a copy.

## Interface boundaries at MCP 0.17.164

Use the release's [interfaces.json](https://github.com/cascode-ai/analog-canvas/releases/download/mcp-v0.17.164/interfaces.json)
for read and write versions. Stable here means supported at the pinned
versions. Before upgrading, check the next release manifest, test a copy
and keep the previous reader and original bytes for rollback.

| Surface           | Input and output                                            | Support boundary                                                                                                         |
| ----------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Project file      | Read schemas 24–93, write 93                                | Supported migration through Canvas. Internal object fields are private. A plugin limited to 89 must decline edits to 93. |
| RNL               | Read and write 0.4                                          | Supported interchange. Check drawing and connectivity independently.                                                     |
| EDA Source        | Read 2 and 3, write 3                                       | Supported Cell interchange. Use release schemas and golden examples.                                                     |
| Agent API and MCP | Agent API 3.0 requests and replies via the released adapter | Supported documented operations with granted scopes. No direct database access.                                          |
| Component catalog | Query definitions via catalog, use IDs in actions           | Documented lookup. Embedded definitions and raw storage have separate reuse and version constraints.                     |
| Gallery           | Read public data over the hosted API                        | Online only. Private writes require authorization.                                                                       |
| Local simulation  | One saved source Testbench to check JSON format 1           | Supported for this pinned SKY130 combination. Other Profiles and arbitrary runtime substitutions are unqualified.        |
| Provisioning      | Local lists to a verified directory                         | Experimental. Archive the matching builder. Headless internals and simulator staging paths are private.                  |

## Prepare a portable directory (local trial)

Keep the tool, the operator's runtime and the private workspace in separate
source directories. Obtain the trusted `canvas-kit.mjs`, a reviewed file
list and its SHA-256 through independent trusted channels. A digest supplied
by an unknown Project author cannot establish trust.

```sh
node canvas-kit.mjs prepare "$SHA256" "New kit" approved.json tool runtime private
node canvas-kit.mjs verify "$SHA256" "New kit"
```

Use Node 24 or newer. The JSON file list has `format` 1 and a nonempty
`files` array. Each item gives a `path` such as `tool/canvas-local.mjs` and
the lowercase hex `sha256` of the exact file. The first path segment selects
the source root (`tool`, `runtime` or `private`). Use slash-separated ASCII
names starting with a letter, digit or underscore, with dots and hyphens
allowed inside a name. Use regular files and relative runtime references.
The list covers all files except itself. Include applicable notices.

Preparation reads all listed bytes into memory, checks them, creates a new
destination and writes the list as `kit-manifest.json` last. It neither
installs nor runs any supplied code. After moving the directory, verify
again with the independently recorded digest. Verification rejects missing,
changed and additional files. Keep run outputs elsewhere. Both operations
return 0 on success, 2 for a missing path and 4 for other errors. Discard
any incomplete directory after a write failure. Use a private parent directory, especially on Windows and mounted drives
where POSIX owner-only permissions may not apply. Give each directory
one consistent spelling across files.

## Prepare a SKY130 operator trial with notices

Use an independently authenticated `canvas-operator.mjs`, inventory digest
and trusted tool root. This command runs the builder pinned by the kit list.
Keep the notices and sources outside the frozen kit. Preserve supplier terms
and review source and relinking obligations separately before distribution.

```sh
node canvas-operator.mjs prepare "$SHA256" inventory.json Trial tool runtime private notices
node canvas-operator.mjs verify "$SHA256" inventory.json Trial
```

The inventory has `format` 2, `manifestSha256` for the exact
`tool/kit-manifest.json` and a `notices` map of filenames to SHA-256 values
for `Apache-2.0.txt`, `SKY130-NOTICE.txt`, `ngspice-COPYING.txt`
`ihp-sg13g2-NOTICE.txt`, `ngspice-46.tar.gz` and `ngspice-osdi.tar.gz`. The kit list must pin `tool/canvas-kit.mjs`.
Use the private parent and file rules above. Move `Trial/kit` and
`Trial/third-party` together. Verify before use and discard incomplete
destinations on failure. Verification covers those two directories only.

## Check a saved Testbench offline

Use only a trusted Project and an independently trusted runtime manifest.
The manifest selects executable code and pins the exact Project bytes. Do
not accept it from an untrusted Project author. Keep the matching
`lib/canvas-check.mjs` and `canvas-check-wasm.mjs` at those relative paths
beside the launcher. Provision the runtime separately before disconnecting.

```sh
node canvas-local.mjs check ota --version 0.17.164 --runtime runtime.json --json
```

The workspace must have one saved source Testbench for
`sky130-core-continuous-ngspice46-v1` with 1–23 Specs. The headless report stops at 24 rows, so a full report is refused as potentially incomplete. The command
runs ngspice 46 WebAssembly locally. It never installs a release, signs in,
submits a job or writes to the Project.

The JSON manifest requires these fields.

- `format` is 1. `version` is the exact MCP release. `projectSha256` pins
  `project.icproj.json` before execution.
- `headless`, `profile`, `loader`, `wasm` and `spinit` each contain a local
  `path` and lowercase hex `sha256`. Use the matching headless release
  bundle, SKY130 Profile JSON and its browser ngspice loader, binary and
  startup file. Verify release checksums before trusting the manifest.
- `models` names the flat continuous SKY130 directory. The browser pins
  cover the WASM binary and sorted tree of `.spice` files. The Profile's
  model declaration identifies a separate dependency. Paths resolve from
  the manifest directory.
- Optional `conditions` (up to 512 characters) is echoed as `declaredConditions`. These are operator declarations, not inferred measurements.
- Optional `timeoutMs` bounds the simulator run from 1 to 120000 ms
  (default 30000). Preparation and startup are separate.

Read one JSON object on stdout. Format 1 reports `exit`, `reason` and
available input and runtime identities. A completed run includes prepared
file hashes and `measurements` with values, units and Spec judgments.

| Exit | Meaning                                                                                      |
| ---- | -------------------------------------------------------------------------------------------- |
| 0    | All stated Specs passed                                                                      |
| 1    | Measurement outside Spec                                                                     |
| 2    | Missing local dependency                                                                     |
| 3    | Missing measurement after a completed run                                                    |
| 4    | Invalid input, integrity failure, no Specs or execution error (including numerical overflow) |

The Gallery and Cloud Projects need the website. Open the
workspace's `project.icproj.json` in the web editor (**File → Import →
Project File…**) to continue there. [Local workspaces](../agent/local-workspace.md)
describe the underlying mode.

## Device lookup

Read the [device matrix](../specs/process-packages.md#device-capabilities) by exact master without a Project or pairing. The shared MCP and HTTP CLI resource uses the installed adapter's process releases.

```sh
echo 'analog-canvas://catalog/devices?master=ntap1' | analog-canvas-mcp --http resource
```

Adapters through 0.17.164 lack this resource. Check the installed resource list for `analog-canvas://catalog/devices` before using it. A site update leaves installed copies unchanged. Compare package and engine digests before applying a result to another release.
