# Schematic Model

Status: `accepted`

Primary owner: `packages/model`

A Project contains Documents, each owning revisioned electrical, geometric and
presentation facts. The model is strict schema 58 with no compatibility shape;
the [file format](project-file-format.md) owns versions and migration. All
mutation goes through atomic [Edit Engine](edit-engine.md) transactions;
cross-Document edits use one Project transaction guarded by
`structureRevision`.

## Coordinate domains

- Instance placements, Junctions and Route bends are integer multiples of
  `presentation.grid`; annotation anchors and drafting geometry use 1-unit
  integers. These are validation rules
  ([schema](../../packages/model/src/schema/document.ts)), not snap
  preferences; invalid coordinates are rejected with their path, never
  rounded.
- Renderer bounds, text layout, resolved anchors, curves, diagnostics,
  pointer positions and symbol artwork may be floats; they are read-only or
  transient and converted before persistence. Route-anchor `t` and normal
  offset are not page Points.

## Electrical authority

- `Instance` selects one canonical symbol and optional variant.
  `Instance.reference` is its sole authored Reference, independent of `id` and
  binding, kept across process/model selection; the
  [netlist exporter](netlist-export.md#persisted-data-model) derives dialect
  names without rewriting it (`M1` may emit `XM1`). Its prefix must match the
  invocation kind and it is unique case-folded within the Cell. Cell Pins
  project `CellTerminal.name` instead.
- Parameters live in `Instance.netlist`. Their contract comes from the
  selected model, Cell interface, or Device Descriptor. A MOS wrapper with
  model source checks overrides against its declared parameters. For an
  imported model without a card or a reviewed MOS wrapper without model
  source, ERC checks the known fields and lists the remaining names in one
  information finding per Cell (`ERC_UNVERIFIED_DEVICE_PARAMETERS`).
  Preserve explicit `ad/as/pd/ps` values for native MOS cards and SG13G2
  MOS wrappers. Properties exposes them as optional fields and the simulator
  supplies defaults for omitted values. Canvas excludes them from automatic
  schematic labels.
  Import terminal order and symbol mapping live only in
  `Instance.importProvenance`; `Instance.properties` does not persist.
- A Base Net indexes physical membership; a terminal `{instanceId, pinName, memberId?}`
  belongs to at most one. [Portable connection facts](project-file-format.md#one-connection-source)
  are authoritative at the file boundary.
- `ConnectivityEvidence` records owner-addressed name claims, explicit SPICE
  globals, non-electrical source-name hints and SPICE source identity, one
  scalar Base Net each; explicit signal claims expand in declared member order.
  No generic persisted equivalence edge.
  [Connectivity](connectivity-and-routing.md#net-naming-and-lifecycle) owns
  name equivalence, scope and conflicts.
- A scalar `Route` owns one Net's geometry; a bus carries ordered scalar
  member mappings, as defined by [connectivity](connectivity-and-routing.md#ordered-signals-and-buses).
  Each electrical edge agrees with both ends; legs retain stable IDs and modes.
  `Junction` owns branch geometry. `NoConnect` targets one terminal and
  excludes Net membership.
- `Document.netlist.terminals` lists authored Cell Pins: stable ID, name,
  direction, Net ID and a singleton `interfaceInstanceIds` naming its one
  canvas Instance (pin `P`). Each formal terminal has exactly one interface
  owner; there is no free-Port collection. Equal folded names resolve to one
  Logical Net, however each declaration is drawn (a VDD Power or Named Ground
  marker, a plain Port), while declarations, directions and Base Nets stay separate. A
  direction is a drawing hint (the block symbol's pin side), never checked; a
  Port whose declarations differ reads passive.
  A Pin with an unplaced Port owner remains in the interface even when no device uses it.
- `port` is the hollow Cell Pin, `port-filled` the solid Bias Voltage Port
  (same storage). VDD Power (`vdd-port`) and Named Ground (`named-ground`:
  Ground's bars naming a supply Net other than node `0`, default `VSS`, its
  name centred below them) join an existing global Net of the same folded name
  in the Cell by default (owning a global `power-marker` `name-claim`), or own
  a local Cell-Pin declaration when no such global Net exists; explicit
  placement `scope` (`local` or `global`) overrides the default and refuses
  conflicting existing scope instead of creating a local twin, and Properties
  can switch scope later. A Power Rail in Cell Pin mode owns its formal terminal
  through its `power-label` annotation. Global mode owns a global name claim.
  Internal Net mode keeps the marker or rail's local name claim within the Cell.
- `projectCellInterface` groups declarations by case-insensitive Port Name
  (first declaration's order and spelling); never persisted, never merges
  objects, creates no connectivity (hierarchy trace omits a multi-member Port
  unless electrical facts already join its members).
- Ground, Global VDD or Named Ground, Net Label, Power Rail and authored global
  declarations author the same `name-claim`, which owns scope and optional
  supply role. Without an existing global Net of that name, new VDD, Named
  Ground and Power Rail default local; Ground is global node `0` (`ground`
  role); Named Ground defaults to the `vdd` (named supply) role (or adopts the
  `ground` role when joining a non-`0` ground-domain global Net), never node
  `0`. `AVDD` and `DVDD` differ even with the same `vdd` role.
- GUI naming writes the owner's `name-claim` on an existing Base Net; never
  `merge_nets` or `Net.name`. Only physical contact merges Base Nets.
  Contacting equal-folded local and global Nets gives the group global scope
  while both claims stay. No normalization from legacy metadata or by text.
- Conflicting claims block export and the introducing transaction; so does a
  formal Cell Pin plus a Global declaration on one Logical Net, except Ground
  `0`.
- `electricalTopologyHash` covers Instances, Nets, membership, Routes,
  Junctions, NoConnects and formal terminals, not placement, annotations or
  drafting.
- Internal subcircuit bindings reference one child Document (Cell name
  derived); external bindings reference one project-level definition;
  unresolved imported bindings keep a target name.

## MOS bulk

`nmos`/`pmos` have D/G/S/B; `textbook-3terminal` is presentation only. B
resolves from explicit membership (unless it is
[residue](connectivity-and-routing.md#mos-bulk)), then a configured
cell-default Net, then
the one drawn supply of its domain in the Cell (`ground` or a formal `VSS`
Cell Pin for NMOS; a formal `VDD` Cell Pin or a positive `vdd`-role supply —
`vdd-port` or power rail not named as a negative supply — for PMOS, excluding
`named-ground` and negative-named supplies) as read-only
`supply-default`, never written. Placing or pasting a Named Ground, or a
`vdd-port` or power rail named as a negative supply (`VSS`, `VEE`, `VNEG`,
with optional `A`/`D`/`P` prefix), sets an absent NMOS cell default, as Ground
does. None or
several markers leave B unresolved; export then places it as
[netlist export](netlist-export.md#implicit-supplies-and-mos-bodies) states.
Persisted `supply-default` bindings stay readable. Cross-Document copy turns
an effective `cell-default` into `instance-override`. Imported MOS without a
fourth node stay unresolved; when all imported MOS of one polarity in a Cell
share a B Net, that Net becomes the Cell default (mixed sets none). A visible
`bulk-dashed` route is an explicit override that atomically removes the
implicit default binding.

## Instance lifecycle

Tray (`placement: null`), placed, or deleted. Returning to the Tray keeps all
electrical, netlist and annotation facts (annotations hidden and unhittable);
visible Route endpoints detach to a Junction at the grid landing. Deletion is
a separate atomic composition clearing membership, NoConnect, owned
annotations and unlocked layout references.

## Instance groups

- An Instance group belongs to one Cell. It references two or more distinct
  Instances in authored order. Each Instance belongs to at most one group.
- Expand and place uses existing members. Collapse shows the first member
  when placed and retains all authored member placements and connectivity.
  Removing a member removes its reference and dissolves a group with fewer
  than two members.
- Each member keeps its own reference, parameters and terminal connectivity.
  The SPICE and Spectre writers emit each member through the normal Instance path.
- A native array starts with a selected circuit Instance and adds the other
  ordered members as independent Instances. An authored Reference such as
  `RLOAD<6:0>` and the Properties range fields create the same ordered group
  (`RLOAD6` through `RLOAD0`). Ascending and descending ranges accept 2–256
  members. The collapsed leader shows its continuous range. Expanding shows
  each scalar reference. Device and bound label Properties accept the same declaration
  on Apply or Enter. Display aliases and loaded reference strings remain literal.
  A common scalar terminal can share one existing Net or pair with an ordered
  signal of equal width. Reverse changes the pairing order. Creation, layout
  and connection each use one undoable transaction.
  Drawing from a collapsed common scalar pin pairs the ordered terminals with
  a same-width bus. A scalar destination requires an explicit shared connection.
  Creating or collapsing the array preserves existing wiring.
- Array connection previews the resulting pairings and any wire paths removed
  from reassigned terminals. Undo restores the previous pairing and paths.

## Presentation authority

- Every visible editable label is a `SchematicAnnotation`: bounded RichText
  `content` and one `VisualAnchor` (free, object- or route-relative) with a
  fallback position used only when the target dangles. The resolved position
  is the one baseline for rendering, hit geometry, export bounds and
  diagnostics.
- `instance-reference` resolves only `Instance.reference`; it, `net-name` and
  `cell-terminal-name` may carry a same-text `formatOverride`;
  `instance-value` resolves authored parameters through the selected model's
  contract. Show Value keeps scalar values and MOS W/L typography; geometry
  R/C uses `W=… L=…` and the model's non-unit multiplier; a value-role
  parameter with a `valueName` prints it first (`V_BO = 10`). Individual parameter
  labels bind declared names. Missing definitions/values paint no stale text;
  placeholders never supply a value. Opening a Project creates no labels.
  Display toggles preserve anchors, styles and existing visibility semantics.
  Editing an `instance-label`'s
  text makes it literal (drops `binding` and `formatOverride`) until explicit
  reset. Literal and custom attached text has no identity or export
  authority. Renderers never derive text from IDs, bindings, provenance or
  copied properties. Drafting objects never create connectivity.
- Optional `textColor` is presentation only; absent, instance labels/values
  inherit the Instance foreground and other kinds the Document profile.
- RichText is either styled runs or one formula run (bounded LaTeX plus
  inline/display); generated SVG, paths, bounds and caches never persist.
- An Instance's optional `bodyFill` is background or a hex color. An absent
  value paints a transparent body except for a retained legacy box color.
- `drawingOrder` holds each Instance, Annotation and Drafting Object reference
  once, back to front, with one electrical and one circuit-mark slot. When
  omitted the Document uses its [default drawing order](visual-language.md#formal-scene).
  Rectangle/circle drafting may override border and fill. An `arc` drafting
  object is the circular arc from `start` through `through` to `end`, three
  grid points not on one line; it has a stroke and no fill. Drafting `layer`
  and `zIndex` supply the default order only.
- `presentation.cellSymbol` (optional): legacy minimum size, optional explicit
  `bodyBounds`, and unique `terminalId`-keyed side/offset placements (existing
  terminals, one per slot). Explicit edges use the 10-unit grid, span at least
  20 units per axis and contain every pin at least 10 units from a corner;
  offsets are relative to the fixed Symbol origin. Explicit bodies do not fit
  themselves to text. Absent bounds retain the previous derived geometry.
  The resolver derives block and anchors. While no parent has placed
  the Cell, new supply Pins (VDD Power on top, Named Ground below, or named
  like VDD/VCC/VSS/GND) get a top/bottom placement and unplaced Pins sit on the side their Port is drawn
  (top-to-bottom order; middle stays automatic), sized so names clear; the
  first placement persists these, and a placed Cell's block never changes by
  this rule. Optional `artwork` replaces the derived block with author-drawn
  Symbol JSON mapped from every Cell Pin, as
  [Symbol DSL](symbol-dsl.md#source-backed-custom-artwork) states.

## Project-owned external model sources

- An external definition binds one `modelSources` owner (SPICE files, entry,
  pinned dependencies, applied revision, optional draft; shareable by several
  entries) and a native subcircuit entry, or declares a placeholder; no
  binding keeps the legacy/reviewed-library contract.
- The native declaration owns target, terminal order and defaults; the saved
  interface is a checked projection; terminal IDs survive reorder and explicit
  rename; a bus terminal ([ordered signals](connectivity-and-routing.md#ordered-signals-and-buses))
  stays, member IDs included, while the source lists its members together in
  member order; a matching library name grants no reviewed semantics; reviewed
  interfaces stay fixed.
- `apply_model_source` (GUI and Agent, one Project transaction) checks
  declarations, include closure and migration without simulating; connected
  removal needs explicit remap/disconnect (wires become Junction stubs);
  source, interfaces and callers commit atomically.
  `save_model_source_draft` stores unapplied bytes under a revision guard;
  `upsert_model_source` may only add an owner. Project Code ignores authored
  concurrency tokens and advances the applied revision when files, entry or
  dependencies change; an unchanged draft needs explicit rebase. Stale or
  inconsistent edits refuse.
- Custom artwork follows [Symbol DSL](symbol-dsl.md#source-backed-custom-artwork);
  a property supply cannot also have a route or No Connect.
- Simulation source folders are [simulation](simulation.md)'s; output labels
  never name or join Nets.
