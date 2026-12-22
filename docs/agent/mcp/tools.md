# MCP tools: editing, inspection and review

Call tools with their listed schema. Action semantics are in
[authoring](../shared/authoring.md); this page covers MCP specifics.
`connect`'s `access.tools` names every tool, grouped `session`, `circuit`,
`project`, `gallery`, `components`, `simulation` and `files`
([availability](../mcp-quickstart.md#connect)).

## Contracts and input errors

`describe_tool` works offline. Ask `{"operation":"connect"}` to find the
preferred tool and alternatives. Ambiguous intents (for example `read`)
have no single preference. Tool names describe the execution mode. Check
`connect.access.scopes` and the actual target before editing. Approval,
account and operation checks still apply.

- For one exact argument use
  `{"tool":"circuit_wire","operations":["connect"],"field":"/actions/*/from"}`.
  Omit `field` for the selected call envelope. Large whole-tool lookups
  offer selectors. A broad selection returns a narrowing hint.
- Hosts without resource browsing use `{"resources":true}`, then e.g.
  `{"resource":"analog-canvas://catalog/builtins?symbols=resistor"}`.
  For a long result pass `nextOffset` back as `offset` with the same URI
  until absent and concatenate the text in order. This includes full
  `analog-canvas://contract/tools/{name}` and
  `analog-canvas://contract/edits/{kind}` schemas. Complete contracts
  include compatible forms from other modes.
- Listings show the common fields of wire endpoints, transforms and
  component requests. Use the exact selector for branch requirements,
  alternative shapes, RichText and deferred fields. Runtime validation
  also checks constraints outside JSON Schema.
- `search` defaults to the selected Cell. `scope:"project"` checks it
  first, then the other authorized Cells in Project order. Coverage gives checked revisions, source timestamps and
  cache use. At the limit, further matches are unknown. Refresh after
  human changes with `refresh:true`.

Invalid arguments return `INVALID_TOOL_INPUT` with `recovery:"fix-input"`; each
issue gives `path`, `code` and what would pass: unknown `keys` beside the
branch's `allowed` keys, accepted `values`, `minimum`/`maximum` with
`inclusive`, or the `expected` type. A missing or unknown
`kind`/`action`/`operation` lists the accepted `values`. Submitted values are
never echoed. Fix the arguments rather than reconnecting.

## Focused tools and batches

Focused circuit tools (`circuit_place`, `circuit_wire`, `circuit_transform`,
`circuit_selection`, `circuit_view`, `circuit_text`, `circuit_properties`)
take `{documentId?, actions:[...]}` and are projections, not separate engines:
the editor resolves each action into one transaction form and plans it with
the GUI's own planner. Commands that can share a transaction are planned in
order on a private copy, so later actions see earlier ones; `undo`/`redo` go
alone. An editor page loaded before it could plan lists answers
`EDITOR_OUTDATED`: reload and retry. `circuit_view` `focus` never edits (scope
`editor.semantic-control`).

A call without `documentId` works in the default Cell, the same for every
tool: `connect` takes the Cell open in the editor, else the top Cell, and its
`context` names it. It stays while the person opens other Cells. Connecting
again, `bind-workspace` or another Project in the tab chooses it anew: read
`get_context`. Name `documentId` to work in another Cell.

Choose [batch mode](../shared/authoring.md#batches-and-limits) on focused Circuit tools or `apply_actions`. Default `mode:"all"` commits edits together as one Undo step or refuses them all. `apply_actions` keeps every action family (Cell structure, reset,
history). A refusal names its action as `actions[i] (kind): …` with
`actionIndex` and `actionKind`; `ACTION_COMPILE_FAILED` also lists every
refused action in `issues`.

In an atomic `apply_actions` call, wires may name pins of parts the same list
places; a wire given a new pin's coordinates needs them from a Snapshot
(`pins` read) first. Several `connect` actions share one call,
planned in order and committed once (one Undo); a failure leaves no wiring
and names its connect, `actions[i] (connect): Wire N (<from> → <to>): …`.
`wireIntent` takes one intent or an ordered array. Multiple taps on one original Route may use pre-batch Route/leg IDs;
the planner follows split children.

For example, undo one step with `{"mode":"all","actions":[{"kind":"undo"}]}`.
Use `{"mode":"each","actions":[{"kind":"move","target":{"kind":"instance","id":"p2"},"position":{"x":260,"y":200}}]}`
only when partial acceptance is intended. Check each outcome.
`advanced_transact` can preview without committing, for example
`{"dryRun":true,"edits":[{"kind":"move_instance","instanceId":"p2","position":{"x":260,"y":200}}]}`.

`advanced_transact` is the full typed-edit escape hatch with the same
validation and guards, not a permission tier. Its schema lists the exclusive
payload forms; the helper supplies IDs and Document/Project revisions. Nested
`transact_document` entries use their target revisions (current when omitted).
A refused payload names the field, e.g. `structureEdits[0].edits[1].kind`.
`analog-canvas://contract/advanced-edits` is the HTTP envelope for offline
tooling, not this tool's argument schema, though it is the only full type of
`structureEdits`; do not load it for one edit.

Use the [simulation tool envelopes](simulation.md#mcp-simulation-tools) for
folder actions, focused operations and compatibility calls.
`detail` `summary|full` shapes a response; `text|mapped` selects a source
projection.

## Wiring and movement

- `connect` takes `via`, `routingMode` and `cornerOrder` (45° rules:
  [tool behavior](../tool-behavior.md)). The wire passes every `via` point
  (listed either direction); an order that would double back is refused. A
  wire from a pin or Junction keeps clear of other Nets and parts' bodies:
  without `via` it detours, and a `WIRE_DETOURED` note names what the direct
  path met (a part, pin or wire, and where) and the corners taken; with a
  blocked `via` it is refused naming the obstacle, the two
  points between which it meets it, and the clear path as `via` points to send
  (or why leaving the route to the editor fails too). With no clear path it is
  refused like `route-net`. A wire between free points is drawn as asked and
  may end on a wire to join it.
- `{kind:"wire-at",point,member:{instanceId,pinName}}` (or `net`) taps a wire
  any connect of the batch draws, snapping an off-grid point (`TAP_SNAPPED`); `{kind:"net",net}` taps the conductor nearest the
  adjacent `via`, else the other end; `point` is a free end; `route-segment`
  takes a `legId` and `point`. Existing Junctions are reused.
- Pin targets take a Reference string or `instance:{kind:"instance",id}`.
  Name Nets through labels/markers, never raw Base-Net fields.
- `move` on a Junction (or a Junction selection translation) re-plans incident
  routes atomically keeping connectivity; a position normalization cannot keep
  is rejected. HTTP command `move-junction`; raw `move_junction` needs
  consistent caller geometry. Locked/trunk geometry is protected.
- A moved part changes no connection; with `join: true` it joins a pin or
  wire it lands on, as a drag does, and without it landing on another Net is
  warned (`LANDED_ON_OTHER_NET`). Unwired markers on its pins follow them
  through moves and turns unless `keepMarkersAttached: false`. Wires it stretches
  across a part or another Net are redrawn clear, and labels newly covered move
  clear (also for rotate, mirror, arrange). `arrange` puts origins on one
  coordinate; the GUI's Align is `circuit_selection` `align`.
- `copy` follows GUI copy for internal wires and references. `detach-move`
  leaves wires behind; `unplace` keeps electrical facts in the tray. Drafting
  rotation in 45° steps matches the GUI; other drafting transforms use
  `upsert_drafting_object` rather than partially transforming a selection.
  `selection` takes `instanceIds`, `routeIds`, `junctionIds`, `annotationIds`,
  `draftingIds` (omitted lists empty).
- `disconnect` on a pin is the GUI's Delete connection where wires end on it,
  else Disconnect endpoint.
- `undo`/`redo` share the Editor's one chronological Project history, not an
  Agent or per-Cell stack: like Ctrl+Z they take back the newest Project change
  whichever `documentId` is given, and the receipt's `diff.documentId` and
  `revision` name the Cell they changed. Structural history needs the current
  `expectedStructureRevision` (the client supplies it). Choose a `reset-cell`
  mode deliberately; routine layout uses move/transform/align.
- Colors use `set_instance_style_override`, `set_route_style_override`,
  `set_presentation_style` and annotation `textColor`.
- Use `advanced_transact` with `set_body_fill` to set an Instance's closed
  body to the document background, a custom color or transparent (`fill: null`).
  `reorder_drawing_objects` moves objects and their owned labels in the drawing
  order. Read fill support and order with `inspect` and `drawingPresentation: true`.

## Inspect and verify

Read `outcome` and `applied` before reporting success. `actionSummary` lists
zero-based accepted, rejected and unattempted indices. A refused or partial
edit sets MCP `isError`. For `partial`, inspect exceptions and replan only
unfinished work. Previews commit nothing. On `STATE_CHANGED`, refresh affected
objects and reconsider. One tool request can have several
`committedTransactions` and revision advances but only one new `undoSteps`
entry. A preview, refusal, view or unchanged edit adds none. Reference and
simulation checks need separate evidence.

For lasting evidence request `detail:"full"` on the write. The default groups
detours by one-based wire ordinal and counts generated names. `detail:"compact"`
keeps the original compact lists. Set `structured:true` on an edit or receipt
read only if the host consumes `structuredContent`. Text then carries a short
header. Other hosts receive JSON text.

`verify` gives fresh counts for milestones (`render` when visual review
matters). Beside `errors`, `warnings`, `total` and `textOverlaps` (`{count,
objectIds}` of remaining text-on-text overlaps, also returned on edit receipts),
its `information` lists up
to ten findings a count would hide (`MOS_BODY_DEFAULT_SUPPLY`,
`MOS_BODY_OTHER_SUPPLY`; code, message, objectIds, and `documentId` when
another Cell's); `informationOmitted` counts the rest. Generated Net names stay
in `total`; diagnostics `inspect` lists everything.

`inspect` targets:

- `{kind:"document"}`: `detail:"full"` (often 100 KB; includes style
  overrides, `signalFlowParameters`, Cell interfaces, external Models) or
  `detail:"parts"`, a few KB listing every part (`id`, `name`, `symbol`,
  `position`, `rotation`/`mirror`) and Net (`id`, `name`, `powerDomain`).
- `drawingPresentation: true` adds `drawingOrder` (back to front) and
  Instance fill facts to a full Document read. On an `object` target, it reads
  that Instance's `supportsBodyFill` and any authored `bodyFill`.
- `{kind:"object"}` on a part also lists its labels as `annotations` (`id`,
  `kind`, `parameter`, `visible`, `resolvedText`, `position`); an older Editor
  answers `annotationsUnavailable`. Names match exactly: none is
  `OBJECT_NOT_FOUND`, several `NAME_AMBIGUOUS`, both as
  `error:{code,message,recovery}` with `candidates` (kind, id, name); a `net`
  target looks at Nets only. Ground is Net `0`; `GND`, `VSS`, `gnd`, `ground`
  find it (`matchedAs:"ground"`) unless something really has that name. A
  Cell's netlist names its ground pin VSS, or GND when VSS names another Net.
- `{kind:"pins",instanceIds}` also takes References and Cell Pin names:
  `resolvedNames` maps them to IDs; others stay in `missingInstanceIds` with
  `unresolved` reasons and candidates.
- `{kind:"geometry",objectIds}` reads up to 64 authored objects with revision
  and missing IDs, not pins or connectivity; `textBounds:true` adds each
  label's `text.position` (what `move-annotation` sets) and glyph `bounds`.
- `{kind:"region",bbox:{x,y,width,height}}` lists the wires with a segment in
  or across the box (`id`, `netId`, `netName`, `polyline`) and the Junctions
  in it (`id`, `netId`, `position`), up to 200 each (`routeCount`,
  `junctionCount`, `truncated`): what `delete-wires` `bbox` takes.
- `{kind:"activity"}` lists authorized process receipts and recent relay
  operations. `receiptsUnavailable` explains a failed local read. The relay's
  mutation ledger has a separate lifetime.
- `{kind:"receipt",ref:receiptRef}` reads the immutable original result.
  Keep the same task, working copy and Document. Use the returned `read`
  target even without resource browsing. Combine `actionIndices`, `objectIds`,
  one-based `objectOrdinals` and `wireOrdinals`, `diagnosticCodes` or
  `diagnosticGroups` (arrays of `diagnostics`, `added`, `removed`) for a union.
  For example, add `wireOrdinals:[9]` for the ninth wire's plan. For current
  connectivity, use `connectivity` with `refresh:true` separately.
- For ordered pages set `limit` (1–1000), then repeat the same selection
  with `cursor:nextCursor` until `coverage.complete`. Concatenate corresponding
  top-level and diagnostic delta arrays in order, keeping duplicates.
  `total`, `matched` and `returned` distinguish an empty match from omitted
  items. A snapshot cannot reconstruct a cleared diagnostic.
- Web and local MCP retain up to 32 replies and 32 MiB for 30 minutes in
  the same process and pairing. Each read requires current Circuit read
  access. Restart, eviction, expiry, revocation or replacement can end access
  earlier. Oversized replies, edits deleting the target Document and
  installed CLI edits return full evidence inline. Save it privately.
  Never repeat a mutation to retrieve evidence.
- `{kind:"trace",netId}` returns the GUI's cross-Cell/global-Net trace; supply
  `hierarchyPath` for one occurrence of a reused Cell. Never infer cross-Cell
  connectivity from names.

`search` with `scope:"project"` searches authorized Cells.

### Comparing with a reference netlist

`verify` `expectedNetlist:{text:"<structural SPICE>",cell:"<reference root>"}`
(with `details:true`) compares the structural export by unique device
References and pin positions: formal ports, targets, literal parameters, scope
and endpoint membership (internal Net names ignored), recursing into matched
children (a child with the same port names pairs by name), never flattening or
guessing renames. Each side compares from its one top subckt, else the one
named as the verified Cell (the reference's: `cell`), else the one top subckt
that places anything: an unused model stub is no root. Devices pair by card
name, then Reference (`XM1` pairs `M1`);
card versus call for one name is a `binding` difference. `summary` (e.g.
`topology equal; 1 port-order, 8 binding-style differences`) precedes
`status` and `topology` (devices, targets, port sets, scopes, connections).
A `port-order` difference adds `fixes`: the `set-cell-pin-order` action, with
the tool and the root Cell's `documentId`, that orders that Cell's Pins as the
reference lists them.
`compare` skips `{portOrder:false}`, `{bindings:false}`, `{parameters:false}`
or `{declarations:false}`. The last leaves `.model` bodies, `.param`, Cell
parameters and preserved statements out, lists them in `notes`, and compares
an expression parameter by its text.

Parameters compare exact decimals after SPICE scaling; a reviewed SKY130 call
takes W/L in micrometres (`l=0.15` is `150n`), a model card metres; absent `m`
is 1 and absent reviewed counts (`nf`) their default. Use `details:true` for all
differences (literal strings, null when absent).
Otherwise literals over 4096 characters, parameterized hierarchy, expressions,
model bodies and preserved statements are `inconclusive`, and unresolved
statements always are (a type-only `.model nch nmos` is compared). Port
directions, model internals and performance are not tested.

`review_delivery` uses the comparator against the imported source. Differences
identify the original file and line when available. Unread includes, model
cards, parameters, analyses and import warnings go into `notes` without
deciding `status`. Expression parameters compare by their text.
If the review returns `REVIEW_WORKSPACE_REQUIRED`, confirm the intended
workspace is active. For a Project without an imported netlist or for
`REVIEW_SOURCE_UNAVAILABLE`, deliver the visual review and report that the
source comparison and import-based completeness count are unavailable.

## Projects, files and Gallery

Tool descriptions cover each action; these are the extra rules.

- `disconnect` revokes the session; Project/Cell switches and Gallery
  navigation do not. `PROJECT_CONTEXT_STALE` needs refreshed context and a new
  plan, not a Claim; `NO_ACTIVE_PROJECT` means the browser is in Gallery. The
  client never redirects old writes. Closing a panel is not a disconnect.
  After the tab opens another Project, a Cell of the previous one is
  `TOKEN_SCOPE_INSUFFICIENT`: `connect()` (no Claim) resumes onto the open
  Project; use its `documentIds`.
- `project_cells` Cloud import copies one Cell's dependency closure (no live
  link); sign-in, stale-revision and library-compatibility failures are
  recoverable. `bind-workspace` targets a copy for this client's Circuit,
  Project, File and Simulation requests; `workspaceId:null` returns to the
  human's tab. A closed target fails `WORKSPACE_NOT_FOUND`: list and bind
  again, never redirect an edit. `new`/`rename` return the `workspaceId`;
  `rename` defaults to the bound copy.
- Search the public Gallery online with
  `gallery_circuits({action:"list",query:"sky130 OTA ac ugf",tier:"all"})`.
  Every word must match across name, description, author, tags, process,
  devices, analyses or measurements. Restrict matching with
  `query:"nfet_01v8",fields:["devices"]`. Technical identifiers match by
  components without typo correction. Repeat filters and pass `nextCursor`
  as `cursor` after the first page's total. For proof use
  `action:"read",galleryEntryId:id,publicCard:true,netlistFormat:null`.
  Compare the revision and inspect the saved test by `measurement.folderId`.
  A configured analysis or measurement name proves neither a run nor a pass.
- To cite a drawing, use `gallery_circuits` with `action:"cite"`, `galleryEntryId`
  and the full `entry.revisionId` from `read`. If missing, report unconfirmed
  identity. Only `current` and `previous` return citation text, BibTeX, URL,
  rights and public Project Code. Save the package separately for long-term
  access. Never substitute a newer drawing for an unavailable revision.
- `gallery_circuits` reads public simulation folders, Specs and saved check
  results with their circuit. `open` creates an independent copy and lists its
  shared Testbenches. On publish or full update, `publicSimulation: true`
  requests Editor approval to share every saved Testbench and this Agent
  session's latest matching report. Omit it to keep tests private.
  A details-only update preserves existing visibility.
  `simulationFolderIds` restricts sharing to those folders and omits the
  report unless `shareLatestRun: true` requires one. Set `shareLatestRun: false`
  to omit results. An author report cannot earn Sim or replace an Owner check.
  `insert` `position` is the GUI grab point (first placed
  Instance or clipboard anchor), not an offset; it is drawing insertion, not
  one hierarchy Instance. The Editor rechecks revisions and the bound Project;
  the receipt gives source/target IDs, revisions, object mapping and imported
  Cell/file IDs; an empty source is `COPY_EMPTY`. Missing expected revisions
  are read automatically.
- `feedback` reads what people said about an entry; `post-feedback` says
  something as the Editor account, publicly and at once: a `comment`, an
  `issue` (what is wrong, with `flags`) at a `device` if one is meant, or a
  `replyTo` answer. Pass the `previewRevision` the read gave; a newer version
  is `GALLERY_FEEDBACK_STALE`: read it again. A drawing's author comments
  only (`GALLERY_FEEDBACK_OWN_ENTRY`). Repeating an unconfirmed post confirms
  it without posting twice.
- Reading, opening and inserting keep the Gallery unchanged. Ask for the
  intended account, entry, create/update/takeover and testbench visibility
  before publishing. The Editor confirms the resolved effect, including
  legacy defaults. A grant alone cannot approve it. Stop on refusal.
- `publish`/`update` return `galleryEntryId`, `url` (`/g/<id>`) and
  `previewRevision` and bind the copy to the entry, with `advice` when the
  drawing has quality findings (ERC warnings, labels drawn over wires or
  parts): publication went ahead; fix and `update` if they matter. When it
  wrote `tags`, `tagResolutions` says what became of each: the concept's
  canonical tag (`canonicalized`), kept as typed (`custom`) or `dropped`
  (`empty`, `duplicate`, past 12); no tag is required or refused. The AI mark is changed only
  by its author in the Editor; AI accounts always keep it. A background tab is
  `WORKSPACE_NOT_SHOWN`: activate it. An `update` with `galleryEntryId` and
  only `name`/`description` needs no working copy. The published Project
  takes the entry's name. `SIGN_IN_REQUIRED`: sign in to the Editor, not
  another Claim; `SESSION_NOT_FOUND`: pair again.
- AI-account redraws: as an AI account, `list` with `scope:"ai-seats"`
  (`status:"rejected"` for the rejected ones) shows every AI account's
  circuits with status and `rejectReason`. Open or read one, fix what the
  reason names, then `update` with its `galleryEntryId` and `takeOver:true` to
  publish your redraw under your own name. The redraw keeps the entry's status:
  a rejected one stays rejected until the Owner restores it. A person's circuit
  is never listed there or taken over; a person's session listing them gets
  `AI_ACCOUNT_REQUIRED`.
- `project_code` reads the entire working copy. For an expressly requested
  replacement, pass the read's `structureRevision` as `expectedStructureRevision`
  and copy `expectedProjectDigest`. Installed MCP and CLI callers must supply
  both. Use edits for small changes and import a copy for reuse.
- `netlist_code` reads the requested export and independent results in
  `cells`. Check `exportStatus` even on success. With `action:"read", rnl:true`,
  `netlist_code` returns an RNL file with the drawing in `netlist.text` and
  an empty `cells` array. `format` chooses SPICE+RNL or Spectre+RNL.

`export_file` downloads a local artifact; its `warnings`, when present, say
what the artifact leaves out (a PDF names characters no PDF font holds, which
SVG and PNG keep). `import_file` staging validates a
candidate (Cadence globals use `action:"stage-spice", namingProfile:"cadence-bang"`).
`import_file` `action:"inspect"` with `candidateId,documentId` reads a staged
Cell as `documentCode`.
`import-cell` (`mode:"replace-body"|"append"`) needs `project.import` plus edit
scopes (no GUI approval); stale explicit revisions reject and the candidate is
consumed only on success. It keeps the target Cell ID, terminal IDs/order,
symbol layout and callers. An uncalled Cell without terminals adopts the
imported interface; otherwise names must match (append may use a subset) and
parameters be compatible. Append keeps interface owners, joins only matching
terminals or compatible globals, rejects local-name/Reference conflicts, keeps
the import-reference baseline (status becomes modified) and does not retarget
bulk (resolve missing bulk first). Geometry is not arranged.
`request-approval` is only for replacing the whole browser Project at the
human's wish. After a Project switch, refresh status and context.

### Import a local source

`import_file` with `action:"open-local"`, `taskRef`, `rootPath` and
`entryPath` opens a local Project or netlist in Canvas Web. Choose the smallest
root containing the entry and its dependencies. Keep relative paths. The
adapter follows local SPICE/Spectre includes and explicit drawing package paths.
A transfer accepts up to 24 files and 10 MB. Missing dependencies or paths
outside the root stop delivery with the reference. For drawing package errors
or authored appearance, see
[Review an RNL import](analog-canvas://reference/mcp-tools?section=Review%20an%20RNL%20import).

An absolute, drive or URL include stays in the file and is neither read nor
sent (`SPICE_SOURCE_INCLUDE_EXTERNAL`). Keep external model names and supply
their device types in `modelTypes` (values `nmos`, `pmos`, `npn`, `pnp` or
`d`). A supplied model card takes precedence, followed by the authored drawing
symbol. `LOCAL_MODEL_TYPES_GIVEN` lists types used. A Spectre MOS card the
importer cannot convert draws by its `type=` (`SPICE_CONVERSION_MODEL_EXTERNAL`).
Without a type, such a part still imports: a Spectre call as a call of its
master (`SPICE_IMPORT_EXTERNAL_CALLS`), a SPICE M, Q or J card as a box of its
family (`SPICE_IMPORT_UNTYPED_DEVICE`). Delivering the same files again with
other `modelTypes` opens another copy in its own tab; the same types, in any
case or order, locate the existing copy.
A refusal reports its error, recovery hint and `timingMs` for completed stages.
When `open-local` stages a netlist, it requests `importCoverage` with statement
counts and original locations of unresolved and refused statements. Read the
counts even for a clean import. When the editor refuses a netlist after making
a ledger, the error receipt carries the same field. A reused copy skips
staging. Use `review_delivery` for its reference coverage.

The load receipt includes task, session, workspace, Project, Cell and revisions, plus
original-byte SHA-256 hashes and a source version derived from the entry and
sorted path/hash pairs. `review_delivery` reports the original netlist source
version from the Project. For a netlist delivery it matches the load receipt.
Source records retain original hashes including drawing
packages. Converted fragments use `derived-sha256:` and stay out of the version.
Native Projects use the Project file bytes. Parsed positions refer to the
converted representation when the source was converted.

A foreground delivery binds the task to the returned `workspaceId`. Bind
explicitly for a background delivery. `previousRevision:"recovered-snapshot"`
means a restored copy, and `"unconfirmed"` a fresh import with no confirmed
earlier revision. `timingMs.transfer` separates transport and staging overhead
from the editor's import time.

### From a netlist to a review

#### Start a review

Use `import_file({action:"open-local",taskRef,rootPath,entryPath})` to open
the entry and its dependencies. Reuse the returned working copy. For a root,
dependency or model-mapping question, see [Import a local source](#import-a-local-source).

Reuse usable imported geometry. For missing geometry or an explicit redraw,
read [Draw a review](#draw-a-review); to write the drawing into the source,
so that the next delivery opens with it, or when the user asks for RNL, read
[Draw a review in RNL](#draw-a-review-in-rnl).
Read [Review an RNL import](#review-an-rnl-import) for an RNL import issue or a
request for authored appearance.

Check critical connections, labels, junctions and pin landings in the
requested Cell with `render` or the requested image.
Read `review_delivery({taskRef})` on the final revision (omit `taskRef` when
paired by Claim). Report `delivery.source` entry and version,
`delivery.incompleteCells` and `comparison` status, differences and notes.
`unroutedConnections:null` means the import reference cannot count them.
Comparison covers the whole design from the top Cell. Report reasons for
`inconclusive` and flag truncated differences. For manual comparison, an
unavailable source or interpreting differences, see
[Comparing with a reference netlist](#comparing-with-a-reference-netlist).

Default to Web. Activate and fit the requested Cell with `circuit_view` and
return the task's location. For an image or a presentation switch, read
[Export a review image](#export-a-review-image).
For comments or edits to the source, read
[Review feedback and source changes](#review-feedback-and-source-changes).

#### Draw a review

Inspect imported Instances, models, terminals and Nets in Canvas. Place
unplaced Instances or adjust the existing layout. Plan a new layout for a
requested redraw. Read placed endpoints with `inspect` target `pins`, then
wire missing connections in batches. Label critical Nets and use selective
color to make crossing paths traceable. For route colors, use route IDs from
the target Nets with `set_route_style_override`. Preserve device bindings and
electrical connectivity.

Use native Cell Pins and Ground symbols and dashed MOS bulk branches in
Canvas appearance. Consult [Pin geometry and the normal path](../shared/authoring.md#pin-geometry-and-the-normal-path)
for an unfamiliar placement or pin, and [Wiring](../shared/authoring.md#wiring)
for a routing or label detail.

#### Draw a review in RNL

<!-- RNL version guidance generated from rnl-review-versions.md.tmpl -->

Write the drawing as RNL 0.4 records in the source netlist, then import it
with `open-local`. Analog Canvas reads RNL 0.4 only, as `rnl` core 0.6.0 and
later and their RNL guide do; check the file with `rnl check` or by
importing it. Lay it out as [Draw a review](#draw-a-review) plans; in the
records:

- Header after the title line: `* @RNL(type="header") { @USE-PACKAGE(name="rnl-std-all", version="0.4"); @VERSION("0.4")}`
  (`//` comments in Spectre). A subcircuit's records go between its `.subckt`
  and `.ends`, in `* @RNL { … }`; the file level's after the header.

<!-- End RNL version guidance -->

- Declare each model the files do not ship in the header, with its terminals
  so that a subcircuit call (`XM1 d g s b nch_lvt`) binds the symbol's pins:
  `@DEVICE(name="*", model="nch*", terminals=["d", "g", "s", "b"], type="nmos")`.
  Wires name terminals by number in the card's order, `#XM1:2` the gate.
- `#M1 @PLACE(x, y)` for every part, `=> @ORIENT("MY")` where it turns or
  mirrors (`R0`, `R90`, `R180`, `R270`, `MX`, `MY`, `MXR90`, `MYR90`). Units
  are grid steps, y up; one step is 10 Canvas units. Pins of the unturned
  standard symbols: NMOS d (0, 2), g (−3, 0), s (0, −2); PMOS d (0, −2),
  s (0, 2); BJT c (0, 2), b (−3, 0), e (0, −2); R, C, L, sources and diodes
  (0, 2) and (0, −2); op-amp inp (−4, 1), inn (−4, −1), out (3, 0); a glyph's
  at its place. `MY` mirrors x; `R90` turns counter-clockwise.
- Name each node where wires branch, `%j = (x, y)`, mark it
  `$JUNCTION @ATTACH %j => @PLACE(x, y)`, and run the wires through it:
  `&x @WIRE {#M3:1 %j #M1:1}`. A wire may leave its corners to its mode
  (`auto` by default); Canvas follows the path RNL draws. Wires that only
  share a pin and run over each other show a branch with no junction.
- Draw each port of the Cell, `%pi = $IO_PORT @ATTACH &in => @PLACE(x, y)`
  and `&in @WIRE {%pi:p #M1:2}`, a supply or ground port as its glyph; the
  first port, supply or ground on a port's net is the Cell's Pin.
- Name a distant connection with a net label,
  `%lo = $NET_LABEL @ATTACH &out => @PLACE(x, y)` and `&out @WIRE {%j %lo:p}`.
  Unturned, a label's or port's pin faces right with its name on the left:
  for a wire coming from the left add `=> @ORIENT("R180")`, from below
  `"R270"`, from above `"R90"`.
- Place ground and supply glyphs on their nets,
  `%g = $GROUND @ATTACH #M5:3::net => @PLACE(x, y)` and
  `#M5:3::net @WIRE {#M5:3 %g:p}`; `$SUPPLY` likewise.

Then read `source.diagnostics`: `RNL_IMPORT_RNL_FINDING` and
`RNL_IMPORT_RNL_ERROR` give what RNL finds, at file:line;
`RNL_IMPORT_WIRE_WRONG_NET`, `RNL_IMPORT_WIRES_OVERLAP` and
`RNL_IMPORT_WIRE_PATH` name the statements to fix (`@top.sp:12:5`);
`RNL_IMPORT_UNPLACED` lists parts left on the shelf. `RNL_IMPORT_LAYOUT_HINT`
is RNL's advice on the layout, by line: a wire over a symbol or a name,
names over each other, a port facing into the drawing, crossings; move what
it names. Fix those lines, `open-local` again, and finish with the checks of
[Start a review](#start-a-review).

#### Review an RNL import

The import receipt identifies an RNL source with `source.format:"rnl"`.
Check `source.drawing`, `source.electrical` and `source.diagnostics`
separately. `electrical:"verified"` records structural import equivalence.
Inspect the drawing and run the usual review check for missing geometry.

Canvas appearance is the default. Use `rnlAppearance:"source"` when the user
requests the authored appearance. Repeating the import with the same
appearance locates the existing working copy. Both appearances use the same
version for identical bytes. To keep a tab opened before the appearance choice
was available, reuse its workspace with `open_canvas({taskRef})`.
If a package is missing or outside the root, see [Import a local source](#import-a-local-source)
and use the package reference in the diagnostic.

For RNL output, edits to RNL records, RNL validation or RNL-specific
diagnosis, follow [Draw a review in RNL](#draw-a-review-in-rnl): an RNL guide
for another language version writes files Canvas does not read. A Canvas
review of an existing imported drawing uses the Canvas workflow.

#### Review feedback and source changes

When the user requests a source edit, write changes to the source files. To
check the revised text,
compare it with Canvas's netlist (`netlist_code` read) or, for structural
SPICE, pass it to `verify` as `expectedNetlist`. A repeat `open-local` with
the same source and appearance returns the existing copy with its edits.

In **Project Info → Review feedback**, use the canvas selection to target
Instances and Nets. Selected wires and Net labels target their Nets. With no
selected object or Net highlight, the note targets the current Cell. The target
is captured when typing begins. **Add note** keeps it while the user selects
other targets. **Copy review feedback** copies all added notes and the current
comment for pasting into the original Agent chat. Each note carries its Cell,
source version, drawing revisions, hierarchy, object IDs and source lines when
available. Use `circuit_view` with an object ID to show it.

#### Review images and presentation changes

See [Export a review image](#export-a-review-image) for an image or a switch
between image and Web presentations. For a stale or restored copy, see
[Recover a Canvas task](../mcp-quickstart.md#recover-a-canvas-task).

#### Export a review image

- `verify` refreshes Cell diagnostics. Only `expectedNetlist` requests a
  structural comparison. For an imported
  Project, reuse `review_delivery`'s `delivery.target` as `expected` with its
  top `documentId`. Missing provenance leaves reference coverage unknown.
  Neither a comparison nor a figure establishes electrical performance.
- For a chat image, use `export_file` with `artifact:"png"`,
  `includeReview:true`, the Cell's `documentId` and a local `outputPath`,
  and show the resulting image. Use a new path for each revision and crop. Canvas
  may open behind this workflow to render it. For a detail, pass Canvas
  coordinates as `bounds:{x,y,width,height}`; get positions from `inspect`.
- Keep the export's `taskRef` and `review` receipt. The latter names the live
  Project, workspace, Cell, structure and Cell revisions, and, for a delivered
  local source, its version. `unplacedInstances` counts undrawn Instances;
  check visible routes separately. Pass the
  receipt's `projectId`, `workspaceId`, `workspaceGeneration`, `documentId`,
  `structureRevision`, `revision`, `cellRevisionsDigest` and `sourceVersion`
  when present as `expected`. Older receipts without the digest cannot prove
  other Cells stayed unchanged. Get a fresh review for hierarchy checks.
  Report the host path, format, bytes, SHA-256 and any warnings.
- For Web with an image or a switch back to Web, use the active task. Reuse
  `open_canvas({taskRef})` if the tab needs reopening and wait for
  `projectRead:"ready"`. Activate the recorded workspace if needed, then
  use `circuit_view` to open and fit the Cell. Confirm the image's revision with
  `project_cells({taskRef,action:"workspace",request:{action:"list",includeReview:true}})`:
  compare the active workspace, its Project and structure revision, and
  its `review` generation, active Cell and source version with the picture
  receipt. Compare that Cell's revision in `cells`. If the list cannot confirm
  these fields, do not claim it shows the same revision. Use the existing
  working copy for a presentation change. For image-only delivery, return
  the image. For `REVIEW_TARGET_CHANGED` or a restored workspace, see
  [Recover a Canvas task](../mcp-quickstart.md#recover-a-canvas-task).

## Timing and batch CLI

Results with HTTP activity carry `timing`: call duration and up to eight
recent attempts by requestId/resource/operation, with header wait, JSON
validation, retry delays and relay phases (restoration, pre-forward,
forwarding, completion; legacy `relayMs` is the last two) separate. Byte
streams stop at headers. `SLOW_RELAY` asks to inspect phases, not refresh
blindly; a timing warning (`SLOW_RELAY`, `EDITOR_BACKGROUND`) shows once per
session until it changes. One-shot CLI adds `startupMs`. No payloads or credentials are logged.
HTTP 429 retries are bounded and honour `Retry-After` with identical body and
IDs; longer waits return to the caller. The CLI's `--http batch`:
[shared-client CLI](../http-cli.md).

## User Components

The tool description lists actions and write fields; additionally:

- Authoring: update replaces the raw input with a complete `candidate`,
  invalid text included; save keeps a non-executable draft; Apply with
  `dryRun` validates through the GUI planner. See the shared
  [authoring rules](../shared/authoring.md#user-component-authoring).
- `read` returns the complete package and its SHA-256; capabilities do not
  certify simulation. `inspect` returns a capture's origin and destination.
- `browse` with `catalog:{version:1,type,authorId?,order}` filters/sorts the
  whole library before paging. `ifCatalogRevision` revalidates a complete
  cached query; `notModified` carries no entries. Cursors bind the query and
  catalog generation; a changed generation requires restarting the query.
- `browse` entries carry an optional diagnostic (component IDs, field paths,
  source spans, `edit-definition` recovery) to locate a strict read/insert
  refusal. `needs-repair` entries never block `nextCursor`. Older Editors have
  only strict `list`; both need only `circuit.snapshot`. Read before use.
- `fork` publishes the current revision as a new `newComponentId` you own.
  `insert` needs `expectedLibraryRevision`, target Project/Cell revisions and a
  position, in one undoable transaction; it always takes the current version.
  `versions` lists a record's earlier versions (metadata only).
- `publish` `visibility:"private"` saves to your own library (only you and
  administrators see it; you place it in any Project); `"public"` publishes to
  Community. New `publish` calls require `visibility`. Older requests
  default to public and require confirmation in the Editor. `update` `visibility` changes it;
  omitted keeps it. `make-public`/`make-private` (`componentId`,
  `expectedLibraryRevision`) change only visibility. `browse`
  `includePrivate:true` adds your private records.
- A `publish` whose name (trimmed, any case) you already use adds a version to
  that record, most recently changed first: the result's `entry.id` names it.
  Without `visibility` only a public record is chosen; a private save never
  withdraws a public one. `onSameName:"new"` keeps a separate record.
- Identical same-author packages return
  `COMPONENT_ALREADY_PUBLISHED` with the ID (`error.component:{id,revision}`
  under `publicationVersion:1`); an identical update keeps the revision.
  `publicationVersion:1` returns `outcome`, `recovered`, `association` and
  duplicate references.
- Library `publish`/`update` act as the signed-in Editor account. After an
  unknown publication outcome retry with identical inputs, the same
  `idempotencyKey` (kept seven days) and the original account, even after
  local edits; reuse `requestId` for any uncertain write. A pending
  association is already public: recover it, never republish. Project undo
  affects only the local association. Authentication failures mean sign in;
  stale revisions mean reread.
