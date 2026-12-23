# Model binding and symbol replacement

Preserve exact model identity, parameters, ordered external terminals and Net
membership. A symbol is presentation, not proof of a model or pin mapping:
prefer an explicit Project/import or reviewed exact mapping, and leave a
generic symbol unresolved when facts are missing. Structural mapping is not
simulation qualification: take supported devices, corners, engine and
dependency identities from the selected Profile's capabilities (model-symbol
information is tied to a dependency digest and section), and never infer a
family from one accepted device.

Any reviewed PDK device — whether drawn directly or called from a Project model
source — must be in the Profile's qualified `devices`, else Prepare refuses it
with `MODEL_SOURCE_PROFILE_CONFLICT`. Pinned
SKY130 qualifies the 5 V `nfet_g5v0d10v5`/`pfet_g5v0d10v5` pair and both
vertical PNP sizes (`pnp_05v5_W0p68L0p68`, `pnp_05v5_W3p40L3p40`), and
the four-terminal `npn_05v5_W1p00L1p00` (`C B E S`, `S` as below). Its ngspice
46 `unrecognized parameter ... ignored` warnings name HSPICE-only fields
(`dcap`, `gap1`, `gap2`, `tsky130_fd_pr__res_generic_m1`, `tsky130_fd_pr__res_generic_m2`); its Gummel-Poon parameters apply.
It also qualifies `res_xhigh_po` (2 kΩ/sq poly resistor, three terminals
`r0 r1 sub`) and the `diode_pw2nd_05v5`/`diode_pd2nw_05v5` diodes. Pinned IHP
SG13G2 (ngspice, in the browser too) qualifies `sg13_lv_nmos`,
`sg13_lv_pmos`, `sg13_hv_nmos`, `sg13_hv_pmos`, the `npn13G2`, `npn13G2l`
and `npn13G2v` HBTs, `pnpMPA`, the `rsil`, `rppd` and `rhigh` resistors, the
`cap_cmim` and `cap_rfcmim` capacitors and IHP's ESD cells.

Bind a Diode to an SG13G2 ESD cell; it exports `XD1 VDD PAD VSS diodevdd_2kv`:

| Master                         | A   | K   | Hidden pin               |
| ------------------------------ | --- | --- | ------------------------ |
| `diodevdd_2kv`, `diodevdd_4kv` | pad | VDD | `VSS`, the p-substrate   |
| `diodevss_2kv`, `diodevss_4kv` | VSS | pad | `VDD`, the Cell's supply |
| `nmoscl_2`, `nmoscl_4`         | VSS | VDD | none                     |

`m` counts parallel copies; the layouts are fixed. The models give leakage,
forward current and capacitance, never snapback or a protection rating.

A SKY130 diode is a `.subckt <name> a c` wrapper, not a model: bind the Diode
to it (Properties model, or `set-model`) so it exports
`XD1 a k sky130_fd_pr__diode_pw2nd_05v5 area=100 perim=40` (area µm²,
perimeter µm, `m` parallel copies). A model binding of that name exports a D
card ngspice cannot run and warns `REVIEWED_DEVICE_AS_MODEL_CARD`; choose the
model again. Apply process gives a diode the generic `DIODE` instead.

A Profile's `cellLibraries` declare the standard-cell libraries it defines and
how a deck loads them. Pinned SKY130 ngspice offers `sky130_fd_sc_hd`: Prepare
mounts and `.include`s the cell file after the models' `.lib`, and the cell is
called in its own pin order, `VGND VNB VPB VPWR` included (cells built from
`nfet_01v8` and `pfet_01v8_hvt` at `scale=1.0u`). Only the gate cells a
Library gate takes are reviewed; flip-flops, latches and other HD cells use
undefined `special_` devices. Pinned SG13G2 offers `sg13g2_stdcell`, whose
Profile entry lists its cells. Refusals: `STANDARD_CELL_LIBRARY_UNAVAILABLE`
(library not offered), `STANDARD_CELL_UNSUPPORTED` (wrong pin order or no
Library gate). Any other body-less definition runs only as a reviewed library
interface in exact pin order or a `.subckt` in the experiment's files; a loaded
dependency alone is `MODEL_IMPLEMENTATION_MISSING`.

Check hidden body/substrate pins with Snapshot external binding and `mosBulk`;
three-terminal artwork keeps an electrical fourth terminal. Never discard an
external binding for familiar artwork.

A SKY130 NPN's hidden `S` (a poly resistor's or varactor's `B`, an inductor's
`SUB`) is the p-substrate. On placement it binds to the Cell's one drawn
negative supply (named like `VEE`, `VSS`, `VNEG`) while the NMOS body default
is unset or ground (a first ground sets it), else to that default, else
ground. Setting the NMOS default
(`{kind:"set-mos-bulk-default",mos:"nmos",net:"VSUB"}`) moves substrates that
followed the old one; one set to another Net stays. One bound to ground before
the rail was drawn exports `PDK_SUBSTRATE_ABOVE_NEGATIVE_SUPPLY`: rebind it
with `set-terminal-net` (`pin:"S"`, its Properties Substrate Net row), or set a
ground NMOS default to the rail. An inductor's `CT` is set the same way. A
SKY130 PNP has no substrate pin (its wrapper ties it to the collector; three
nodes).

`set_instance_symbol` needs an explicit source-to-target pin map when connected
or routed pins change names; the Edit Engine updates terminal and route
identities atomically. Duplicate, missing or unknown target pins are mapping
failures, not permission to detach the device.
