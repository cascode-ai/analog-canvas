# Agent Circuit API

Status: `accepted`

Version: `3.0`

Primary owner: `packages/agent-adapter`

The generated OpenAPI at `/api/agent/openapi.json` is the normative wire
contract; transport, pairing and scopes are in
[web sessions](web-agent-session.md).

## Circuit operations

`POST /api/agent/sessions/{sessionId}/circuit` with exactly four operations:
`capabilities`, `snapshot`, `transact`, `render`. Every request carries
`apiVersion: "3.0"`, a stable `requestId` and the `sessionId` from claim
redemption; the bearer goes only in `Authorization`. No versioned URL aliases,
query operations, dynamic catalog snapshots or compatibility readers. Project
structural writes are a form of `transact`; `snapshot.traceNet` (read-only
trace from the GUI's Project Connectivity Index) is a `snapshot` option; the
session status read is not a Circuit operation. None is a fifth operation. The public Agent Kit's static catalog is
not Document state or an operation.

- `capabilities` reports operations, permissions, edit kinds,
  `commandKinds`, `transactionForms`, resource capabilities and server limits.
  Ask for `includeRunRecord: true` to include `record` in the Simulation
  operation list. The default preserves clients with the earlier closed enum.
  A client may retry a rejected extension once without the field. This
  negotiation changes discovery only.
  Requests are bounded by bytes (`maxRequestBytes`) and the
  [Edit Engine transaction ceiling](edit-engine.md#operations-and-state-transitions),
  never by a smaller Agent count of edits, actions, wires, parts or selected
  objects; an accepted transaction commits once, as one undo.
  `maxTransactionEdits` stays reported (256) for clients that read it and is
  not enforced.
- `snapshot` returns one complete read-only Document plus the bounded Project
  index (with `structureRevision`).
- `render` returns a bounded formal or diagnostics SVG.

An incompatible client gets the version diagnostic, never an incompatible
Snapshot. Saved simulation containers use Folder identity (no parallel Setup
writer). GUI and Agent writes cross the same Edit Engine and permission
checks. Project file loading stays independently backward-compatible.
Additive Snapshot fields (Instance `styleOverride`, `signalFlowParameters`,
Cell interfaces, bulk defaults, inductor couplings, external definitions)
appear only when present. Local and production codecs share one schema.

## Snapshot semantics

- Connectivity is bidirectional: each resolved pin reports `netId`; each Net
  its complete terminal membership. `port`/`port-filled` are ordinary
  single-pin Instances; formal terminal mappings report ID, direction, Net and
  their Port Instance, never a separate object class.
- Each placed pin reports read-only `connection`: `contactPoint`, persistable
  `gridLanding`, derived `escapePath`, `outward`. Route polylines and contact
  points may hold decimals; authoring uses endpoint identity and
  `gridLanding`, never copies `contactPoint` into a Junction or waypoint.
- Nets are resolved Logical Nets (same names, scopes, power roles and
  conflicts as GUI, ERC and export). `net.id`/`netId` is a deterministic
  representative for that Document revision, not persistent: discard all of
  them after any commit, stale-revision result or uncertain outcome. Naming
  is marker-owned; raw Base-Net name/scope/role writes, typed Evidence and
  terminal-Net edits (kept for GUI parity) are not a naming API.
- `textBounds` (geometry Snapshot) adds each annotation's `text.position` and
  `text.bounds` as label placement measures them. `instanceLabels` (full or
  `pins`) adds per-instance `annotations` (`id`, `kind`, `parameter`,
  `visible`, `resolvedText`, `position` = the anchor `move-annotation` sets).
  `drawingPresentation: true` (full) adds the Document's effective
  `drawingOrder` from back to front, each Instance's `supportsBodyFill` for
  its active Symbol, and its authored `bodyFill` where present. These fields
  are opt-in so released strict clients keep their response shape.
- RichText uses the Project's one union: styled runs or one
  `{kind:"math", latex, display}` run. Generated SVG, glyph paths and formula
  metrics are never accepted as mutation data.
- VDD is a named Net with rail geometry and a bound annotation, never a
  symbol; MOS bulk is a terminal/Net fact ([schematic model](schematic-model.md)).

## Transactions

- Edits follow the [Edit Engine](edit-engine.md): one Document per
  `expectedRevision`; Cell and interface work in `structureEdits` with
  `expectedStructureRevision`; all or nothing; optional dry run. A Snapshot or
  whole Project is never a mutation payload. Reuse a `requestId` only for an
  exact-payload retry.
- `set_body_fill` and `reorder_drawing_objects` require
  `circuit.edit.presentation`. `add_instance` with `bodyFill` also requires
  that grant alongside `circuit.edit.geometry`.
- A wire intent from a collapsed array pin uses the ordered bus mapping. Set `shareArrayPin: true` to confirm a shared scalar destination.
- `set-reference` on a device accepts the [Instance array range](schematic-model.md#instance-groups). Its planned edits require geometry and presentation grants. Direct group membership edits remain private to the editor.
- `transact.includePlaced: true` answers a committed transaction with
  `placed`: each instance it put on the canvas, new or put back, as
  `{id, symbolId, reference?}` in Document order (a Cell Pin marker's
  terminal name; a ground has none). It is opt-in for strict older clients; an
  editor that takes it lists `placed` in `transactionForms`, where `placed` and
  `each` are capability flags rather than payload forms.
- `transact.command` (exclusive form): Model switching, Cell lifecycle, copy,
  alignment, selection transforms via the GUI planners; structural commands
  require `expectedStructureRevision`.
- `transact.actions` (exclusive form): MCP `apply_actions` actions
  ([authoring](../agent/shared/authoring.md)). `actionMode` is `"all"` (default)
  or `"each"` (requires `"each"` in `transactionForms` and a host with history
  groups). In `"all"`, the browser plans and commits them as one edit batch,
  wire batch, command or focus operation — or runs consecutive sub-batches in
  order inside one history group, answering one receipt and one Undo step, or
  the first refusal with every earlier one taken back. In `"each"`, the host
  tries each action in order inside one history group, keeps accepted actions so
  later items see their new IDs and wires, commits one Undo step when any item
  applied (rolling back when none applied or on `dryRun`), defers `focus` until
  after commit, refuses `undo`/`redo` per item (`EDIT_PRECONDITION`), and
  populates `actionResults: [{actionIndex, actionKind, ok, code?, message?}]`
  (`actionResults` is omitted outside `"each"` for strict older clients). The MCP
  Helper never plans them itself: an editor not listing `actions` (or `"each"`
  when `mode: "each"` is requested) in
  `transactionForms` gets `EDITOR_OUTDATED` and nothing is sent. Refusals:
  `ACTION_BATCH_NOT_ATOMIC` (`undo`/`redo` beside other actions, or a host
  without history groups; `error.calls` lists the consecutive calls to send
  instead), `ACTION_COMPILE_FAILED` (malformed or naming absent objects); each
  names `error.actionIndex`/`error.actionKind` and its message starts
  `actions[i] (kind):`. `ACTION_COMPILE_FAILED` checks every action and lists
  each refused one in `error.issues` (`actionIndex`, `actionKind`, `message`,
  in list order; the first is `error.actionIndex`); an action naming a part a
  refused placement would have made is not checked further and carries
  `dependsOn`, that placement's index. A placement origin off the Document
  grid is refused here. Pass-through forms keep their `expectedRevision`
  check; target-resolving lists need Snapshot permission and are planned and
  committed in one step on the current Document. A no-change list answers
  `applied: false` with no history entry.
- `focus` beside other actions adds no transaction: shown after commit (not on
  dry run), result in `semantic`, needs `editor.semantic-control`; a view that
  cannot show it leaves the commit with a warning; a host without a live view
  skips it with `VIEW_STEP_SKIPPED`. A standalone view request needs a live
  view.
- Undo/redo use the shared browser history and require all edit permissions;
  no private Agent stack. Receipts keep the server diff, diagnostic delta and
  locators. Planning events retain occurrence order in both diagnostics and
  the added delta. Their parameters identify the zero-based `eventIndex`,
  originating `actionIndex` when known, and for wire plans `wireIndex` and
  planned `routeId`. Count an occurrence once per request. A planning
  observation describes that step and never becomes a standing fault.
- The [installed client](../agent/mcp/tools.md#inspect-and-verify) retains
  complete edit receipts before projection. A receipt read checks the current
  session and working copy with a read-only bootstrap. A later Document
  revision leaves the original result unchanged. Receipt eviction never
  authorizes a retry or removes a relay ledger entry.
- `wireIntent` uses the interactive Wire planner. `routingMode` is
  `orthogonal` (default), `octilinear` or `free`
  ([routing rationale](../adr/routing.md)); left out, waypoints with a 45°
  step are refused. A tap on a Route (`wire-at`, `route-segment`) lands
  exactly there and must be on the pin grid. `cornerOrder` picks the
  diagonal/orthogonal pair when an exact 45° leg cannot reach.
- After a stale revision or uncertain result, refresh and reconcile; never
  replay a changed or obsolete transaction.
- Every answer, a new action's included, lets the next call go ahead without
  guessing, blind retry or source reading:
  - A refusal names the cause, the object in the way and a concrete next step:
    the field or action to change, such as ambiguous names' candidate IDs.
  - A success returns what the next call needs: created IDs, resolved
    references, label annotation IDs, pin landings.
  - A success that changed nothing answers `applied:false` with an information
    finding: `NOTHING_CHANGED`, or the command's own reason
    (`LABELS_LEFT_IN_PLACE`). Never a bare `ok`.

## Sibling resources

Web approval of a session grants access. The Editor separately confirms
Gallery and component publication, takeover, component lifecycle changes,
whole working-copy replacement and simulation history deletion, including
legacy requests. Show the resolved account, effect, destination, version
and visibility where applicable. Refuse on dismissal or unavailable
confirmation. Reads, previews and copying into a drawing need no such prompt.
Account checks bind publication to the authenticated writer. Gallery updates
also check the replicated publication fingerprint at commit. Regional feed
sequence numbers are local to each reader.

- `/files` (File Resource): bounded Project/formal-artifact download,
  Project, structural-SPICE and local-circuit candidate staging, locating a
  delivered local circuit by its source version, reading a tab's review
  (`review`: the netlist the Project was imported from, the Cells still
  missing an Instance or a connection, and the whole design compared with
  that netlist). Review uses the compiled reference and recomputes the
  reference's import findings and [statement ledger](spice-frontend.md#lossless-rules)
  (whole and by Cell). Both sides share the conversion and parser. A condition
  the reference could not evaluate leaves topology inconclusive. The resource
  also serves simulation workspaces and artifacts
  ([File Resource schema](../../packages/agent-adapter/src/file-resource.ts)).
  - File `review` with `includeTarget:true` returns the complete comparison
    and `delivery.target` for a top Cell figure. A visual download with
    `includeReview:true, includeCellRevisions:true` names all Cell revisions by
    SHA-256 over the ordered JSON pairs of Cell ID and revision. Passing this
    digest in `expected` also checks edits outside the pictured Cell.
  - A local-circuit stage may give device types for models whose cards the
    sources lack. A source card takes precedence. Staging prepares a candidate
    in memory. Replacing the live Project needs explicit human approval.
  - A local-circuit stage with `includeImportCoverage: true` returns
    `importCoverage` whenever the importer has a statement ledger, including on
    refusal. `total` counts ledger entries. `complete` means all reachable
    statements have an assigned fate. A refusal before compilation lists the
    refused statements and gives `complete: false`. Counts cover every ledger
    entry. Each of `unresolved` and `refused` lists the first 20 original paths
    and line numbers. The response field is opt-in for strict older clients.
  - `locate-local` finds an open copy by source version, task, RNL appearance
    and device types (names in any case). The same files delivered under other
    types are another copy.
- `/simulation`: prepare/run through the shared SimulationService
  ([execution](simulation-execution.md)); saved setup changes are Project
  structure edits.
- `/projects` (`resources.project`):
  - `list-gallery`, `read-gallery-entry`, `read-gallery-entries` (size
    bounded): cursor-paged public entries with Project Code, optional netlist
    and `aiGenerated`. Simulation folders follow the
    [publication choice](community-gallery.md#testbench-privacy).
    `includeSimulation: true` also requests the visibility, card and mark
    fields and the saved check on full reads. Gallery reads request direct source and derivative fields with `includeLineage: true`. Older strict adapters receive
    the original response shape.
    Public `list-gallery` accepts `query` (Web `q`, up to 200 code units) and
    optional `fields` as an array of [Gallery field names](community-gallery.md).
    Web filters use `source`, `author` or `ownerUserId`, `tags`, `parts`,
    `netlistable`, `ai`, `subcomponents`, `withoutReference`, `sim`, `liked`,
    `attention` and `attentionKind` with the same reader permissions.
    Keep them, `tier`, `order` and shuffle `seed` with `nextCursor`.
    The first page has `total`, later pages return null. Search options or
    `includeDiscovery:true` request indexed arrays and available revision
    identifiers. Omit both for the original list shape. Search options are
    unavailable on the separate `ai-seats` list.
    On `read-gallery-entry`, `publicCard: true` requests the
    [opened Gallery card](community-gallery.md) with public permissions.
    MCP `gallery_circuits` accepts this option on `read`. Pass
    `test: {revisionId, folderId, binding}` on `open` using `entry.revisionId`
    and the two fields from `measurement`. A mismatch refuses the copy.
    Address the copied folder by ID in Simulation.
  - `publish-gallery-entry` / `update-gallery-entry` publish the tab's working
    copy via the Editor's Publish client (`name`, `description`, `tags`, `publicSimulation`),
    always AI-marked (only the author unmarks, in the Editor); update defaults
    to the copy's source entry and keeps unnamed fields; both answer
    `galleryEntryId`, `url`, `previewRevision`, and for an adapter that reads
    it the Publish dialog's quality
    [advice](community-gallery.md#submission-quality-advice) (never a refusal)
    and each tag's
    [`tagResolutions`](community-gallery.md#classification-and-attention)
    (MCP 0.17.174 and later).
    An AI account's
    `takeOver: true` republishes another AI account's entry under its name
    ([take-over](community-gallery.md)), never a person's.
  - `read-gallery-revision` takes `galleryEntryId` and the full `revisionId`
    from `read-gallery-entry` with `includeLineage:true`. It requires
    `circuit.snapshot` and returns the [public citation and file availability](community-gallery.md#version-history).
  - `read-gallery-feedback` answers an entry's public comments and issues
    as its opened card lists them (`previewRevision`, `items` with `replies`,
    `device` or `boxed` for a placed one, and the Review `url`).
    `post-gallery-feedback` adds a `comment` (default) or an `issue` with
    `flags` on the current version, at a `device` named on the top Cell's
    drawing, or answers a message by `replyTo`, as the Editor account through
    Review's own requests ([Reviews](community-gallery.md#reviews)); it
    answers `feedbackId`, `number` and `url`. A `previewRevision` older than
    the entry's is `GALLERY_FEEDBACK_STALE`. A repeated identical post
    confirms the first. Passes and resolutions stay with people in Review.
  - `list-gallery` `scope: "ai-seats"` lists every AI entry (incl. rejected,
    withdrawn) with `status` and `rejectReason`, `status` filtering; a person
    gets `AI_ACCOUNT_REQUIRED`; `status` alone is `GALLERY_STATUS_NEEDS_SCOPE`.
  - `read-project-code`/`replace-project-code`, `read-netlist`/
    `replace-netlist` use the Editor's planners with structure-revision guards.
    `read-netlist` with `rnl: true` returns the [RNL interchange file](rnl-interchange.md)
    in `netlist.text` with an empty `cells` array.
    `replace-project-code` checks `expectedProjectDigest` (SHA-256 of the
    UTF-8 `projectCode` read before editing) whenever supplied. Headless
    requires the digest. Web also confirms the entire replacement.
    Netlist replacement is limited to device names, model targets and
    parameter values; topology goes through Project Code or transactions.
  - `list-projects`, `list-cells`, `import-cell`
    (`importMode: "project-local-copy"`, needs `expectedStructureRevision`;
    repeats report `already-imported`). Failures carry `recovery`: `sign-in`,
    `refresh`, `fix-input` or `retry`.
  - Scopes: Cloud Cell ops `project.import`; code reads `project.download`;
    writes their Circuit edit scopes; Gallery reads `circuit.snapshot`;
    publication and feedback posts `gallery.publish` (no edit scope implies
    it). No second Cloud
    store or write path.
- No arbitrary host files or code execution; authored SPICE runs only in the
  isolated executor.

## Model sources

`apply_model_source` accepts native `spice`/`spectre` owners with optional
`transform.language`/`transform.process`; GUI and Agent share one converter,
dependency validation and atomic Apply; saved drafts may keep a distinct
language. File Resource spans with
`derived:true` and `sourceLength` navigate to the native owner and never
authorize byte-reverse edits.

## Acceptance

Generated JSON Schema/OpenAPI match the runtime schemas; contract tests cover
auth, version rejection, capabilities, topology, edit parity, request-ID
binding, revision conflict, render bounds and File Resource approval.
