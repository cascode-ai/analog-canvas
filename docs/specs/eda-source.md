# Internal Cell projection

Status: `proposed`

Primary owner: `packages/project-protocol` (`src/eda-source-v3.ts`)

Plugins take a [Project file](project-file-format.md). The editor and Agent
export the complete Project. Neither offers individual Cell projections.
Inside a local plugin, parse the Project with the matching headless engine
and call `projectCellForPlugin(project, documentId)`. Use the resolved v3
Cell in memory. A blocked result gives diagnostics and no usable Cell.

## v3

- `sourceDocumentId` links Cells. Cell calls carry the destination document ID.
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
