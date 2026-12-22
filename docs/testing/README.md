# Test System

Tests protect current behavior, rejection boundaries and safety invariants.
The [contract matrix](contract-matrix.md) names each behavior's primary test.

## Layers

| Layer                 | Purpose                                                          | Typical location                            |
| --------------------- | ---------------------------------------------------------------- | ------------------------------------------- |
| Static and generated  | types, formatting, documentation links, generated-output drift   | root scripts and `ci:static`                |
| Unit                  | pure algorithms, value boundaries, deterministic transformations | adjacent `*.test.ts`                        |
| Module contract       | one package's public input/output, including rejection cases     | package test beside the public boundary     |
| Cross-module contract | one fact interpreted consistently across package boundaries      | owning boundary package, named for the fact |
| Browser workflow      | a user-visible flow that cannot be proved below the browser      | `apps/editor/e2e/`                          |
| Release and golden    | built product, artifacts, visual reference, packaging            | root scripts and release checks             |

Use the cheapest layer that proves the behavior, one primary contract test per
behavior; add a higher-layer test only for wiring or a real user path the lower
layer cannot prove.

Agent client and MCP tests talk to the real editor via `liveAgentEditor()`
(`apps/editor/src/agent/live-agent-editor.test-support.ts`); script only relay
faults and the network services the editor calls, never the editor's answers.

## Gate planning

```powershell
pnpm gate:plan -- --path <file>
pnpm gate:preflight -- --working-copy
pnpm verify:pr -- --base HEAD~1
pnpm gate:plan -- --base <base-ref>
pnpm gate:preflight -- --base <base-ref>
pnpm gate:affected -- --base <base-ref>
```

`config/validation-gates.json` maps paths to gates; a `!pattern` removes paths
from its group, whatever their order. Review the printed reasons before
running. `full-delivery` is a batch delivery obligation, not a command
after every edit: record in the PR how final local, risk and queue checks fulfil it, and
skip `gate:full` when they already cover it. Run `pnpm setup:e2e` once per
machine or Playwright version. A new `apps/editor/e2e/*.spec.ts` needs a focused
path group or a named `manualChecks` entry in the catalog. Environment-gated
specs must not appear in ordinary gate commands or CI browser arguments.
Support files under `apps/editor/e2e/` select specs through literal file
references, including indirect imports and entries in the page-module registry.
A fixture with unresolved consumers selects all ordinary specs. Playwright configuration and test-bundle
builder changes run the browser smoke. Adjacent compatible browser gates execute
as one deduplicated batch in the existing command order.
A stage reports only what it executed. Complete pending gates and named
environment checks separately. `verify:pr` runs changed browser cases by
default, `--mapped` runs the queue selection and `--no-browser` leaves the
browser obligation open. See [evidence reuse](#validation-timing).

## Validation timing

- Edit loop: focused unit/browser checks and typecheck at the confirmed seam.
- Before affected, build or release gates: run the target-base preflight and
  refresh the plan from the real diff.
- Before review and commit, run the local PR checks and fulfil the affected
  build/browser/environment obligations from the final diff. Local unit checks
  trace ordinary source changes; shared-core, shared generators
  (`scripts/generate-*.mjs`), deleted source, configuration and unclassified
  inputs require the full unit suite. Built Web/offline boundaries
  are explicit obligations: import tracing alone cannot qualify them.
- Run full local unit and browser suites once for shared-core, validation
  infrastructure or uncertain impact (the plan's high-risk/full-fallback routes).
  Ordinary changes need their affected checks, not a full suite per ticket.
  The queue qualifies its merged candidate with affected or full ordinary units
  and mapped browser tests.
- Reuse evidence only for the same candidate, inputs, configuration and environment.
  List completed checks and outstanding obligations in the PR; run only the
  remainder. A repair or rebase invalidates affected evidence; uncertain impact
  invalidates the full result. No persistent local pass cache substitutes for this.
- Conditional skips do not qualify environment-dependent behavior. Complete the
  affected named [environment checks](#environment-dependent-execution); missing
  resources and unrun targets remain explicit gaps.
- Docs and mechanical maintenance outside `implement` use their deterministic
  checks; tooling and gate changes are validated by actual risk.
- Before committing, use `--working-copy` for staged, unstaged and untracked
  changes only. After one commit use `--base HEAD~1`. For a branch use
  `--base origin/main` or the full SHA before the first target commit.
  Windows launchers can drop the caret from `HEAD^`, so validation rejects
  ambiguous `--base HEAD`.
- The base is the common ancestor of the requested ref and HEAD. Local plans
  and `verify:pr` also include working-copy changes. Check their separate
  path lists in `pnpm gate:plan -- --base origin/main --json` before relying
  on results. [Test-Impact](#change-discipline) applies after committing;
  `verify:pr` checks it first, so run it on the committed branch.
- Before publishing a PR, refresh the mainline base, regenerate the plan for
  the combined diff against `origin/main` and follow
  [delivery](../deployment.md#development-and-delivery-cadence).

## Gallery census

Select the behavior affected by the change and give each behavior the coverage
below. `pnpm verify:pr` runs the focused tests and prints any pending census
command with the reasons for its selection.

| Behavior | Routine coverage |
| --- | --- |
| Transform | Built-in devices and variants in isolation, plus wired selections |
| Copy | A small set of Projects covering the copy path and the changed devices or features |
| Load | Parse every Project in the approved representative collection |
| Netlist | Compare design SPICE and the Gallery netlist mark across the collection |
| Insert | Open and insert every drawing in the collection using the editor's Gallery commands on independent fresh canvases |

Add a focused case when a changed feature lacks coverage. Use a synthetic
fixture for a reproducible defect. Insert evidence distinguishes a committed
placement, a new-tab fallback, opening an empty drawing, and a failure.

For major changes, use full public snapshot coverage for the affected Load,
Netlist and Insert checks. Project format migrations, rewrites of connectivity
or extraction, and changes to Gallery installation or placement semantics
warrant escalation. Use `verify:pr -- --gallery-full` to print the escalated
command. Keep Transform and Copy focused.

Run the census locally with an authorized [Gallery backup](../gallery-backup.md#local-snapshots).
Keep membership, drawing data, reports and entry-level findings private. Store
reports in the protected `plan/gallery/` directory and use synthetic data in CI. The cached backup
covers Community only. Declare the source of an operator-supplied snapshot
and record coverage in the PR. Accept missing private evidence explicitly
as a delivery limitation.

Compare the base and candidate on the same snapshot, collection version and
membership digest, statuses, checks, harness, runtime and insertion target.
Full coverage means every drawing in the declared scope. The count and scope
are shown by `pnpm gallery:census -- --plan` and in reports. Ad hoc filters
produce diagnostic evidence. Reuse only complete measurements with matching
inputs and trees. Older or incompatible reports require fresh measurements
of both refs. Record the capture time and snapshot digest with the results.

Resolve new failures, unexpected netlist text changes and netlist mark
changes without a rule version bump. Record historical failures separately
and review changes in fallback outcomes. For a confirmed regression outside
the collection, add a focused test and review the selection and escalation
rules. Engine-specific qualification covers simulation compilation, source
assertions and result parsing.

### Collection review

Maintain a private, versioned Community collection of roughly 100–150
drawings. Install the approved manifest at the location shown by
`pnpm gallery:census -- --help`, or supply it with `--collection`.
The same approved version is used regardless of Gallery growth.

Review membership monthly with built workspace packages and an up-to-date
Community snapshot. Use
`node scripts/gallery-census-collection.mjs --help` to propose a new version
against the current one. Inspect gaps in devices, scale, wiring, hierarchy,
styles and historical formats. Keep pinned regression cases, investigate
public entries that disappeared, and agree on adds and replacements with
maintainers. Keep the approved manifest in private local storage.
Report aggregate coverage, including any gaps.

## Pull-request checks

The merge queue runs two required checks once on the PR merged with current
`main`: `Core contracts` (static, affected or sharded unit/module suite, and
the path-scoped shared build, standalone, performance-budget and release jobs)
and `Browser tests` (specs mapped to changed product paths). Regional host
Python tests (`pnpm regional:python`) run inside `Core static` only when
regional, container or workflow paths change. The primary CI workflow plans PR
scope and checks Test-Impact trailers. Separate
[environment workflows](#environment-dependent-execution) have their own
triggers. `Core contracts` requires a consistent plan, success for each selected
job and a skip for each unselected job. PRs and prose-only changes skip the
queue jobs. [Agent distribution inputs](../agent/maintenance.md#edit-and-distribute)
count as implementation changes. Static generation checks and the applicable
release checks cover these inputs. Changes confined to registered inputs in
`docs/` require no ordinary unit shards.

Queue formatting checks use the merged candidate's changed files within the
normal formatting scope. Formatter configuration, ignore rules or lockfile
changes, or an untrusted base/configuration, require the full formatting check.
Other static checks run in full, including both Knip modes and type-aware
lint. Lint errors block the queue. Warnings remain advisory.

When every changed implementation path is a present, traceable workspace source
outside `highRisk` and CI infrastructure (at most 60 files), `Core unit` runs
`vitest related` on one runner; shared-core, deletions, untraceable files or
broad diffs run all five unit shards. Any test that resolves a workspace
package outside Vitest's own resolver (a child Node process or a bundler such
as esbuild) reads `packages/*/dist` and belongs to the `standalone` Vitest
project ([vitest.config.ts](../../vitest.config.ts)). CI runs that project
against the shared package build (`pnpm ci:unit:built`) when affected paths
change, whose output must match the candidate, platform, toolchain, source
inputs and file digests. Locally it builds its own dependencies. Gallery and
Component Library schema changes require this project's Workers SQL seeding
test even when all five ordinary shards run.

## Environment-dependent execution

Run `node scripts/run-environment-tests.mjs <lane>` with the resources in
the [environment manifest](../../scripts/lib/environment-test-lanes.mjs).
Keep the report with the candidate SHA. The [runner](../../scripts/run-environment-tests.mjs)
requires every named target to run and pass. Passing adjacent assertions
cannot qualify an absent, renamed or skipped target.

- [Windows](../../.github/workflows/platform-tests.yml) qualifies affected PRs
  and supports manual runs. On Linux run `pnpm test:local local-source.test ingress.test`
  for the platform branches skipped on Windows.
- [Native ngspice](../../.github/workflows/ngspice-tests.yml) runs by manual
  dispatch. On a prepared host put ngspice on PATH, set `NGSPICE_BIN` to
  that executable and point `PDK_ROOT` at the directory containing the
  open_pdks `sky130A` tree for the MIM capacitor. To exercise conditional
  Gallery and model assertions, run
  `pnpm test:local gallery-sim-verify.test simulation-check.test packages/netlist/src/current-contract.test.ts extended-amplifier-parts.test ideal-switch-model.test`.
  Check individual results for skips. Ordinary units can exercise
  [browser WebAssembly](../../apps/editor/src/features/simulation/browser-ngspice/browser-ngspice.test.ts)
  independently. Only native execution qualifies native behavior.
- [Browser performance](../../.github/workflows/performance.yml) is manual.
  Follow the preparation and command printed by `pnpm gate:plan` for the
  selected lane. Its measurements are separate from release budgets.
- For the [RNL benchmark](../../apps/editor/src/features/netlist-export/rnl-benchmark.test.ts)
  set `RNL_BENCH_CORPUS` to the
  [benchmark repository](https://github.com/rich-netlist/rnl-benchmark)'s
  nonempty `circuits/` directory, set `RNL_BENCH_OUT` to an ignored output
  directory and run `pnpm test:local rnl-benchmark.test`.

## Timing evidence

Browser reports distinguish cumulative attempt cost (including retries), the
slowest single attempt and elapsed time per run. Parallel runs can overlap;
neither summed test cost nor runner queue time is test execution wall time.
CI retains each shard report after failure. A run killed before producing its
report has missing timing evidence, not zero cost. Release checks expose
individual bounded steps; diagnose the failed step before changing timeouts.

## Change discipline

Each original commit changing implementation code carries exactly one
`Test-Impact` trailer. Use `tests-updated` only when the same commit changes
tests. Otherwise explain why the change needs no test edit. Test-only and
documentation-only commits need no declaration. Put the decision in the
trailing metadata, separate from the subject and prose. For a merge, declare
only changes introduced by the merge itself.

```text
Test-Impact: tests-updated
Test-Impact: no-test-change — <evidence that behavior did not change>
```

`pnpm test:impact -- --base HEAD~1` checks the last commit. Use the
[branch base](#validation-timing) to check every original commit on a branch.
Working-copy files and generated merge messages supply no evidence. For a
queued squash, CI checks the original PR commits after verifying that merging
the PR head onto the queued parent produces the candidate tree.

## Removing or simplifying a test

Keep rejection, migration, authorization and input-hardening tests while their
boundary is reachable. Remove or merge a test only when all hold:

1. Its production surface is unreachable or covered by a named primary
   contract at the same or stronger boundary.
2. It is not the only rejection, compatibility, history or safety assertion for
   the behavior.
3. The commit names the replacement protection or why none is needed.

A browser test meets condition 1 when a named lower-layer test covers it,
unless the browser is the point (pointer or focus, layout, font metrics,
clipboard, download, cross-tab, or the flow's only GUI wiring test); push any
uncovered assertion down first.

## Unused code and file size

An export only tests use is dead (`pnpm deadcode`, run by `pnpm verify:pr`):
delete it with its tests under the rules above, or tag it `@internal` with the
reason. For a changed product file past 1,000 lines (`verify:pr` warns), the
reviewer decides whether to split it along its seams. Coverage is diagnostic,
never a threshold.

## Circuit/model and fixture validation

Each circuit fixture lives in `fixtures/netlists/<circuit-name>/` with its local models.
Preserve `.subckt` interfaces, pin order (changes check every caller) and
foundry data; label simplified models and topology-only fixtures.

Electrical behavior changes report simulator, models, analyses, corners and
acceptance criteria, or why simulation is blocked; syntax inspection alone
proves nothing electrical.

Symbol geometry/pin changes state their known drawing impacts; repair old
layouts only with a bounded one-off when a few deterministic rules suffice.

For unclear, intermittent, cross-layer or real-data defects use diagnosing-bugs
([development workflow](../development-workflow.md#特殊入口)). Raise
intermittent reproduction rates, measure performance before bisecting, report
attempted methods and missing input when no feedback loop exists, redact
private artifacts and obtain authorization for environment access or
production instrumentation.
