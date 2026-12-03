# eda-source

Status: `proposed`

Primary owner: `packages/project-protocol` (`src/eda-source.ts`)

One Canvas Cell's devices, connectivity and drawing, resolved so another EDA
tool can rebuild the Cell without Canvas code. Plugins read it
([#2686](https://github.com/cascode-ai/analog-canvas/issues/2686)); how a
release publishes it is in [plugins](plugins.md), and extraction is in
[netlist export](netlist-export.md).

## v2 rules

- File › Export › EDA Source… writes the open Cell. MCP `export_file`
  `{"artifact":"eda-source","documentId"}` writes the named Cell, from a page
  and in local mode. The same Project gives the same bytes on every path.
- A file holds one Cell, extracted as its own subcircuit with ground as a pin,
  as the design netlist export extracts it. Names, positions and parameters
  are Canvas's own; target libraries, sizes, spacing and name rewriting belong
  to the reader.
- Both versions omit MOS placement defaults from `sourceParameters`; the
  reader uses the target model's defaults for those fields.
- It carries MOS (polarity from the drawn Symbol), resistors, capacitors,
  inductors and DC voltage and current sources, a reviewed PDK device or a
  call of a declared-only model drawn as one of these, and the Cell's ports,
  supply markers, wires, junctions, contacts and port labels. A bulk the
  drawing leaves without a wire is written as a short to the device's source,
  or as a label of the port it sits on.
- Other scalar calls of external subcircuits and Cells are `subcircuit`
  instances with a name, ordered terminals, each terminal's net and drawn
  contact point, and call parameters. The reader brings the body. The called
  Cell's file lists the same ports in the same order. The call names the
  Cell's id and netlist name. A ground or supply the netlist adds to the called Cell is a
  port the call does not draw, so the file is refused until the Cell has a
  Cell Pin for it.
- Unsuffixed MOS lengths are SI metres (`sourceLengthUnit` `m`), or plain
  micrometres (`um`) for a reviewed PDK binding that takes them.
- Unsupported constructs prevent the export. The editor status and the
  `export_file` refusal `EDA_SOURCE_UNSUPPORTED` name the same objects. A bus
  Cell Pin or call terminal gets a bus diagnostic even without a bus wire.
- Net and power label artwork outside the Cell interface is listed in
  `sourceGeometry.omittedDrawing`. Wire paths and terminals carry the resolved
  Net name, including across separate groups of drawn wires. The list also
  records omitted route markers, drafting objects and no-connect marks.
  Instance references and parameters already carry the values on instance labels.
- `schema` names the version, `analog-canvas-eda-source-v2`. Readers ignore
  fields they do not know. A version only gains fields; removing a field,
  adding a value to one or changing its meaning raises the version and
  `interfaces.json`'s `eda-source`.

## v3

- File › Export › EDA Source v3… and MCP `export_file` with
  `{"artifact":"eda-source-v3","documentId"}` write the same versioned Cell
  file. The existing `eda-source` entry selects v2.
- `sourceDocumentId` links files. Cell calls carry the destination document ID.
  External calls carry the definition ID for an explicit master mapping.
  Nodes keep the declared target terminal and member IDs in extraction
  order. The called Cell keeps the authored grouped port order.
- Every port has ordered members, each with its own resolved logical Net ID.
  Routes and junctions carry member IDs and ordered lane mappings. One
  Net ID identifies a bit across taps, contacts, unrouted groups and
  separated wire islands. Alternate names carry their scope.
- A drawing endpoint of kind `port` references an occurrence in
  `portOccurrences` or `internalNetMarkers`. An annotation-owned Power Rail
  Cell Pin keeps its port occurrence and stub. An endpoint of kind
  `terminal` selects a drawn contact by its source pin and optional member.
  Multiple formal nodes can share that contact when they have the same Net ID.
- A node records its effective Net ID. The reader uses it for an undrawn MOS
  bulk binding when there is no drawn route to the body contact. An added
  supply at a Cell call still requires an authored destination Cell Pin,
  including for a collapsed follower.
- A MOS `sourceParameters` entry for `w`, `l`, `nf` or `m` carries an
  explicit override, including a literal `"1"`. Parameter names are
  case-insensitive. An unset field has no key. The reader uses its
  target-model default and can refuse a target without one. A fixed-geometry
  MOS takes its dimensions from its model. An explicit override for a
  fixed dimension refuses export.
- `instanceGroups` carries the leader and ordered electrical occurrences.
  A collapsed follower may have null placement and node contact points.
  Its master, parameters and terminal bindings remain present. A missing
  standalone or leader placement prevents export.
- The [golden Project](../../fixtures/eda-source/eda-source-v3-golden.icproj.json)
  calls a child whose bit order is reversed relative to the parent. The
  [parent](../../fixtures/eda-source/eda-source-v3-golden-parent.json) and
  [child](../../fixtures/eda-source/eda-source-v3-golden-child.json) pin the
  explicit member mapping and [schema](../../fixtures/eda-source/eda-source-v3.schema.json).
- A reader accepts additional fields within either version. The `schema`
  discriminator selects the rules for that version.

## v2 contract

The JSON Schema,
[`eda-source-v2.schema.json`](../../fixtures/eda-source/eda-source-v2.schema.json),
is generated from
[`eda-source-format.ts`](../../packages/project-protocol/src/eda-source-format.ts),
which says what each field means. Coordinates are Canvas source coordinates,
x right and y down.

The golden Project,
[`eda-source-v2-golden.icproj.json`](../../fixtures/eda-source/eda-source-v2-golden.icproj.json),
exports its Cell `document-ota-5t` as
[`eda-source-v2-golden.json`](../../fixtures/eda-source/eda-source-v2-golden.json),
and `document-comparator`, which calls that Cell and two SKY130 standard
cells, as
[`eda-source-v2-golden-comparator.json`](../../fixtures/eda-source/eda-source-v2-golden-comparator.json).
`pnpm eda-source:golden` rewrites the schema and the golden exports from the
code.

| Code                               | The Cell holds                                               |
| ---------------------------------- | ------------------------------------------------------------ |
| `EDA_SOURCE_NETLIST_ERROR`         | a netlist error, named with its own code                     |
| `EDA_SOURCE_UNSUPPORTED_DEVICE`    | another device class, a library part or unknown polarity     |
| `EDA_SOURCE_UNSUPPORTED_TERMINALS` | a device whose pins are not its class's terminals            |
| `EDA_SOURCE_UNSUPPORTED_WAVEFORM`  | a source with a waveform other than DC                       |
| `EDA_SOURCE_UNSUPPORTED_COUPLING`  | an inductor coupling                                         |
| `EDA_SOURCE_UNSUPPORTED_BUS`       | an instance group or bus wire, junction, Cell Pin or call    |
| `EDA_SOURCE_UNDRAWN_BULK`          | an unwired bulk on a net that is not its source or a port    |
| `EDA_SOURCE_UNDRAWN_SUPPLY`        | a call of a Cell whose added ground or supply it cannot draw |
| `EDA_SOURCE_UNPLACED`              | a device with no placement                                   |
| `EDA_SOURCE_UNRESOLVED_GEOMETRY`   | a point, marker or wire it cannot resolve to one net         |

## Acceptance criteria

- The golden Project exports each golden file from the editor
  ([command](../../apps/editor/src/features/editor-shell/editor-file-commands.test.ts)),
  from a page ([test](../../apps/editor/src/agent/mcp-files-live.test.ts))
  and in local mode ([test](../../apps/mcp-server/src/local-mode.test.ts));
  the browser downloads the OTA's
  ([e2e](../../apps/editor/e2e/project-file.spec.ts)).
- Standard-cell calls and a Cell call are written with their subcircuit's
  name and terminal order, and a called Cell's own file lists the call's
  terminals as its ports
  ([test](../../packages/project-protocol/src/eda-source.test.ts)).
- Each code above names its object and leaves no file, while drawing with
  no electrical meaning is listed in `omittedDrawing` and the file is still
  written ([test](../../packages/project-protocol/src/eda-source.test.ts)).
- A schema or golden export that differs from the code fails the check
  ([test](../../scripts/eda-source-golden.test.mjs)), and the packaged
  release's local mode exports the published golden files
  ([`mcp-release-smoke.mjs`](../../scripts/mcp-release-smoke.mjs)).
- V3 preserves reversed port order, a scalar tap and a second branch of
  the same bit, and members of ascending and descending instance groups
  ([test](../../packages/project-protocol/src/eda-source-v3.test.ts)).
