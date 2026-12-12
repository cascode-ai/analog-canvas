// Each target is a complete test or suite title. Expand parameterized cases
// individually so a single passing row cannot qualify the whole family.
export const environmentTestLanes = {
  "browser-performance": {
    runner: "playwright",
    workflow: ".github/workflows/performance.yml",
    job: "measure",
    preparation:
      "Fresh production build (pnpm build), Chrome or Chromium, free port 4175. Use synthetic fixtures in the workflow.",
    values: { ICM_PERF: "1" },
    files: ["apps/editor/dist/index.html"],
    checks: [
      {
        file: "apps/editor/e2e/performance.spec.ts",
        targets: [
          "records mixed-selection drag and pan frame cost",
          "records copy-to-ghost and drop-to-next-ghost on a dense Project",
        ],
      },
    ],
  },
  ngspice: {
    runner: "vitest",
    filesFromEnv: ["NGSPICE_BIN"],
    commands: [["ngspice", "--version"]],
    checks: [
      {
        file: "apps/editor/src/headless/simulation-check.test.ts",
        targets: [
          "runs each folder with ngspice and judges it as the hosted check does",
        ],
      },
      {
        file: "scripts/gallery-sim-verify.test.mjs",
        targets: [
          "runs each testbench with ngspice, and records its verdict only with --apply",
        ],
      },
      {
        file: "containers/ngspice/pin-order-op.test.mjs",
        targets: [
          "executes the prepared hierarchy and distinguishes correct from exchanged amplifier inputs in real ngspice",
        ],
      },
      {
        file: "packages/netlist/src/block-supplies.test.ts",
        targets: [
          "an unpowered ideal op-amp under ngspice",
          "an ideal comparator whose high level is VDD under ngspice",
        ],
      },
      {
        file: "packages/netlist/src/gate-cell.test.ts",
        targets: [
          "a gate or op-amp bound to a transistor-level Cell under ngspice",
        ],
      },
      {
        file: "packages/netlist/src/ideal-logic-gate-models.test.ts",
        targets: ["ideal logic bodies under ngspice"],
      },
      {
        file: "packages/netlist/src/ideal-signal-block-models.test.ts",
        targets: ["generated block bodies under ngspice"],
      },
      {
        file: "packages/netlist/src/simulation-compile.test.ts",
        targets: ["running a compiled deck"],
      },
      {
        file: "packages/edit-engine/src/bus-netlist.test.ts",
        targets: [
          "identity and whole-bus reversal",
          "mixed bundles, ordered and nested slices",
          "connected member reorder and explicit rename",
          "transformed cross-Project copy after connected migration",
        ].map(
          (scenario) =>
            `ngspice proves four independent DC values through ${scenario}`,
        ),
      },
      {
        file: "packages/netlist/src/delay-cell-acceptance.test.ts",
        targets: ["Delay Cell in real ngspice"],
      },
      {
        file: "packages/netlist/src/model-contract-acceptance.test.ts",
        targets: [
          ...[
            "opamp",
            "opamp-differential",
            "voltage-amplifier",
            "transconductance",
            "differential-transconductance",
          ].map((symbol) => `executes ${symbol} OP/DC/AC/TRAN in real ngspice`),
          ...["astable", "Wien-bridge"].map(
            (circuit) =>
              `saturates an op-amp '${circuit}' oscillator at ±5 V in real ngspice`,
          ),
          ...["VDD", "2"].flatMap((high) =>
            ["-0.01", "+0", "0.01"].map(
              (input) =>
                `executes the fully differential comparator in ngspice: high='${high}' input=${input}`,
            ),
          ),
        ],
      },
      {
        file: "packages/devices/src/reviewed-external.test.ts",
        targets: ["agrees with every cell of the libraries' own netlists"],
      },
    ],
  },
  windows: {
    runner: "vitest",
    platform: "win32",
    checks: [
      {
        file: "scripts/gallery-dataset.test.mjs",
        targets: ["default to the analog-canvas-data folder"],
      },
      {
        file: "scripts/gallery-sim-verify.test.mjs",
        targets: [
          "takes ids or --all, dry run unless --apply",
          "finds the SG13G2 image's /opt/sg13g2 laid out here",
        ],
      },
      {
        file: "apps/editor/src/headless/simulation-check.test.ts",
        targets: [
          "cannot run a folder of another Profile, or without ngspice",
          "runs under the SG13G2 Profile with its models and OSDI via absolute path",
          "runs under the SG13G2 Profile with its models and OSDI via name on PATH",
          "cannot run without the SG13G2 models directory even with a library and OSDI",
          "cannot run without the SG13G2 library",
        ],
      },
      {
        file: "apps/desktop/src/windows-association.test.ts",
        targets: [
          "registers and removes this executable only under an isolated per-user key",
          "preserves another application's default when removing this association",
        ],
      },
      {
        file: "scripts/gallery-private-snapshot.test.mjs",
        targets: ["refuses an exposed file inside a private Windows directory"],
      },
      {
        file: "apps/mcp-server/src/http-cli.test.ts",
        targets: ["runs a .cmd command on Windows with its arguments intact"],
      },
    ],
  },
};
