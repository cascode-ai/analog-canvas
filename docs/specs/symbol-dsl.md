# Symbol DSL

Status: `accepted`

Primary owner: `packages/symbols`

Electrical pins, reviewed vector geometry and visual variants, independent of
runtime. The [component definitions](../../packages/components/README.md) own
artwork, electrical facts and catalog eligibility; `@icm/symbols` and
`@icm/devices` are generated projections; [Razavi](razavi-visual-contract.md)
owns visual authority.

## Rules

- Resolution is exact by canonical ID; no aliases or compatibility libraries.
  `SymbolResolver.resolve(symbolId, variantId?)` returns the definition with
  the requested or default variant, or `undefined`; it never substitutes.
  Catalog tests prove every advertised asset resolves and retired IDs fail.
- A variant may hide named pins or parts and add reviewed primitives; it never
  adds, deletes, reconnects or renames electrical pins. Hidden pins keep
  membership but leave snap, flightline and formal-pin presentation.
- A pin a variant hides without offering it elsewhere on its art takes its Net
  in Properties; no wire or No Connect ends on it. A variant that would hide a
  wired or marked pin is refused, as is one that would draw a supply whose Net
  Properties set (set it to Auto first).
- An optional supply pin has role `positive-supply` or `negative-supply` and
  is hidden by its symbol's default variant. Every built-in block whose
  subcircuit takes `VDD` and `VSS` has them (op-amps, fully differential
  op-amps, comparators, transconductors, voltage amplifiers, inverter,
  buffer, 2–4-input gates, D flip-flops, Delay Cell, adder, multiplier, ADC,
  DAC): `signal-pins`, the default, hides them and their leads; `supply-pins`
  draws them, `VDD` north above and `VSS` south below the body, on whole grid
  points, each on a lead from the body's edge, after the symbol's own pins and
  primitives. A block whose body grows with its text draws them on its grown
  body. A form switch (lettering, input swap, input count) keeps the variant.
  Drawn and unwired, it is Auto, as hidden. A subcircuit supply port is drawn
  by the Symbol pin named after its supply where no port maps that pin.
- A fully differential op-amp also has an optional `VOCM` pin (role
  `common-mode-input`), hidden by `signal-pins` and `supply-pins`; `vocm-pin`
  and `supply-vocm-pins` draw it, south at (0, 30) on a compact body and east
  at its apex (30, 0) on a Wide one. Its subcircuit port is `optional`: in the
  call only while the pin has a Net (wired or set in Properties).
- `port`, `port-filled`, `vdd-port` have one pin `P`; naming and interface
  follow the [schematic model](schematic-model.md). `nmos`/`pmos` keep D/G/S/B;
  default variant `textbook-3terminal` may hide bulk and never implies `B=S`;
  no `nmos3`/`pmos3`.
- Primitives include line, polyline, polygon, circle, rectangle and path. Pins carry unique name,
  role, anchor, direction, visibility. Anchors lie on the 2-unit electrical
  lattice (ordinary symbols on the 10-unit grid); artwork may be decimal.
  Razavi assets use semantic stroke roles, no raw widths.
- A shown pin name is horizontal by default. `presentation.nameOrientation:
"along-pin"` draws it parallel to the placed pin's lead, reading bottom to
  top on a vertical lead, with its edge-side end `leadLength + 4` inside the
  pin. Drawing only; the pin's electrical identity is unchanged.
- A polygon, circle, rectangle or closed path can declare `fillableBody: true`.
  A rectangle supplies `bounds` with `x`, `y`, `width` and `height`. A path
  supplies SVG `data`. Every subpath starts with a move and closes explicitly
  with `Z` or `z`. Each contour must enclose an area and resolve to finite
  geometry. The editor reports malformed and open paths at their definition.
- Body regions draw together. A compound path uses the even-odd SVG rule so
  nested contours can form holes. Each separate primitive paints independently.
  Output preserves the original path. Canvas occlusion tests ray crossings on
  the resolved lines, Bézier curves and elliptical arcs. A closed path accepts
  up to 65,536 commands within 1 MiB of source.
- Fill follows the regions visible in the active variant. A variant hiding
  every declared region retains the Instance's fill choice. An adaptive Symbol's
  `body` part uses its resolved frame and honors the variant's visibility.
  Other marked regions retain their authored geometry.
- An off-lattice auxiliary/variant contact needs `routing.preferredLanding`,
  outward and grid-aligned (behind or transverse is rejected); runtime
  resolves contact and landing as one `EndpointConnection`; no Route escape is
  persisted.
- Geometry holds no placement, Net, model or label authority. The
  `electrical` section owns class, prefix, pin order, target policy,
  parameters, dialects and capabilities; pin parity is enforced across
  projections. PDK mappings name an exact symbol, terminal count and ordered
  pins; none is inferred from model spelling.
- Instances keep exact Symbol and variant IDs; Projects capture definitions,
  which override the shipped catalog (a catalog update never repairs
  captured artwork; only the snapshot repairs in
  [persistence](persistence-and-recovery.md#protocol-level-rules) do).
- Signed amplifier strokes sit beside their named pins, derived from semantic
  pins and verified separately.

## Source-backed custom artwork

- A component may use `circuitBinding` instead of `electrical`, `subcircuit`
  or `generatedFrom`: `definitionId` selects the external owner; `terminals`
  maps each stable native `terminalId` to one graphical `pinName` or to the
  `VDD`/`VSS` property supply. Every terminal, and every pin but an optional
  supply pin, is accounted for exactly once; an optional supply pin left
  unmapped draws nothing, and a mapped one is its terminal's ordinary pin. An
  exact same-name interface may initialize the mapping at Apply; renamed or
  incomplete ones need explicit mapping. A bus terminal maps to one pin,
  never a supply; callers resolve that pin with the terminal's members, and a
  pin that lists `signalMembers` lists that terminal's member IDs in order (a
  scalar terminal's pin lists none).
- Native source owns target, port order and defaults; graphical names,
  labels and pin order never override them or name parent Nets. Resolution
  projects mapped pins onto formal names for endpoints, routes, No Connects
  and X calls; variants and auxiliary contacts follow without new terminals.
- An external definition's optional `symbolId` picks artwork for new
  placements; existing occurrences keep their captured IDs. Apply may select
  callers and capture a new ID atomically, never overwrite a captured ID with
  changed artwork. Geometry and mode changes use route-follow or refuse.
- Reorder and explicit rename keep terminal IDs; rename changes logical and
  routed endpoint names, not the captured graphical name. Removal uses the
  terminal lifecycle planner (wires stay at detached Junctions, its No
  Connects go); custom captures fork only affected contacts and migrate
  occurrences in the same transaction. Adding a port to custom artwork
  refuses until mapping is repaired or callers choose automatic artwork.
  Compatible parameter overrides survive. Source, interface, artwork and
  wiring validate together before a new revision reaches copy, export or
  simulation.
- A native Cell takes the same artwork and map on its own
  `presentation.cellSymbol.artwork` (`symbol`, `terminals` keyed by its Cell
  Pins' stable IDs, the projected ports'), never as a `circuitBinding`
  capture: the Cell owns its block, and the artwork lives as long as the Cell,
  placed or not. Every caller bound `subcircuit` and drawn with the Cell's
  block resolves the projected artwork under the generated block's Symbol ID;
  the netlist is that of the automatic block. Absent is Automatic; the
  automatic layout beside it stays inactive (size and Pin-side edits refuse)
  and returns on reset. A Pin rename keeps its mapping, a removed Pin takes
  its graphical pin, a new Pin refuses until mapped or reset. A
  supply-mapped Pin is a property supply: a caller wire or No Connect on it
  refuses; unwired, it takes the Net chosen in Properties, else its rail.
  Mode switches and artwork edits use route-follow; no connection is lost.
  GUI (Cell properties: Customize symbol; its Symbol view: Reset to
  automatic) and Agent (`set-cell-symbol-artwork`: `symbolMode`,
  `artworkText`, Cell-Pin-name-keyed `pinMap`) share `planSetCellSymbolArtwork`;
  Customize captures the generated block mapped one to one.

## Component authoring

- Circuit and Symbol are views of one candidate (default Circuit): native
  source owns the interface, JSON the artwork, `circuitBinding` alone maps
  contacts. Unknown, duplicate or missing correspondences refuse Apply.
  Formal direction (input/output/inout/passive) is separate from geometric
  side and JSON roles (gate/bulk); direction edits keep roles and mode.
  Customize symbol captures generated artwork before exceptional mapping;
  switching Automatic/Custom is immediate and keeps inactive JSON in the draft.
  Inactive JSON never blocks Automatic Apply or enters executable output.
  Reset custom symbol confirms only the artwork reset. Display name edits
  change `symbol.name`, not the source entry.
- Invalid artwork stays a draft (source and directions stay editable); stale
  previews are labelled and never applied.
- `apply_model_source.definitions[].authoring` (GUI and Agent): `symbolMode`,
  optional `artworkText`/`artworkOrigin`, formal-name-keyed
  `terminalDirections`, optional complete `pinMap` (`{pinName}` or
  `{supply: "VDD" | "VSS"}`). Automatic rejects artwork and mappings; cannot
  coexist with compiled `symbol`/`terminalDirections` on one target; a
  supplied `pinMap` is complete, not a patch; missing directions keep owner
  metadata; omitted Custom artwork keeps the existing capture (creation needs
  it); a mode change resets to Automatic. `authoringDefinitionIds` default to
  the explicitly supplied targets; other shared-source entries keep their
  drafts at the new revision. Transient input, no parallel fact store.
- Create and Create from edit detached candidates. Edit definition follows the
  native owner across the Project (captured symbol identity for primitives and
  Symbol only). Create variant installs independent resources and rebinds only
  the selected instance on Apply; cancel and draft save leave instances alone.
  Apply is one Undo; variants start with new publication intent. Mutating a
  source also used by other owners requires explicit shared-source editing in
  its external circuit sheet or an isolated variant. Unsafe namespace rewrites refuse with a
  location; ordinary source editing retains the full supported language.
- GUI and Agent share these planners through `apply-component-definition`,
  `apply-component-artwork` and `create-component-variant`. Existing explicit
  caller/scope operations retain their original meaning. Targets use stable
  IDs and transaction revisions, never display-name matching.
- One main diagnostic prioritizes conflicts and blocking errors over operation
  results and empty help. Normal creation has no repair or scope selector;
  connection migration appears only where a connected contact changes.
  Circuit owns interfaces; Symbol owns geometry. Advanced source files,
  dependencies and raw primitive/artwork editing remain available.
- Save draft keeps the whole candidate, invalid text included, apart from
  applied facts. Local Apply and Place need no account and never publish;
  Place applies pending changes first. Interface-only definitions refuse
  execution.
- Signed in, the primary action is **Save to my library** (private for a new
  record; a version of an existing one keeps its visibility, shown as **Save
  new version** for a public record). **Publish to Community…** is separate and
  confirms first. A new candidate whose name the author already uses says it
  will add a version to that record and offers **Save as new component**.
- The open authoring workspace owns raw GUI/Agent input and shared Undo/Redo.
  Its Project session, draft ID, open-session epoch and monotonic candidate
  revision guard writes; stale handles and active composition refuse them.
  Publication blocks overlapping saves and applies; its completion checkpoints
  only the raw input actually saved, preserving later input as unsaved.
  Applied definitions remain the executable authority. Agent calls and
  permissions are in [authoring](../agent/shared/authoring.md#external-model-sources).
- Back, Close and definition-type changes leave untouched, applied or saved candidates directly.
  Unsaved input offers Save draft & leave, Discard changes and Keep editing in
  an anchored menu beside the return arrow or clicked trigger, without resizing
  the editor. Outside press or Escape cancels; Escape returns focus to the trigger.
  Save must succeed before leaving. Discard preserves earlier saved/applied
  checkpoints. Publish is independent of leaving. Use Agent reuses the page's
  connection inside the editor.
- Public-library editing uses an isolated snapshot in the Project's
  non-executable drafts at its fixed library revision, never replacing
  drawing captures; destination and write rules are in
  [publication](component-publication.md).
- The Library's **Community** fold shows public discovery. **My components**,
  inside it, holds the member's library (public and **Private** records),
  Project drafts/capacity and authorized deleted records; administrators can
  review all removals. Row menus offer **Publish to Community…** (confirmed) on
  a private record and **Make private** on a public one, to their author and
  administrators. **Details → Versions** lists retained versions. Management results
  use one dismissible message in the fold; successful deletion/restoration
  messages expire and recovery remains in **Deleted**. A row needing repair keeps
  its diagnostic in its **Details**, without a global repair banner. Type and
  order apply to every list in the fold; author applies to Community and
  Deleted. Placing a symbol-only record says it has no circuit to netlist.
- Opening the fold warms the split authoring editor without adding it to initial
  shell loading. Cold Create loading remains modal and cancelable; a late chunk
  never reopens a canceled candidate.
- Project drafts have typed component/source/candidate identities. GUI and Agent
  share their catalog, existing limits (characters, bytes and counts) and atomic
  Undoable deletion planner. Shared source bodies count once; deleting a candidate
  keeps its shared source and original base revision as a source draft, available
  to open or explicitly remove even without an external definition.
  Applied sources and definitions stay intact. No automatic eviction occurs.
  Removing an open candidate's saved checkpoint keeps its raw input, invalidates
  old Agent revisions and marks it unsaved. Overlapping publication refuses deletion.
- Discovery derives capability from the validated definition (**Circuit**,
  **Symbol only**, **Invalid**; none certifies an engine). A row shows a fitted
  thumbnail, the name and the author, with a compact tag for a circuit. Details
  and other actions open from the row's menu; authorized removal confirms in it.
  Invalid historical records stay visible but unplaceable and never block
  valid ones; summaries carry no executable source; selection
  re-reads the full record and checks its revision.
- Catalog search, capability, stable author ID and creation-time order apply
  before pagination. Default Circuit first groups electrical implementations,
  symbol-only and needs-repair, then sorts each by createdAt descending and ID.
  Newest/Oldest use createdAt alone with an ID tie-breaker. Authors come from
  the full visible query, excluding the selected author filter.
- The GUI automatically loads summaries progressively into bounded session
  caches and retains filters and scroll on return. Open, focus, visibility,
  publication and account changes revalidate the catalog revision; unchanged
  catalogs send no summary bodies. Changed generations replace the cached
  result together; interrupted initial loads resume their valid cursor.
  Late responses cannot change another query. Failures retain loaded cards
  with Try Again; Refresh and Load more are absent. Previews load near the
  visible area. Agent/HTTP catalog queries use the same paginated ordering;
  older queries without the versioned catalog option retain ID cursors.
- GUI placement uses the Agent insert planner: capture, instance and
  annotations commit together; cancel leaves nothing; one Undo; the snapshot
  never advances to newer cloud content.

## Public circuit snapshots

Payload: `definition` (raw artwork, checked `circuitBinding`) plus
`circuit: { version: 1, externalDefinition, source }` selecting an applied
`ProjectModelSource` entry; only the applied version publishes; only
reachable owned files are packaged; third-party dependencies keep IDs, mount
paths and SHA-256. The Component Library Durable Object keeps one current row
per entry (`components` table, the authority) and retains replaced definitions
as [versions](component-publication.md#versions). Insertion captures source, owner and artwork via dependency-copy
planning (no cloud lookup), reuses equivalent resources and refuses
incompatible ones first; later public changes never alter captures.

## Explicit legacy repair

- A noncanonical interface-only component is not an implementation; its
  `subcircuit.target` never selects a same-name source. Built-in block
  contracts keep their generated bodies; reusing a built-in Symbol ID inherits
  nothing. Unrepaired declarations load and place, but netlist copy and
  execution require repair.
- Repair maps legacy terminals to stable IDs on a placeholder owner (never a
  synthesized body) or on a selected applied owner with an explicit
  one-to-one correspondence; scope is the selected class or one occurrence;
  removed connected contacts need explicit disconnect-and-keep-wires. The new
  capture has `circuitBinding` and no legacy `subcircuit`. Preview mutates
  nothing; Apply is atomic; stale or invalid repairs refuse; Undo restores.
