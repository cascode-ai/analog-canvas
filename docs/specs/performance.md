# Performance Budgets

Status: `accepted`

Primary owner: `scripts/performance-baseline.mjs`

## Workloads and budgets

The release benchmark's deterministic workloads and per-operation ceilings
live in the script's `budgets` and `scripts/lib/edit-performance.mjs`.
It must keep covering: a 500-instance Project (canonical save, formal SVG, complete Agent Snapshot, one
atomic transaction, a prepared dry run then the same real commit); the
ngspice baseline import corpus; 200 Nets / 200 Routes / 400 Junctions / 200
route-bound labels (guards against per-Net full-document rescans); and a
catalog with 10,000 extra unused definitions (guards against
library-size-dependent validation per edit; catalog loading measured
separately). Budgets are release regression ceilings over warmed,
whole-operation timings, not UI latency claims; unit tests assert structure,
the script enforces budgets.

Rotate, Undo, twelve-instance paste and wire commit each have an independent
same-machine ceiling on that Project. Repeated fresh-editor samples measure
planning, commit and history, excluding setup and result verification. Their
median must pass normally and fail with an injected 2× operation cost. Normal
and injected checks run in separate measurement processes through the release CLI, with
matching setup and prewarm counts; a crash is not slowdown-rejection evidence.
Each run measures the immutable baseline commit pinned in
`scripts/lib/edit-performance-comparison.mjs` on the same machine and Node
runtime, using the baseline's frozen dependencies and the same workload and
sampler as the candidate. Each ceiling is 1.5 times that operation's baseline
median. Baseline extraction, dependency installation and builds are outside
timing. No CPU registration or saved timing result qualifies a run. Missing
baseline source or a failed baseline measurement fails the check.
Changing the pinned version requires review and normal plus four independent
2× slowdown checks; it never follows the branch head automatically.

Raising a budget needs a recorded reason and a representative fixture
review; a faster machine is no reason to lower one. The same policy covers
`scripts/editor-bundle-budget.mjs`, whose first-paint ceilings are twice the
measured payload.

## Editing contract

- GUI, Agent and Project transactions keep one canonical executor and the
  same persisted Project and Agent schemas.
- Preparation is an internal hint: the engine reuses only its own validated
  calculation while source content, document identity/revision, edits,
  resolved symbols, external definitions and moved-pin inputs still match. A
  changed context or forged hint executes normally; stale revision and history
  fences still reject. Preview and transaction results stay detached mutable
  values.
- Read caches reuse facts only on editor-owned immutable snapshots and refresh
  when they change. Captured Project definitions override the loaded catalog;
  caller-owned mutable catalogs are revalidated.
- Copy previews use the same canonical normalization in an isolated geometry
  context (target names, interfaces, MOS body policy). Final placement
  normalizes against all target conductors and stays one Undo step.

Browser target (not a CI threshold): single-component copy and wire
input-to-paint P95 below 100 ms over ≥ 30 warm production-browser samples on
a representative medium circuit, with viewport, browser and machine recorded.

## Large Canvas comparison

For the 2,048-MOS production benchmark, build the editor in each checkout
with the hosted Agent UI enabled (`VITE_ICM_AGENT_UI=enabled pnpm --filter
@icm/editor... --if-present build`). Run the same harness against the
fixed baseline and candidate, on one machine with the same Chrome. Prepare
inputs once. From the checkout containing the harness:

```sh
node scripts/scaling-benchmark.mjs prepare --inputs <inputs>
node scripts/scaling-benchmark.mjs measure --checkout <baseline> --inputs <inputs> --output <baseline-results>
node scripts/scaling-benchmark.mjs measure --checkout <candidate> --inputs <inputs> --output <candidate-results>
node scripts/scaling-benchmark.mjs report --output <candidate-results> --compare <baseline-results>
```

`measure --group <action> --case <fixture>` collects one part independently.
Use `--resume` to finish an interrupted matrix and `--dist` for an alternate
production build directory. The [benchmark matrix](../../scripts/lib/scaling-metrics.mjs)
defines the fixed revision, actions, fixtures and sample floors. The report
compares complete semantic outputs and per-action timings.

For edit comparisons, `edits --case flat-2048 --group groupCopy --samples 3`
uses the same prepared inputs, checkout and browser options. The supported
groups are `copy`, `groupCopy`, `move`, `wire`, `rotate` and `box`. Run each
batch in a separate output directory. Passing `--compare <reference-output>`
checks the input, harness, machine, camera, preview and complete committed
Project against the reference batch before reporting timings. History checks
allow revisions to advance when an Undo restores prior content. Project
readback includes the download and parse and is recorded separately.

For operation counts, run `diagnostic-build --checkout <checkout> --dist
<separate-output>`, then repeat `edits` with `--diagnostics --dist
<separate-output>` in a separate results directory. Diagnostic phase timings
are inclusive and can overlap. Collect user latency from the normal build.
