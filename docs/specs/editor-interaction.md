# Editor Interaction

Status: `accepted`

Primary owner: `apps/editor`

The editor is a direct-manipulation client over one current `SchematicDocument`.
Human and Agent mutations share the Edit Engine, revision, validation, undo,
rendering and recovery.

## Components and interface markers

- Library, `I` and **Place Cell** are views over one editor-local insert
  controller (`all` picker, `cells` picker, or a chosen Symbol) delegating to the
  component, Cell, Cell-Pin, external-master or VDD-rail planner, or activating
  an editor tool. It adds no Project type, Edit Engine operation or Agent endpoint.
- The Library panel searches **Official components** (the built-in catalog) and
  one component fold below it: **Community** on the Web, with
  [**My components**](symbol-dsl.md) inside it, or **My components** on the
  desktop. The fold starts shut and loads only once opened or searched;
  pointing at its header starts loading its code, and the public catalog does
  not wait for the account. Edit's command opens it and focuses the search.
  Fold headers stay against the panel's top edge while their lists scroll,
  with a category or **My components** header just below.
- A component row places on click or Enter, or once where a drag onto the
  canvas ends. Its commands open from **⋯**, right-click or the Menu key;
  **Details** shows its large preview beside the panel. One author's
  records of one name share a row whose count lists them. The fold reads its
  catalog again when an editing session ends, when Edit's command reopens it
  and when a placement finds its record changed.
- `I` lists the components a Project holds under **In this Project**, by their
  own names.
- A Cell placement shares cursor preview, snap, rotation, mirror and cancel with
  Symbols and creates one typed subcircuit Instance through a Project structural
  transaction. `Xn` is its Netlist Reference. Internal Cell displays follow
  [the placement label rules](names-and-labels.md#placement).
- Hollow `port` (**Cell Pin**) and filled `port-filled` (**Bias Voltage Port**)
  are formal terminals sharing storage and planner; pin `P` is an ordinary
  terminal. Placement atomically creates the Instance, membership and one
  ordered Cell terminal, so callers see it without an expose step.
- New Pins allocate `Vinp`, `Vinn`, `Voutp`, `Voutn`, then `Vin2p` … `Vout2n`;
  Bias Ports `VB1`, `VB2`, …; a named contact or explicit text wins; direction
  starts `passive`. Duplicate names are valid; placement and rename change only
  the selected Pin (never attach, merge or sync).
- **Enter Cell** opens only a hierarchical Instance. A Pin shows only its
  terminal-name annotation; direction lives in Cell properties. Caller
  reconciliation compares the name projection before/after, does nothing while
  the old-name group survives, and never merges caller Nets.
- Delete reuses the instance/route deletion proposal. A run that only tapped the
  deleted part (through bends joining nothing) goes when it ends at other wires,
  another deleted pin or the open; one reaching another part's pin stays open
  there; labelled runs and Power Rails stay. Retained geometry gets Junctions;
  memberships, NoConnects, owned labels, layout references and the Instance go
  in one transaction.

## Component property code

**Properties** shows a component as strict JSON: `placement` (`coordinate`
`[x, y]`, `rotation` in 45° steps, `mirror` `none|horizontal|vertical|both`),
`appearance.color`, `display`, `displayName`, `parameters`, `netlistName`,
`netlistTarget`, optional `symbol` and `signalFlow`. The selected Instance's
JSON opens above its other controls, after [Bulk](#mos-bulk). **Instance
group** shows the member count and identifies the selected member by reference
or, if absent, by ID. Open it to inspect, locate, place or connect members.
Opening the section adds no circuit history entry.

- Below the JSON each other setting is one row; settings of several rows fold
  after the rows.
- A Cell instance's overrides are its JSON `parameters`. Its **Cell** row opens
  the Cell's sheet, where the block's size and each pin's side and offset are
  fields; Properties keeps only the block's **Symbol layout** row (pin pitch
  `20` / `40`, **Pack pins** and **Edit on canvas**).

- A two-terminal switch, chopper or SPDT shows `control` instead of `displayName`:
  the clock phase its name label names, written as a name (`Φ_1`; `Φ_A_bar`
  draws Φ̄_A), or `null` for its own name. Writing it rewrites the label and
  keeps it shown or hidden as `display.visualAnnotation` says, so a phase drawn
  once over ganged switches can stay one visible label. A switch with a CTRL pin
  is wired instead. The Agent's `set-switch-control` plans the same edit.
- `displayName` is visual and may differ from `netlistName`. Valid code plans the
  existing typed edits as one transaction (a target switch composes the
  structural planner); unknown keys or invalid values reject without change.
  `parameters` are raw strings; empty or removed keys unset.
- Initial values: R/C/L `1k`, `1p`, `1n`; T-coil `L1=1n L2=1n K=1 CB=1p`; XFMR
  `Lp=1n Ls=1n K=1`. Their `display.parameters` switches each control one live
  label; clearing a value hides it.
- Colors show as `[R, G, B]` but persist as hex; `"auto"` inherits foreground.
  The **Body fill** control offers Transparent, Document background, and
  Custom color for Symbols with a declared closed body. Differing modes or
  colors display **Mixed**. One change applies to all selected eligible
  Instances and replaces their legacy backgrounds. Shapes use
  `appearance.fillColor`.
- `symbol` offers only pin-compatible variants; `signalFlow` owns formula
  overrides. `placement: null` is refused for drawn devices.
- Units, selectors and switch/rotate/mirror/color buttons are decorations, never
  document text; they edit the same draft and are disabled while it is invalid.
  Mirror buttons never rewrite `rotation`. Enter applies; Shift+Enter breaks.
- A MOS `display.parameters.m` switch notes "in W/L" or "hidden by W/L" while the
  W/L shows; an unset m has neither.
- Invalid drafts keep the last accepted canvas (**Discard draft** restores it);
  external undo syncs without replay; **Defaults** reloads parameter,
  orientation, color and formula defaults, keeping coordinates, names, target,
  display flags and unknown overrides. Selection changes never carry a draft.
- Rectangle/circle **Border** and **Fill** are independent; **Bring to front**
  keeps the interior selectable, **Send to back** leaves only the border as hit
  target. Both are undoable.

### Drawn and unplaced Instances

- [Project file placement repair](edit-engine.md#edit-rules) uses the default
  designator and value displays.
- The **Placement Tray** lists unplaced Instances that need their own drawing
  (older sessions, Agent `unplace` or `reset-placement`). Drag a part, place
  it with the cursor, or use **Place all** for a starter grid. An unplaced
  Instance keeps its labels for when it is drawn.
- MOS placement fills the target's editable width, length, finger count and
  multiplier. A generic MOS starts at `W=1u`, `L=150n`, `NF=1`, `M=1`.
  Values supplied at placement or edited in Properties override the target
  model. To use an automatic value as an override, press Enter in its value.
  Model and Process selection preserve supported overrides. Selecting a
  reviewed model drops automatic values that differ from its defaults.
  Clearing a field or restoring model defaults removes its override.

### MOS bulk

- `nmos`/`pmos` default to `textbook-3terminal` artwork but keep D/G/S/B; body
  resolution follows [connectivity](connectivity-and-routing.md#mos-bulk).
- Cell Properties lists Auto and explicit Logical Nets by name and scope. Its
  `bulkDefaults` code writes a Net as listed and also reads a Net ID.
- Bulk shows where export puts the body, by Net name or printed node, never a
  named Net's ID, and its source, including a supply added by
  [export](netlist-export.md#implicit-supplies-and-mos-bodies). A placed MOS
  offers Draw or Connect.
- Bulk's source opens Set body Net. One edit ties every selected MOS whose
  artwork does not draw B, and whose B owns no bulk route or NoConnect, to the
  Cell default or a listed named Net. A body already there stays unedited.
- A bulk route inherits its MOS color and offers a bulk delete.

## Formula-capable behavioral blocks

- Integrator (`1/s`), Unit Delay (`z^-1`) and Discrete-Time Integrator
  (`z^-1/(1-z^-1)`) are presets of one Transfer Function presentation;
  Transconductance (`g_m`) has adaptive single-input and fixed differential forms.
- `_` and Unicode subscripts render as SVG subscripts at one 12-unit size;
  fractions do not shrink. Adaptive frames grow on the 10-unit grid (authored
  sizes are minimums) and drive endpoints, hit bounds and default labels.
- Formula, coefficient and size are schematic-only; behavioral blocks need an
  explicit implementation mapping to netlist.

## Supplies

- Ground is `ground` on pin `0`, reusing the global ground Net. VDD Power and
  Named Ground (Library tile `VSS`, beside Ground) place a local formal Cell
  Pin, `VDD` or `VSS`; Properties can make it Global or rename it (`AGND`).
  A Named Ground's name stands centred beyond its bars, away from its pin, and
  follows it as it moves or turns.
- Power Rail: preview follows the pointer, the first click fixes an end, the
  dominant axis picks direction, the second click creates the rail per
  [connectivity](connectivity-and-routing.md#rails-and-supplies) with its label
  as formal terminal owner (or keeping an existing Global supply). Its artwork
  is preview-only; it creates no VDD Instance and exits placement.
- VDD Power, Named Ground and Power Rail labels store the V_DD look as their own
  `formatOverride`; the name keeps its spelling (`VDD`). Typing renames exactly,
  keeping the look for `V`-led names; restyling never renames.

## Interaction states

One canonical reducer owns the canvas: `Idle`, `SymbolPlacement`,
`VddRailPlacement`, `CopyPlacement`, `SelectionMove` (`M`/`Shift+M`), `Wire`,
`NoConnect`, `Drawing`, `CellSymbolLayout`.

- Box selection, drag-move, pan and text editing are bounded gesture owners
  cancelled at every reset boundary; no transient state lives in parallel React
  flags. Arbitration reads the reducer's synchronously advanced state, so
  `Escape -> C` works within one render batch.
- Escape, Document switch, Project replacement, Clear Canvas, restore, Agent
  focus reset and opening `I` share one cancellation boundary.
- Same-tool activation is idempotent; another creation tool replaces the
  interaction atomically. Selection commands never act on a stale selection
  beneath an interaction; Undo/Redo may cancel a snapshot-dependent one.
- During placement `R` turns 90°, `Shift+R` mirrors left/right, `Ctrl/Cmd+R`
  top/bottom; later copies inherit it.
- `T` opens a box to write in. Enter then carries the text to the pointer, and
  a click places it. A press on the canvas while the box is open chooses the
  place instead, the box keeps typing, and Enter places the text there.
- Polyline: click vertices; double-click/Enter finishes; clicking the first of
  ≥3 vertices closes it; files keep the free-arrow path representation.
- Drawn objects use the annotation pitch (1, 5 or 10; default 5), except
  rectangles, which round to the electrical grid so wires can meet their edges.
  Rectangle side handles move one side (dragging past flips); corners draw on
  top.
- Reference labels keep four units between their ink and the symbol ink, at
  whole-unit coordinates; eight 45° turns restore them.

### Drawing toolbar

- Save (when Cloud or local file saving is available), Undo, Redo, Wire, No
  Connect, Text and the annotation menu are icons with accessible names.
  Save, Wire and No Connect show a tooltip at once on hover or focus.
  **Shelf** on the Web shows “Browse and organize your saved circuits”.
  Other labelled buttons show a tooltip with their label only when a
  narrow window hides it.
- **Shelf**, **Hierarchy** and **Objects & layers** share the Library dock. Each toolbar
  toggle opens or collapses its own panel. Compact layouts make room for the
  side the user opens.

### Panels and dialogs

- Properties puts the selection first and provides a disclosure for Document
  settings below it. The component code keeps long JSON within the dock.
- Sim Code reports loading as soon as it opens and keeps the full run status
  readable at the minimum dock width.
- A lazy modal shows a loading dialog. Keyboard focus enters the top modal,
  cycles within it, and returns to the opener when it closes.

### Cell symbol layout

- The canonical session pins a definition and invoking occurrence by identity,
  with internal pin selection and one active gesture. Blank clicks clear only
  that selection; Properties visibility and camera changes preserve the session.
  Parent objects cannot acquire movement while it owns the pointer.
- Eight screen-sized grips move their own edges against fixed opposite edges;
  the Symbol origin and every occurrence placement stay fixed. Rotation and
  mirror use the normal inverse transform. Limits appear before release.
- Additive clicks and window/crossing frames select pins. Automatic side pins
  default to a 20-unit pitch, 10 units from corners; **Pin pitch** (`20` / `40`)
  sets the active pitch. Same-side groups preserve order and spacing while
  moving (snapping multi-pin drags to the chosen pitch; single pins move on the
  10-unit connection grid) or switching sides; mixed-side drags use each edge's
  tangent. **Pack pins** closes gaps on the selected pins' side(s) (or all sides
  when none are selected) at the chosen pitch and shrinks the fitted body axis.
  Explicit side arrangement previews its order. Arrow keys nudge on the
  connection grid; equal spacing keeps outer pins.
- A geometry proposal checks the whole selection before one Project commit;
  occupied/out-of-body results reject without moving unselected pins. No-op,
  stale and cancelled gestures add no history; one Undo restores all callers.
- Done or idle Escape exits. Drag Escape, pointercancel and capture loss cancel
  only that gesture; established Document/Project reset boundaries cancel it all.
  `W` with one selected pin starts the existing Wire at that occurrence; any
  other pin count stays in layout and asks for one pin.

### Wire

- Wire defaults to orthogonal; middle-click or `/` cycles the unresolved leg
  through orthogonal, octilinear and free ([routing rationale](../adr/routing.md));
  F3 sets corner order; choices persist. Backspace removes the last authored step.
- A wire is the gesture that drew it: pins never push it outward; runs over
  unrelated symbols stay; a visible pin on the path is an intentional contact.
- Without an ordered corner, a fresh orthogonal connection avoids a leg inside
  the tapped conductor or over another pin of its part: compiled corner, else
  the opposite, else one extra turn. A wire from a Junction keeps its leg.
- One target resolver serves hover and clicks: 7 document units clamped to 6–24
  screen pixels, ranked by closest conductor point before quantization. A
  captured target completes in one click; Alt suppresses capture; ambiguous
  coincident Nets need a clearer target; a Junction and its arms are one target.

### No Connect

- The toolbar icon is named **No Connect** and explained in its tooltip; the
  status bar, preview and Insert list use **NoConn**. The toolbar, Library
  tile and `I` search (`NC`, `noconn`, `No Connect`) activate the same marking
  tool, never create an Instance.
- Hover and click choose the nearest visible device terminal within 12 screen
  pixels. Ambiguous overlapping terminals are not guessed. The preview names
  the target and distinguishes connected and already-marked pins.
- Each click on an unused terminal adds the existing NoConnect declaration in
  one undoable transaction; the tool stays active until Escape or another tool.
  Repeated marks do nothing; connected pins require explicit disconnection.
- Tool exit, Document change, leaving the canvas and camera changes clear the
  hover preview. Endpoint Properties retains its existing mark/clear actions.
- Clicking an aggregate pin opens member Properties. The member picker displays
  Connected, Unconnected or No Connect; explicit expressions mark/clear a set.
  A member mark draws its full name beside the shared pin, without declaring
  other members unused. Trace member uses the existing hierarchy trace panel.

## Selection alignment

- The session-only **Selection Filter** is one `SelectionPolicy` consulted by
  every acquisition surface; changing it drops disabled classes from the
  selection. It never affects drawing, probing, visibility, connectivity,
  movement closure, Search or diagnostic navigation.
- Click replaces the selection. `Shift`/`Ctrl`-click toggles membership.
  Right-clicking a selected object keeps the mixed selection.
- The canvas menu groups applicable commands under **Arrange**, **Transform**
  (rotate and mirror), and **Align**. Properties, Copy, Delete, Edit Component
  Definition, Enter Cell and Couple inductors are top-level when applicable.
  Hover, click, or press `→` or `Enter` on a group to open it. `↑`/`↓` move
  within the current menu, and `←` or `Esc` in a submenu return to its trigger.
- Hit testing skips objects under an opaque region before applying selection
  priority. Repeat `Alt`-click to cycle through candidates at the same point,
  including covered objects.
- The Align menu accepts placed Instances, selected annotations and movable
  drafting objects. An anchored label selected with its host follows the host
  once. Distribute needs at least three participants and spaces their edges
  evenly along the chosen axis within the placement grid, keeping the two outer
  objects fixed. Each alignment or distribution records one undo step.
- With the selection tool and canvas focus, a direction key moves the selection
  by one movement grid step. Empty selection pans the view. Holding the key
  previews successive steps and release commits one undoable move with the
  pointer move's routing rules.

### Objects and layers

- **Objects & layers** lists the current Cell's paint order from front to
  back, including electrical drawing and circuit marks. Expand an Instance
  for its internal formula, Pins, and owned annotations. A separated annotation
  keeps its actual place in the list and can also be reached from its owner.
- Click a row to select it, or use the same additive modifiers as on the
  canvas. Selecting a Layout Group member from the panel selects its drawable
  members. **Locate** frames the target in the visible canvas. A covered
  selection shows its outline above the drawing. Open an internal formula
  or double-click an editable text row to edit it in place.
- Use the panel or the canvas menu's **Arrange** submenu to bring to front,
  move up, move down or send to back. The corresponding chords use
  `Alt+Shift` with `Home`, `↑`, `↓` and `End`. Drag a row above or below a
  target to place the selection there.
  Each edit uses [the same transaction](edit-engine.md#edit-rules) and
  one Undo. Changing the drawing during a drag invalidates that drop.
- A Pin row locates its real endpoint. While wiring, choosing a Pin in the
  panel targets it explicitly. Pointer snapping and automatically connected
  contacts use the same visible geometry in previews and commits.

## Movement closure

- Each move derives one transient stable-ID closure; the Edit Engine's
  `planRoutingTransform()` owns preview and commit. Handlers never invent a
  follow set.
- Snap targets exclude the moving closure; capture is bounded by half a grid
  step; exact contact may add connections at a retained landing but never move it.
- `M` translates with internal conductors and stretches boundary Routes.
  `Shift+M` and Ctrl/Cmd-drag on a single part leave all wires: each routed
  terminal becomes an open Junction stub, then `disconnect_endpoint`, and a pin
  set directly on something staying (a ground marker on a source) lets go of it;
  geometry stays byte-identical. Ctrl/Cmd-drag on a selected region carries
  internal Routes, Junctions and their labels intact while detaching only
  boundary connections onto stationary stubs and partitioning shared Nets; a
  stationary Ctrl/Cmd-click still toggles the clicked member, and macOS
  Control-drag never opens the canvas context menu.
- Selected Instances carry wiring whose terminal ends all move. A Junction
  touching a stationary pin counts as a fixed end. A crossing marquee can
  select a lead while leaving its far branch with the unselected wiring.
  The lead stretches at the moving end. Explicitly selected Junctions travel.
  A selected loose Route moves with both loose Junctions. Wholly selected
  Power Rails translate or turn whole, while partially selected Power Rails keep
  their line and slide selected taps or pushed free ends along their axis
  ([connectivity authoring rules](connectivity-and-routing.md#authoring-rules));
  other connected Routes stay; anchored annotations follow; free ones move only
  when selected. Followers move once with their owner; locked text stays;
  route-anchored DraftText cannot leave a stationary Route.
- One gesture session freezes source, closure, route facts and snap targets;
  members share one grid-disciplined displacement keeping fine offsets. Preview
  frames project geometry without revisions; release runs the strict
  transaction once. Frame caches key on exact sub-pixel input and the canvas
  mapping; Alt at click is carried into planning.
- Engine instance-follow is the single-instance fallback and agrees on internal
  wiring (a component whose pins slide together travels whole).
- `C` is modal copy placement with one preallocated clone mapping; Delete turns
  the visual selection into one graph deletion plan. Locked drawings and texts
  it names stay and the status counts them, and a locked text keeps the
  selected wire it stands on; a selection of only locked ones deletes nothing
  and menus offer no Delete for it. A deletion whose closure would take a
  locked text deletes nothing and says so. Only Unlock frees them.
  [Project-aware copy](#project-aware-copy) owns copy identity.
- Marquee: left-to-right is window (fully contained; Routes need their whole
  centerline), right-to-left crossing; a Junction is its point; Route tests use
  actual segments; native text selection is suppressed.

## Selection rotation and mirror

- `R`, `Shift+R`, `Ctrl/Cmd+R` and the menu turn or mirror the selection as one
  drawing about one pivot/axis without changing connectivity; the movement
  closure decides what travels. If nothing can move, the status says why.
- The pivot/axis passes through selected Instance positions, else carried
  Junctions, else selected boxes (on a half-grid line for mirrors so mirroring
  twice restores).
- Glyphs never mirror: text boxes reflect and `start`/`end` swap along the
  reading axis; Route labels keep `t` and take the mirrored side; a part's
  grouped name/value stay a group (name first); arrows keep their head end;
  attached ends mirror their offset. One undo; Agent `transform` mirror without
  a centre takes the same path.
- Rotating (`R`) applies screen-space clockwise rotation (including mirrored
  parts), preserves side-seated part name/value groups (name over value) on any
  side, carries route-anchored, Junction-anchored, free and drafting labels
  around the shared pivot with upright wire clearance, and switches lone free
  drawing text between reading across and up the page.

## No-reroute movement boundary

- Transient intents (`move-selection`, `stretch-segment`, `move-loose-route`,
  `move-power-rail`, Route and rail endpoint resizes) compile to existing typed
  edits; none is Project data, Engine command or Agent API.
- No movement searches for a path: internal Routes translate by one delta; a
  boundary stretch changes only geometry next to the moved end (or adds one
  elbow).
- A selected ordinary wire offers midpoint grips on each movable segment and
  endpoint grips on both ends. A dragged 45° segment moves along the pointer's
  main axis (switching axis rather than folding back); legs along it lengthen
  without folding, legs across it travel; pins are reached by a jog on the
  pin's perpendicular; slanted neighbours travel, never bend.
- Folding a wire back on itself or touching an adjacent `locked`/`trunk` segment
  refuses; a drag moving nothing records no edit. Wholly selected rails translate
  whole; rail grips and partially selected rails resize or slide taps along their
  axis.
- Hit ranking prefers symbols, Routes and Junctions over labels; sole hits, Alt
  cycling and double-click reach labels.

## Coordinate normalization

- Previews may hold floats; every committed point snaps to the Document grid; one
  grid-aligned camera normalizer serves fit, zoom, pan, focus and Agent focus.
- Fit and a navigation's focus (Find, diagnostics, trace) frame their target in
  the canvas the edge docks leave visible; a focus that opens Properties frames
  again once the dock is drawn.
- The status bar reads out drawing coordinates and, while dragging, pointer
  displacement from the press. Clicking the zoom percentage fits the drawing.
- Two touch contacts pan with their midpoint and zoom around it. When the second
  contact lands, the camera takes the current touch sequence until all contacts
  lift. A Wire started before that sequence remains available for the next tap.
- Frame-zoom: right-drag on empty canvas or Alt+left-drag; it never touches the
  revision; a press within one grid cell stays a click.
- Escape cancels without mutation; a committed gesture is one transaction;
  contacts follow the [connectivity authoring rules](connectivity-and-routing.md#authoring-rules).

## Project-aware copy

- `C`, copy/paste, Gallery insertion and Agent copy share one Project-aware
  planner with the same contact and Reference rules. A copy in hand survives tab
  switches and is re-prepared for the target. Gallery inserts the top Cell body
  with child Cells as dependencies without replacing the Project.
- The transient capsule carries the selection, Cell parameter context, external
  interfaces, child-Cell closure, symbol-library identity and source-file
  records (provenance only); a complete Cell also carries its bound source
  folders. Results, model bytes and unrelated Cells never travel.
- New IDs always; a Reference is kept when free, else the next free one. Net and
  Pin names stay exactly as authored, even on collision; no `_copy` suffix.
  Labels keep RichText, typography, color and offsets.
- A lone Net Label dropped within the Net Label tool's capture radius of a wire
  attaches to it (one undo); elsewhere it stays free.
- Text spelling the Reference follows the new Reference; other text stays; a
  hidden Reference stays hidden; a VDD marker carries a label only if its source
  showed one.
- Equal names resolve to one Logical Net; behavioral references to renamed
  instances reject. External definitions are reused by validated interface and
  presentation; incompatible same-name definitions or defaults reject before
  placement. Child imports share one immutable source snapshot.
- A group carries its internal wires. A single part leaves its dangling wires.
  Selected wires travel alone with free ends. Picking any Power Rail segment
  copies that continuous rail once with its taps, label and supply name.
  Unselected branches and separate rails stay behind.
- A copied MOS body uses its copied Net or the destination Cell's body default.
  Pasted back into its own Cell, a body that sat on that Cell's default
  follows the default rather than the copy of its Net, unless a copied wire
  draws it. Whole-Cell composition keeps bodies as instance-owned
  connections.
- Undrawn pins travel with their Net. A Properties-only PDK substrate whose Net
  stays behind takes the destination Cell's
  [substrate default](netlist-export.md#substrate-and-negative-supplies) when the
  source Net matched the source Cell's default. Resolve the default after paste
  contacts settle. An omitted off-default tie stays open for an explicit choice
  in Properties. Necessary names owned outside the selection get copy-owned
  labels.
- Grids must match. Differing style defaults make each copied object keep the
  source factors as `documentStyle` ([file format](project-file-format.md));
  a different style profile refuses.
- Planning never writes the Project; placement rechecks and commits
  dependencies, instances, wires and interface updates as one undo; rejected
  copies leave nothing.

## Text and presentation

- Every visible editable label is one persisted RichText annotation; nothing is
  synthesized from IDs.
- Defaults: instances get `instance-reference`; internal Cells their Cell/master
  name in the Reference slot (following renames unless customized); external
  subcircuits also below the Reference; a Library part bound to a Cell or
  external subcircuit (`set-model`, Properties model) the definition's name
  below its own, removed when cleared; Cell Pins `cell-terminal-name`; values
  `instance-value` when requested.
- Editing an unaliased name renames `Instance.reference` with the same prefix and
  case-insensitive uniqueness validation as **Netlist Reference**.
- **Use display alias** keeps literal RichText on the same Annotation. Text that
  cannot be the netlist name (not portable, wrong device letter, another part's
  Reference) checks it automatically and keeps the Reference; unstyled aliases
  draw in Reference style. When that other part already shows this part's
  Reference as its alias, the two References are exchanged in one edit instead. Unchecking restores the binding in the name's
  standard look, keeping position, size and color; the toggle is undoable. Copies:
  following labels update, aliases copy exactly.
- A Net label that claims its Net's name has the same toggle (Agent
  `set-display-alias {annotationId}`); emptying its alias is refused. Renaming
  the Net from its wire keeps the alias; Agent `set-net-label` writes the
  label's text as the name.
- Batch `name` on several parts: the part already named keeps it, else the first
  that can take it is renamed; others show it as an alias. A Pin never takes
  another Pin's name. One transaction.
- Cell Pin character edits rename the terminal; formatting-only edits store a
  same-text `formatOverride`; Pin aliases are drawn by the parent pin; a Pin
  label still showing its name rebinds on rename.
- Hiding sets `visible: false` (skipped by render and hit tests, recoverable). A
  part's name and value are one group on their side: hiding one moves the other
  into its row; hand-moved labels stay.
- A name or value switched on where a wire or part runs through its default row
  is arranged clear in the same edit; a label a person placed stays.
- A shown value or parameter whose field is emptied draws nothing and stays
  switched on.
- `Value` projects MOS `W/L` as a stacked fraction and passives/sources their
  scalar, upright bold in authored spelling, no invented units; checking it
  commits typed parameters in one transaction. The Edit Engine refreshes
  non-hand-edited values; value anchors keep offsets through moves and files.
- A route-anchored Net label dropped within 20 units along its Route re-anchors
  there; farther it becomes free but still names its Net.
- A new Net Label (`L` or naming a Wire) sits above a horizontal segment with its
  lowest ink 4 units clear (up to a grid step) or right of a vertical one;
  preview equals commit. An Agent label at an unclear spot on an open-ended
  segment moves to the clear open end, else slides a grid step at a time to the
  nearest clear spot, else takes the nearest clear spot on its Net's wires
  within eight grid steps (either side of a vertical run), else stays.
- Selected labels (and a lone selected part's) draw a tether to their owner.

### Text authority and formatting rules

| Text on canvas           | Authority                         | Text edit                                   | Formatting-only edit                                |
| ------------------------ | --------------------------------- | ------------------------------------------- | --------------------------------------------------- |
| Following instance label | `Instance.reference`              | Renames the Reference (validated)           | Same-name `formatOverride`; binding stays live      |
| Instance display alias   | Annotation `content`              | Alias only                                  | Alias only                                          |
| Cell Pin label           | Formal terminal name              | Renames the declaration, reconciles callers | Same-name `formatOverride`, projected to parent pin |
| Cell Pin display alias   | Annotation `content`              | Alias only; Pin keeps its name              | Alias only, drawn by the parent pin                 |
| Net or power label       | Its name claim or formal terminal | Owning Net/terminal rename path             | Keeps the name, stores presentation                 |
| Net label display alias  | Annotation `content`              | Alias only; its claim keeps the Net's name  | Alias only                                          |
| Free drafting text       | Drafting `content`                | Drawing only                                | Drawing only                                        |

- [Names and labels](names-and-labels.md) owns typography and drawing-wide
  formatting. Text edits rename exactly as typed; style never renames.
- Standalone `+`/`−` marks are fixed strokes centred on their anchor, with no
  text bounds or editor.
- Text color Auto removes the annotation's `textColor` (instance text inherits
  the Instance foreground, others the Document profile).
- The RichText editor inserts `fraction` runs (SVG bars); bound names take none.
- Symbol body text is an editable label: body words (ADC) default upright,
  single-letter quantities (A, A_v) italic; a differing look is stored beside
  the text and removed when restored; compact syntax (`z^-1`, `g_m`) still draws.
- Formulas (MathLive plus LaTeX) validate against the Analog Canvas math profile
  and replace the document with one atomic formula. For bound Net/Pin names a
  formula compiles to RichText only when its flattened characters equal the name;
  otherwise it is refused. Device annotations accept any profile formula.
- `\phi`/`\Omega` + Space becomes the Greek letter.

## Project sessions

- Project renames (tab double-click, or the floating Project Info window;
  a Cell is renamed in the hierarchy tree or Cell properties) commit only
  a changed nonempty name, ≤120 characters (longer old names are never
  truncated). Renames mark dirty but never save, rebind or republish.
- Tab menu: Close, Close Others, Close All; dirty tabs need one decision; Close
  All leaves one blank tab.
- Opening, activating and replacing are distinct session operations, not
  Document edits. Activation keeps every tab's controller and undo; discarding
  dirty work needs a decision; a recovery write is not permission. Candidates
  are validated before installation.
  [Persistence](persistence-and-recovery.md#browser-window-workspace) owns
  refresh restoration.
- Dirty detection covers `structureRevision` and every Document revision against
  the last acknowledged Cloud baseline. **New Project** creates one empty Main
  Cell. Opening a Cloud Project binds id and revision; importing does not.
  Export and backup never move the baseline.

## Cell reset lifecycle

Resets are Agent commands through `transact_document` (inactive Cells allowed),
one undo, reporting the exact affected count (also in dry run).

- **Clear Drawing** removes Route geometry and drafting objects, keeping
  Instances, Nets, Junction topology, ports and semantic annotations.
- **Reset Cell Placement** returns Instances to the tray and removes Route
  geometry and placement constraints; the next open redraws them.
- **Reset Cell Body** keeps only formal terminals, their markers, Nets and
  annotations, so callers keep the pin contract.
- **Delete Cell** applies only to a non-top Cell with no callers.

## Files, recovery, and replacement

- Open, example load, restore and approved staged import replace the tab through
  one replacement boundary (not an Edit Engine transaction) that cancels pending
  recovery and ends the Agent session; files are upgraded
  ([file format](project-file-format.md)) and marked as needing save.
- Selection, viewport, tool, previews, Agent tokens and approval UI never enter
  Project JSON; recovery runs only after a transaction or replacement and stores
  no bearer token.
- With unsaved work, Back, Refresh and close use the browser leave prompt; New,
  Open, Revert, restore and staged replacement use one in-app dialog whose Cloud
  limit is the shared limit the Shelf counts. Startup recovery never silently
  replaces the Project. Same-site product links go through this guard without a
  second native prompt.
- Leaving (leave prompt, product links) skips a drawing under three authored
  objects; replacing asks at any size, since the tab's Undo goes with it. A
  Gallery or exported copy of exactly these bytes needs neither.

## Agent semantic control

API 3.0 may advertise `semanticControl`: select a locator, highlight a Net,
activate/fit a Cell, clear focus. No pointer events, keys, CSS, selectors, DOM
queries or zoom matrices; it never changes revision, topology hash, history,
recovery or export.
