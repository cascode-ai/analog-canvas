# Browser MOS references

Run `pnpm test profile-mos.test --maxWorkers=1` from the checkout. Each
`.sp` is an independent native subcircuit. To repeat a point by hand, put
the chosen file at `circuit.spice`, mount the Profile library at `models.lib`
and substitute the exact section, polarity (+1 for N, −1 for P) and drain
bias (+0.9 or −0.9 V) in [testbench.spice](https://github.com/cascode-ai/analog-canvas-pdks/tree/main/processes/sky130/qualification/netlists/profile-mos/sky130-testbench.spice). Use ASCII signs.
The two Profile manifests pin ngspice 46 WASM, startup, model tree, sections
and tolerances. No statistical or independent Linux run is implied.

At 27 °C, source and body are grounded. Drain current is positive into the
device. The sweep checks four values of |Vgs| from 0.5 to 1.1 V. The prepared
deck measures gm at |Vgs|=1.1 V with a ±1 mV central difference. The native
deck uses ±0.5 mV. Drain capacitance is the imaginary part of the drain
admittance divided by angular frequency at 1 MHz, including channel effects.

- Compare `base` against `one` at fixed total width, `pair` with m=2,
  `wide` with the erroneous doubled width, and `edge` at the minimum
  single-finger geometry. The two PMOS exceptions to L=0.5 µm use L=0.7 µm
  for the multi-finger comparison. See [sizing](../../../docs/specs/netlist-export.md#sky130-mos-sizing).
- Compare omitted junctions against `zero` and unequal `area` geometry.
  SKY130 `series` changes drain and source squares. IHP has no such input,
  so its control tests the wrapper's geometry calculation with zero source
  area and nonzero drain geometry.
- The browser SKY130 continuous cards use 0.14/W squares per side.
  [Upstream primitive cards](https://github.com/google/skywater-pdk-libs-sky130_fd_pr/tree/f62031a1be9aefe902d6d54cddd6f59b57627436/cells)
  default both to zero. Use the bundled cards to repeat the measurements.
  [IHP dimensions and sources](../../../docs/specs/netlist-export.md#sg13g2-mos-dimensions)
  distinguish the model and PCell limits.

The prepared calls express drain area as a sum and SKY130 source squares
as `{2+1}`. Compare against the literal native calls, including explicit
`nrd=0` at the SKY130 sizing boundary.

## Bias limits

The DC points, including the gm perturbations, use |Vgs| ≤ 1.101 V,
|Vds| = 0.9 V and Vbs = 0 V. The unit AC source normalizes a small-signal
derivative about that bias.

- [SKY130 model validity](https://github.com/google/skywater-pdk/tree/e8fc249dc5d0a56a0cac5f04ecf618b2f634e9a7/docs/rules/device-details)
  gives Vgs and Vds from zero to 1.95 V in magnitude for the five 01v8
  variants, and to 5.5 V and 11 V respectively for both g5v0d10v5 devices.
  Use positive voltages for N and negative for P. The 01v8 Vbs ranges are
  −1.95 to +0.3 V (N) and −0.1 to +1.95 V (P). The 5 V ranges are
  −5.5 to 0 V (N) and 0 to +5.5 V (P).
- [SG13G2 model cards](https://github.com/IHP-GmbH/IHP-Open-PDK/tree/5e6d592e4002946a4616f798c357f0f3c06cf3b6/ihp-sg13g2/libs.tech/ngspice/models)
  in `sg13g2_moslv_parm.lib` and `sg13g2_moshv_parm.lib` specify maxima
  for GS, GD, GB, DS, DB and SB. Both LV polarities use 1.6 V throughout.
  Both HV polarities use 3 V except for DB and SB, which retain 1.6 V.
