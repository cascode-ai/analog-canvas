# L5 publication fixes

Local candidate 3ebf45207 on codex/issue-3110-l5-audit, based on b6f9864c16c9dfd024dd2085610951f3918f1361. The user's implementation scope supersedes the investigation-only boundary in #3110. REPORT.md and the original audit artifacts remain unchanged.

## Outcomes

|ID|Before|After and evidence|
|---|---|---|
|L5-001|An unchanged child retained the parent ID, revision and contributor after withdrawal. The first repeat skipped the file.|The CLI rechecks entries with direct sources, including unavailable placeholders, and avoids writing identical bytes. Source-free hits retain their existing fast path. Same-directory and fresh downloads agree after withdrawal and restoration with unchanged child revision. See bulk-red.log, bulk-green.log, fix-refresh.json, fix-control.json and fix-restored.json.|
|L5-002|A repair appeared in online text/BibTeX but the CFF named only the original byline.|One ordered, deduplicated drawing credit list feeds both formats. Legacy or dataset packages lacking a drawing grant retain the byline fallback. A real local PUT by an eligible second member changed CL to 2p. Before the fix only CFF failed. Afterward the online authors matched CFF and the manifest rights matched the citation response. See credit-red.log, credit-green.log and fix-credit-control.json.|
|L5-003|Each ZIP parsed its authorized Project twice.|The SPICE exporter accepts the already parsed Project. Text callers still parse and validate. ZIP structural SPICE matches the public netlist response. See paired.json and the OTA evidence.|
|L5-004|A public card expanded a 58,520 B Project into 103,201 B of readable code. The Agent JSON occupied 119,576 B.|The public card returns the exact authorized Project bytes and occupies 71,477 B, down 40.2%. Ordinary and batch reads retain readable layout and size fallback. Top-level and nested rights remain for existing consumers. See agent-red.log, fix-before-views.json and fix-views.json.|

## Measurements and regression checks

- Local synthetic accounts, in-memory SQLite, Windows x64, i9-14900HX, Node 24.22.1, pnpm 11.25.0. No production access, historical operations or public schema changes.
- The original four-case harness failed on cache freshness and CFF, then passed all four with the added restore check. fix-verify.mjs checks normalized Project identity, revision, rights, file hashes, execution evidence and retained judgments. SKY130 TT, ngspice 46 WASM, 1 pF, 27 °C. Separate runs before and after ZIP reopen reproduced 41.5925 dB at 1 kHz and 36.4209 MHz. The captured >80 dB failure survived a passing >40 dB reassessment. No independent Linux native run.
- Shared host load affected independent timings. In fix-before-bench.json and fix-bench.json, 11-sample ZIP medians were 69.170 → 79.934 ms and 118.344 → 112.467 ms. Parsing time roughly doubled during concurrent checks. The paired harness loads the baseline ZIP module from Git and the candidate in one worker with shared dependencies, alternates order, warms each path four times, then measures 20 pairs per size. Median 107.364 → 97.521 ms for 34 instances and 183.606 → 150.456 ms for 166. Every package hash matched for these no-repair inputs. The larger fixture adds documents and labels with the same top circuit. Treat timings as local observations only.

```powershell
$p = 'plan/architecture-review/L5'
pnpm exec vitest run --maxWorkers=1 --config "$p/audit.config.mjs" "$p/fix.test.ts"
node "$p/fix-verify.mjs"
pnpm exec vitest run --maxWorkers=1 --config "$p/paired.config.mjs"
```

## Standards

Independent review found no violations. The reviewer asked for an explanation of the ten-contribution fixture. Added the eligibility comment and obtained a clean recheck.

## Spec

Independent review passed. A root without sources may retain stale reverse derivatives when a new child appears. That broader invalidation question belongs with L6. No claim of complete relationship freshness.

## Validation

- pnpm ci:static passed.
- pnpm verify:pr -- --working-copy --mapped completed typecheck, deadcode, format, lint, 150 related test files (1,780 passed, 1 skipped), 17 drawing-contract tests, editor build, and 264 mapped browser tests. The first browser attempt failed because an empty ICM_E2E_BASE_URL was set by the wrapper. The corrected rerun passed all 264.
- pnpm exec vitest run --maxWorkers=1 passed 1,169 files, 12,898 tests, 4 skipped files and 45 skipped tests.
- The paired baseline/candidate ZIP benchmark passed. Git whitespace checks passed.

## Rollout dependencies and limits

The script must be refreshed on machines using a previously copied downloader. Entries with sources cost an additional fetch per rerun. Existing managed-file checks and retirement rules remain. No archive migration, retroactive change of saved CFFs, or rewrite of local history. Users need a new download for corrected credit where the revision is still available. The editor and Worker can roll out through the normal coordinated release. Keep public rights aliases until a separate compatibility decision. No push, PR, deployment, or issue update.

