# RNL Interchange

Status: `proposed`

Primary owner: `@icm/rnl`

RNL (rich netlist, [rich-netlist/rnl](https://github.com/rich-netlist/rnl))
records how a circuit is drawn as statements in the comments of its SPICE or
Spectre netlist. This contract covers the editor's RNL export formats and RNL
import. The netlist they carry follows [netlist export](netlist-export.md);
the RNL language and its runtime belong to rnl.

## Rules

### Language

- The editor writes and reads the RNL language 0.4 only (`@VERSION("0.4")`),
  with the standard series 0.4 and `analog-canvas-extensions` 0.7, a package
  of that language
  ([decision 0017](https://github.com/rich-netlist/rnl/blob/main/docs/decisions/0017-isolate-language-0-4-packages.md)).
  It draws nothing of earlier languages or package versions; their circuits
  still come in.
- The version line, `packages/rnl/src/rnl-version-line.json`, holds the
  language, the standard series, the first rnl release whose tools and RNL
  Skill read that language, the published specification release, and the
  runtime with its provenance and previous version. The adapter, import
  diagnostics, scripts, and generated MCP guide read that record.
- The language Analog Canvas reads and writes must be one the released rnl
  tools read, the released RNL Skill teaches, and the normative specification
  covers. Analog Canvas moves to a new language together with an rnl release,
  and the circuit of a file of the language before still comes in.
  `pnpm rnl:reconcile` names a broken version line first.

### Dependency

- The rnl runtime (`@rich-netlist/runtime`) writes and reads every RNL
  statement. The editor sends edit-transaction operations and reads runtime
  snapshots. The editor loads the WebAssembly in a Worker on demand. The
  optional headless workspace loads the same core in-process on demand.
- The runtime is an rnl release from npm, named by its exact version and
  pinned by the lockfile's integrity; its SHA-256 must be the one the GitHub
  release `core-v<version>` lists in SHA256SUMS.txt:
  `pnpm rnl:runtime:vendor -- --npm <version>` checks and records it. Before
  a release reads the language, the runtime may be the package built from
  one commit of rich-netlist/rnl `main`, vendored as
  `packages/rnl/vendor/rich-netlist-runtime-*.tgz`: the package upstream CI
  built and tested from it (`core-npm` of the nightly or a pull request's
  core checks), never a local build;
  `pnpm rnl:runtime:vendor -- --commit <sha>` records the run.
- WebAssembly stays in the editor and optional headless workspace. The
  headless asset carries the pinned runtime, its license notices and the
  Canvas package. The Worker API and base MCP connector consume the pure
  packages (`@icm/netlist`, `@icm/symbols`, `@icm/derived`).
- Upstream decisions this contract follows: Analog Canvas stays compatible
  with RNL and is no RNL editor — it reads RNL into its own format and writes
  it anew on export
  ([rnl roadmap](https://github.com/rich-netlist/rnl/blob/main/docs/roadmap.md));
  public packages come from an immutable catalog
  ([decision 0012](https://github.com/rich-netlist/rnl/blob/main/docs/decisions/0012-public-packages-use-an-immutable-catalog.md));
  core, Viewer and language release independently
  ([decision 0013](https://github.com/rich-netlist/rnl/blob/main/docs/decisions/0013-independent-release-lines.md)).
- Each runtime or package upgrade is one pull request that states the
  versions, the type and behavior differences, the rnl-benchmark L1/L2/L3
  before and after, and the rollback drill: the RNL suites on the combination
  before (`pnpm rnl:runtime:vendor -- --restore`, which a second run undoes)
  and which files the upgrade writes that the combination before cannot read.
  `pnpm rnl:reconcile` reports, never blocks, where the editor is behind
  upstream, weekly on #2102 (`.github/workflows/rnl-reconcile.yml`). The
  benchmark harness is
  `apps/editor/src/features/netlist-export/rnl-benchmark.test.ts`, skipped
  unless `RNL_BENCH_CORPUS` names the
  [rnl-benchmark](https://github.com/rich-netlist/rnl-benchmark) corpus.
- Without the runtime, the RNL formats say so and copy nothing; the other
  formats are unaffected.
- The Canvas package is supplied explicitly, at a private virtual path, in
  `files` and `pool` for every build, snapshot and rebuild; write and catalog
  also receive its `package_dirs`. The adapter preserves the caller's files,
  includes and search order. One fetch serves the shared Worker; fetch
  failures identify the package and can be retried.
- The one Canvas version the editor ships is locked by name, version, URL
  and raw-byte SHA-256 against the public
  [package catalog](https://rich-netlist.github.io/rnl-packages/catalog.json).
  Refreshing the vendored asset rejects changed catalog records or byte hashes.
  Web and desktop builds verify and ship those bytes as local Vite assets;
  runtime loading verifies them before decoding, without contacting the catalog.
  The static shell caches the same-origin hashed packages, Worker and WebAssembly
  after use; package reloads refresh cached bytes with an offline fallback.
  Imported package files remain outside that cache.

### Export formats

- The Netlist panel offers `SPICE+RNL` and `Spectre+RNL` beside `SPICE` and
  `SCS`. They print the same circuit with RNL records added; `SPICE` and `SCS`
  are unchanged. Another netlist dialect gets its own `<dialect>+RNL` format.
- A Project-wide RNL export also prints Cells the top does not call, after the
  top. An Agent export scoped to a Cell prints that Cell and its dependencies.
  Where an uncalled Cell calls the top,
  and so is the netlist's top in its place, the top's record names it as
  the editor's (`$CANVAS_TOP` on `#`). An uncalled Cell the
  netlist cannot print, such as one not finished, stays out, and the others
  are printed; the export names the Cells it leaves out
  (`RNL_CELL_NOT_WRITTEN`). Uncalled Cells that would add a global net the
  reached Cells do not print stay out together.
- An RNL format prints a call of an external subcircuit whose body the
  Project does not hold (a foundry's library), as the file it came from did,
  and reports it (`MODEL_LEGACY_IMPLEMENTATION_UNVERIFIED` as a warning);
  `SPICE` and `SCS` keep refusing it.
- A top an RNL import made from a file's own cards, outside every subcircuit
  (with no `subckt __flat__`), and given no pins since, prints there again with
  its drawing at the file level; Projects authored in Canvas or imported from
  plain SPICE print the same subcircuit netlist as `SPICE` and `SCS`.
- A Cell an RNL import read from a subcircuit that met ground as SPICE's global
  `0` prints so again, with no ground pin, and its calls pass it none; plain
  SPICE imports and Canvas Projects keep their `VSS` pin (netlist export,
  Ground). Like `SPICE` and `SCS`, an RNL format prints the `.model` cards of
  the imported files its parts call.
- An RNL format is read-only in the panel; Copy and Save take its text.
- Under an RNL format the panel carries an "About RNL" link to the
  introduction to RNL (<https://rich-netlist.github.io/rnl/en/>): a new tab in
  a browser, the system browser in the desktop app, which opens only its fixed
  list of links (`rnl` among them). The link is left out where the build links
  nowhere outside itself. The editor has one language, so there is one page.
- In the Web composition, **Open RNL Viewer** follows About
  RNL. It is enabled only for the current completed RNL export. A synchronous
  click opens the full online Viewer, reusing its connected tab without
  navigating away from Viewer edits, and sends the `.sp` or `.scs` text with
  the `analog-canvas-extensions` version it writes through the Viewer `rnl: 1`
  API. Both sides
  check origin, window identity, launch token and request ID. Netlist text
  stays out of URLs and upload services. Popup blocking, missing capabilities,
  import errors and timeouts are reported with retry available. The desktop
  composition omits this action.
- Bodies the netlist writes itself (ideal blocks, magnetics) print their ports
  in the terminal order of their RNL symbol: SPICE primitives in SPICE order,
  op-amps as their macromodels do (in+ in− V+ V− out), other blocks signals
  first and supplies last, transformers dotted end first. Comparators are
  drawn as `$COMPARATOR` (in+ in− out) and print as other blocks do: their
  bodies take no VSS, and the one with a numeric high level no VDD. A
  body's definition and its calls move together, so the circuit is the same;
  `SPICE` and `SCS` keep the editor's order. On import, a magnetic body printed
  statement for statement as the netlist prints it, in any port order, is that
  part and no Cell.
- A part on the project's own copy of a Library symbol, with matching pin
  geometry and device class and no block binding (including a renamed single-pin
  marker or an unmarked-polarity voltage source), is drawn as that Library
  symbol and reads back as it.
- Each part is drawn with the RNL symbol the mapping table names, from a
  standard package or, for some appearance variants, 4-input gates or
  straight 4-terminal MOSFETs, the `analog-canvas-extensions` package. It is placed at
  that symbol's registration point and turned by one of RNL's eight
  orientations. RNL's standard 4-input gates put their inputs on whole grid
  points, Analog Canvas's 0.8 apart, and its standard 4-terminal MOSFETs the
  body pin at (0, 0), Analog Canvas's at (1, 0), so its own
  (`$CANVAS_AND_4INPUT`, `$CANVAS_NMOS_4TERM` and the rest) keep each wire as
  drawn. The wide chopper, which no package draws, is defined in the file
  (`$CANVAS_CHOPPER_WIDE`) with the `$CHOPPER_SYMBOL` row's terminals, its
  pins at the box's corners, and reads back wide.
- A package symbol's pin binds the terminal of its name (9.2.4). A SPICE
  card's letter names its terminals as the standard symbols do (M1's
  `d g s b`); a subcircuit call, and a Spectre instance of a model or
  subcircuit, bind each drawn pin to the position the row's terminal order
  gives it (`@SET-SYMBOL(terminals=[[1, "inp"], [2, "inn"], [5, "out"]])`,
  11.3). A symbol the file defines binds by position. A subcircuit call that
  reorders a library symbol's pins, or calls a netlisted SPDT switch whose
  package symbol defines usage pins only, binds each pin to the position the
  call prints it at. Straight artwork is defined in the file (`$CANVAS_CALL_…`). Diagonal
  artwork keeps its package symbol and binds the printed positions by name.
  A card that prints its two pins the other way round (a coupled inductor
  starts at its dotted end) draws its symbol turned over onto itself, each
  pin where the card prints it. Import reads a call of a project Cell drawn so (a Library gate, flip-flop,
  Delay Cell, op-amp or comparator) back as that library symbol, a gate's
  pins meeting its Cell's Pins by name, only when the name, artwork and positional pins are the ones
  the export writes. A call drawn with the standard symbol of such a part (a
  gate; an op-amp's `$OPAMP` or `$DIFFERENTIAL_OPAMP_TWISTED`, as an RNL
  solver draws an op-amp Cell's call) reads back as that Library part bound
  to the Cell when each pin the symbol draws is bound to the terminal at
  which the call prints the Cell Pin that meets that pin by name (`inp` meets
  IN+), the variant chosen as for any part below; any other call keeps its
  block and warns `RNL_IMPORT_UNMAPPED_SYMBOL`. Symbol artwork, curved SVG paths included, is written exactly: a cubic leg
  as a cubic, a straight one as a cubic with its controls on the leg, a
  circular arc as an arc.
- Diamond appearances of VCVS and CCVS export as the standard
  `$CONTROLLED_VOLTAGE_SOURCE`, of VCCS and CCCS as
  `$CONTROLLED_CURRENT_SOURCE`; the card's letter (E, H, G, F) tells them
  apart on import. Default circle appearances export as `$CANVAS_*_CIRCLE`
  from `analog-canvas-extensions`. Both preserve their appearance, pin
  positions and control connections through import.
- The standard series' own symbols draw the crystal (`$CRYSTAL`) and the
  transmission line (`$TRANSMISSION_LINE`), each on the call of its body, the polarized capacitor, photoresistor and speaker (C and R
  cards), LED and Schottky diode (D cards), microphone, sine and pulse voltage
  sources and ammeter (V cards), the Shockley diode, PUT, UJT and
  potentiometer (calls of their bodies), the chopper (`$CHOPPER_SYMBOL`) and
  the crossed differential op-amp (`$DIFFERENTIAL_OPAMP_TWISTED`); import
  reads each back as that part. A source drawn with another source's symbol
  (an AC source drawn as the sine source, as the RNL solver draws one) keeps
  the waveform its card gives, its symbol's own default aside. A Spectre card
  whose name the conversion prefixed with its
  element's letter (the ammeter's `A1 … vsource` read as `VA1`) gets its own
  name back where the part as drawn can have it.
- The photodiode, current-regulative diode, thyristor,
  phototransistor, Schottky-clamped NPN and IGBT, and the fuse,
  voltmeter, DC motor, buzzer, thermocouple, noise source, antenna, shunt
  regulator, regulator, reference, solar cell and controlled current source
  have no RNL symbol yet: export refuses them with `RNL_NO_SYMBOL`.
- The MOS Varactor, which no package draws, is defined in the file
  (`$CANVAS_MOS_VARACTOR`) on the X line of its PDK device
  (`sg13_hv_svaricap`): terminals `g1 w g2 bn`, the substrate undrawn. Import
  reads it back as the MOS Varactor with that device. The varactor diode and
  MESFET are defined in the file (`$CANVAS_VARACTOR_DIODE`, `$CANVAS_MESFET`)
  with positional terminals matching their primitive cards.
- The generic impedance and two-port, which no package draws, are defined in
  the file (`$CANVAS_IMPEDANCE`, `$CANVAS_TWO_PORT`) on their call, terminals
  in their body's port order.
- Fully differential comparators, fully differential transconductors and Delay
  Cell define their exact artwork in the file
  using the runtime's `define-symbol` operation. Signals precede supplies;
  Delay Cell and fully differential transconductor retain both VDD/VSS, while
  comparator numeric-high bodies omit
  VDD and every comparator body omits VSS. RNL's standard two-terminal
  `$DELAY_CELL` is import-only. Marked, unmarked and
  input-swapped states round-trip without an external symbol-package update.
  Import recognizes the local Symbol only when its name, artwork and positional
  pins match; an edited stencil keeps the electrically imported part and reports
  `RNL_IMPORT_UNMAPPED_SYMBOL`. On a project Cell that prints their pins
  elsewhere they take a call symbol, as a gate does. Any other custom
  interface with different positional terminals refuses with
  `RNL_INLINE_INTERFACE_MISMATCH`, rather than drawing a wire on the wrong
  signal; plain SPICE/SCS remains available.
- RNL's op-amp kinds (op-amps, comparators, differential transconductors)
  draw the non-inverting input (+) on top, and a differential op-amp's
  positive output on top. An Analog Canvas variant with − on top is that
  symbol flipped top to bottom: it is written as the symbol turned by its own
  orientation after `MX`.
- RNL stands the diodes (diode, Zener, LED, Schottky, Shockley, PUT) and the
  transformer upright, where Analog Canvas lays them across: a part is
  written turned by its row's quarter turn first (`R90`, the transformer
  `R270`) and read back turned the other way.
- For a diagonal device mapped in `rnl-std-45deg` 0.4 (matching artwork or the
  shared two-terminal diagonal symbol for large inductors, simple switches and
  batteries), export uses that symbol and declares that package. The symbol carries the first
  45° of rotation. The record carries the remaining quarter turn and mirror.
  Wires bind the same electrical terminals at the diagonal symbol's pins.
  When two Canvas parts share diagonal artwork, `$CANVAS_VARIANT` preserves
  which part was drawn.
- A block's VDD and VSS are the terminals `vp` and `vn` of its row. A block
  shown with its supply pins is written as the standard `*_SUPPLY` symbol
  that draws them where Analog Canvas does (the differential op-amps,
  transconductors, ADC, DAC, buffer, inverter, D flip-flops), a − on top
  one as its `*_INVERTED_SUPPLY` symbol, which keeps VDD above and VSS below;
  import reads each back in its supply-pins variant, the wire on a supply
  pin included. Elsewhere its RNL symbol draws no pin for them: the
  single-ended op-amp, comparator and voltage amplifier, whose standard
  supply pins stand one unit left of Analog Canvas's, the 2- and 3-input
  gates, whose stand one unit further out, the reset flip-flop, the lettered,
  wide and unmarked variants, which have none, and a stencil the file defines
  its supply terminals (RNL's import-only two-terminal Delay Cell has none).
  RNL fails a wire to a terminal with no pin (9.2.4), so a wire on such a
  shown supply pin is left out with `RNL_PIN_NOT_DRAWN`; the netlist still
  joins it, and it reads back as that supply's Net.
- The header says `@VERSION("0.4")` and uses, each with its version,
  `rnl-std-style`, `rnl-std-basic`, `rnl-std-semiconductors`,
  `rnl-std-no-labels`, each other package the drawing uses (such as
  `rnl-std-functional` for an op-amp) and `analog-canvas-extensions`. It never
  uses `rnl-std-all`, whose fill would draw glyphs and labels the export
  draws itself. A tool without a version then says so at the first statement.
- The header declares the kind of each device whose model or subcircuit the
  netlist calls and the file does not ship (no `.model` or `.subckt` of it,
  as a PDK's), where Analog Canvas knows it from the part's symbol: one
  `@DEVICE(model=…, type=…)` (6.12) per such master, with its terminals'
  names for a call whose card does not name them (`X`), where every part
  calling it says the same.
- `rnl-std-no-labels` hides the labels symbols bring with them (name, value,
  model; `textvisible=false`), so the drawing shows only the labels the
  editor writes; formulas stay. Each keyed label the export writes says it
  is shown (`textvisible=true`), and every text its weight (`bold`), which
  the standard style makes bold. A glyph's name label is the glyph symbol's
  net name (`netname`); a glyph symbol that shows its net's name where the
  editor shows none has it hidden. The standard transconductors draw their
  gm themselves (`label`, a differential one's `formula`); the export
  writes none of its own.
- Ground, supply and Cell Pin markers are written as `$GROUND`, `$SUPPLY` and
  `$IO_PORT`, each attached to its net; a Cell Pin whose symbol variant hides
  all its artwork, with no wire or label on it, is left out of the drawing; a
  Cell Pin on a net that is no port
  of its level (the file level) as `$NET_LABEL` drawn with the port's symbol,
  since `$IO_PORT` asserts a port; a Named Ground as `$GROUND` on its own
  net, drawn with `$NAMED_GROUND_SYMBOL`. A glyph's wire ends on its symbol's
  pin (`%gnd1::pin`). A `NoConnect` as the standard `$NO_CONNECT` on its
  pin's terminal, a bus member's on the terminal the Cell's call prints the
  member on (`#X1:3`), the block's bus pin binding every member's terminal;
  its reason as a `$COMMENT` (rnl-std-basic) on the same terminal, on one
  line. Wires keep every bend. What the editor joins by contact (a
  wire through a junction or pin, touching endpoints) is joined explicitly,
  since RNL never connects by position; the dots the editor draws are written
  as `$JUNCTION` usages. A usage has a point of its own (12.1), which a
  definition's alignment alone leaves to a solver, so every dot, mark and
  figure is placed (`@PLACE`) on its point.
  Every marker and wire is written on the net the netlist prints it on: the
  netlist joins supply markers by name first (a copied ground glyph carries no
  claim of its own), and so does the export. A net's name is the one the
  netlist means: Spectre's escapes (`Vin\+`) are written plain (`Vin+`).
- A wire is written as drawn: a power rail bold, a body tie dashed, and a
  color or line style set on the wire as set. A wire through a junction stays
  one wire through it, listing the junction only where it joins it: one
  drawn over a junction other routes end at passes it, as the editor joins
  only what a route reaches. A power label is written as a label of its net,
  named so the import knows it as a power label; an instance label free of any
  part and binding is named likewise. A net's or power label is
  attached where it hangs (13.3): on the wire of the route it hangs on,
  that wire named for it and the label placed where it stands, since a
  wire has no point to offset from; on the part, glyph or Cell Pin it hangs
  on, offset from it; else on its net, as is one hung on a part whose text
  is its own rather than its net's name. A net label hung on the junction at
  a wire's open end (one wire ends there, or none), where the import hangs a
  `$NET_LABEL`, is that tag: the standard `$NET_LABEL_SYMBOL` on the
  junction, its one-unit lead toward the label, which is its name
  (`netname`), the wire ending on its pin, and the dot written where the
  lead is a third branch. A drawing text anchored to a part is attached to
  it the same way, offset from it; one on a glyph is written where it
  stands, since a text on a glyph reads back as its net's label.
- Labels are written as the text they show, styled as shown; RNL cannot style
  part of a referenced name, so a written label does not follow a rename. A
  hidden label is written too, where it stands, hidden (`textvisible=false`).
  A text is written at the turn the editor gives it, any angle, its glyphs
  turned with it and never back to read from below (`upright=false`), as the
  editor draws them; a drawing text the editor sets level at a turn it keeps
  for its layout keeps RNL's own reading. The
  name label of a part the author never named, which shows nothing, is
  written with the name the netlist gives the part, since RNL reads an empty
  label as one taken away; RNL's own viewers show that name.
- A part's colour (its foreground, a glyph's included) is written as its
  style (`@SET-STYLE`, `linecolor` and `textcolor`), which RNL passes on to
  the labels its part brings, as the editor gives a label its Instance's; a
  background paint is not written (`RNL_BACKGROUND_NOT_EXPORTED`).
- What only the editor keeps is written with the meaning-only definitions of
  `analog-canvas-extensions`, which draw nothing: a part's name where the
  card spells it otherwise (`$CANVAS_NAME`, SPICE's `XM1` for M1), a part
  the author never named, which the netlist must name to print its card
  (`$CANVAS_UNNAMED`), the variant a part is drawn as where the
  import would read the other one of two that RNL draws alike
  (`$CANVAS_VARIANT`: an op-amp flipped top to bottom, not the
  inputs-swapped one), in each
  Cell's own record how the Cell sets names in labels and draws its wire
  crossings (`$CANVAS_TYPESETTING` on `#`, `crossings="hop"`; of the canvas
  fonts only `face="serif"`, the others awaiting an unpublished extensions
  version) and,
  where the netlist must write it otherwise, the Cell's own name
  (`$CANVAS_CELL_NAME` on `#`: `Bootstrap switch` for the
  subcircuit `Bootstrap_switch`), each
  setting other than the editor's default, none included, and
  on each bound label what it shows (`$CANVAS_LABEL`: the part's name, its
  value, one parameter with or without its value, a Cell Pin's name or a
  net's); a bound net label is named for it to hang on. A label that holds
  its own text says nothing. A file also gives, on a part, the author's text
  of each value the netlist writes otherwise (`$CANVAS_PARAMETER_TEXT`),
  named as the card names it: in either dialect a SKY130 size it prints in
  micrometres and reads back otherwise (`0.15u` where it reads `0.15`, back
  as `150n`); in Spectre each number Spectre spells otherwise (`100fF` where
  it reads `100f`, as `c`, `val1`), a source's fields only for its waveform.
  A drawing text's or callout's typography role is given on the text, named
  for it (`$CANVAS_TYPOGRAPHY`), its size as well.
  Each parameter the editor keeps that the card does not print is given on
  the part by the editor's name for it (`$CANVAS_PARAMETER`): a
  source's fields of the waveforms it is not set to, and its waveform where
  that is dc; any other part's parameters its card has none of, such as an
  op-amp's rails, which choose its body; and schematic-only Signal Flow layout
  parameters (`signalFlow.*`). Atomic math formulas carry `formula_inline` or
  `formula_block` in their `%` text identifier and read back as math runs in
  Canvas-written levels when valid.
- A wire's direction arrow is an `$ARROW` mark on its point (`at`) on the
  wire, a current marker a `$CURRENT_ARROW` mark drawn with the full-size
  `$ARROW_SYMBOL`, its label hung on it; on a wire at any other than a
  quarter turn the head is an `@ANNOTATION` of `$ARROW_SYMBOL` turned to it
  (13.5), named as the mark (`%arrow1`, `%current1`), a current marker's
  label named for it (`%current1_label`), level as the editor draws it; a
  voltage marker is its label with
  - and − beside it, all where the editor draws them. A floating symbol is a
    `$FIGURE` mark on its point (`at`) drawn with the part's RNL symbol, the
    name, value and model labels that symbol brings empty.
- A drawn Cell's block is a symbol defined in the Cell's own level and set on
  the Cell itself, so every call is drawn with it; its pins name the printed
  ports and show their names. A Cell no call draws, such as the top, carries
  its block the same way where the author laid it out
  (`presentation.cellSymbol`), as the editor shows it; it reads back with
  every pin placed where it was shown. An external subcircuit's block is
  defined once in the file level, its pins numbered, and set on each call.
  A Cell's symbol drawn with no box (no rectangle centred on its origin)
  reads back as the block's own artwork, its pins where the symbol has them.
  A Cell drawn with its
  author's artwork (`cellSymbol.artwork`) is defined the same way from that
  artwork, its mapped pins naming the printed ports; a box with other
  shapes, or a shape a symbol cannot draw (an ellipse), reads back as the
  nearest box (`RNL_IMPORT_BLOCK_APPROXIMATE`).
- Drawing objects are RNL shapes, each in the line style it is drawn with
  (its override, else its own), in their stacking order: rectangles,
  circles, lines and curves (a quadratic leg as the cubic that draws it),
  arrows with their heads, dots and outlines, leaders and callouts, and
  polarity marks; a rectangle or circle on the background plane is drawn
  under the circuit. Anything anchored to a part or a wire is written at its
  place. An object of a kind RNL has no form for (an arrow, a leader, a
  callout, a polarity text) is its shapes and texts named after it, each by
  its part: `%arrow3` its shaft or `%arrow3_outline`, `%arrow3_start` and
  `%arrow3_end` a head or dot, `%callout1_text`, `%polarity2_plus1`; the
  import joins them again.

### Failures

- Errors leave the RNL format without output and list in the panel's issues:
  a diagonal part with no matching RNL symbol; a part with no RNL symbol.
- Warnings keep the output and list there too, one per kind and drawing: a
  symbol from the `analog-canvas-extensions` package, labels written as fixed
  text, a hidden current or voltage marker left out, whose arrow or signs RNL
  cannot hide (`RNL_TEXT_HIDDEN`), text placed along a
  wire written at a fixed place, formulas written as LaTeX source, a drawing
  text the editor sets level written at the turn it keeps for its layout
  (`RNL_TEXT_TILTED`), a floating symbol with no RNL symbol, parts in the
  tray, a block whose artwork RNL cannot
  take drawn as RNL's stand-in box, a direction arrow on a wire of no length, a
  `NoConnect` on a pin RNL cannot name, a glyph's, whose glyph is on no net
  (`RNL_NO_CONNECT_UNNAMED`), a `NoConnect`'s reason with a line break,
  written on one line (`RNL_NO_CONNECT_REASON`).

### Import

- A file whose language is not 0.4, and which writes RNL records, comes in
  as its circuit, undrawn, with the error `RNL_IMPORT_VERSION` naming its
  version and `rnl upgrade` of the version line's upgrade release (core
  0.5.7, the last with the command, rich-netlist/rnl#686), which raises it;
  nothing the import takes from a drawing is taken from it. An older
  Analog Canvas file (`analog-canvas-extensions` 0.1–0.6) is upgraded the
  same way, with `--package-dir` naming a clone's
  `packages/analog-canvas-extensions` (rich-netlist/rnl#675): it moves to
  0.7. A netlist with no records imports as its circuit.
- File → Import → `RNL…` opens the source layout using Canvas conventions.
  `RNL (preserve source appearance)…` opens the authored appearance.
  Both read the same netlist, includes and package files and apply the
  electrical comparison before using the drawing.
- A master the file calls without declaring it, whose every part the file
  draws with artwork of its own (a foundry design's PDK devices, exported
  with their symbols), is a subcircuit call whatever the letter of its
  parts' names; a part drawn with a standard symbol takes that symbol's type.
- `$NO_CONNECT` on a pin whose node the file names otherwise than Analog
  Canvas would (`NC0001`) leaves the pin on that node, without the mark
  (`RNL_IMPORT_NO_CONNECT_NAMED`), so the netlist keeps the name.
- The electrical import is the SPICE / SCS importer, called unchanged but for
  the two things below. The rnl runtime reads the same files (its snapshot,
  [rnl-edit](https://github.com/rich-netlist/rnl/blob/main/crates/rnl-edit/README.md))
  and the drawing is laid over the imported
  circuit as a separate layer: CircuitIR never carries geometry
  ([circuit IR](circuit-ir.md)).
  - A model the files call but no model card declares is the device type the
    file declares it (`@DEVICE(model=…, type=…)`, the snapshot's instance
    `type`), else the type the drawing draws its parts as (`$NMOS…` an
    nmos, `$PMOS…` a pmos, `$NPN`, `$PNP`, `$DIODE`), where they all agree;
    a part drawn with its own artwork, or not drawn, is typed by the
    declaration alone. A declared card decides.
  - Where the files draw a circuit, a subcircuit a SPICE file defines but
    writes no RNL of (a library's body, as the export prints a Project's model
    sources after its Cells) is no Cell, and nothing in it needs a symbol. It
    stays text: one model source holds those bodies with the file level's
    parameters, options, functions and model cards, and each call of one is
    an external subcircuit declared by its header's ports and parameters
    (#1791).
- Read back so far:
  - a Spectre card's own name: the import reads Spectre as SPICE, which calls
    a subcircuit with X (`M1` as `XM1`), and the part is `M1` again where it
    can be named so (a call of a Cell keeps its X);
  - a part's name where the netlist spells it otherwise, from
    `$CANVAS_NAME`: `XM1` named `M1` is M1 again; a name that
    would give the part a Reference issue keeps the card's, with
    `RNL_IMPORT_NAME_TAKEN` (another part has it) or `RNL_IMPORT_NAME_REFUSED`
    (the part as read takes names of another prefix, or the name is not one
    token of at most 128 characters);
  - a Cell's naming typography and crossing style, from `$CANVAS_TYPESETTING`
    on its level: each setting written, the default for each left out, the
    import's own for a value Analog Canvas does not know
    (`RNL_IMPORT_TYPESETTING_IGNORED`); a level without it keeps the import's
    own;
  - each part's place, orientation and variant, through the mapping table;
    a symbol whose pins the netlist import names otherwise (a varactor's P1
    and P2 on a capacitor's 1 and 2) by terminal, as RNL binds pins, where
    it is the same kind of device and its own netlist order prints each pin
    at the same place; the part's pins take the symbol's names;
    a part whose call also prints a terminal its own symbol has no pin for
    (a PDK device's substrate, set as a property) reads back as that symbol;
    a symbol two Analog Canvas variants draw, one flipped, reads back as the
    variant the file names (`$CANVAS_VARIANT`), else as the
    variant that needs no mirror: `$OPAMP` turned `MX` becomes the
    default op-amp, unturned the inputs-swapped one; RNL's standard 4-input
    gates and 4-terminal MOSFETs read back as Analog Canvas's own, their
    wires ending at its pins;
  - a bundle (`@BUNDLE`) as an ordered, collapsed [Instance group](schematic-model.md#instance-groups).
    Its first member keeps the bundle's symbol, place, labels and wire
    endpoints. Other unplaced members can be inspected or placed through the
    group. Every member keeps its own netlist identity and connections;
  - controlled sources as diamonds from `$CONTROLLED_VOLTAGE_SOURCE` and
    `$CONTROLLED_CURRENT_SOURCE`, the card's letter naming the source, and as
    circles from `$CANVAS_*_CIRCLE`;
  - a Cell's block as the symbol the file defines for it: each pin's side and
    place, and the body; an external subcircuit's block as the symbol the
    file level defines for its calls: each pin where the symbol has it, and
    its lines, outlines, circles, curves and arcs (one with an ellipse keeps
    the generated block); a pin that writes no direction leaves by the side
    of the symbol's box it stands nearest, and a terminal the symbol draws
    more than once is placed at its first pin;
  - Cell Pins, the importer's own, moved where RNL draws `$IO_PORT` (or a
    supply or ground drawn on a port, which draws that Pin as VDD Power or a
    Named Ground); ground glyphs on ground (and every `$GROUND_SYMBOL` in a
    Canvas-written level, where Analog Canvas reserves `$GROUND_SYMBOL` for
    Ground `0` and `$NAMED_GROUND_SYMBOL` for Named Ground); a ground glyph on
    any other net (`vss`), drawn with either ground symbol in an external level
    or `$NAMED_GROUND_SYMBOL` in a Canvas-written level, a Named Ground of that net;
    Named Ground and supply glyphs claiming their net by its own name; the
    name a glyph's own symbol draws (`${p}`, its `netname`, as another tool leaves it to
    the standard symbols) as the editor's label where RNL draws it, on its
    baseline and read from the side RNL reads it: a supply's or Named
    Ground's as its power label, bound to its net or Cell Pin, a port's as
    its Cell Pin's name label; a glyph on no net of the Cell is drawn as a floating symbol, which the
    netlist does not read; a port on a net the Cell has
    but not as a port (a flat file's inputs) as a label of its net, showing
    its own name text, else the net's name; the wires a floating glyph or
    such a port ends end at a junction at its pin; a usage a package's rule
    makes and leaves unplaced, such as the standard fill's port tags and
    labels, is neither a mark nor a Cell Pin, and a usage that draws nothing,
    such as a structure (`$COMMON_SOURCE`), which only says what its members
    are, is no mark;
  - a port the drawing shows only as a power label naming it, no Pin drawn:
    the label is the port again, as the editor keeps a local
    power label, claiming its net's name as a supply, so its rails are
    rails; the Pin the netlist import gave it goes. The drawing is checked
    with it applied, since a supply it claims is the one a Cell's unwired
    bodies take (#1783);
  - in a file Analog Canvas wrote, a port the drawing draws neither
    as a Pin nor as a power label, and whose net holds more than its Pin
    and unwired bodies or rails: its interface is a hidden power label again, bound to the port where the
    netlist import put its Pin, and that Pin goes; the export draws every
    Pin and each power label it shows, so the hidden label was the port's
    only interface. Applied the same way, where the netlist stays the same;
  - the ground pin the export adds (`VSS`, or `GND`, `GND__n`, drawn as
    ground rather than as a port or with `$NAMED_GROUND_SYMBOL`) is ground
    again, and its callers stop
    passing a node to it, as before the export; so is one a Cell drawing no
    ground prints because a Cell it calls, a switch it draws or a MOS body
    it leaves unwired meets ground, the VDD pin an unwired PMOS body gives
    it, and the pin a switch's label clocks it by: undrawn and alone on its
    net but for such bodies and the rails of the Library gates it draws on
    Cells, the pin goes where the Cell would print it again under the same
    name, and the bodies and rails are left to the Cell again (#1787); all
    such pins go, or none: only where the netlist then prints as it did, or
    prints the file's own circuit (each subcircuit's ports in order and its
    cards' nets), so a call passing one a node of its own (a body bias, the
    other phase) keeps them; a Cell whose added ground pin reads as a port
    prints a GND pin beside it, or a pin on a global net cannot print at all,
    which the file never had, so there the file's circuit is the reference;
  - a wire RNL draws on ground (0) in a Cell with a net named GND and none
    named 0: RNL reads SPICE's GND as ground, as ngspice does, where the
    import keeps it a net of that name (#1784);
  - a pin marked `$NO_CONNECT` as a `NoConnect` again: the net the netlist
    import made for its node alone goes, and the marks keep the order the
    netlist numbered those nodes in (NC0001 …), each with the reason a
    `$COMMENT` on the same terminal gives (a comment on anything else is not
    read, `RNL_IMPORT_MARK_SKIPPED`); a pin the file connects to anything
    else, a glyph's among them, keeps its net
    (`RNL_IMPORT_NO_CONNECT_CONNECTED`); a call's terminal is the scalar Pin
    the import reads it as, a bus member's included;
  - wires along the path RNL draws for them, with every bend: the
    coordinates the file writes and the corners its mode adds (`auto`,
    `manhattan` …), a route from each pin or point to the next, a
    wire running straight through a pin or point one route, but one through a
    point another wire (not a dashed body tie) also reaches a route each
    side, which reach it there; a wire whose path the import cannot follow
    through its vertices is drawn straight between them
    (`RNL_IMPORT_WIRE_PATH`); a remapped whole-unit pin that would turn an
    orthogonal wire end diagonal instead gets an orthogonal connection.
    The adjustment keeps the source wire's through-points, marks and labels
    (`RNL_IMPORT_WIRE_PIN_ADJUSTED` names the affected statements); wires a
    mode draws that run over another wire
    of their net, which RNL joins only at the ends they share, are reported
    by the statements that write them (`RNL_IMPORT_WIRES_OVERLAP`); a run
    that reaches a pin or junction of another net, which RNL reports
    (`RNL4204 wire-net-mismatch`), is left out and the rest of the drawing
    comes in (`RNL_IMPORT_WIRE_WRONG_NET`, naming the statements);
    a bold wire as a power
    rail, a dashed one to a MOS body as a body tie, and a dashed one between
    junctions where it meets a body tie, any other line style or color as the
    wire's own; junctions at named points, on the net of a wire of one net
    that meets them (a wire of several nets, a bus, is left out), and
    independent anchors at anonymous wire ends; wires of no length,
    which join what touches, are left to touching;
  - in the default Canvas appearance for external RNL, the branch reaching
    a MOS body uses the Canvas dashed style. A free `0` label at an open
    end on verified global ground becomes a native Ground. A Cell Pin left
    without a source position can land at an existing wire end or junction
    on its own Net. These placements reuse the original wire coordinates.
    The import reports Pins without a usable wire end and ground labels it
    cannot replace.
    If the Canvas drawing cannot pass the electrical check, the importer
    keeps a verified source drawing with a warning where available;
  - wire direction arrows, current and voltage markers (a label on a wire
    with + and − where the export puts them), and floating symbols; an
    `@ANNOTATION` of `$ARROW_SYMBOL` whose tip lies on a wire as that wire's
    direction arrow, or as a current marker where the file names its label
    for it (`%current1_label`);
  - a `$NET_LABEL` the file places on a net of the Cell as a net label of
    that net, hung on the junction where its wires end, its name beyond the
    tag's one-unit lead, the way the tag turns it; one a package leaves to a
    solver is not read;
  - labels where RNL shows them: a part's name and values bound to it, a
    Cell Pin's name, a net's name as a net label claiming the net by the
    name it has, or as a power label where the export wrote one, hung on the
    junction it was drawn at; a net's name hung on a part as the label of
    the net it spells, first of those on the part's pins; a label its style
    hides (`textvisible=false`)
    as that label, hidden; a text a package hides, a glyph's own net name
    hidden (`${p}`) and a standard block's centred `label` as nothing; any
    other text as a drawing text, at its turn to the nearest eighth, anchored to
    the part or glyph it is attached to, else free, with the typography role
    `$CANVAS_TYPOGRAPHY` gives it and its size within that role; a label a
    symbol alone gives is left to the symbol; a part the drawing places
    without its name or values keeps the editor's default labels for them
    hidden, in their usual place, since the export writes every label it
    shows, and so does a Cell Pin the drawing names only by a net label
    beside it;
  - in a level Analog Canvas wrote (it has `$CANVAS_TYPESETTING`), what
    each label shows as `$CANVAS_LABEL` says, a label without one its own
    text; a power label that shows a Cell Pin's name is bound to that Pin and
    hangs on the junction it stands beside, else on the Pin; one that shows
    its net's name is bound to it and claims it as a supply, in the net's
    scope, so its rails are rails; a drawn name
    still binds only where it reads as the part's name; a level another tool
    wrote is read from its texts as above;
  - in a level Analog Canvas wrote (`$CANVAS_TYPESETTING`), a label
    keeps its size and colour, and a bound label the drawn styles as its
    format only where they differ from what the binding shows anyway;
    another tool's labels (a part's name and values, net, power and Cell
    Pin labels) take the house look in Canvas appearance. Preserve source
    appearance keeps the supplied label styles where supported;
  - a part the author never named (`$CANVAS_UNNAMED`) unnamed again, with
    no netlist record, as the editor keeps one, where the netlist import
    gave its record no parameter; its name label, written with the
    netlist's name, is bound to the name again, and shows none;
  - a Cell's own name (`$CANVAS_CELL_NAME`), as the editor renames a Cell:
    its title too where that was its name, each call drawn with the block of
    the new name, a call's master label that showed the old name; a name
    another Cell has, or that would print as another subcircuit, leaves the
    netlist's (`RNL_IMPORT_CELL_NAME_REFUSED`);
  - the top the file names (`$CANVAS_TOP`) as the Project's, before the
    drawing is read and checked;
  - a value's text the author wrote (`$CANVAS_PARAMETER_TEXT`) where it is
    the number the part has, written as Spectre writes it, or the same size
    in micrometres; it belongs to the part, so it stands whether the drawing
    comes in or not, and another text leaves the netlist's with
    `RNL_IMPORT_PARAMETER_TEXT`;
  - each parameter the card does not print (`$CANVAS_PARAMETER`) where the
    netlist import did not bring it, all or none: only where the netlist
    then prints as it does without them, or adds only model cards the files
    hold, else none (`RNL_IMPORT_PARAMETERS_IGNORED`); one the card prints
    is the card's. The built-in Zener's `bv` and `ibv` print in its own card
    (`icm_zener_D1`), which the netlist import reads as a card the part
    calls: given back, the part is the editor's Zener again;
  - a label as it was drawn: a part's name that is not its reference (M1 on
    the card XM1) is the label's own text; a net's or power label hangs
    where its record attaches it, on the wire's route, or on the part,
    glyph or Cell Pin; one attached to its net stands on the Cell Pin it
    names when it is within four grid steps of one (a power label on the
    junction of its net within four), else, in a file that does not name
    its wire (another tool's), on a wire of its net
    within three, else where it stands; a name the netlist had to spell
    otherwise is matched in the file's own dialect; a current or
    voltage marker's label keeps its size and colour; in Analog Canvas's own
    file a label in its part's colour follows the part, one in another
    colour keeps it as its own;
    scripts stand outside bold (`bold`, `italic`, then the scripts), so a
    subscript and the superscript after it stay stacked; the export writes a
    script upright inside italic, as it is drawn, unless it has its own italic
    span;
  - a part's colour (its `linecolor`) as its foreground, a glyph's and a Cell
    Pin's included;
  - drawing shapes, each made in its kind's line style (a closed shape solid,
    a construction line dashed) and drawn in RNL's as its override where
    they differ, as the editor sets one: rectangles (a closed line round a
    turned rectangle as a turned one, or at any angle in an external level),
    circles, lines and curves (a cubic leg as the quadratic it
    was raised from, or the nearest), arrows; the bottom layer is the
    background plane;
  - ellipses and arcs, which Analog Canvas does not draw itself: a round
    ellipse as a circle, any other ellipse or arc as the curve that draws it,
    legs of at most an eighth of a turn each the quadratic through its ends,
    an arc with a head as an arrow along it; a fill they have is left out,
    with a warning (`RNL_IMPORT_SHAPE_UNFILLED`);
  - either form of a rectangle, circle or ellipse: its size at its centre,
    or two points (a rectangle's or ellipse's opposite corners, a circle's
    centre and a point on it). A shape whose numbers make none is left out
    (`RNL_IMPORT_SHAPE_SKIPPED`), and the rest of the drawing comes in.
- Analog Canvas's own bodies (an op-amp's, a gate's, an ideal block's) come
  back as the blocks that write them, as the SPICE / SCS import brings them
  ([SPICE frontend](spice-frontend.md)), in the port order the export wrote.
- Switches come back as their symbols show them. The SPICE / SCS import
  brings every switch Analog Canvas draws in with a CTRL pin, since each
  prints the same card; one RNL draws without a control pin (`$SWITCH`, its
  closed and simple kin) is the switch its label clocks again, its pins 1
  and 2, its label the text RNL shows, or, where RNL shows none, a hidden
  label naming the node its card's control met. A chopper's label is its
  clock's likewise. A card the conversion from Spectre renamed is found by
  its part's reference (`S1` for `XS1`) or by the name it was given (`XM1` for
  a SKY130 MOS `M1`); Spectre name escapes are decoded by the electrical
  importer, so net labels use the same plain name as RNL (`Vin+`).
- An object the export wrote as a named group comes back as that object, where
  its first shape stood: an arrow with each end's style (a filled head's size
  from the shaft's, the larger where both ends have one; an open head; a
  dot), an outlined arrow read from its outline and kept only where Analog
  Canvas draws the same outline again, a leader, a callout, a polarity text
  (marks alone as the sign they show). A group that does not read back as
  one stays as drawn, with a warning (`RNL_IMPORT_DRAWING_UNJOINED`).
- In an external level, a part RNL does not place keeps the importer's
  placement, and a net it does not wire keeps its guide lines; in a level
  Analog Canvas wrote (`$CANVAS_TYPESETTING`), an unplaced part or undrawn
  Cell Pin stays unplaced on the shelf. A place or corner stays where RNL puts it,
  on a whole Analog Canvas unit, and the Document takes the coarsest grid
  every place and corner fits; one between whole units is moved to the
  nearest (`RNL_IMPORT_SNAPPED`).
- What RNL itself finds in the file comes in the import report with the place
  RNL finds it (`RNL top.sp:23:5 RNL4204 wire-net-mismatch: …`), as
  `RNL_IMPORT_RNL_ERROR` or `RNL_IMPORT_RNL_FINDING`: errors, violations and
  the warnings of the standard's domains (RNL0–RNL6); not hints, nor the
  tools' or implementation's notes (RNL7–RNL9). Findings of one kind at one
  place are one, with how many (`(2 times)`).
- On a level another tool or an Agent wrote, RNL's layout hints (RNL7,
  `rnl check`) come in by line as `RNL_IMPORT_LAYOUT_HINT`
  (`RNL top.sp:14 RNL7001 crossings: …`): advice, which leaves the drawing
  as the file draws it. Not on a level Analog Canvas wrote, nor `no-dot`
  (Analog Canvas draws its own dots) or a hint on a value it does not show;
  at most 30, the rest counted.
- The imported Project's netlist is electrically equal to the plain SPICE /
  SCS import of the same files, or, where that import writes a netlist other
  than the one it read (a ground pin named VSS read as a port, and a GND pin
  written beside it), its netlist read back as the files were is equal to
  theirs, rooted at the top and at each Cell no Cell calls; equal is the
  comparison's "equal", never "unknown", and past its size limit, or with no
  devices, the same printed cards. The comparison reads parameters as their
  text, never evaluated. The Project is one the editor can save.
  A drawing that would still change the netlist, or of a circuit that cannot
  be compared (`RNL_IMPORT_CHANGES_NETLIST`, which names why), or that does
  not make a Project the editor can save (`RNL_IMPORT_INVALID_DRAWING`), is
  left out, and the circuit comes in undrawn with that error. An import
  that cannot complete returns its finding (`RNL_IMPORT_FAILED`) rather than
  failing outside the import report.
- The imported Project replaces the active one with recovery source
  `spice-import`; findings list in the import report.

### Source drawing updates

- **File → Export → RNL Source Update** uses the active Cell and the source files
  retained by its open RNL import tab. The JSON update contains the original
  entry path, target path and level, source SHA-256, and updated text.
- The RNL runtime replaces that level's records in the source file that holds
  it. The target is UTF-8. The Agent applies the update to that file only
  after checking its SHA-256.
- A changed electrical circuit or an RNL replacement refusal blocks the update
  and reports the reason. The selected Cell and its dependencies must print the
  same netlist, including the device references and values. The new records
  must read with the source's existing package declarations. For a part drawn
  with a Canvas-only symbol, a source without the Canvas package keeps the
  part's original package symbol if its symbol is unchanged in Canvas. Reopen
  the updated source through ordinary RNL import to check the drawing.

## Contract

- Mapping table: `packages/rnl/src/symbol-list.json` and the diagonal artwork
  in `packages/rnl/src/symbol-map.ts` — per Analog Canvas
  symbol and variant, its RNL symbol and package, the definition a glyph or
  drawing-only part draws, terminal order, registration offset, the flip
  (`MX`) when the variant draws the symbol upside down, and pins; a row with
  `import_only` (RNL's standard 4-input gates, straight 4-terminal MOSFETs and
  two-terminal Delay Cell) serves import and is skipped when ordinary export
  chooses a symbol. Its pins are where the RNL symbol has them.
  A row's terminal names are the symbol's (9.2.4); their
  order is the one a body prints and a terminal map binds.
  Maintained here by hand; checked against the rnl runtime's published symbol
  catalog.
- Operations: the runtime's edit transaction and snapshot
  ([rnl-edit](https://github.com/rich-netlist/rnl/blob/main/crates/rnl-edit/README.md)).
- A drawing of another language left out: `RNL_IMPORT_VERSION`.
- Codes: errors `RNL_ROTATION_NOT_QUARTER`, `RNL_NO_SYMBOL`; warnings
  `RNL_NOT_STANDARD_SYMBOL`, `RNL_TEXT_FIXED`, `RNL_TEXT_HIDDEN`,
  `RNL_TEXT_ALONG_WIRE`, `RNL_TEXT_FORMULA`, `RNL_TEXT_TILTED`,
  `RNL_DRAWING_NOT_EXPORTED`, `RNL_NOT_PLACED`, `RNL_BLOCK_STAND_IN`,
  `RNL_HIDDEN_PIN_WIRED`, `RNL_PIN_NOT_DRAWN`, `RNL_GLYPH_UNCONNECTED`,
  `RNL_NOT_NETLISTED`,
  `RNL_WIRE_UNNAMED`, `RNL_WIRE_ARROW`, `RNL_NO_CONNECT_UNNAMED`,
  `RNL_NO_CONNECT_REASON`.

## Acceptance criteria

- The mapping table draws every built-in symbol, follows the registration
  rules and matches each symbol's pins
  (`packages/rnl/src/symbol-map.test.ts`).
- Every symbol of the mapping table is in the package of the series 0.4 or
  the Canvas version the rnl runtime's catalog says defines it, with each pin where the runtime puts it and
  leaving the way it says, so an rnl upgrade that moves a pin fails there
  (`apps/editor/src/features/netlist-export/rnl-symbol-catalog.test.ts`).
- Quarter-turn symbols put each pin where the editor draws it in all sixteen
  orientations (`packages/rnl/src/orientation.test.ts`). Diagonal symbols use
  the package's pin positions and keep the wire-to-terminal bindings
  ([round-trip tests](../../apps/editor/src/features/netlist-export/rnl-round-trip.test.ts)).
- Reordered bodies keep every port-to-node connection and leave `SPICE` and
  `SCS` byte for byte (`packages/netlist/src/body-port-order.test.ts`).
- The simulation examples export with no error, every part, glyph, wire, dot
  and label written, and name only `analog-canvas-extensions` (each Cell's
  `$CANVAS_TYPESETTING`) beside the standard style, basic, semiconductor and
  no-labels packages; an op-amp also names `rnl-std-functional`
  (`packages/rnl/src/export-ops.test.ts`).
- A file of another language version comes in as its circuit, undrawn,
  with `RNL_IMPORT_VERSION` naming `rnl upgrade` of the upgrade release, and a
  netlist with no records imports (`packages/rnl/src/rnl-import.test.ts`,
  `apps/editor/src/features/netlist-export/rnl-import-safety.test.ts`).
- The version line's runtime is the vendored file the dependents name, CI's
  build of its commit can be vendored and the combination before restored
  (`scripts/rnl-runtime-vendor.test.mjs`); the report names a broken version
  line first (`scripts/rnl-reconcile.test.mjs`).
- The desktop host serves `.wasm` as `application/wasm` and allows
  WebAssembly compilation only (`apps/desktop/src/app-protocol.test.ts`).
- A file the export wrote imports with every part where it was drawn, its
  labels, block layout, marks and shapes, its pins left open on the top and
  inside Cells, and the same netlist; 4-input gates
  are drawn with Analog Canvas's own symbols, every wire as drawn, and RNL's
  standard ones read back as Analog Canvas's; controlled sources drawn as
  circles or diamonds keep their appearance through their canonical symbols
  (in Spectre the voltage-controlled ones, as the Spectre import reads no
  native `ccvs` or `cccs`); a Spectre netlist with
  a SPICE section keeps every record out of it; parts bound to a model
  source's subcircuits, a Q card and a B source in their bodies, come back
  bound to them with the source's text
  (`apps/editor/src/features/netlist-export/rnl-round-trip.test.ts`).
- Each built-in block's body, in either dialect and in RNL's port order,
  imports as the block and exports again unchanged
  (`packages/netlist/src/built-in-bodies.test.ts`).
- A drawing whose wire joins terminals the netlist keeps on different nets
  comes in without that wire, as a Project that saves and prints the same
  netlist, with RNL's finding at its line and `RNL_IMPORT_WIRE_WRONG_NET`;
  a runtime that fails gives a failed import with `RNL_IMPORT_FAILED`
  (`apps/editor/src/features/netlist-export/rnl-import-safety.test.ts`).
- RNL written as an Agent writes it (`fixtures/netlists/rnl-agent-drawing`): wires
  left to their mode come in along RNL's path, every leg level or upright,
  with the overlapping ones reported by line; placed `$NET_LABEL`s come in as
  net labels with their wires; a wire drawn to a pin of another net is left
  out and the rest drawn; a PDK cell drawing each port as a port, supply or
  ground comes in whole with each Cell Pin there, none for the standard
  fill, its structure no mark; a crossing comes as one layout hint by line,
  the drawing whole
  (`apps/editor/src/features/netlist-export/rnl-agent-import.test.ts`);
  RNL's findings group by kind and place, and layout hints skip Canvas's own
  levels, dots and values, at most 30 (`packages/rnl/src/import-findings.test.ts`).
- In the built editor, the Netlist panel copies `SPICE+RNL` and `Spectre+RNL`
  as the runtime writes them in its Worker, and File → Import → `RNL…` brings
  the copied file back with every part where it was drawn and the same netlist;
  examples opened from the library, their devices bound to the process, come
  back through either format, in SKY130 and Abstract (opened under it, or
  opened under SKY130 and switched in the Netlist panel), with every part,
  ground, junction and wired pin, each wire drawn as it was (power rails, body
  ties, a wire through a junction as one), each power label a power label and
  no Cell added (`rnl-round-trip.test.ts`, with the editor's entry step; one
  multi-Cell example switched to Abstract, copied from the panel and imported
  through File → Import → `RNL…` in `apps/editor/e2e/rnl-interchange.spec.ts`).
- Under an RNL format the panel shows the "About RNL" link, to the
  introduction page in a new tab, and under no other format; the desktop app's
  list of links has it (`apps/editor/e2e/rnl-interchange.spec.ts`,
  `apps/desktop/src/external-links.test.ts`,
  `apps/editor/src/features/netlist-export/about-rnl-link.test.tsx`).
- The library's five examples (Common-Source Amplifier, Two-Stage Op Amp,
  Current-Mirror-Loaded Differential Pair, Fully Differential Two-Stage Op
  Amp, Five-Transistor OTA) in either process and either format come back
  with every label as it was drawn, in Node and, for one of them, in the
  editor: the same count (none shown twice), text, anchor point, alignment,
  turn, size and ink, anchored to the same kind of object, and a hidden label
  still hidden
  (`apps/editor/e2e/label-census.ts`, run by both). Source values, engineering
  suffixes and decoded Spectre names follow the SPICE frontend contract;
  their labels receive the same text and ink checks as other labels.
