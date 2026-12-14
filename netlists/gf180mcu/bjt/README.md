# GF180MCU bipolar witnesses

The public set is the intersection of the release header and the top-level X wrappers in `sm141064.spice` from the pinned Apache-2.0 source. The native replay independently checks the set, pin orders and primitive calls. The model definitions sharing the wrapper names are local Gummel–Poon Q models. They are internal implementation details. `bjt_mc` is the shared implementation section. `bjt_statistical` enables statistical characterization and is outside deterministic qualification. No public bipolar identity is excluded. The MIM and high-voltage cards contain no additional bipolar wrapper. [Pinned sources](https://github.com/fossi-foundation/globalfoundries-pdk-libs-gf180mcu_fd_pr/tree/84d7b62dc6fb5809ba8db99e76f70d49a7488981/models/ngspice)

| Public master     | Fixed emitter in µm | Native X order | Witnesses                     |
| ----------------- | ------------------- | -------------- | ----------------------------- |
| `npn_00p54x02p00` | 0.54 × 2            | C B E S        | OP, DC, base AC, substrate AC |
| `npn_00p54x04p00` | 0.54 × 4            | C B E S        | OP, DC, base AC, substrate AC |
| `npn_00p54x08p00` | 0.54 × 8            | C B E S        | OP, DC, base AC, substrate AC |
| `npn_00p54x16p00` | 0.54 × 16           | C B E S        | OP, DC, base AC, substrate AC |
| `npn_05p00x05p00` | 5 × 5               | C B E S        | OP, DC, base AC, substrate AC |
| `npn_10p00x10p00` | 10 × 10             | C B E S        | OP, DC, base AC, substrate AC |
| `pnp_05p00x00p42` | 5 × 0.42            | C B E          | OP, DC, base AC               |
| `pnp_10p00x00p42` | 10 × 0.42           | C B E          | OP, DC, base AC               |
| `pnp_05p00x05p00` | 5 × 5               | C B E          | OP, DC, base AC               |
| `pnp_10p00x10p00` | 10 × 10             | C B E          | OP, DC, base AC               |

`bjt_typical`, `bjt_ff` and `bjt_ss` all reach the same wrappers through `bjt_mc` and give them distinct parameter values. The [native beta regression](https://github.com/fossi-foundation/globalfoundries-pdk-libs-gf180mcu_fd_pr/tree/84d7b62dc6fb5809ba8db99e76f70d49a7488981/models/ngspice/testing/regression/bjt_beta) and [I–V regression](https://github.com/fossi-foundation/globalfoundries-pdk-libs-gf180mcu_fd_pr/tree/84d7b62dc6fb5809ba8db99e76f70d49a7488981/models/ngspice/testing/regression/bjt_iv) confirm the native interfaces and DC analysis. The local native fixture uses signed currents and adds small-signal witnesses. PNP internal junction models have `CJS=0` and three formal terminals. The substrate test covers the six four-terminal NPNs, including a swap of independently driven substrate nets.

Each geometry is exercised at one copy and two copies. The independent native deck uses two physical X calls for the double measurement. The Canvas deck emits one X call with `m=2`. Native `par` scales PNP mismatch when enabled. These deterministic corners leave mismatch and global variation off, so its numerical effect is zero. `dtemp=0` remains explicit on the double call, and the single call exercises omission. Current is positive into each terminal. The base stimulus holds the emitter at ground and uses opposite base and collector polarity for PNP. Each mode runs at 27 °C with `|VCE|=1.2 V`. OP uses `|VBE|=0.65 V` and DC covers 0.55–0.75 V in 0.05 V steps. AC uses 1 and 10 MHz. Base AC uses a 1 V input and zero substrate drive. Substrate AC holds the base at AC ground and uses independent 1 V and 0.5 V drives on alternating geometries.

Predeclared error limits are 100 ppm of the absolute native value plus 10 pA for OP and DC current, 10 fA per AC component, or 0.0001 for current gain. AC zero real components are expected for a lossless collector-substrate junction with both other controls at AC ground. The imaginary substrate current and swapped-terminal failure carry that witness. The comparison covers the stated model conditions, structural Spectre calls and fixed geometries. No silicon, statistical or Spectre numerical qualification is implied.

## Replay

Run `reference.py` using native ngspice 42 with `--models` pointing to the directory that contains the exact `design.spice` and `sm141064.spice` bytes, `--work` to an ignored scratch directory and `--output` to `reference.json` next to the template. It writes the concrete replay decks, native tables and solver logs to `--work`. The reference records all signed numerical values and source hashes.

Run `pnpm test:local gf180mcu-bjt` after regenerating the Profile and package catalogues. Set `GF180_BJT_OBSERVED` to the path of an ignored JSON file to record each browser observation, absolute error, limit and verdict alongside the executed Worker requests and rawfiles. Run the GUI coverage with `pnpm test:e2e:local apps/editor/e2e/gf180mcu-bjt.spec.ts`.

After deployment verification confirms the revision, replay the actual Canvas Worker requests without cloud writes using `node netlists/gf180mcu/bjt/replay-browser.mjs <editor-origin> <observed.json> <deployment-sha> <output.json>`. The JSON indexes results per model and records the observed serving Worker. Preserve it with the local result file in delivery evidence.
