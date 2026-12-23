# Deterministic Netlist Export

Status: `accepted`

Primary owner: `packages/netlist`

Related ADR: [`hierarchy-netlist.md`](../adr/hierarchy-netlist.md)

## Purpose

Export converts persisted electrical facts into structural SPICE `.spi` and
Spectre `.scs` design netlists (Cells, ordered interfaces, devices, nodes,
targets, globals, raw parameters) by ordinary program logic: no AI, no drawing
geometry, no host PDK search. Libraries, corners, stimuli, analyses and saves
belong to a simulation deck ([simulation](simulation.md)).

## Authorities

| Fact                       | Authority                                                         | Never inferred from                                    |
| -------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------ |
| Cell name                  | `Document.netlist.name`                                           | Document title or filename                             |
| Cell interface order       | first occurrence, then explicit signal member order               | coordinates or alphabetical order                      |
| Connectivity               | Base-Net membership and the shared Logical-Net/interface resolver | SVG geometry, loose label text, or uncommitted overlap |
| Logical Net name/scope     | resolved owner-addressed marker claims                            | legacy Base fields or text appearance                  |
| Instance reference         | `Instance.reference`                                              | object ID or annotation text                           |
| Device class and pin order | reviewed device definition or child interface                     | `symbolId` string conventions or orientation           |
| Model/subcircuit target    | typed instance binding                                            | symbol name or PDK search                              |
| Parameters                 | typed raw parameter record                                        | rendered text or numeric evaluation                    |
| Dialect syntax             | requested printer                                                 | persisted source lines                                 |

- Retired `spice.name`, `spice.target`, `spice.pin.Pn`, `spice.param.*` are
  invalid and never read.
- Portable definitions share authoring interface validation: malformed ones
  block with `INVALID_COMPONENT_INTERFACE` even when loading is bypassed; every
  Symbol pin maps once with unique formal names. A descriptor calling a built-in
  model with an incompatible mapping is `COMPONENT_MODEL_INTERFACE_MISMATCH`.

The final ordered Cell interface for the export mode drives both the declaration
and every positional call. Formal Pin and [signal member identities](connectivity-and-routing.md#ordered-signals-and-buses)
select each caller's nodes. The mode projects names, escaping, generated ports
and collision diagnostics. Cell Properties reads this interface in `pin` mode.

## Persisted data model

The [model schema](../../packages/model/src/schema.ts) owns Cell interfaces and
Instance bindings; export defines no parallel shape.

- Names and values are length-bounded. Emitted identifiers are ASCII letters,
  digits and `_` (not starting with a digit), unique case-insensitively; other
  bounded source identifiers may persist so imports open, but block export and
  are never renamed.
- Cell Pin (`port`) and Bias Voltage Port (`port-filled`) each own one
  declaration via `terminals[].interfaceInstanceIds` and emit no line; the Port
  Name is `CellTerminal.name`. Same names (case-insensitive) fold into one
  formal node, first occurrence fixing order and spelling, without merging Base
  Nets. An explicit Agent `portCase` changes printed formal-name case.
  Bound terminal identities retain their authored names.
- Every manual device has an explicit Reference, unique per Cell with its
  descriptor prefix; model-backed devices carry a target; raw parameters are
  never evaluated. Formal defaults emit in stored order; a required-only formal
  blocks. SPICE import restores `.subckt` defaults.
- An external-subcircuit binding selects a project definition by
  `definitionId` (ordered terminals, master `name`); instances own raw overrides
  including explicit zero. An omitted override inherits the definition's
  default. Placing a bound instance never copies the drawn symbol's defaults
  into its call. Rebinding a passive keeps only overrides for the target's
  formals. A positional external call fits passive artwork when its current
  terminal names match the artwork pins. It keeps their source order.
  A saved passive call wired to its definition's own terminal names retains
  those connections on reopen and export. A new binding must fit its artwork.
  An override outside a Cell, source-backed declaration or reviewed passive's
  parameter interface blocks export and identifies the parameter. The Project retains the text
  for repair. A bus terminal is one call node per member, in
  member order, in both dialects; a source-backed definition's `.subckt` lists
  those expanded ports. `unresolved-subcircuit` keeps only a master name.
  Artwork never turns a call into a primitive.
- Reviewed native mappings may rename pins: SKY130 `res_high_po` and
  `res_xhigh_po` map `R0/R1/B` from resistor `1/2/B` (B is a Properties-only
  membership, never a Symbol pin, Route end or NoConnect).
  [Generic poly `res_generic_po`](https://github.com/efabless/skywater-pdk-libs-sky130_fd_pr/blob/1232782c1b9fab3aacda74d67ce7c92bf7da8105/models/sky130_fd_pr__model__r%2Bc.model.spice#L210)
  maps `t1/t2` from resistor `1/2`, with `w/l` and no substrate or multiplier.
  MIM capacitor and varactor `sky130_fd_pr__cap_var_lvt` map `C0/C1` from
  `1/2`. Mappings are offered only on their symbol; Var Cap (`P1/P2`) stays
  ideal and refuses a model.
- SPICE adds the invocation prefix only in derived IR (`M1` → `XM1` for
  subcircuit bindings); Spectre keeps the authored spelling. Legal names are
  reserved first; collisions get `_2`, `_3`. Editor renames map back
  (`XM2` → `M2`); imported X names are never rewritten.
- Reviewed SKY130 `l/w` are stored as metre strings and printed as micrometres in
  both dialects; editable geometry maps back. Printed keys map back to authored
  case; untouched fields keep their spelling.
- The continuous Profile MOS wrappers (01v8 including threshold variants,
  and g5v0d10v5) take
  `d g s b`. Their defaults are W=L=1 µm, nf=1 and zero junction geometry.
  Project and call both express `ad/as` in µm² and
  `pd/ps` in µm. An omitted field stays absent. A supplied literal or
  expression reaches the wrapper, including zero. An explicit change between
  these bindings and an SI MOS binding converts the supplied junction sizes.
  W is total width. Optional `nrd/nrs` are drain/source diffusion squares,
  each defaulting to `0.14/w` with W in µm. Zero bypasses that default.
  A global switch to SG13G2 rejects explicit diffusion squares before changing any device.
  `nf` reaches the MOS primitive and `m` scales the entire X call. The
  wrapper's native `mult` parameter scales mismatch terms.
  [NMOS declaration and primitive](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/sky130/models/models_fet.spice#L10037)
  · [PMOS declaration and primitive](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/sky130/models/models_fet.spice#L31455)
- SKY130 uses `m` for electrical parallel copies. Structural calls also pass
  the array count to the mismatch model as [MIM `mf`](https://github.com/google/skywater-pdk-libs-sky130_fd_pr/blob/f62031a1be9aefe902d6d54cddd6f59b57627436/cells/cap_mim_m3/sky130_fd_pr__cap_mim_m3_1.model.spice#L16)
  or high/xhigh poly `mult`. A count other than one also prints as `m` unless
  the instance supplies its own `m`. Both occurrences of a shared count edit
  the same field. Importing a native poly `mult` or MIM `mf` other than one without
  `m` sets `m=1` to preserve one copy. For the [continuous MIM wrappers](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/sky130/models/models_capacitors.spice#L101),
  generated simulation calls spell `mf` as `mult`. Each omitted dimension
  stays absent and takes the wrapper's 1 µm default. The 5 µm starting
  dimensions apply when placing a new MIM. An imported native MIM
  `mult` and `m` are independent and may each be omitted. Supplying both
  `mf` and `mult` is an error. The varactor's `vm` scales the device
  itself and gets no `m`. Import folds only a copy of the same count token
  where structural export repeats it. A lone `m` stays independent, as does
  an explicit `m` next to an array count of one.

## Device definition

[DeviceDescriptor](../../packages/devices/src/contract.ts) owns pin order,
invocation, parameter metadata and dialects; the
[registry](../../packages/devices/src/registry.ts) holds reviewed entries.
`DeviceParameterDefinition` serves Insert and Properties; required export fields
derive from `parameters`.

- The effective binding beats the Symbol default: explicit external masters and
  child Cells are never replaced by a built-in body.
  [Instance parameter contracts](../../packages/devices/src/instance-parameters.ts)
  serve Properties, Agent, ERC and Circuit source;
  [built-in model contracts](../../packages/devices/src/built-in-model-contracts.ts)
  own selectors, families, backend availability and defaults.
- External caller validation, Properties, export and simulation preparation
  use the same ordered terminal binding. The definition owns the target interface
  and its implementation. The instance's bound symbol maps local endpoints to
  that interface. Presentation edits retain existing callers' electrical bindings.
- Any Library part with a generated body, the chopper, SPDT and magnetic parts
  included, can be bound (`set-model`) to a Project Cell or external
  subcircuit without changing artwork or References. Its Pins or ports are the
  part's own pins (an op-amp's `IN+`, `IN-`, `OUT`) and optional VDD/VSS, or a
  chopper's or SPDT's optional `CK` for the clock its label names, met by name; a part
  with inputs `IN+`/`IN-` also meets a whole set of usual names (`INP`/`INN`,
  `VIP`/`VIN`, `VOUT`; [list](../agent/shared/authoring.md)) while the set
  has none of its own, never a set spelled two ways. The call follows the
  definition's order. A mismatch, or an external subcircuit that names its
  ports only by position, is `GATE_CELL_PIN_MISMATCH`. The definition owns its
  parameters and supplies; clearing restores the body, and the part's own
  parameters keep their values or take their defaults where unset (a Delay
  Cell's all reset).
  [Binding rules](../../packages/devices/src/gate-cell.ts).
- Generated masters are compiler-owned: one `generatedDefinitions` inventory
  carries comparator, logic, signal and magnetic bodies through printing and
  simulation, each emitted once. Factories produce typed recipes; printers own
  syntax only. Backend availability is not a PDK gate.
- The name is never the key ([rules](../../packages/netlist/src/library-part-calls.ts)):
  - An unbound Library part, storing its own body's name (or no binding, its
    symbol's master being that body), calls its generated body, whatever the
    Project defines.
  - The author's Cells, external subcircuits and model-source subcircuits
    keep their names, counted across the whole Project. A generated body one
    of them names is written as `icm_<name>` with its calls, else
    `LIBRARY_PART_NAME_COLLISION` (that name taken too, or the body already
    `icm_`).
  - A part naming another master (a comparator placed before the ideal one
    names `comparator`, stored or as its symbol's master) is bound, as
    `set-model` binds, to the Project's Cell or external subcircuit of that
    name, and ERC checks it so. A name only a model source defines is
    `LIBRARY_PART_NAME_COLLISION`; any other name stays a call to the
    reader's libraries in the part's port order.
  - `MASTER_NAME_COLLISION` is two of the author's definitions under one name.
- MOS pin order is D/G/S/B; hidden pins stay. Decorative symbols have no
  definition; an unsupported electrical Symbol blocks. Sources export only from
  a structural specification, never a display string.
- An independent voltage source that declares no parameters (the ammeter) is
  `DC 0` whatever its record holds: SPICE `VA1 a b DC 0`, Spectre
  `A1 (a b) vsource dc=0`, so the current through it can be probed.

### Ideal blocks

Bodies live in [analog blocks](../../packages/netlist/src/ideal-analog-block-models.ts),
[signal blocks](../../packages/netlist/src/ideal-signal-block-models.ts),
[semiconductor devices](../../packages/netlist/src/semiconductor-device-models.ts) and
[generated models](../../packages/netlist/src/generated-models.ts). Every Block
but the crystal, the potentiometer, the transmission line, the generic blocks
and the semiconductor devices declares
fixed `VDD`/`VSS` ports; logic ports follow Symbol pins.

- Voltage amplifier (`gain` 1), transconductors (`gm` 1m S) and the fully
  differential op-amp (unlimited) are E/G sources that VDD/VSS neither power
  nor clamp (frequency-independent unless `gbw` is set on the differential
  op-amp). The fully differential op-amp's outputs are `vocm` ± `gain`·V(IN+,
  IN−)/2 from ground (`vocm` 0, an ideal CMFB's level), body
  `opamp_differential`. While its `VOCM` pin has a Net, the call adds that
  node last and calls `icm_opamp_differential_vocm` (no `vocm`), whose outputs
  sit about V(VOCM); a retargeted part passes the node to its own master.
- Op-amp: `gain`·V(IN+, IN−) (default 1e6), exact between `vlow`/`vhigh` and
  bending onto each limit within 1e-4 of the span. Limits are volts or
  `VDD`/`VSS` (default). It is powered when its VDD is an authored Net
  (selected, the one drawn positive supply, or the one Net named `VDD` when none
  is drawn); a synthesized default `VDD` Pin leaves supply limits at ±5 V (owner
  decision). Competing supply candidates block with `MISSING_BLOCK_SUPPLY`. Both
  single-ended and fully differential
  op-amps accept optional positive `gbw` (Hz, single dominant pole at
  `gbw/gain` before clamping) and `rout` (Ω, series output resistance per
  output); leaving both unset preserves the memoryless bodies (`opamp`,
  `icm_opamp_vdd`, `icm_opamp_vss`, `icm_opamp_vdd_vss`, `opamp_differential`,
  `icm_opamp_differential_vocm`), while setting either selects the matching
  `_gbw` / `_rout` / `_gbw_rout` body variant; no call carries `vhigh=VDD`.
  Errors: `INVALID_IDEAL_OPAMP_LIMIT`, `INVALID_IDEAL_OPAMP_PARAMETER`.
- Extended amplifier variants (#2443): `single_to_diff_amplifier` (`gain` 10,
  `vocm` 0), `fully_differential_transconductance` (`gm` 1m S) and
  `differential_video_amplifier` (`gain` 100, `vocm` 0; 1 GΩ DC reference on
  `G1`/`G2`) are linear E/G-source bodies. `opamp_compensated` (1 GΩ on `COMP1`
  and optional `COMP2` via `icm_opamp_compensated_2`), `opamp_enable` (enabled
  through `ron` when `V(EN) > vt`, muted to `roff` below; optional `GND` via
  `icm_opamp_enable_gnd`), `opamp_bias` (`VBIAS` driven at `vbias` via 100 Ω;
  optional `EN` mute via `icm_opamp_bias_en`) and `differential_line_driver`
  (complementary `OUT+`/`OUT-` driven through `ron` when `V(EN) > ven`,
  tri-stated to `roff` below) are smooth behavioral bodies included in SPICE
  and Spectre.
- Board/magnetic subcircuits (#2444): `relay` prints as behavioral
  `spdt_relay` (coil `rcoil` 150 Ω; `COM` transfers smoothly from `NC` to `NO`
  above `|V(COIL+,COIL-)| = von`). `center-tap-xfmr` prints as coupled-inductor
  `center_tap_xfmr` (`LP`, `LS1`, `LS2` with `ls/4` halves and `abs(k)`
  intra-winding coupling) or 4-winding `icm_center_tap_xfmr_dual` when optional
  primary center tap `PC` is wired.
- Logic (SPICE): gates, buffer, inverter and D flip-flops print once ahead of the
  Cells; inputs are high above V(VDD,VSS)/2 via a `tanh` step `vt` (10 mV);
  outputs swing VSS→VDD through a one-pole delay `td` (10 ps); flip-flops sample D
  on CK rising, RST active high.
- Delay Cell (`delay_cell`: `VDD VSS A Y`) is noninverting logic propagation,
  not pure transport or a sampled `z^-1` delay. Relative to VSS, with
  `Vs=V(VDD,VSS)` and `L(v)=(1+tanh((v-Vs/2)/vt))/2`, its state obeys
  `tau*dx/dt+x=Vs*L(A)` and `Y=Vs*L(x)`, `tau=tpd/ln(2)`.
  Positive numeric `tpd` (10 ps) is the nominal settled full-swing 50% delay;
  positive numeric `vt` (10 mV) sets threshold width. Input slew/history can
  change delay and narrow pulses can be suppressed. Input is high impedance,
  output is an ideal voltage drive; no physical loading or power is modeled.
  Invalid parameters block export with `INVALID_DELAY_CELL_PARAMETER`.
  SPICE and Spectre project the same recipe; Spectre execution is not
  qualified.
- Adder: V(Y) = ±V(A) ± V(B). `signA`/`signB` are `+` (default) or `-` (`−` read
  and stored as `-`); signs pick the body (`adder`, `adder_minus_a`,
  `adder_minus_b`, `adder_minus_ab`), never a call parameter; `+ +` is
  byte-identical to unsigned. Errors and warnings: `INVALID_ADDER_SIGN`,
  `ADDER_SIGN_NOT_EXPORTED` (a subtracting adder calling another master).
  [`adder.ts`](../../packages/devices/src/adder.ts) is the
  single table; drawing: [Razavi contract](razavi-visual-contract.md#signal-flow-adder-signs).
- Multiplier: `gain`·V(A)·V(B), `gain` default 1/V. ADC/DAC: 2^`bits` (default 8)
  levels between VSS and VDD, unclocked, output VSS + LSB·code clamped, so
  ADC→DAC reproduces the quantized input. The differential ADC
  (`adc_differential`, `VIP VIN VOUT`) codes V(VIP,VIN) + Vs/2, so ±Vs/2 spans
  every code; the differential DAC (`dac_differential`, `VIN VOP VON`) decodes
  as the DAC to a level q above VSS and drives OUT± = VSS + Vs/2 ± (q − Vs/2)/2,
  so differential ADC→DAC reproduces the quantized differential input about
  mid-supply. `Vs=V(VDD,VSS)`.
- Comparator (`icm_ideal_comparator`, [contract](../../packages/devices/src/ideal-comparator.ts)):
  vlow + (high − vlow)·½(1 + tanh(V(VIP,VIN)/`vtransition`)). `vhigh` is `VDD`
  (default; resolved like a Block supply, `MISSING_BLOCK_SUPPLY` when two
  compete) or volts; `vlow` volts (0); `vtransition` positive (`1m`). `VDD`
  calls `icm_ideal_comparator_vdd` (`VDD VIP VIN VOUT`, adds a VDD pin, no
  ground); numbers call `icm_ideal_comparator` (`VIP VIN VOUT`) byte-identically
  (stored `vhigh=1` is not migrated). Errors:
  `INVALID_IDEAL_COMPARATOR_PARAMETER` (also ERC and immediate Agent refusal).
- Fully differential comparator (`comparator-differential`) shares those
  parameters and checks. `OUT+` uses the comparator transfer above; `OUT-`
  uses its complement, so their sum is high + vlow and equal inputs put both
  at the midpoint. Bodies `icm_ideal_comparator_differential` (`VIP VIN VOP
VON`) and `icm_ideal_comparator_differential_vdd` (`VDD VIP VIN VOP VON`)
  read neither VSS nor an implicit clock. The model is ideal, unlatched and
  memoryless; the Symbol's step mark adds no hysteresis or propagation delay.
- Crystal (`crystal`: `n1 n2`, no supplies) is its Butterworth-Van Dyke
  equivalent: `rm`, `lm`, `cm` in series across the pins and `c0` across them,
  defaults 25 Ω, 12.7 mH, 20 fF and 5 pF, a 10 MHz fundamental
  (fs = 1/(2π√(lm·cm))). SPICE has no crystal card, so the part is an `X` call
  of that body; its Reference takes `X` like every call.
- Potentiometer (`potentiometer`: `n1 nw n2` for pins 1, W, 2, no supplies)
  is two resistors, `max(r·pos, 1m)` from end 1 to the wiper and
  `max(r·(1−pos), 1m)` from the wiper to end 2, defaults `r` = 10 kΩ and
  `pos` = 0.5; the 1 mΩ floor keeps a wiper at either end well conditioned. It
  is an `X` call of that body, as the crystal is.
- Transmission line (`transmission_line`: `p1 n1 p2 n2` for pins P1, N1, P2,
  N2, no supplies) is one lossless line, SPICE `T1 p1 n1 p2 n2 Z0={z0}
TD={td}`, Spectre `T1 (p1 n1 p2 n2) tline z0=z0 td=td`; defaults `z0` =
  50 Ω, `td` = 1 ns. A line given by frequency and normalized length takes
  `td` = nl/f (`{0.25/1G}`). It is an `X` call of that body, as the crystal is.
- Semiconductor devices SPICE has no card for are `X` calls of textbook
  equivalent circuits, no supplies, each body carrying its own model cards
  with the generic cards' parameters (`de` the DIODE card, `qn`/`qp` the
  NPN/PNP cards), so a Project model of any name never reaches them:
  - Unijunction (`ujt`: `e b1 b2`): `RB1 nb b1 {rbb*eta}`,
    `RB2 b2 nb {rbb*(1-eta)}` and the emitter diode `DE e nb`; defaults
    `rbb` = 7 kΩ, `eta` = 0.65. No conductivity modulation, so no negative
    resistance past the peak point.
  - PUT (`put`: `a g k`, no parameters): the two-transistor thyristor,
    `Q1 nk g a qp` and `Q2 g nk k qn`, with `RGK nk k 1Meg` holding the inner
    gate while both are off and `CGK nk k 10p` giving the switch a finite
    speed; it fires once A is a diode drop above G.
  - Shockley diode (`shockley`: `a k`): the same pair with the gate inside,
    `Q1 p2 n1 a qp`, `Q2 n1 p2 k qn`, the centre junction's avalanche as
    `VBO n1 nz {vbo-1.9}` and `DBO nz p2 dj`, `RGK p2 k 1k` and
    `CGK p2 k 10p`; default `vbo` = 10 V. It breaks over at about `vbo`
    (about 0.65 mA) and holds at about 0.8 V down to about 0.8 mA.
  - Thyristor (`scr`: `a g k`): the PUT's pair with the gate on the NPN's
    base, `Q1 g n1 a qp off`, `Q2 n1 g k qn off`, `RAG`/`CAG` 10 kΩ/10 pF on
    the inner gate and `RGK`/`CGK` 1 kΩ/10 pF on G; it rests off, fires when
    G draws about 0.65 mA and holds once fired.
  - IGBT (`igbt`: `c g e`): `M1 nb g e e nm w=1m l=1u` (BSIM4, `vth0` 4 V)
    from the base of `Q1 e nb c qp` to E.
  - Current-regulative diode (`crd`: `a k`): `J1 a k k cj area={idss/1m}` on
    a card of IDSS 1 mA, VTO −2 V, LAMBDA 0.002; default `idss` = 5 mA.
  - Schottky-clamped NPN (`schottky_npn`: `c b e`): `Q1 c b e qn` and
    `DS b c ds` on the generic DSCH card's parameters.
- Regulators and board parts are `X` calls the same way:
  - Shunt regulator (`tl431`: `k a ref`): `VREF nr a DC 2.495`,
    `EAMP nx a ref nr 1000`, `RB nx nb 1k`, `Q1 k nb a qn`, `DREV a k dj`;
    it sinks K to A to hold REF 2.495 V above A.
  - Regulator and reference (`voltage_regulator`, `voltage_reference`:
    `in gnd out`): `VREF nr gnd DC {vout}`, `EAMP nx gnd nr out 1000`,
    `RB nx nb 1k`, `Q1 in nb out qn`; `vout` 5 V and 2.5 V. No dropout or
    current limit.
  - Solar cell (`solar_cell`: `p n`): `IPH n p DC {isc}` beside `D1 p n dj`;
    `isc` 10 mA.
  - Antenna (`antenna`: `p`): `R1 p 0 1G`.
  - Controlled current source (`controlled_current_source`: `p n ctrl`):
    `GCORE p n ctrl 0 {gm}`, `gm` 1 mS.
- Fuse (10 mΩ), voltmeter (10 MΩ), DC motor (10 Ω) are R cards, the piezo
  buzzer (20 nF) a C card, the thermocouple (1 mV) and noise source (DC 0,
  AC 1) V cards; Apply process leaves these sources at their own levels.
- A body transistor marked off prints `off` (SPICE) or `region=off`
  (Spectre). Photodiode and varactor diode are D cards on `DIODE`, the
  phototransistor a Q card on `NPN`, the MESFET a J card on `NJF`.
- SPICE includes all bodies;
  Spectre includes comparator, combinational gates (`bsource` with RC delay),
  the crystal, the potentiometer, the transmission line and the semiconductor
  devices; DFF,
  multiplier and converters stay call-only with `SPECTRE_MODEL_NOT_INCLUDED`.
  That call's name is the reader's interface: where a Cell, or an external
  subcircuit or model source, in the netlist defines it, an unbound part
  refuses with `LIBRARY_PART_NAME_COLLISION` naming `set-model`.
  Other Analog Blocks are black-box calls.
- The generic blocks, impedance (`impedance`: `n1 n2`) and two-port
  (`two_port`: `p1 n1 p2 n2`), no supplies, have no body in any format: each
  is that call alone, with the warning `GENERIC_BLOCK_UNDEFINED`, under the
  same collision rule. `set-model` names the subcircuit one stands for (any
  identifier, an `unresolved-subcircuit` binding, no warning) unless a Cell
  or external subcircuit of that name is bound by Pin name instead.

### Switches

- Every switch is an ngspice `S` card through `ideal_switch` (`SW`: RON 1 Ω,
  ROFF 1e12 Ω, VT 0.5 V, VH 0) printed once per using Cell; Spectre uses a hard
  `bsource`. No clock is invented.
- A chopper or SPDT (`spdt-switch`, `simple-spdt-switch`) calls one generated
  body of ideal switches on the clock its label names, passed last:
  `ideal_chopper` (`INP INN OUTP OUTN CK`; straight while high, crossed while
  low) and `ideal_spdt` (`COM A B CK`; COM–A while high, COM–B while low).
  SPICE switches each path with an `S` card, the low side on the negated
  threshold; Spectre uses the hard `bsource`. One side conducts at
  a time; the complement is the part's own.
- Two-terminal switches follow the phase their label names, shown or hidden
  (Φ₁ → `PHI1`; a label showing its own name is its own phase,
  `S1 a b S1 VSS ideal_switch`; Properties edits it as `control`);
  single-ended ones use CTRL; both read against the Cell's ground (`VSS`, `0` at
  a deck top). The phase node is the same-Cell Net of that name.
- An overbar names a separate `_bar` signal; export never inverts or adds an
  inverter.
- A phase no Net supplies becomes an input pin after authored pins and ground,
  propagated up through callers; at a deck top it is a plain node.

### Generic models

- Diodes in a Process without its own target
  bind to `DIODE`; Zeners never do: one is placed with `bv` 5.1, which builds
  its own model card in SPICE and Spectre (`icm_zener_<ref>`, `D` with `BV`/`IBV`), and one with neither `bv` nor a model reports
  `MISSING_MODEL_TARGET`. Each Cell
  naming `DIODE` carries `.model DIODE D(IS=1e-14 N=1)` (information
  `GENERIC_DIODE_MODEL`). Schottky diodes in every Process bind to `DSCH`,
  `.model DSCH D(IS=1e-8 N=1.05 RS=1)` (information `GENERIC_SCHOTTKY_MODEL`).
- BJTs without a Process target bind to `NPN`/`PNP` with cards
  `.model NPN NPN(IS=1e-16 BF=100 VAF=100)` and
  `.model PNP PNP(IS=1e-16 BF=50 VAF=50)` (information `GENERIC_BJT_MODEL`).
- JFETs (`J<ref> d g s`) in every Process bind to `NJF`/`PJF` with cards
  `.model NJF NJF(VTO=-2 BETA=1e-3 LAMBDA=0.01)` and
  `.model PJF PJF(VTO=-2 BETA=1e-3 LAMBDA=0.01)` (information
  `GENERIC_JFET_MODEL`); SPICE's PJF takes VTO negative as NJF does.
- Depletion MOS in every Process bind to `NMOS_DEP`/`PMOS_DEP`, BSIM4 with the
  threshold moved past zero: `.model NMOS_DEP nmos level=54 vth0=-1` and
  `.model PMOS_DEP pmos level=54 vth0=1` (information
  `GENERIC_DEPLETION_MOS_MODEL`), carried in a run's SPICE deck too; Spectre
  `model NMOS_DEP bsim4 type=n vth0=-1` (`PMOS_DEP` `type=p vth0=1`).
- A same-name model in the imported SPICE suppresses the ordinary stand-in; one in
  a folder's files only for that folder's runs. A netlist handed out and a
  run's `circuit.spice` print the
  imported files' top-level cards their parts call, as written, after the Cells
  (`* Models of the imported files`; Spectre keeps a Spectre file's own
  statements, and a SPICE card goes in Spectre as the converter writes it). A
  card inside an imported subcircuit is that Cell's alone: it prints inside
  the Cell when the Cell's own parts call it, and there takes the place of a
  file's card of its name. So the netlist never calls a model it read but no
  longer defines. A stand-in a Cell carries, or a card a Project model source
  declares, prints there instead. A run leaves out a name its folder's files
  define, card or function, and a reviewed PDK device's. Cards in a `.lib` section or a `.control` block are neither the
  file's nor a Cell's. The files' `.func` definitions follow the same scopes:
  SPICE prints those the netlist calls, and those they call, as written, inside
  the Cell or after the Cells (`* Functions of the imported files`); of two of
  a name in a scope, the last. Spectre has no reviewed form for them: a value
  that calls one blocks, and so does a model card
  (`UNTRANSLATABLE_MODEL_FUNCTION`). The stand-in card itself, as the
  export writes it in SPICE or Spectre (type and parameters, in any case or
  order), suppresses nothing: a netlist the editor wrote, imported again, holds
  it (#1789). Spectre export carries native stand-ins with the same parameters:
  `model DIODE diode is=1e-14 n=1` (`DSCH` likewise), `model NPN bjt type=npn is=1e-16 bf=100 vaf=100`,
  `model PNP bjt type=pnp is=1e-16 bf=50 vaf=50` and
  `model NJF jfet type=n vto=-2 beta=1e-3 lambda=0.01` (`PJF` `type=p`).
- A netlist handed out (panel, copy, save, `SPICE+RNL`, `Spectre+RNL`) and an
  ngspice run's deck (#2555) carry BSIM4 stand-ins for generic `NMOS`/`PMOS` in
  each Cell naming them (information `GENERIC_MOS_MODEL`), so exported decks
  read back with each part's channel and run: `.model NMOS nmos level=54` and
  `.model PMOS pmos level=54` in SPICE, `model NMOS bsim4 type=n` and
  `model PMOS bsim4 type=p` in Spectre. BSIM4 accepts an authored `nf`.
  ngspice and Spectre read these defaults. Author-defined cards in the run's
  sources still suppress the stand-in.
  Generic `SW` carries no stand-in; SPICE reports information
  `GENERIC_MODEL_UNDEFINED`, silenced when the author defines the model.
- An imported part naming a model no card in its sources declares
  (`instanceEvidence` `typed-only`, or `untyped` for its family's box) keeps
  its external reference until an author selects a Canvas target. For a
  compatible generic model with the same name, **Use generic** in Properties
  and the Agent `set-model` action record an explicit Canvas selection. The
  selection preserves raw parameters, terminal order and import connectivity
  evidence. The built-in descriptor checks the selected model's parameters.
  Undo restores the imported evidence. Where a name is shared with an external
  reference or author-defined card, a handed-out netlist gives the stand-in its
  own name and keeps the external target's original spelling. The alias card
  prints once at file scope so subsequent imports retain its declaration.
  Simulation-folder model cards retain their precedence in the run's deck.
- A netlist handed out keeps an external reference without a card
  (information `IMPORTED_MODEL_EXTERNAL`, each part with its source location).
  A run whose files, imported cards, Project model sources and reviewed tables
  define none of them refuses (`IMPORTED_MODEL_MISSING`); it warns instead when a file of the
  run includes another file (`.include`, `.lib FILE SECTION`, Spectre
  `include`) this check cannot read. Neither kind, nor a part whose target was
  changed in Canvas, raises `ERC_MISSING_MODEL`: the reader's library holds its
  card.

### Magnetics

- An unbound T-coil, transformer or center-tap inductor is an `X` call on a
  built-in defined once ahead of the Cells: `tcoil` (`n1 n2 n3`: `L1 n1 n3 {l1}`, `L2 n3 n2 {l2}`,
  `K12 L1 L2 {k}`, `CB n1 n2 {cb}`), `xfmr` (`p_minus p_plus s_minus s_plus`:
  `LP p_plus p_minus {lp}`, `LS s_plus s_minus {ls}`, `K1 LP LS {k}`),
  `ct_inductor` (the T-coil without `CB`, `k` default 0).
- Windings start at the polarity dot (pin 1 and the tap; P+ and S+). Spectre uses
  `inductor`/`mutual_inductor`.
- Errors: `MAGNETIC_PARAMETER_NOT_ACCEPTED`, `MAGNETIC_COUPLING_OUT_OF_RANGE`.

## Net rules

- Extraction consumes the [connectivity contract](connectivity-and-routing.md#net-naming-and-lifecycle)
  and the [formal interface](schematic-model.md#electrical-authority), never
  spelling, geometry or hints.
- Global spelling comes from claims, formal names, declarations and hints in
  authority order; authored-token collisions block; Cadence bang spelling is an
  explicit operation profile only.
- Unnamed local Nets get transient `net0`, `net1`, … in stable order, skipping
  authored names; Formal Port Nets use the Port name.
- Globals need explicit names; global `0` is the reference; other globals use the
  dialect declaration, never ports; except `0`, a Net cannot be both formal Pin
  and global.
- An unconnected terminal needs `NoConnect`; each gets an exporter-only node
  `NC0001`, … (information `GENERATED_NO_CONNECT_NODE`).
- Coordinates, styling and flightlines never affect the IR.

## Transient Export IR

- [DesignNetlistIR](../../packages/netlist/src/ir.ts) is distinct from import
  `CircuitIR` and never persisted. Extraction validates the whole hierarchy first;
  Cells are dependency-first with stable ties; cycles are errors; net markers are
  omitted. The IR holds no geometry, source text, include, analysis or PDK path;
  a Cell may carry model cards only its instances use.
- Project-owned external text is composed after printing through the shared
  model-source inventory (each owner and helper closure once; environment
  libraries keep pinned identities), identically for copy, panel and export.
  A SPICE source the Spectre conversion refuses goes into SCS as written, in
  a `simulator lang=spice` section (`MODEL_SOURCE_SPICE_SECTION`, a warning);
  one that converts is converted.
- Instance overrides retain their authored text. Spectre export translates
  SPICE scalar arithmetic, including bare expressions and scale suffixes. An
  unsupported expression blocks that export with the instance and parameter
  in `UNTRANSLATABLE_PARAMETER_EXPRESSION`.
- Printed body spans map to owner, applied revision, file and offset; body and
  default edits Apply to that owner; interface and cross-owner edits need the
  external circuit sheet. Drafts never replace applied bytes.
- A declared external interface can be copied or exported as a structural
  call with a missing-body warning. Preparation requires a resolved
  implementation. An inferred interface still requires confirmation for plain
  SPICE and Spectre export.

## Printer contracts

Printers are pure functions of a validated IR.

- SPICE: version comment, sorted `.global`, file-scope stand-in aliases, magnetic subcircuits,
  dependency-first `.subckt`/`.ends`, ordered formals, Cell-local `.model`,
  device lines, deterministic continuations; never `.include`, `.lib`, analyses,
  stimuli or `.end`.
- Spectre: version comment, `simulator lang=spectre`, sorted `global`,
  dependency-first `subckt`/`ends`, parenthesized nodes, Cell-local `parameters`;
  never includes, sections, options, analyses, stimuli or saves, except the
  one [GPDK045 library include](#process-configuration). An independent
  source the SPICE import kept as written, its AC and PULSE, SIN or PWL in its
  dc text (`0.9 AC 1 0 PULSE(…)`), prints in Spectre's terms
  (`type=pulse val0=… dc=0.9 mag=1 phase=0`); SPICE prints the text unchanged.
  A sine's `dc` is its offset; a DC value other than the offset prints apart
  (`dc=1 sinedc=0`).
- A controlled source prints its gain, then the card's other parameters as
  written. In Spectre only `m` on a current output (`vccs`, `cccs`) has a
  reviewed form; any other blocks with
  `UNTRANSLATABLE_CONTROLLED_SOURCE_PARAMETER`.
- Values hold numbers as SPICE reads them; Spectre prints each one in its own
  spelling: the digits as written, the scale respelled (SPICE's `Meg` is
  Spectre's `M`, SPICE's `M` and `m` its `m`, `mil` a plain decimal) and no
  unit after it (`100fF` as `100f`, `1MegΩ` as `1M`, `50ps` as `50p`), a
  number in braces too (`{10meg}` as `10M`). In scalar expressions, numeric
  literals use the output dialect and parameter names keep their spelling.
  Spectre groups a spaced expression in parentheses. Netlist edits restore
  SPICE scales (`4.7M` as `4.7Meg`) and the device's Project units.

## Diagnostics and failure behavior

Diagnostics carry code, severity, Document ID and object IDs. Any error means no
IR and no partial netlist for Copy or export.

- Errors include invalid identifiers, mismatched formal mappings, unconnected
  terminals without `NoConnect`, unnamed globals, duplicate
  names, multiply assigned terminals, missing definition/pin/Reference/target/
  parameter (no netlist record reads as empty), wrong prefix, unresolved child,
  cycles, unsupported dialect/device and resource limits.
- Warnings include `MILLI_SCALE_VALUE` (upper-case `M` before a unit,
  exported as written). A Port's direction is never checked: no netlist
  writes one, and declarations of one name may state different directions. Nothing downgrades a
  missing electrical fact.

### One electrical extraction authority

Preview, copy, download and simulation circuits call the same strict extractor
on the same bindings; no surface applies a local profile, swaps masters, fills
parameters or renumbers first.

#### Process configuration

- The Project owns its process (initially SKY130), family targets and parameter
  presets per model. Output format and local library paths stay in the browser.
  Changes update all following devices across Cells in one undo. A missing
  required parameter, incompatible terminal or unsafe conversion identifies
  the device and prevents the whole change.
- When a saved [process package](process-packages.md) is unavailable, keep
  its identity, targets, stored bindings and parameter overrides. Show the
  missing package. Suspend inheritance and **Fill devices** until the user
  selects an installed process or restores the package. Complete interfaces
  retain structural export.
- Ordinary placements follow the Project. Choosing a specific model, even the
  current one or Ideal, overrides it. Imported and older calls retain their
  bindings. **Follow global** restores one device, a selection or a family.
  Explicit parameters survive compatible changes independently of the model,
  even at the preset value. **Fill devices** fills missing electrical facts.
- Netlist, Insert Component and instance Properties share one model catalogue
  for the symbol and process. Built-in choices, supported PDK models and
  compatible Project subcircuits retain their order and source when selected.
  A selected authored passive definition binds by its Project ID even when
  its name matches a reviewed PDK master.
  Properties edits the model in the Code field `netlistTarget`. Its inline
  menu includes the current binding even outside the selected process.
  `@global` follows the Project and shows the resolved target beside the field.
  A literal name pins the instance even when it matches the global model.
  Only the Code view uses this token. Project files retain the binding and
  inheritance flag.
- Insert searches released, selectable masters by full or short name without
  regard to case. Exact matches precede variants. Show the process, required
  symbol and any conflicting Project definition or unavailable process.
  A Devices link selects a binding in a fresh circuit after checking its
  process release, master and binding ID. Only user placement adds a device.
  Properties previews cross-symbol choices separately. A confirmed change
  commits the drawing, binding and parameters together. Preserve terminal
  roles, omitted optional parameters and compatible explicit values. Reject
  unmappable connections and unsupported overrides. Leave new CT and SUB
  terminals unassigned.
- A model selection commits the binding, usable parameters and terminal
  changes together. Compatible instance values and expressions carry across.
  When a passive changes between a reviewed model and an ideal primitive,
  show a supported estimate or ask for the value before committing. An
  explicitly supplied ideal value selects the primitive, even at the preset.
- Canvas supplies starting dimensions for supported geometry-based models.
  Users can override them independently per model under Netlist configuration.
  A cleared optional parameter stays omitted across compatible presets.
  A native model supplies omission behavior from its pinned interface.
  A saved explicit parameter passes to the model even at the native default.
  Preview, reopening, export and simulation preparation use the saved binding,
  parameter values and connections.
- The pinned IHP SG13G2 wrappers define `sg13_lv_*`/`sg13_hv_*`
  (`d g s b`; `w l ng m` and optional junction overrides in
  [Properties](schematic-model.md#electrical-authority)), `npn13G2`/`npn13G2l`/`npn13G2v` (`c b e bn`; `le we
Nx`), `pnpMPA` (`c b e`; `a p m`), `rsil`/`rppd`/`rhigh` (`1 2 bn`;
  `w l [b] m`, bends on rppd and rhigh only), `cap_cmim` (`PLUS MINUS`),
  `cap_rfcmim` (`PLUS MINUS bn`), and the MOS varactor
  `sg13_hv_svaricap` (`G1 W G2 bn`; `w l Nx m`) on the MOS Varactor symbol
  only, which has no netlist form without it and which placement or a
  Process fill under SG13G2 binds. The substrate tap `ptap1` and well tap `ntap1`
  take terminals `1 2` and R in ohms (default 262.8). Both accept W/L in metres
  (default 0.78 µm each) and pass only R to the resistor. The X-call multiplier `m` places parallel
  copies. Switching an ideal resistor to either tap retains its authored value
  as R. Switching back returns R/m. Tap dimensions start at 0.78 µm and
  follow the PCell bounds. R and the parallel count must be positive. [IHP wrapper at the pinned revision](https://github.com/IHP-GmbH/IHP-Open-PDK/blob/5e6d592e4002946a4616f798c357f0f3c06cf3b6/ihp-sg13g2/libs.tech/ngspice/models/resistors_mod.lib#L19-L35)
- [RF MIM](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/sg13g2/models/models/capacitors_mod.lib#L85)
  supports W/L of 7–75 µm and `wfeed` of 1–30 µm up to W − 1.2 µm.
  Omission takes 7/7/2 µm. New placements start at 10/10/5 µm.
- ICS55 uses the four-terminal MOS names in the [v2 9T standard-cell CDL](https://github.com/openecos-projects/icsprout55-pdk/tree/10054695f86cf26a96ea8aba69f7ec414afde593/IP/STD_cell).
  The SVT placement presets use the CDL’s 230 nm NMOS and 300 nm PMOS
  widths at L = 60 nm. The binding supplies structural export.
- GPDK045 (Cadence's licensed 45 nm kit) binds four-terminal MOS models
  `nmos1v`, `nmos1v_lvt`, `nmos1v_hvt`, `nmos2v` and the matching `pmos*`
  (`d g s b`; `w l nf m`); R/C/L stay ideal. New targets default to `nmos1v`/`pmos1v`
  with the kit CDF's `l=45n w=120n`; a 2 V target starts at `l=150n w=400n`.
  A Project using these MOS bindings receives the include in its Spectre
  file. That file
  carries `include "<directory>/gpdk045.scs" section=<corner>` after
  `simulator lang=spectre`; `profiles.gpdk045.models` stores `directory`
  (default `<models>`) and `corner` (`tt`, `ff`, `ss`, `fs`, `sf`; default `tt`).
  The Agent and command line use those defaults; the browser's Agent reads use
  the reader's. Canvas ships no GPDK045 model file and runs no GPDK045 simulation.
- SG13G2 R/C presets use `rppd`/`cap_cmim`. The Netlist shortcuts include NPN
  and PNP. R/C retain an explicit Ideal choice.
- Properties and export share literal parameter warnings for reviewed models;
  SG13G2 MOS warnings distinguish PSP103 input limits, per-finger
  characterization and PCell drawing guidance. SG13G2 passives retain their
  PCell bounds. For SG13G2 HBTs the mask dimensions
  follow the pinned VBIC characterization. `npn13G2` uses 0.90 × 0.07 µm
  and 1–10 emitters. `npn13G2l` and `npn13G2v` use 1–4 emitters,
  lengths of 1–2.5 and 1–5 µm and fixed widths of 0.07 and 0.12 µm,
  respectively. Omitted dimensions use the wrapper values. The cards
  scale with count and, for variable lengths, length. Width and the
  `pnpMPA` perimeter pass through without scaling the deterministic models. Reviewed scalar
  parameters follow the [instance override rules](#transient-export-ir).
  Changing targets preserves authored values.
  **Model defaults** restores only the selected model's parameter defaults,
  keeping identity, placement, appearance and connections.
- Standard-cell target suggestions follow Process and gate function and use
  advertised qualified masters; offline export keeps reviewed example names.
- TSMC 28 and TSMC 180 are not offered: they are not open processes. A
  stored preference selecting one reads as Custom, which takes its templates
  while unedited; pasted configuration or an Agent `transform.process` naming
  one is refused with the open choices. Parts keep their model names and values, and
  Library gates already bound to TSMC 28 HPC+ cells keep exporting; no
  suggestion names those cells.

#### Resistor and capacitor values across Processes

- For a selected resistor or capacitor, **Convert by value** previews the
  proposed target, geometry and approximation or limit. Apply changes only
  that instance in one undoable transaction. An unconvertible value or
  target leaves its binding and parameters intact.
- Explicit conversion and process transforms carry the value when the
  source and target have reviewed conversion models. PDK → ideal: R = ρ·L_eff/W ÷ multiplier,
  C = (area·W·L + perimeter·2(W+L)) × multiplier, written with units
  (`25.4pF`, `232kΩ`, 3 digits). Ideal → PDK: a resistor keeps the Process's
  width and solves L (parallel copies below the shortest L, series bends
  above the longest where the model has them, else stops there); a capacitor
  is square, split into parallel copies past its largest side or value; at
  most 100 copies; sizes on the Process's grid. PDK → PDK goes through the
  value. SG13G2 uses `m`. SKY130 uses an explicit `m` first, then the
  structural array count (poly `mult` or MIM `mf`). The continuous MIM
  mismatch setting `mult` alone still represents one electrical copy.
  Only a reviewed library binding supplies a PDK density. A Project-owned
  source keeps its own behavior even when it shares a PDK master name.
- Each process package owns its optional density table and sources.
  MIM conversion estimates the value from the documented area and perimeter
  densities. Browser AC references use the continuous card's effective
  width and length. A device missing from the table (SKY130 `res_generic_po`, varactor; SG13G2
  `cap_rfcmim`), or a value or size that is not a number, keeps the part's
  device and parameters.
- Each such part is reported, never silently: `PROCESS_VALUE_CONVERTED`
  (approximate: contact and head resistance are left out),
  `PROCESS_VALUE_CLAMPED` (the device's size limit stops it short) or
  `PROCESS_VALUE_KEPT`, as export warnings (headless `workspaceNetlist`,
  Agent `read-netlist` diagnostics) and in the Netlist panel’s conversion preview. A part being placed takes the device's own size.
- Import reads an `M` card naming a reviewed SKY130 transistor without a
  same-name `.model` as its `X` wrapper; a model binding naming a reviewed device
  warns `REVIEWED_DEVICE_AS_MODEL_CARD`.
- SKY130's `diode_pw2nd_05v5` and `diode_pd2nw_05v5` are reviewed wrappers
  (`a c`, from the Diode's A and K): `area` in µm² and `perim` in µm pass
  through as written (wrapper defaults 1 and 1; outside 0.01 µm²–1 mm² or
  0–4 mm warns `REVIEWED_PARAMETER_OUT_OF_RANGE`), then `m`. A model binding
  of either name warns as above, pointing to Properties only.
- SG13G2's ESD cells are reviewed wrappers on the Diode with `m` alone.
  `diodevdd_*` and `diodevss_*` (`VDD PAD VSS`) join the pad to one rail and
  keep the other as a property terminal: `VSS` is the p-substrate, `VDD` the
  Cell's supply. `nmoscl_*` (`VDD VSS`) stand between the rails.

#### Substrate and negative supplies

- Reviewed p-substrate terminals (SKY130 PNP collector; NPN, high/xhigh poly resistor,
  varactor and inductor substrates) belong on ground or the lowest supply (a Net
  named `VSS`, `AVSS`, `GND`, `VEE`, `VNEG`, `SUB`, `VSUB`, any case); elsewhere
  `PDK_SUBSTRATE_TERMINAL`.
- A supply marker or rail named like `VEE`, `VSS`, `VNEG` or `-15V` is the
  (single) negative supply. Process-bound substrates take it while the NMOS default is
  unset or ground; an NMOS default elsewhere is the substrate default
  (`bulkDefaults.nmos`); else ground. Changing it (Cell Properties or Agent
  `set-mos-bulk-default` `{mos:"nmos"}`) moves followers; explicit Substrate
  Nets stay. A substrate on ground beside a negative supply warns
  `PDK_SUBSTRATE_ABOVE_NEGATIVE_SUPPLY` once per Cell.

#### SKY130 MOS sizing

- DMOS takes `sky130_fd_pr__nfet_g5v0d16v0`/`pfet_g5v0d16v0` or a 20 V device.
  20 V devices expose `m` and always print their channel: `nfet_20v0` L 2.95
  W 29.41; `nfet_20v0_nvt` L 1.5 W 30; `nfet_20v0_zvt` L 5 W 30; `pfet_20v0`
  L 0.5 W 30 (µm).
- 16 V sizes exist only at N: W 5, 20 or 50–60 at L 0.7, or W 5 or 20 at L 2.2;
  P: W 5–50 at L 0.66 or 2.16 (µm, total W). Edits to an already bound device reject invalid
  numeric pairs. Set both fields together to change bins. Placement, rebinding
  and legacy load retain the minimal repair to W 5 and L 0.7 N / 0.66 P.
- Import rejects conflicting fixed dimensions and out-of-bin numeric 16 V calls
  before Project repair. Prepare checks the emitted call and authored X lines.
  The 3.3/5 V NVT and 16 V pairs require literal W and L in µm, with positive
  integer `nf` when supplied. NVT total W cannot exceed 101 µm. The four 20 V
  wrappers use their fixed channels. All eight take positive integer `m` and
  preserve omitted or nonnegative literal `ad as pd ps nrd nrs`. Other arguments
  and expressions are refused at Prepare. Profile admission still applies.
- Other SKY130 MOS limits on Production (W per finger = W/`nf`):

| Device                                    | L from  | L up to  | W per finger from |
| ----------------------------------------- | ------- | -------- | ----------------- |
| `nfet_01v8`, `pfet_01v8`, `nfet_01v8_lvt` | 0.15 µm | 20.2 µm  | 0.42 µm           |
| `pfet_01v8_hvt`                           | 0.15 µm | 20.2 µm  | 0.42 µm           |
| `pfet_01v8_lvt`                           | 0.35 µm | 20.2 µm  | 0.42 µm           |
| `nfet_03v3_nvt`                           | 0.5 µm  | 0.909 µm | 0.42 µm           |
| `nfet_05v0_nvt`                           | 0.9 µm  | 24.99 µm | 0.42 µm           |
| `nfet_g5v0d10v5`, `pfet_g5v0d10v5`        | 0.5 µm  | 20.2 µm  | 0.42 µm           |

- Outside a limit, or L or W per finger over 1 mm on any micrometre-library
  device (a likely unit slip), warns `REVIEWED_SIZE_OUT_OF_RANGE`. Warnings
  never resize; expressions are unchecked; missing values count as defaults.
  These bounds do not guarantee valid BSIM parameters inside every bin.
  At TT and 27 °C, W=4 µm, L=0.5 µm and nf=2 fail the native checks
  for `pfet_01v8_hvt` (Vsat) and `pfet_g5v0d10v5` (Pclm).

#### SG13G2 MOS dimensions

- SG13G2 MOS `w` is total width. PSP103 divides W by NF, supplied as `ng` by
  the wrapper. The characterized W/ng range is 0.15–10 µm for LV and
  0.30–10 µm for HV. The characterized L range extends to 10 µm from 0.13 µm
  (LV), 0.45 µm (HV NMOS) or 0.40 µm (HV PMOS). A size warning names the
  characterized limit. PSP103 declares W and L from 1 nm and integer NF from
  one. The PCell technology table lists total W and L up to 10 µm and `ng` up
  to 100. The layout generator draws W/ng on its grid. Exceeding only a PCell
  table maximum produces an informational layout finding, excluded from
  electrical gates. Size warnings identify the PSP103 input minimum or
  characterization range that applies. With `as <= 1e-50` the wrapper computes
  junction geometry using W/ng. With larger `as` it passes the supplied
  junction values to the model. Profile preparation rejects `nf` and
  `nrd/nrs` on these wrappers and `ng` on the continuous SKY130 MOS above.
  [LV model range](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/sg13g2/models/models/sg13g2_moslv_parm.lib)
  · [HV model range](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/sg13g2/models/models/sg13g2_moshv_parm.lib)
  · [PSP103 equations](https://github.com/IHP-GmbH/IHP-Open-PDK/blob/5e6d592e4002946a4616f798c357f0f3c06cf3b6/ihp-sg13g2/libs.tech/verilog-a/psp103/PSP103_module.include)
  · [PCell limits](https://github.com/IHP-GmbH/IHP-Open-PDK/blob/5e6d592e4002946a4616f798c357f0f3c06cf3b6/ihp-sg13g2/libs.tech/klayout/python/sg13g2_pycell_lib/sg13g2_tech.json)
  · [drawn fingers](https://github.com/IHP-GmbH/IHP-Open-PDK/blob/5e6d592e4002946a4616f798c357f0f3c06cf3b6/ihp-sg13g2/libs.tech/klayout/python/sg13g2_pycell_lib/ihp/nmos_code.py)

#### Implicit supplies and MOS bodies

- Extraction keeps B wiring, Cell defaults and `NoConnect`. An unresolved body
  (an import without a fourth node takes the Cell default first) takes the one
  drawn supply of its domain, else the one Net named `VDD` (PMOS) or `VSS`
  (NMOS), else a new `VDD` pin or ground. This read-only projection propagates
  added ports through callers; the deck root keeps `0`; nothing is written back.
  So B never fails `MISSING_PIN_NET`; missing D/G/S is an error.
- A supply that becomes a new Pin reports information `MOS_BODY_DEFAULT_SUPPLY`
  once per supply on the Cell whose bodies took it (Check Report, Agent reads,
  MCP `verify`; gates nothing).
- `MOS_BODY_OTHER_SUPPLY` (information) asks when a default-following or Net-less
  body lands on a supply other than its source's
  ([connectivity](connectivity-and-routing.md#mos-bulk)); wired bodies are never
  reported.
- A `.subckt` prints its Cell's Pins in the Cell's order, its `vdd`-domain
  or `VDD` Pins first, then its ground or `VSS` Pins. A Cell imported from a
  netlist file (it keeps the import's reference) prints its Pins in the
  file's order, so it is written as it was read, and a Cell whose order its
  author set (`pinOrder: "authored"`, written by a Pin order that lists a
  supply after a signal) prints them in that order; every call follows. The
  pins the export adds take their places all the same.
- Ground: a `.subckt` meeting ground carries `VSS` after the author's
  `vdd`-domain ports (else first), with internal `0` read as `VSS`; an author's
  ground pin is kept instead. If `VSS` names another Pin or Net, the pin is `GND`
  (`GND__2`, …) with information `GROUND_PIN_RENAMED`. `groundPin` selects the
  policy and `rootAsTopLevel` the deck Cell (`SIMULATION_DECK_GROUND`); the
  analyzer default keeps `0`.
- Block `VDD`/`VSS`, and the supplies a Circuit Component maps to no pin of its
  artwork, are hidden property terminals; a built-in block's may be drawn as
  [optional supply pins](symbol-dsl.md), and a wire on one binds it. An
  explicit binding wins: Properties,
  or the Agent's `set-terminal-net {target, pin, net}` (`apply_actions` also
  takes `set-block-supply {target, supply, net}`), `net: null` for Auto. Auto
  takes the one drawn Net of the domain (for `VSS`, the drawn negative rail
  beside node `0`, or the one named return rail when no node `0` is drawn);
  with none drawn, the one Net named `VDD`/`VSS`, else a new `VDD` pin plus
  ground (owner decision); competition blocks with `MISSING_BLOCK_SUPPLY`.
  Imported VDD hints are not supplies.
- Bodies that never read supplies (ideal amplifiers, adder; SPICE multiplier and
  numeric comparator) tie unbound ports to `0` and never block; op-amps take
  default `VDD` and ground supplies; a `VDD` comparator takes VDD but no ground.
  Export never declares `.global VDD VSS`.
- Reviewed R/C bindings emit terminals and raw geometry; export never turns a
  value into geometry (only a Process change does,
  [above](#resistor-and-capacitor-values-across-processes)). Design export
  injects no environment library.

### Missing models and values

`MISSING_MODEL_TARGET` and `MISSING_REQUIRED_PARAMETER` block like any error; the
process may fill missing defaults on request in one undo. Export
never invents an identifier.

### Unfinished drawings

- `DEAD_END_NET`: one per node a single instance pin reaches, except Cell ports,
  globals, `NoConnect` and nodes with authored or imported names.
- `createDesignNetlistExport` reports it without withholding output;
  `unfinishedDrawingDiagnostics` answers fitness: Check Report, panel and
  copy/export refuse on a non-empty answer, and `designExtractsNetlist`
  ([Gallery mark](community-gallery.md#list)) answers `false` on a non-empty
  answer, a top Cell with no extracted devices, or any reachable local child
  Cell with no extracted devices.
- Export never omits a device or invents a model beyond the generic cards.

### Netlist panel and copy

- The Netlist button copies in the current format and opens the live panel;
  clipboard rejection leaves selectable code, never a download.
- A drawing opens without the live panel. Opened from its toolbar toggle, it
  opens with the next drawing and page in this browser until closed there;
  never in the PowerPoint dialog.
- Source edits to References, targets and printed values apply as one atomic
  transaction with per-Document revisions. The Project tab keeps its draft
  through Refresh and panel changes until Apply or Discard draft. Clipboard
  and file export wait for the draft to clear and read the committed revision.
  Refresh regenerates the view. Fill missing device defaults is a separate edit.
- While strict export is blocked the panel keeps any pending edits visible.
  With no pending edits it shows the read-only `createDraftNetlistPreview`
  with `?` for missing facts. Copy, export and `designExtractsNetlist` require
  strict output.
- A node range identifies its Cell, Logical Net and terminal when known.
  Selecting the node locates that Net. Selecting the Net marks its node tokens
  in that Cell. A generated MOS supply identifies the B terminal and its
  printed name. Ranges expire with the text and take no bytes in saved Projects
  or netlists.
- Reconnect pin and Rename Net use current node identity and one undoable
  electrical transaction. Reconnect pin targets an existing Net. Rename Net
  updates the logical name in its owning scope.
- The copy/export projection drops the generated title and adds no comments;
  names print exactly as authored (`portCase` only on explicit Agent request);
  SPICE keeps an empty first title line; SCS starts with its language line.
- Blocked output clears the panel and leaves the clipboard unchanged;
  presentation-only edits never change IR or bytes.
- The `SPICE+RNL` and `Spectre+RNL` formats add RNL records and reorder
  generated bodies' ports; they follow [RNL interchange](rnl-interchange.md),
  and the rules above stay those of `SPICE` and `SCS`.

## Persistence boundary

Cell interfaces and instance electrical data persist; device definitions ship
with the Symbol library; IR, names, diagnostics and text are transient; export
preferences are browser-local. Only the current schema is accepted.

## Simulation boundary

- Project-owned external sources are native SPICE or Spectre whose applied
  revision owns both generated dialects; no converted model is stored; edits
  that cannot reverse exactly return `MODEL_SOURCE_EDIT_REQUIRES_OWNER`. Model
  Copy omits the root/testbench and refuses pending drafts.
- [Simulation](simulation.md) composes setup with this projection;
  [execution](simulation-execution.md) owns runs. Structural export is not an
  executable deck.
