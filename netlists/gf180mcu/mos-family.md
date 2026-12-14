# GF180MCU MOS references

Refs #3006. These are the 13 callable MOS wrappers at upstream revision
`84d7b62dc6fb5809ba8db99e76f70d49a7488981`. The model section loader includes
`design.spice` once, then the core and high-voltage cards at the requested MOS
corner. Non-MOS corner choices use nominal MOS cards. Native noise subsections
remain scoped to their respective model files. The pinned design switch values
are `sw_stat_global=0`, `sw_stat_mismatch=0` and `fnoicor=0`.
[Pinned ngspice distribution](https://github.com/fossi-foundation/globalfoundries-pdk-libs-gf180mcu_fd_pr/tree/84d7b62dc6fb5809ba8db99e76f70d49a7488981/models/ngspice)

| Public native call | Nested model                                    | Native W / L in µm | W / L in µm for the two-finger witness |
| ------------------ | ----------------------------------------------- | -----------------: | -------------------------------------: |
| `nfet_03v3`        | `nfet_03v3` BSIM bins                           |          10 / 0.28 |                                4 / 0.6 |
| `pfet_03v3`        | `pfet_03v3` BSIM bins                           |          10 / 0.28 |                                4 / 0.6 |
| `nfet_03v3_dss`    | `nfet_03v3` and `nplus_u_m1`                    |          10 / 0.28 |                                4 / 0.6 |
| `pfet_03v3_dss`    | `pfet_03v3` and `pplus_u_m1`                    |          10 / 0.28 |                                4 / 0.6 |
| `nfet_05v0`        | `nfet_06v0` BSIM bins                           |            1 / 0.6 |                                4 / 0.8 |
| `pfet_05v0`        | `pfet_06v0` BSIM bins                           |           10 / 0.5 |                                4 / 0.8 |
| `nfet_06v0`        | `nfet_06v0` BSIM bins                           |           10 / 0.7 |                                4 / 0.9 |
| `pfet_06v0`        | `pfet_06v0` BSIM bin                            |          10 / 0.55 |                                4 / 0.9 |
| `nfet_06v0_dss`    | `nfet_06v0` and `nplus_u_m2`                    |           10 / 0.6 |                                4 / 0.9 |
| `pfet_06v0_dss`    | `pfet_06v0` and `pplus_u_m2`                    |           10 / 0.5 |                                4 / 0.9 |
| `nfet_06v0_nvt`    | `nfet_06v0_nvt` BSIM bin                        |           10 / 1.8 |                                6 / 2.4 |
| `nfet_10v0_asym`   | `nfet_10v0_asym_core` and drain series elements |           25 / 0.6 |                               18 / 1.2 |
| `pfet_10v0_asym`   | `pfet_10v0_asym_core` and drain series elements |           25 / 0.6 |                               18 / 1.2 |

W is total width. Native hidden helpers and BSIM bins belong to their enclosing
wrapper and corner. No public MOS wrapper is excluded. The 5 V devices have
independent public wrapper defaults and share the corresponding 6 V BSIM model.
Keep the 5 V call identity when importing or exporting. Layout device variants
mapped to the same electrical model introduce no additional ngspice masters.
[Core model card](https://github.com/fossi-foundation/globalfoundries-pdk-libs-gf180mcu_fd_pr/blob/84d7b62dc6fb5809ba8db99e76f70d49a7488981/models/ngspice/sm141064.spice) · [GF180MCU device list](https://gf180mcu-pdk.readthedocs.io/en/latest/physical_verification/design_manual/drm_15.html)

The high-voltage file `smbb000149.spice` is copied byte for byte and licensed
under the bundled Apache-2.0 license. Its Git blob is
`cebbe2f3662b1e2b234ba1991a2dd8d16a86e9b5`. Its SHA-256 is
`8a8d44d5f13d4a097e86fab598e97e82bb726af1cc01eb6d500739766dfd9363`.
The cards use one BSIM bin per high-voltage polarity across the five tested
deterministic sections. Each section configures the corresponding parameters. The
HV drain geometry and impedance are directional. Keep D/G/S/B in this order.
[High-voltage model card](https://github.com/fossi-foundation/globalfoundries-pdk-libs-gf180mcu_fd_pr/blob/84d7b62dc6fb5809ba8db99e76f70d49a7488981/models/ngspice/smbb000149.spice) · [High-voltage regression decks](https://github.com/fossi-foundation/globalfoundries-pdk-libs-gf180mcu_fd_pr/tree/84d7b62dc6fb5809ba8db99e76f70d49a7488981/models/ngspice/testing/regression/mos_hv_id)

## Reproduce

From a Linux shell with ngspice 42, use the independent native fixture. It writes
the five generated decks, logs and signed vectors.

```sh
python3 netlists/gf180mcu/mos-family-native.py --scratch plan/gf180-mos/native --output netlists/gf180mcu/mos-family-native.json
```

From the repository root in PowerShell, prepare the candidate Profile, run
Canvas's import, Agent edit, save/reopen, prepared-call and ngspice WASM contracts,
then run GUI selection and inheritance.

```powershell
node netlists/gf180mcu/mos-family-metadata.mjs --prepare
pnpm pdk:generate
$env:GF180_MOS_RESULT_DIR = 'plan/gf180-mos/'
pnpm test:local scripts/pdk-packages.test.mjs apps/editor/src/features/simulation/browser-ngspice/gf180mcu-
pnpm test:e2e:local apps/editor/e2e/gf180mcu.spec.ts
node netlists/gf180mcu/mos-family-metadata.mjs --seal plan/gf180-mos/mos-observed.json
pnpm pdk:generate
```

Run the branch's final validation on the sealed Profile. Replay the saved Canvas
Worker inputs in a real browser on preview and Production. Set the release
argument to `local` for a local build without a release manifest. For Production,
use the exact deployed SHA.

```sh
node netlists/gf180mcu/mos-family-browser.mjs <origin> <release-sha-or-local> plan/gf180-mos/mos-replays.json plan/gf180-mos/mos-release.json
```

Each model has 350 comparisons across `typical`, `ff`, `ss`, `fs` and `sf` at
27 °C. The fixture covers native omission, explicit asymmetric junction geometry
with two fingers, `m=2`, two independent parallel devices and reverse D/S.
Gate and drain sweeps vary one external drive between fractions of the named
device voltage. The other drive stays at one half. The body sweep varies VB
from −0.2 V to +0.55 V for NMOS, with the opposite signs for PMOS. Gate-source and
drain-source voltages in the operating point are one half of the nominal signed
drive for forward calls. The AC result is signed short-circuit transconductance
at 1 Hz. In reversed calls, the output sense measures current into the driven
source terminal. The body current is signed into the body. Compare with 30 ppm
of the native reference plus 10 pA or 0.1 nS.

The sealed index is `plan/gf180-mos/mos-index.md`. The associated observations
identify the actual Canvas calls, selected corner, signed values, absolute and
relative tolerances, error and verdict. The preview and Production reports bind
the same raw values to the actual browser Worker and model digests. Numerical
scope excludes Noise, statistical qualification, temperature sweeps, Spectre
execution and silicon correlation. Spectre checking is structural.
