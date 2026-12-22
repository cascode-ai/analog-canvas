# Circuit authoring

The built-in catalog owns asset IDs, canonical pins, variants and the
`parameters` `place-component` accepts (`default` as placed, `choices`;
`parametersOpen` takes other names too); the live
Snapshot owns existing IDs, placement, Net membership, revision and bulk. Use
live resolved facts for imported/custom/PDK assets; ask the human only when a
needed fact is unavailable. Never infer connectivity from artwork.

## Pin geometry and the normal path

A catalog pin's `at` is its offset from the origin at rotation 0, y down;
`landing`, where given, is where a wire attaches. Variants may hide pins
(`hiddenPinNames`), add `auxiliaryPins` and have their own `bounds`, the ink a
wire must not cross (`null` for a formula block that grows with its text).

Orientation rotates the offset clockwise, then mirrors it, about the origin:
(x, y) → (-y, x) at 90, (-x, -y) at 180, (y, -x) at 270, so at `rotation:90`
nmos D at (10, -20) lands at origin + (20, 10). A resistor lies horizontal
with pin 1 left at 270; a diode points down at 90. `mirror:"horizontal"` then
negates x, `"vertical"` y, `"both"` both.

Normal path: **place → read selected pins → wire → review the render → fit the
view**. Accepted receipts carry current revisions and diagnostics; refresh only
after a human change or stale-revision rejection, and read the full Snapshot
only for broad context. New endpoints come from MCP `inspect` target `pins`
with `instanceIds` (up to 64) or HTTP Snapshot projection `pins`: pin
geometry, Net IDs and bulk without full topology. A Cell Pin marker (`port`,
`port-filled`, `vdd-port`, `named-ground`) has `reference: null` and its name in
`cellTerminal: {id, name, direction}`. A crossing is not a connection. It
draws plain unless the Cell's `crossingStyle` is `"hop"`
(`set_presentation_style`), which arcs every crossing on its own; set it only
when asked. Drafting never fakes or hides circuit geometry: no hops, masks or
lines over wires or parts. A white (sheet-colored) drafting stroke or
fill is refused (`EDIT_PRECONDITION`), and the Gallery refuses a Project
holding one (`drafting-cover`).

`place-component` and each `place-components` entry accept a caller's ID
(refused if taken). Later actions may use that ID or the actual Reference
assigned in the batch draft. Display aliases are label text. A bare string
(`instance:"M4"`) matches a Reference or Cell Pin name first and an ID only
when none matches; `instance:{kind:"instance",id}` names the ID alone and, in
MCP wiring, avoids full-Snapshot name resolution (use it for imported Cell
Pins). A name several parts share (every VDD marker's `VDD`) is refused with
their IDs, never resolved to the first.

## Place and name

- Place with native `place-components` (MCP `circuit_place`
  `place-component`), which creates attached Reference/Value displays; never a
  bare `add_instance`. An explicit resistor or capacitor `value` selects the
  ideal primitive, including `value:"1p"`. With no value the Process suggests
  the device. A bound Cell or external call takes instance overrides and
  inherits omitted formals from its target. A receipt lists every part its call placed, copies
  and full transactions too, in `placed` (`{id, reference, symbol}` in Document
  order), so wiring needs no read. HTTP asks with `includePlaced` only when
  `capabilities.transactionForms` lists `placed`; otherwise it reads the new
  parts from a Snapshot.
- References follow the GUI: a device's starts with its prefix (R, C, M, …), a
  `place-cell` instance's with X; omitted, the next free name is taken (`R1`,
  `X2`; a block that emits nothing gets none). A device placed under another
  prefix takes its own in front and is drawn as asked (NMOS `NB` is `MNB`
  drawn N_B); a `place-cell` under another prefix or a used name is rejected
  with a free name and nothing is placed. A UJT, PUT, IGBT or Schottky-clamped NPN is drawn Q1
  and a Shockley diode, thyristor or current-regulative diode D1 by a display alias while its Reference is `X1`; a Q
  or D `reference` or `set-reference` sets that alias. To draw another name (op-amp
  `X1` as A1) use `set-display-alias {target, text}` (`text:null` restores);
  it survives Project Code and Copy. A Port takes one the same way; a Net
  label takes one by `annotationId` (Net `VEA_OUT` drawn `VEA,OUT`), and its
  Net keeps its name in the netlist and joins by it. A Reference outside letters, digits and
  `_` (a prime, `C3'`) blocks the netlist (`INVALID_INSTANCE_REFERENCE`).
- A device shows its name alone. `showValue:true` on `place-component` shows
  its value; `showReference:false` hides the name (native `displays` keyed by
  new Instance ID); Cell markers and ground take neither. Later,
  `set-instance-display` (`instanceIds`, IDs or References; `showReference`,
  `showValue`, `showParameters`) toggles the same attached labels, keeping placement and
  style; never imitate them with free text. `showSupplyPins` draws a block's
  (op-amp, comparator, gate, flip-flop, converter …) `VDD`/`VSS` as pins to
  wire (a wired one must be disconnected before
  `false`, one set by `set-terminal-net` returned to `net: null` before
  `true`); hidden, each takes `set-terminal-net`. On a Cell's block,
  `showSupplyPins:false` hides the Pins its Cell draws as supplies (`vdd-port`,
  `named-ground`, a Power Rail): each keeps its Net (its wire run goes, a label
  on it stays hidden), the netlist is unchanged, and `true` draws them again
  on the same Nets. An unwired hidden one takes `set-terminal-net`; Auto is
  the caller's Net of its name, else the rail's Auto. `showVocmPin` draws a fully
  differential op-amp's output common-mode input `VOCM` (variant `vocm-pin`,
  or `supply-vocm-pins` with the supplies). Parameter keys come from the actual
  model contract: a built-in part's are its catalog `parameters`; bound
  geometry offers its `w/l/mult/mf/vm`, and custom definitions their declared
  parameters. Omitted keys stay; an unsupported key rejects the whole action.
  Show Value draws a bare SPICE number of an R, C, L or independent source
  with its unit (`10u` on a current source reads `10µA`, `1Meg` on a resistor
  `1MΩ`) while the netlist keeps `10u`; a value with a unit, a lone `M` or an
  expression shows as authored. MOS keeps
  its W/L fraction, and geometry R/C shows `W=… L=…` with its non-unit multiplier.
  A block's value goes by its textbook name where the number alone says
  nothing: a Shockley diode shows `V_BO = 10V`, a UJT `R_BB = 7kΩ`.
  A separate multiplier label shows only while that summary is hidden.
- For a placed Cell, `set-instance-display` `showReference` controls its reference (`X1`, or its
  `set-display-alias` such as `A1`, shown above the Cell name so you can tell
  which block is `x1` in `v(xdut.x1.net0)`) and `showValue` controls its Cell
  name (`showValue:false` hides the Cell name). Explicit `showReference:true`
  and `set-display-alias` work even when custom artwork sets
  `labelVisibility:"hidden"`.
- Repeated same-name supply markers (`vdd-port`, `named-ground`) inside a Cell
  each keep their own `document.netlist.terminals` entry while folding into one
  formal supply port on the Cell's symbol and netlist.
- Several `place-cell` actions share one call and Undo; each may omit
  `instanceId`, `rotation` and `mirror` (the helper makes the ID and turns the
  Cell upright) and creates its owned Port, Net and terminal-name display.
  Place a tray Instance with `place-existing` (`instanceId`, `placement`) or
  `move` it from the tray.
- `pinAnchor:{pinName,position}` replaces the origin on `place-component`
  (native `pinAnchors` by Instance ID), `place-cell`, `place-existing` (then
  `placement` may be omitted) and `move` (keeping rotation/mirror). It uses the
  routing landing, not artwork contact; an unreachable target is refused with
  the nearest reachable landing.
- `mirrorOf:{instance, x}` (or `y`) places the exact mirror image of a placed
  part about that line (origin reflected, mirror toggled, rotation kept, Ports
  and names included; off-grid images are refused). `mirror` with `axis`
  reflects a part in place (`y` left-right, `x` top-bottom); `set-orientation`
  sets absolute rotation and mirror. No mirror copies connectivity or adds a
  symmetry constraint.
- A Port's lead leaves its circle eastward. Place a right-edge output with
  `mirror:"horizontal"`, or the wire hooks round the circle
  (`VISUAL_TERMINAL_DEPARTURE`).
- A person may be watching: after each placement batch, after wiring or moves
  that reach new ground, and when done, fit the view with `circuit_view`
  `{kind:"focus",intent:{kind:"fit-document"}}` (the F key). It may end an
  `apply_actions` list without splitting it and changes only the view (no
  revision or undo entry; selection and dialogs kept).

## Values and models

- Set values before showing them. Values are strings; MOS sizes are quantities
  (`w:"10u", l:"1u"`, not `10/1`). `place-component` and `set-property` refuse
  an unknown parameter (naming the likely one; `set-property` `unset:["name"]`
  removes one a part holds), a value outside a choice list, and a quantity
  that is not a SPICE number (`1k`, `9kΩ`), a braced expression (`{vdd/2}`)
  or an accepted word (`vhigh:"VDD"`). Write micro `u` and mega
  `Meg`: `1MΩ` (milli to SPICE) is refused naming both readings; stored values
  get the same checks and the `MILLI_SCALE_VALUE` netlist warning.
- `set-model` (with `target`; native `instanceId` still accepted) uses the
  GUI's Process-aware planner; an empty model clears the binding. Reviewed
  targets use the full library name (`sky130_fd_pr__nfet_01v8`; the Netlist
  panel's `nfet_01v8` is the same device in a SKY130 Project), keep terminal
  mapping and export the `X` call. A resistor, capacitor or inductor
  can call an external subcircuit declared in its Project, with the pin
  mapping in the table below. A positional interface must already name
  the passive's artwork pins. A source-backed call accepts only its
  declared parameters. A device requiring a model can also bind to a
  raw custom model name.
- On a resistor or capacitor, `set-model` with `preserveValue:true` sizes
  the target from the current value. Dry-run reports the geometry, any
  size limit or why the device must stay as drawn. Applying a convertible
  target changes binding and parameters together and takes one undo.
- Every Library part with a generated body keeps its symbol, pins and VDD/VSS
  Nets (Auto as unbound) when `set-model` binds it to the first of:
  - a Project Cell drawn at transistor level (name, any case, or ID);
  - for a logic gate, a standard cell of its function and input count: SKY130
    HD (`sky130_fd_sc_hd__nand2_1`) or IHP SG13G2 (`sg13g2_nand2_1`), any drive
    or variant, called in library pin order and defined by the library's
    `.include`. The browser Profiles advertise their qualified standard cells. A Profile without the
    library refuses (`STANDARD_CELL_LIBRARY_UNAVAILABLE`); another pin order
    or no matching gate is `STANDARD_CELL_UNSUPPORTED`; another function is
    refused with the cells that fit. A SPICE-imported cell stays an external block.
  - an external subcircuit of the Project (SPICE-imported or model-source), by
    name or ID.

  A Cell's Pins or a subcircuit's ports are the part's own pins, in any order
  and letter case, plus `VDD`/`VSS` unless its supplies are global:

  | Parts                                                                      | Pins                                                                                |
  | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
  | 2/3/4-input gates, adder, multiplier                                       | `A`, `B`(, `C`, `D`), `Y`                                                           |
  | `inverter`, `buffer`, `delay-cell`, `transconductance`                     | `A`, `Y`                                                                            |
  | `opamp`, `comparator`, `differential-transconductance`, `adc-differential` | `IN+`, `IN-`, `OUT`                                                                 |
  | `opamp-differential`, `comparator-differential`                            | `IN+`, `IN-`, `OUT+`, `OUT-`                                                        |
  | `voltage-amplifier`, `adc`, `dac`                                          | `IN`, `OUT`                                                                         |
  | `dac-differential`                                                         | `IN`, `OUT+`, `OUT-`                                                                |
  | `d-flip-flop`, `-q`, `-reset`                                              | `D`, `CK`, `Q`, `QBAR` where drawn, `RST` for reset                                 |
  | `crystal`                                                                  | `1`, `2`                                                                            |
  | `transmission-line`                                                        | `P1`, `N1`, `P2`, `N2`                                                              |
  | `tcoil`, `center-tap-inductor`                                             | `1`, `2`, `3`                                                                       |
  | `resistor`, `capacitor`, `inductor` (external subcircuits only)            | `1`, `2`                                                                            |
  | `xfmr`                                                                     | `P+`, `P-`, `S+`, `S-`                                                              |
  | `center-tap-xfmr`                                                          | `P+`, `P-`, `S+`, `SC`, `S-`, optional `PC` (`dual-tap` variant)                    |
  | `relay`                                                                    | `COIL+`, `COIL-`, `COM`, `NO`, `NC`                                                 |
  | `opamp-compensated`, `opamp-enable`, `opamp-bias`                          | `IN+`, `IN-`, `OUT`, plus `COMP1`/`COMP2`, `EN`/`GND`, or `VBIAS`/`EN`              |
  | `single-to-diff-amplifier`, `differential-line-driver`                     | `IN`, `OUT+`, `OUT-` (plus `EN` on line driver)                                     |
  | `fully-differential-transconductance`, `differential-video-amplifier`      | `IN+`, `IN-`, `OUT+`, `OUT-` (plus `G1`, `G2` on video amp)                         |
  | `chopper`                                                                  | `INP`, `INN`, `OUTP`, `OUTN`, plus `CK` for the clock its label names unless global |
  | `spdt-switch`                                                              | `COM`, `A`, `B`, plus `CK` as the chopper's                                         |

  A part with inputs `IN+`/`IN-` also takes a set of usual names when none of
  the set is named its own way: `INP`/`INN` (or `INM`), `VINP`/`VINN`,
  `VIP`/`VIN` or `IP`/`IN` for the inputs, `VOUT`/`VO`/`OUTPUT` for `OUT`,
  `OUTP`/`OUTN`, `VOUTP`/`VOUTN` or `VOP`/`VON` for `OUT+`/`OUT-`; Pins that
  spell a set two ways (`INP`, `INN`, `INM`) are refused, naming what to
  rename. Numbered ends take `A`/`B`, `P`/`N`, `PLUS`/`MINUS` or `T1`/`T2` for
  `1`/`2` and `CT`/`TAP` for a tap `3`; a passive's or winding's one
  substrate port (`SUB`, `VSUB`, `SUBSTRATE`, `BULK`, `BN`, or the number
  after its ends, as `ppolyf_u 1 2 3`) is its `VSS`, Auto or
  `set-terminal-net`. A gate whose Cell or subcircuit has more inputs grows to
  that count; one with fewer is refused naming `inputs`. Others are refused by
  name, as is a subcircuit that names its ports only by position. The call goes
  to the definition by Pin name, its parameters win, a
  VDD/VSS Net it lacks a Pin for is cleared, the part's own Cell is refused,
  and a Cell's used Pins cannot be renamed or removed. A placed part shows the
  definition's name under its own, as a placed Cell does; it follows a Cell
  rename and goes when the model is cleared. An empty model returns
  the generated body; the part's own parameters keep their values, or take
  their defaults where unset (a Delay Cell's all reset). A part with no model
  calls its ideal body; where a Cell or subcircuit of the Project has the
  body's name, the netlist writes the body as `icm_<name>`
  (`LIBRARY_PART_NAME_COLLISION` when that name is taken too, or for a Spectre
  call-only part). Only `set-model` reaches the Project's own.

- `opamp-inputs-swapped` / `opamp-wide-inputs-swapped` are `opamp` /
  `opamp-wide` with IN+ on top (supplies unchanged): place one where the
  non-inverting input arrives from above.
- A fully differential amplifier is `opamp-differential-crossed` (compact) or
  `opamp-differential-wide-crossed` by default: each row pairs + with − (IN−
  with OUT+ above, IN+ with OUT− below), so feedback from an output to the
  input on its row runs straight. `opamp-differential` / `-wide` put OUT+ in
  line with IN+; use them where that keeps wires from crossing. A placed one
  switches with `set_instance_symbol` (same pin names, Nets kept).
- AND/NAND/OR/NOR/XOR/XNOR have 2–4 inputs: place `nor-gate-3`, `xor-gate-4`,
  or `set-property {target, set:{inputs:"3"}}` (symbol and default target
  change; shared inputs keep wires). Removing a wired input is refused, as is a
  gate bound to a cell or Cell until its model is cleared.
- Generic models, reported as netlist information: diodes in Abstract, SKY130,
  IHP SG13G2, ICS55, GPDK045 or Custom bind `DIODE`, one `.model DIODE D(IS=1e-14 N=1)` per Cell
  (`GENERIC_DIODE_MODEL`), Schottky diodes `DSCH`,
  `.model DSCH D(IS=1e-8 N=1.05 RS=1)` (`GENERIC_SCHOTTKY_MODEL`); BJTs in
  Abstract, ICS55, GPDK045 or Custom, or `set-model` `NPN`/`PNP`, get `.model NPN NPN(IS=1e-16 BF=100 VAF=100)` /
  `.model PNP PNP(IS=1e-16 BF=50 VAF=50)` (`GENERIC_BJT_MODEL`); depletion
  MOS `NMOS_DEP`/`PMOS_DEP`, BSIM4 with `vth0=-1`/`vth0=1`
  (`GENERIC_DEPLETION_MOS_MODEL`); generic
  `NMOS`/`PMOS` get BSIM4 stand-ins in a netlist handed out,
  `.model NMOS nmos level=54` / `.model PMOS pmos level=54` in SPICE and
  `model NMOS bsim4 type=n` / `model PMOS bsim4 type=p` in Spectre
  (`GENERIC_MOS_MODEL`), and none in a run's deck; there, and for the
  switch's `SW`, the netlist reports
  `GENERIC_MODEL_UNDEFINED`. A
  same-name `.model` in a simulation folder's files replaces or supplies it for
  that folder. For a real device, `set-model` it.
- Adder: `signA`/`signB` `"-"` (default `"+"`; `−` stored as `-`) subtracts that
  input, drawn ±, netlisted `adder_minus_b` (`_a`, `_ab`). V_hold − V_DAC is one
  adder with `signB:"-"`, never an undrawn −1 gain block.
- Transmission line (`transmission-line`, drawn T1): lossless, port 1 `P1`/`N1`,
  port 2 `P2`/`N2` (tie `N1`/`N2` to ground for a line over a shared
  reference); `z0` (`"50"`), `td` (`"1n"`; from frequency and electrical
  length `td:"{0.25/1G}"`). SPICE `T`, Spectre `tline`.
- `set-terminal-net {target, pin, net}` sets a terminal no pin of the part's
  symbol draws, as its Properties row does: a block's or Circuit Component's
  `VDD`/`VSS` (fixes `MISSING_BLOCK_SUPPLY`), a SKY130 substrate (`B`, `SUB`,
  `S`), an inductor's `CT`. `net:null` returns a supply to Auto and leaves
  another unconnected; a drawn pin is refused (wire it). `apply_actions` also
  takes `set-block-supply {target, supply, net}`. To bind a supply before any
  wires or markers exist, use `declare-global-net {name, powerDomain?}` then
  set the terminal's Net with `{kind:"net",name,scope:"global"}` in one batch.
  `remove-global-net {name}` removes an unbound declaration. The editor must
  support saving authored global Nets. No limit below takes braces.
- Comparator: V(OUT) = `vlow` + (high − `vlow`)·½(1 + tanh(V(IN+,IN−)/`vtransition`)),
  `vhigh` `"VDD"` (default: its bound VDD, else the one drawn positive supply,
  else a default VDD Cell Pin) or volts, `vlow` (`"0"`), `vtransition` (`"1m"`).
  Keep `"VDD"` when driving logic: a fixed `"1"` never switches it at VDD ≥ 2 V.
- Op-amp: `gain`·V(IN+,IN−) (`"1e6"`) clipped at `vlow`/`vhigh`, volts or
  `"VSS"`/`"VDD"` (defaults) read from its own supply once an authored VDD
  powers it, else ±5 V while Auto connects hidden supplies to the Cell's
  default `VDD` and `VSS` pins; competing supplies block with
  `MISSING_BLOCK_SUPPLY` (bind VDD or VSS). Set a figure's stated swing (`vhigh:"12"`, `vlow:"-12"`) so oscillators
  and Schmitt triggers saturate as drawn. The fully differential op-amp is
  unlimited; its outputs sit about `vocm` (`"0"`, volts from ground), so set
  it where they drive gates on a single supply, or about its `VOCM` pin while
  that is wired (unwired, the call leaves it out). Both op-amps take optional
  positive `gbw` (Hz, dominant pole at `gbw/gain`) and `rout` (Ω, series output
  resistance) for finite-bandwidth AC/transient simulation; omit both for an
  ideal memoryless op-amp.
- Formula blocks (catalog `formula: true`: integrator, unit delay,
  discrete-time integrator, transconductance) take
  `signalFlow:{formula?, coefficient?, bodyWidth?, bodyHeight?}`;
  `set-signal-flow` changes them (`null` clears; a new formula drops the old
  look). Compact text, not TeX: `^`/`_` raise/lower the next term, `()` or `{}`
  group (`g_(m1)`, `z^-1`), one top-level `/` is a fraction. It is drawing text;
  `set-property` on such a part names `set-signal-flow`.
- `tcoil` is a bridged T-coil (k plus bridge capacitor CB). A plain
  centre-tapped inductor (an LC tank fed at its tap) is `center-tap-inductor`:
  two series halves meeting at pin 3, uncoupled unless k is given. A SKY130
  inductor (`set-model` `sky130_fd_pr__ind_03_90`,
  `sky130_fd_pr__ind_05_125` or `sky130_fd_pr__ind_05_220`) is drawn with
  it: A, B and CT are pins 1, 2 and 3, and SUB is set with `set-terminal-net`.
- IHP's MOS varactor (`set-model` `sg13_hv_svaricap`; `w l Nx m`) is drawn as
  `mos-varactor`, as IHP's xschem symbol draws it: gate `G2` left, `G1`
  right and n-well control `W` on top are pins, and its substrate `B` (`bn`) is set with `set-terminal-net`.
  An SG13G2 Process sets that model on placement and Process fill; without
  it the part has no netlist form. `variable-capacitor` stays
  an ideal tunable capacitor and takes no model.

### Controlled sources

`vcvs`, `vccs`, `cccs`, `ccvs` take `control` on `place-component`;
`set-source-control` (Instance `target`, `null` clears) changes it, keeping
parameters and binding (the drawn formula is only an Annotation):
VCVS/VCCS `{kind:"voltage",positiveNetId,negativeNetId}` with stable Net IDs;
CCCS/CCVS `{kind:"terminal-current",instanceId,pinName,direction:"into"}`
(current entering that pin; `out` reverses; export reuses a voltage-source
sensor or inserts a zero-volt probe); or `{kind:"current",sensorInstanceId}`.
Snapshots return `instance.netlist.control`; an incomplete one is not
simulation-ready. A voltage control follows merged Nets; a deleted sensed Net
is `INVALID_CONTROL_NET`. Parameters are `gain`, `gm` (S), `rm` (ohms). Raw
HTTP uses `instances[].netlist.control` or `set_instance_netlist`, which
replaces all netlist facts.

### Switch clock phases

An Open or Closed switch (`ideal-switch`, `closed-switch`) is clocked by the
phase its name label shows (a new `S1` by `S1`), shown or hidden. Share a
clock with `set-switch-control {target, control:"Φ_1"}` on each switch, as
Properties' `control` does (netlist `S1 a b PHI1 VSS ideal_switch`; the label
keeps its visibility, so a phase drawn once over ganged switches stays one
label; `null` clocks it by its own name), driven by a Net named `Φ1` or a Cell Pin
`Φ1`; an undriven phase becomes a Cell input (`.subckt … PHI1`) passed up
through callers. `text:"EN_bar"` (drawn E̅N̅) is its own signal: draw the
inverter if the circuit makes it, else the testbench drives both. Free text
clocks nothing. `externally-controlled-switch` uses its CTRL pin. An SPDT
(`spdt-switch`; pins `COM`, `A`, `B`) is clocked the same
way and throws COM to A while its phase is high, to B while it is low
(`XS1 com a b PHI1 ideal_spdt`).

### Coupled inductors

`circuit_selection` `couple-inductors` couples two inductors of one Cell:
`{kind:"couple-inductors",inductors:[{kind:"instance",reference:"L1"},{kind:"instance",reference:"L2"}],k:"0.9"}`.
A new pair gets the next `TFn`, `k:"1"`, dots where other couplings put them
(else the first pin) and the arrow; `name`, `k` (SPICE text, -1 to 1), `dots`
(per inductor, `null` keeps) and `arrow` override, and a coupled pair changes
only given fields. Netlist `KTF1 L1 L2 0.9` (Spectre `mutual_inductor`), cards
starting at the dotted pin. Snapshot `document.inductorCouplings` lists `id`,
`name`, `members` (`instanceId`, `reference`, `dotPin`), `k`, `arrow:false`
when hidden. Uncouple with `apply_actions` `delete`
`target:{kind:"inductor-coupling",name:"TF1"}`; deleting an inductor removes
its couplings. SPICE `K` cards import as couplings.

A capacitor placed, turned or mirrored is answered with where its top plate
(pin 1, PLUS of a PDK MIM capacitor) stands (`CAPACITOR_TOP_PLATE`): the
symbol looks the same either way round.

## MOS bodies

Three-terminal MOS artwork still has an electrical B pin; read `mosBulk` and
`mosBulkDefaults`. An unresolved body takes the conventional VDD or ground; a
Cell that draws none gains it as a Cell Pin (`MOS_BODY_DEFAULT_SUPPLY`,
information). Hidden bulk needs no decorative wire.

- One device: `connect` its B pin (dashed, as the GUI's Draw bulk connection)
  with an explicit `via`, never automatic routing. B lands inside the channel
  and leaves along `outward` (both in selected pins). For an upright part with
  B at (X,Y), `via:[{x:X+20,y:Y}]` with `to:{kind:"net",net:"VB"}` meets VB at
  its nearest point; add corners if refused, or target a `wire-at` point or
  Junction. Body to own source:
  `{kind:"connect",from:{kind:"pin",instance:"MP",pin:"B"},to:{kind:"pin",instance:"MP",pin:"S"},via:[{x:X+20,y:Y},{x:X+20,y:SY}]}`
  (SY the source landing's y).
- One device, no wire: on a 3-terminal MOS (default artwork),
  `{kind:"set-terminal-net",target,pin:"B",net:{kind:"net",name:"TAIL"}}`
  ties the body to that Net in the netlist with nothing drawn; `net:null`
  returns it to the Cell default. A single-pin marker (`named-ground`,
  `vdd-port`, `ground`, `port`) anchored on a MOS `B` pin landing also binds
  that body without shorting the Cell default. A body with a dashed wire is
  disconnected first. A Net `name` also matches an unnamed Net by the name its
  netlist writes (`net3`).
- Cell default: `{kind:"set-mos-bulk-default",mos:"pmos"|"nmos",net:"VB"}`
  (`circuit_place`; Net name or ID; `null` clears), as Cell Properties: bodies
  on the old default move, wired bodies stay (raw `set_mos_bulk_defaults` /
  `reconcile_mos_bulk` leave them). The NMOS default also places PDK substrate
  pins ([PDK models and symbols](../knowledge/pdk-and-symbols.md)).
- `MOS_BODY_OTHER_SUPPLY` (information) names a body on another supply than its
  source's (following the default, or unwired with none). MCP `verify` lists
  both body findings in `information`.

## Cell Pins and supplies

- `port`/`port-filled`/`vdd-port`/`named-ground` placement creates the Net (and
  Cell terminal when local). `reference` names a Port (required); `vdd-port`
  defaults to `VDD`, `named-ground` (the ground glyph naming a non-0 ground
  net such as VSS, AGND) to `VSS`; `ground` (always node 0) takes none.
  Optional `scope:"local"|"global"` applies to `vdd-port` and `named-ground`:
  omitted, a supply marker joins an existing global Net of that name in the
  Cell if no local Cell Pin owns it, else creates/joins a local Cell Pin; a
  conflicting explicit `scope` is refused. Optional `direction` (default
  passive) applies to these markers only (native `terminalDirections` keys must
  be new markers). The first explicit
  supply in a batch initializes an absent bulk default (`named-ground`, or a
  `vdd-port` or power rail named as a negative supply such as `VSS`/`VEE`, the
  NMOS one), so a signal input (`VIN`) is a `port`, not a `vdd-port`. A
  `vdd-port`'s name stands beside its bar, `arrange-labels` `side:"top"`
  centres it (house style); a `named-ground`'s stands centred below its bars.
  `arrange-labels` sets an upside-down supply name upright beside its marker,
  and puts a VDD name drawn over another part over its bar when that is clear.
- A Cell drawn as an op-amp, comparator or other Library block, with no
  hand-made artwork: place the Library part (`opamp`, `comparator`, …) in the
  parent, then `set-model {target, model: "<Cell name>"}`. It keeps its look
  and calls the Cell; the Cell's Pins must match the part's (`IN+`/`IN-`/`OUT`,
  or `INP`/`INN`), and `model: ""` unbinds it. `set-cell-symbol-artwork` is
  only for shapes no Library part has.
- A block the figure leaves unspecified:
  - an impedance or two-terminal box (Z_S, "Trimming"): `impedance` (pins `1`,
    `2`, drawn Z1); a two-port (a matching network, a filter): `two-port`
    (`P1`/`N1` left, `P2`/`N2` right). Each prints only a call,
    `X1 a b impedance` / `two_port`, with the warning
    `GENERIC_BLOCK_UNDEFINED`; `set-model {target, model:"zs"}` names the
    subcircuit it stands for (any identifier; no warning), `model:""` returns
    the default, and a Project Cell or external subcircuit of that name with
    the part's Pins is bound instead. Show the figure's label with
    `set-display-alias`.
  - a labelled function box with its own pins (power stage, clock generator,
    8-to-3 encoder): a Cell of that name. `create-cell {id, name}`, a `port`
    per pin in it (`documentId` the Cell), then `place-cell` in the parent; arrange
    with `set-cell-symbol-pins`/`-size`. It prints `X1 … name` and an empty
    `.subckt name … .ends`; `verify` against a netlist that leaves `name`
    undefined reports topology equal and one `binding` difference
    (`compare:{bindings:false}`).
- `set-port-direction` sets one terminal or a whole Port; `set-vdd-mode`
  sets a supply marker or Power Rail to `cell-pin`, `internal` or `global`.
  Internal keeps the Net's name local to its Cell. Remove a Pin with
  `remove-cell-terminal` or selection deletion, never by disconnecting `P`.
- `add-cell-terminal {net, direction?}` makes a Net a Cell Pin of its name with
  no drawn Port, as a `.subckt` pin is read: a hierarchical page drawn with
  Net labels needs no Port beside them. Its labels and wires stay; the Pin
  prints on the `.subckt` line and callers' blocks. A name no Net has makes a
  Pin nothing connects (a `.subckt` pin no device uses). An unnamed, Global
  or already-Pin Net is refused. `remove-cell-terminal` takes it back,
  leaving the Net as drawn.
- `render-net-as {net, as:"ground"|"supply"}` (`circuit_place`) draws a named
  Net the textbook way: a `named-ground` (`ground` for node 0) or `vdd-port`
  of its name on each of its drawn pins, standing on the pin and pointing away
  from the part, then deletes its wires as `delete-wires` does. Pins a marker
  stands on already, and the markers' own, are left alone. A marker wired to
  the Net before and left touching nothing of it is removed, unless it is its
  Cell Pin's only marker; a MOS body default on it stays on the Net.
  - Scope is kept: a Cell Pin's markers join its one Port with its direction;
    a global Net's name it globally; a local Net's name it in this Cell only
    (a local supply claim: no `.global`, no Pin). The markers never set a MOS
    body default.
  - Every pin keeps its Net and the netlist reads the same, or it is refused
    with nothing changed, naming the netlist line that would change (a
    `.global` line, a Cell's port list). While the netlist cannot be
    exported, every Cell's pin Nets (name, scope, fellow pins), Pins (order,
    direction, supply role) and MOS body Nets are compared instead.
  - A marker over a part is refused; one over a part's label moves that
    label clear, as placement does; one (or its name) over other text or a
    Net label is refused. One undo; `NET_RENDERED_AS` (information) counts
    markers, wires and old markers removed or kept, and states the scope
    kept.
- `add-power-rail` draws a `vdd-rail` (a primitive, not a symbol) with optional
  `name`/`scope` (existing scope kept, else local; `global` only explicitly);
  a ground name (`0`, `GND`, `GROUND`) is refused: ground is ground symbols.
  It initializes the PMOS bulk default. Pins whose contact lies on the rail
  join it only with `joinPins: true`, as the GUI draws one; otherwise they
  stay apart and are named (`RAIL_OVER_UNJOINED_PIN`). Markers
  are not named devices. A rail along a same-supply rail, overlapping or
  touching, extends it. `extend-power-rail {routeId,start,end}` moves a
  straight rail's ends along its line: taps and the other end stay, the label
  follows its end, no pin is joined; dropping a tap or moving a tapped end is
  refused with the tap's ID.
- `set-cell-symbol-pins` (`circuit_transform`, the Cell's `documentId`)
  arranges or packs a block's Pins:
  `{kind:"set-cell-symbol-pins",pins:[{name:"bl",side:"east"},{name:"blb",side:"west",offset:0}]}`
  or `{kind:"set-cell-symbol-pins",pack:true,pitch:20}` (`pitch` `20` default
  or `40`). Sides `north|east|south|west`; `offset` along the side from the
  Symbol origin in multiples of 10. Unnamed Pins stay (on an unplaced Cell,
  where the first placement puts them); a named Pin without `offset` stays on
  an unchanged side, else takes the first free slot inside the body (`0`,
  `-pitch`, `pitch`, …). `pack:true` closes gaps in pin order along the named
  Pins' sides (or every side when `pins` is omitted) at `pitch` and fits the
  body 10 units from corners. Unknown names and shared slots are refused with
  the names or free slots. Callers keep their Nets; stretched
  wiring is redrawn and labels it crosses move clear;
  `projectStructure.changedDocumentIds` and `changedObjectIds` name what moved.
- `set-cell-pin-order` (`circuit_transform`, the Cell's `documentId`) orders
  its Pins, the netlist's `.subckt` port order, by name:
  `{kind:"set-cell-pin-order",pins:["VDD","VSS","Vinp","Vinn","CLK"]}`. Named
  Pins come first as given, the rest after them in their order; names match
  as Port names do (any case). Unknown or repeated names are refused. A drawn
  Cell initially lists its supplies (VDD, then VSS) before its signals.
  Setting an order records it on the Cell, including supplies after signals
  (`["in","out","vdd","gnd"]`). Later Pins follow the ordered Pins. `verify`'s
  `fixes` carries it for a `port-order` difference. Callers keep their Nets
  and print in the new order.
- `set-cell-symbol-size` (`circuit_transform`, the Cell's `documentId`) sizes
  its block body: `{kind:"set-cell-symbol-size",width:80,height:60}`. A
  centred body takes multiples of 20, explicit edges multiples of 10 (top-left
  corner kept). A size short of room for the Pins and their names (inside
  explicit edges, the Pins) is refused with the smallest that fits; an earlier
  stored size does not count, so a body left large can be made smaller. On an
  unplaced Cell its Pins stay where its first placement puts them. Callers
  keep their Nets and redraw.
- `set-cell-symbol-artwork` (`circuit_selection`, the Cell's `documentId`)
  draws the block with the author's own artwork, as a User Component's
  `authoring` does: `{kind:"set-cell-symbol-artwork",symbolMode:"custom",
artworkText:"<Symbol JSON>",pinMap:{INP:{pinName:"+"},VDD:{supply:"VDD"}}}`.
  `pinMap` is complete, keyed by Cell Pin name; omitted, the current map
  while it fits, else identical pin names. Omitted `artworkText` keeps the
  current artwork (needed to create one). `{symbolMode:"automatic"}` restores
  the generated block and its layout. Callers redraw on the new pins and keep
  their Nets and netlist; size and pin edits refuse while it is custom, a new
  Cell Pin refuses until mapped, a removed one takes its graphical pin.
- Other interface/symbol edits use `structureEdits` with a nested
  `transact_document` (not top-level `edits`), e.g. `set_cell_symbol_presentation`
  with all `pinPlacements` by terminal ID. HTTP callers use their published
  transact schema; its `actions` form takes `apply_actions`' actions.

## Ordered bus members

Explicit Cell Pin and Net Label names accept `NAME<index>`, inclusive
`NAME<first:last>`, ordered lists such as `DATA<7,3,0>`, and comma-separated
bundles such as `CLK,RESET,DATA<3:0>` (at most 256 members). Older bracketed
scalar names keep their meaning. A parent Label may name its bus independently
of the child's formal pin.

Inspect before wiring: an aggregate pin reports `netId:null` and ordered
`members:[{id,name,netId}]`; Route and Junction member records expose their
scalar logical Net IDs. Semantic pin, Junction and route-segment targets accept
one of `memberId`, ordered `memberIds`, or `selectionExpression`. For
`wireIntent`, `memberIds` and `selectionExpression` belong to the endpoint or
route-segment target; a single `memberId` remains on its endpoint. A shorthand
such as `<7:4>` requires one explicit indexed source context; mixed bundles
require full member names. Selections resolve to stable IDs, preserve order,
and may tap a slice again. Omitting a selection
continues the whole bus; connecting to a fixed scalar requires an explicit
member or a unique authoritative name match in the current Document. Geometry
and child formal spelling never guess a member. Whole-bus connections map
equal-width ordered lists positionally. The shared planner rejects wrong
widths, unknown members and ambiguous selections without mutation.
A collapsed array pin connects to a same-width bus in instance order. Set
`shareArrayPin: true` on the wire intent to connect every member to one scalar.

A branch and its bound selector are one transaction. Its `net-name` binding's
`memberEndpoint` or ordered `memberEndpoints` are display references: unnamed
parent members display the current formal name without creating a parent name
claim. `rename-cell-terminal` and an owner `set-net-label` accept `memberMap`,
mapping existing stable member IDs to requested expanded names or `null` to
disconnect. Matching names retain identity without a map. Unmatched existing
members require an explicit choice; reordering never remaps by position. Set
`convertLegacy:true` to deliberately convert a legacy scalar owner, mapping its
terminal or naming-claim ID to one member or `null`. Inspect the result before
continuing; the mutation includes every affected caller in one transaction.
Bus group copy uses the same selection and dependency rules as scalar copy,
preserving ordered members, mappings, selector bindings, member No Connects
and captured artwork.

`expand-net-labels` pairs an expression with explicit `routeIds` in order;
choose distinct existing scalar branches, one per expanded name. It applies
through the same Label authority in one undo unit.

`set-no-connect` marks or clears an explicit endpoint set atomically. A bus
endpoint requires `memberId`; connected members require `disconnect-pin` with
that member first. Inspect the current members before choosing the set.

Read-only `snapshot.traceNet` takes a scalar logical Net ID and optional
concrete hierarchy path. Its frames include parent/child member IDs and names
for bus boundaries; tracing does not change Project revisions or exports.

## Wiring

Wires are drawn as a person draws them: never over another Net's pin, through
a part (its own included) or along its leads, or onto another Net's wire; a
Junction on another Net's wire is refused. A first or last leg that would run
along its own Net's wire ends on it with a dot (a body tied to its source taps
the source wire). A wire never crosses its own Net's wire, earlier wires of the
same batch included: it goes round, a via path is refused, and a wire that
cannot is refused naming its pins; end it on that wire with `wire-at` instead.
Plain crossings of other Nets stay legal; each one a planned wire makes is
named in a `WIRE_CROSSES` note. A hidden pin (a 3-terminal MOS's body) is no
obstacle.

`route-net` (`apply_actions`, native `command`) fills missing visible
connections for a current Net ID/name, one member pin, a pin list, or a frozen
import `sourceNetId` (not a current Net ID), skipping connected components.
`trunk:{start,end}` gives one straight trunk; otherwise it draws a trunk
between two aligned pins with nothing between, then joins each component
where cheapest (a joined pin, Junction, or straight onto a wire) in T
junctions, each wire the cheapest clear path (L, short lead, or detour along a
free row/column; a crossing costs as a bend). When none is clear the whole
operation is refused naming the pins, the obstacle and the two points between
which it meets it: move parts, give a trunk or `avoid`. A given trunk is
checked the same way, never bent. `avoid:true` also keeps clear of drawn
labels and free text and, when no simple path is clear, searches the grid up
to 16 squares round the ends; with a trunk, branches go round instead of being
refused, each meeting the trunk at one tap only, square with a dot, never
along it, beside its pin's projection when that is the way round; a branch
that cannot is refused naming its pin. Wires of the routed Net meet only at
dots: a wire that reaches one already joined, drawn or planned in the same
call, ends there in a T (never where three wires already meet), and none
crosses or runs along another of its Net, else that path is not taken.
`prefer: "above"|"below"|"left"|"right"` is the side a detour takes
when it leaves its ends' span. Explicit `pins` may include MOS body B, using
`connect`'s dashed wire and default-binding rules. Automatic Net routing
uses visible endpoints. Import-reference short and scope checks apply. Several
`route-net` actions share a batch, each planned on the previous result.
Contract: `describe_tool({tool:"apply_actions",operations:["route-net"]})`.

See the [wire coordinate rules](../tool-behavior.md#geometry-and-electrical-identity)
for free endpoints, corners and taps.

Where a Net cannot cross the drawing (a cascode bias to both halves), name it
at each end: `connect` the pin to an open `{kind:"point"}` a grid step or two
out, then `add-label` with the Net's name and target
`{kind:"pin",instance:"M4",pin:"G"}`; same-name Nets in a Cell are one Net. A
label on a short stub tries its open end first, then nearby clear locations.
Layout conflicts appear as warnings on a successful edit. For short labelled
inputs on a three-input gate, place `and-gate-3-wide`, `nand-gate-3-wide`,
`or-gate-3-wide` or `nor-gate-3-wide`.

A pin unused on purpose (QBAR) needs No Connect or the netlist blocks with
`MISSING_PIN_NET`:
`{kind:"disconnect",target:{kind:"pin",instance:"X1",pin:"QBAR"},noConnect:true}`
(disconnect a wired pin first; exports as `NC0001`, information;
`noConnect:false` removes it).

## Batches and limits

By default (`mode:"all"` in MCP, `actionMode:"all"` over HTTP), placements,
wires, labels, models and annotation moves batch atomically. Failure commits
nothing. A changed batch is one Undo step. Each ordered step resolves IDs,
References and Net targets on the result of the preceding step. Adjacent
connects share the wire planner, including its `wire-at` dependencies. It is bounded by the request's bytes (`maxRequestBytes`) and the
Edit Engine ceiling of 8192 edits per Document and 256 structural edits per
transaction.

Display flags, Port directions, VDD mode, terminal removal and power rails
share a command batch (a VDD and a VSS rail: one call). Pure presentation
batches keep the structure revision. A list needing several transactions
(placements apart from their wires) commits them in order, each planned on the
one before, as one Undo step; if one fails, the earlier ones are taken back and
nothing changes. A `focus` shows after all of them. `undo`/`redo` go alone: a
list mixing them is refused with `ACTION_BATCH_NOT_ATOMIC`, whose `calls`
gives action indexes per call, in order.

In `"each"` mode the editor tries each action in order. Accepted changes
remain visible to later actions and commit as one Undo step. Inspect
`results` (HTTP `actionResults`) even on `ok:true`. Replan only unfinished work
against the resulting revision. Undo and redo are refused per item. Both modes
support `dryRun:true`, which commits nothing.

## Move, delete and reset

Clean up with move/mirror/group transforms and route edits. Geometry moves do
not perform GUI drag-to-connect snapping; a moved part joins nothing unless
the `move` says `join: true`, and then only a pin or wire it lands on;
landing on another Net without it is warned (`LANDED_ON_OTHER_NET`). A `move`,
`rotate`, `mirror` or `set-orientation` carries grounds, supply markers and
Cell Pins standing unwired on the part's pins, each to where its pin went
(`MARKERS_MOVED_ALONG`; `keepMarkersAttached: false` leaves them); wired,
shared or locked ones stay, joined by a wire. A selection `transform`
mirror without a center reflects the whole selection about its own axis as the
editor's Mirror does, connections unchanged (a wire held by an unselected part
stays); with an explicit center, labels and drafting are rejected. Translation
keeps text offsets and formatting; attached drafting follows its owner. Locked
targets reject the request. Receipt `terminalConnectivityChanged` compares
document-local terminal equivalence only (omitted means unknown).

`move-wire-segment` (`apply_actions`) drags one segment (`segmentIndex`,
0-based along `polyline`) of an ordinary wire `routeId` to `to`, inserting
doglegs at fixed pins or sliding a Power Rail tap along its rail as the GUI
does.

`relocate` moves and turns parts and redraws their wiring, e.g. swapping a
pair: `{"kind":"relocate","parts":[{"instance":"M1","position":{"x":400,"y":0},"mirror":"horizontal"},{"instance":"M2","position":{"x":0,"y":0},"mirror":"horizontal"}]}`
(`instance`: Reference, ID or Cell Pin name; `rotation`/`mirror` omitted keep
the part's). Every wire ending on their pins goes and is drawn again as
`route-net` draws, going round the parts (`avoid`) only when no simple path is
clear; its `WIRE_CROSSES` notes come along. A stub reaching no other pin goes
with its pin, turned and mirrored as the part is; markers standing unwired on
their pins go along; labels on redrawn wires stand on their Net's nearest new
wire. Every pin keeps its Net and the netlist reads the same; otherwise, or for
a connection `route-net` cannot draw (the refusal names its pins and what is in
the way), a stub that would touch another Net, a bus wire, a Power Rail or a
locked label on those pins, it is refused with nothing moved. A pin that comes
to lie on another Net's pin, Junction or wire is not joined to it:
`LANDED_ON_OTHER_NET` names the pin and that Net. One undo; `RELOCATED`
(information) counts wires taken off and drawn.

`delete` uses the GUI deletion planner, including owned displays and interface
declarations. `delete-selection` nests explicit IDs by type, omitted lists
empty: `{"kind":"delete-selection","selection":{"instanceIds":["M1"],"routeIds":["route-3"]}}`
(`instanceIds`, `routeIds`, `junctionIds`, `annotationIds`, `draftingIds`,
`noConnectIds`; `annotate` text is drafting). Unknown, misclassified or locked
IDs reject it all; unlock a locked drawing or text first. Deleting a part deletes wires that only tapped it; a wire
running on to another pin, or carrying a label, stays open there so a
replacement reconnects (`ERC_DANGLING_WIRE` names open ends).

`delete-wires` takes exactly one of `net` (ID or name), `bbox`
(`{x,y,width,height}`: wires with a segment in or across it) or `instance`
(Reference or ID: wires ending on its pins), e.g.
`{"kind":"delete-wires","net":"VOUT"}`. It deletes those wires as a selection
of them, with the Junctions and Net labels they leave alone, in one undo;
every part stays, and a bus wire goes only when all its lanes are the Net's.
Matching no wire is refused. `WIRES_DELETED` (information) counts the wires,
Junctions and labels that went. `delete` refuses a Net.

`reset-placement` (intentional redraw) and `clear-drawing` remove every wire
and keep every part: labels on wires stay free with their names, markers on
wires go, a rail's label stays; the receipt lists moved labels. `reset-cell`
`reset-body` removes all but the formal interface (Pins, markers, a local
rail's label), parts included. A rail
redrawn for a kept label takes it and its Pin over; a VDD Pin marker placed
instead takes the Net and the kept label, Pin and Junction go. A reset never
means deleting the Cell.

## Labels and text

- Name Nets with `add-label` / Net Label `edit-text` (native `set-net-label`),
  which create the name claim and bound text together (free text does not).
  The target is a Net or a pin on the Net. Give `position` to guide automatic
  placement, or add `placement:"fixed"` for an exact anchor. `alignment`
  selects the text alignment. New labels report their annotation ID and
  anchor in `NET_LABEL_PLACED`. Plain text is a name drawn in its standard look (`VB1` as
  V over B1); RichText (runs use `value`) sets its own look. A name label's
  RichText with no `bold` anywhere is drawn bold like every other name, so
  styling only italic and subscripts keeps one weight across the figure. A math run in a
  Port or Net label renames the Net to its LaTeX (`\phi_1`), which the netlist
  export refuses: write Greek as the Unicode letter (`φ1`). Deleting a label
  removes its claim, not wires. Name nodes that scripts reference.
- `annotate` is for independent notes, with GUI Text defaults. `annotate` and
  `edit-text` take plain text (keeps existing spans) or RichText (replaces
  formatting; needed for fractions/formulas). `edit-text` is the GUI text commit:
  on a bound label new text renames the part or Net or sets the value.
- A name label's own look: `edit-text` on a Reference, alias, Cell Pin, Port,
  Net or supply label with RichText that spells the name (the same characters; the `_`
  before a subscript may be left out) only restyles it, e.g.
  `{runs:[{kind:"text",value:"AMP1"}]}` draws AMP1 as written instead of AMP₁,
  or V, an `in` subscript and a `+` superscript draw `Vin+` with its sign
  raised. A later rename keeps that styling around the new text; a Cell Pin
  display that does not spell its name is refused.
- `arrange-labels {instanceIds}` compacts default label slots and moves crowded
  labels to nearby clear spots in one undo, so no label reads as another
  part's; a label keeps a word's space beside its part's own wires. `side`
  (`left|right|top|bottom`) tries that side first; `"outside"` faces labels
  away from the centre line so differential halves mirror.
  `place-component` arranges labels that would land crowded. Where parts sit
  too close the value is left touching a wire: hide values or move parts. A
  requested Port name now covered moves to its first clear side.
  `compact:false` / `avoidCollisions:false` disable either part;
  `referenceStyle:"first-letter-subscript"` draws `RBIAS` as R_BIAS (and an
  unstyled Port name in its placed look, `vrfp` as v_rfp) without renaming.
  Manual, locked, hidden and restyled labels stay and are named
  (`LABELS_LEFT_IN_PLACE`); `includeManual:true` is a repair: only parts with
  a label the label findings report (struck, `VISUAL_LABEL_CROWDED`,
  overlapping, far, run on) — and aligned or mirrored cohort peers moving
  flush with them — move, hand-moved labels included, jointly per cohort
  (mirrored pairs try outward unwired sides when facing inward and colliding;
  rows/columns move uniformly, falling back per member only when a text-on-text
  overlap remains) by the least clear move (at most two grid steps when
  struck/overlapped/run-on, one when only crowded), beside its own part, no
  nearer a neighbour, name before value, crossing to an unwired side on severe
  clashes, or escaping a remaining text-on-text overlap onto any clear pocket
  within 3.5 grid steps of its owner (considering all labels, pin names and
  drafting text); optional `hideCrowdedValues:true` hides a colliding value
  display (`LABELS_VALUES_HIDDEN`, parameters untouched) as a last resort when
  name+value cannot fit; else they stay (`crowded`). A block's name stays; a
  Pin's name turns about its end; a VDD name tries the drawing's majority
  orientation first; unlocked upright Net and power labels still overlapping
  text slide along their wire or nudge near their owner while keeping their Net
  binding. Reported labels left are named (`unarranged`).
  Clearance observations never gate editing.
- `{kind:"apply-label-preset",preset:"textbook"}` (`circuit_text`) for the Cell
  or `targets` (`[{kind:"instance",reference:"M1"}]` or `id`; native
  `instanceIds`), one undo: hides every MOS W/L, shows ×m where `m` ≠ 1, leaves
  other values as they are, then arranges with `first-letter-subscript` (R_L,
  I_SS, M_1), counting the W/L space as free, repairing hand-moved labels as
  `includeManual` does. Labels arrange-labels leaves alone keep place and look.
- A full or `pins` Snapshot with `instanceLabels:true` (MCP object `inspect`)
  lists each instance's `annotations` (ids, text, `position`).
  `move-annotation` sets that position, `alignment` (`start|middle|end`)
  choosing which end stands there; geometry `inspect` `textBounds:true` reads a
  label's box. Legacy `move` has the same semantics without `alignment`;
  `transform` translates; both keep ownership and binding. A Net label moved
  within 20 units of its own wire segment stays attached; further away it is
  free but still names its Net. Rotation/anchor changes need annotation edits.

## User Component authoring

When a User Component editor is open, collaborate on its current candidate
through `user_components` authoring actions. `authoring-read` discovers the
workspace and returns its raw candidate, diagnostics, protected owner context
and `candidateRevision`, saved/applied checkpoint matches and publication
destination; no open editor returns `workspace:null`. `open:false` requires a
person to open the intended GUI editor. Use that
exact Project session, draft and open-session target for every write. A GUI
edit, Undo/Redo or reopened editor invalidates older handles/revisions;
composition refuses concurrent input. Reread and reconcile rather than
overwriting. Keep inactive Custom artwork and unfinished text intact.

`authoring-update` replaces the raw candidate visible in the GUI, including
invalid text; it never changes executable facts. `authoring-save` saves the
non-executable draft. `authoring-apply` with `dryRun:true` validates through the
GUI planner without writing; actual Apply advances the same applied facts
used by placement, netlist copy/export and simulation. Validation may be
pending just after an update; wait for the Editor and reread. Library editing
is isolated from drawing captures. Applying and saving do not publish.

For example, call `user_components` with
`{"request":{"action":"authoring-read"}}`, copy its candidate and change an
owned source file's `text`. Send `authoring-update` with that complete
`candidate`, the returned `target` and `expectedCandidateRevision`. Reread until
validation is ready, then send `authoring-apply` with the new revision and
`dryRun:true`; commit with `dryRun:false` only for the intended change. Let the
user inspect it in the same editor. Place captures the applied definition;
public publishing remains a separate action.

Use `read` to inspect an accessible valid definition, including an owned or
administrator-managed deleted record. `record` reads the raw record at
`componentId` and `expectedLibraryRevision`; set `deleted:true` for a deleted
selection. It remains available for malformed definitions without validating or
applying their circuit. Both reads use the same server permissions as GUI Details.

Manage Project checkpoints with `user_components` `drafts` and the current
`projectId`/`projectSessionId`. It returns typed targets, capacity limits and
`structureRevision`. `delete-drafts` takes those exact `targets`, the same session
and `expectedStructureRevision`; `dryRun:true` returns reclaimable bytes without
writing. Committed deletion is one Project Undo step; it keeps applied circuit
facts and current unsaved input. Shared source bodies are retained until explicitly
selected as a source draft. Read the open candidate again after deletion.
`discard_model_source_draft` with `definitionIds` removes only those authoring
candidates after checking `expectedDraft`; it preserves the source text and
original `baseRevision`. Omit `definitionIds` only to discard the whole draft.

Library `delete`/`restore` take `componentId` and `expectedLibraryRevision`;
`browse` with `deleted:true` lists manageable removals. They require
`components.publish`, use authenticated ownership, and return metadata even for
malformed definitions. Authors may restore their own withdrawals; administrator
removals require an administrator. Library lifecycle never changes placed copies.
Draft reads and dry runs require `circuit.snapshot`; committed draft deletion uses
the same Project edit scopes as authoring-save.

## External model sources

`advanced_transact` `structureEdits` `apply_model_source` defines a
Project-owned SPICE or Spectre source (files, entry, pinned dependencies) and
`definitions:[{definitionId,entry,portMap?}]`; optional
`transform:{language:"spectre",process:"sg13g2"}` runs the GUI's
Format/Process converter first. The native header derives target, port order
and defaults (zero ports valid); bound definitions update atomically.
`portMap` maps connected removed/renamed ports to new names, or `null` to
disconnect keeping wires; reorder keeps identity.

For a User Component each definition target takes a transient `authoring`:
`{symbolMode:"automatic"}` or
`{symbolMode:"custom",artworkText:"<Symbol JSON>"}` (bare, as
`set-cell-symbol-artwork` takes it, or `{"symbol":…}`; required to
create Custom; omitted on edit keeps the capture), optional `terminalDirections`
by formal port name (input/output/inout/passive), and an optional complete
`pinMap` from formal names to `{pinName}` or `{supply:"VSS"|"VDD"}` (identical
names map automatically when artwork has no binding). Never combine it with
compiled `symbol` or ID-keyed directions on one target; the edit schema covers
`artworkOrigin` and caller migrations. Validate with `dryRun:true`, then commit
at the same revisions. `place-component {symbol}` places such a part by its
artwork's symbol id (or the definition's name) as a call to the definition.
Its pins keep the definition's port names (`a`); actions also take the name the
artwork draws (`1`, Snapshot pin `drawnName`), and export writes the port.

For project definition editing use `apply_actions` command
`apply-component-definition` with `edit: {kind:"apply_model_source", ...}`.
It resolves all callers of the exact native owner, matching GUI Edit definition.
`apply-component-artwork` takes `instanceId` and a complete `definition` for
captured primitive or Symbol-only definitions. `create-component-variant` takes
`instanceId` and a fresh `identity`; it clones owned resources and rebinds only
that instance in one transaction. Inspect the resulting source/owner IDs before
editing the variant. Declarations and references are namespaced using parsed
source spans; global parameters or ambiguous opaque references require manual
source isolation. Display names may remain identical. These operations do not
publish. Dry-run and revision guards apply as for other authoring commands.

Only reviewed core SKY130 1.8 V and IHP SG13G2 low-voltage MOS conversions
exist; others refuse without partial change; converted spans cannot be reverse
edited. Only the SPICE projection runs (on qualified ngspice), whatever the
source language. Invalid raw text belongs in `save_model_source_draft`;
export, clipboard and simulation use the applied revision and owned helpers.
Raw upsert may add an imported owner, never replace an applied one; fork by
applying a new owner and definition ID with nonconflicting names. Never
duplicate a Project model in an experiment. Apply neither runs SPICE nor
certifies behaviour. `user_components` `browse`/`read` discover library
components; saving to your library or publishing is a separate guarded
operation.
