# Phase merge checklist

Status as of 2026-11-20, after the compatibility integration reached `main`, the
A07.2 repair-ledger change landed, and the integrated records were restored.

## Integration state

| Item | Value |
|---|---|
| Current branch | `main` |
| Integration commits | `f41529d` (reconcile main with local assembly phase), `ef20056` (integrate verified assembly compatibility layer) |
| Working tree | clean apart from the documented restore/gate change |
| Pre-integration `main` | `6f594fa` (PR #67) |
| Phase branch tip | `5328a22` (`docs: refresh thirteen-family gate`) |

The compatibility layer kept product code from both sides. It did **not** keep
every record file: several conflicts were resolved to the older side, so the
integrated tree lost the phase branch's assembly evidence log entries,
thirteen-family gate record, unreleased changelog entries and bench report
ignore rules. Those records are restored in this change from the integration
parent `5328a22` (the phase evidence log is a verified superset: `main`'s only
post-merge-base log edit, the A10 gear section from `2addffd`, is included), and
the gate is recorded from a fresh run on the integrated tree rather than copied.

## Verification on the integrated tree

| Check | Result |
|---|---|
| Unit suite | **1304 PASS / 3 SKIP / 0 FAIL** (201 files) on the current tree |
| Typecheck | PASS |
| Lint | PASS |
| Repair/route targeted tests | 24 repair tests PASS; full route test file PASS |
| Production build | **PASS** (`bun run build`, Next.js production output) |
| Native OpenSCAD suite (serial) | **68 PASS / 1 SKIP / 0 FAIL** (69 tests, 15 files, 1394.51 s) |
| Thirteen-family gate | **PASS** — see the generated gate summary below (source: `bench/matrix.json`, rendered by `bun run bench:docs`); native OpenSCAD, no model calls |

The production build and native suite are recorded after they finish; a green gate
is a public self-check, not independent hidden evaluation, model ability or physical
function.

<!-- BENCH-GATE-SUMMARY:START -->
family       self-check cases  refs  adv   rej   unres  unsup  unscored  pass  fail  not-run  layers
-----------------------------------------------------------------------------------------------------------------
assembly     OK         20    6     8     6     0      2      6         12    8     0        104/120
gear         OK         6     1     5     4     0      1      0         1     4     1        7/12
slider       OK         17    3     14    13    0      1      0         3     14    0        51/77
l4           OK         5     1     4     4     0      0      0         1     4     0        14/25
twin         OK         6     1     5     5     0      0      0         1     5     0        11/24
vtwin        OK         5     1     4     4     0      0      0         1     4     0        11/20
declaration  OK         4     1     3     3     0      0      0         1     3     0        7/20
v8           OK         21    3     18    15    0      3      0         3     16    2        98/125
planetary    OK         4     1     3     2     0      1      0         1     3     0        4/8
planetary3   OK         4     1     3     2     0      1      0         1     3     0        4/8
product      OK         21    5     16    15    0      1      0         5     15    1        81/135
thread       OK         8     2     6     5     0      1      0         2     5     1        24/35
cam          OK         5     1     4     4     0      0      0         1     4     0        10/15

overall: PASS; **126 cases** — 27 reference, 93 adversarial (82 rejected, 11 unsupported, 0 unresolved), 6 unscored; 33 PASS / 88 FAIL-or-ERROR / 5 NOT_RUN; **426/624** observed layer entries. Generated 2026-12-05T14:17:45.120Z. Rows for unchanged families are carried from the recorded full gate (2026-12-05T13:00:26.903Z); refreshed in this matrix: v8. This paragraph and the matrix above are generated from `bench/matrix.json` by `bun run bench:docs`; do not hand-edit them.
<!-- BENCH-GATE-SUMMARY:END -->

## What the integration includes

- Thirteen public bench families with self-checks: assembly, gear, slider, l4,
  twin, vtwin, declaration, v8, planetary, planetary3, product, thread, cam.
- The hidden-split harness for all thirteen families (development copies only;
  no independent maintainer exists, so `independentHiddenEvaluation` stays
  `NOT_RUN`).
- Product-path A08 preparation family: identity, topology, reconstruction,
  assembly path, disassembly path, eccentric fit and joint frames.
- A07 measured repair closure with frozen declaration/requirement guards,
  append-only attempt history, and the A07.2 replayable rejected/no-progress
  proposals.
- A06 source-pose evidence, A05 collision witnesses, A04 fit measurements and
  A01/A02 on-demand evidence/snapshots.

## What it does not include

- A complete V8 machine. The `bench/v8` reference (contract v2) now requires one
  connected crankshaft with pins, webs and main journals, but there is no cylinder
  block, bearing shell, counterweight, firing order or lubrication model.
- Full A001 contract-gate pass for a multi-joint source; the confirmed-contract
  regression remains NOT_RUN by design.
- Independent hidden evaluation or fresh external model sampling. Hidden copies
  are development copies (`independent: false`).
- A fresh funded product trial after the judge wiring; the historical layer
  table therefore still shows the old `NOT_RUN` cells.
- Physical function, manufacturing, torque, preload, wear or user acceptance.

## Handoff

- Do not deploy. `vercel.json` keeps `git.deploymentEnabled: false`; only an
  explicit user request may publish.
- Record the final commit hash, test counts, gate verdict and known gaps in the
  handoff when this change lands.

## Integration merge 2026-12-03 — local assembly work into `main`

| Item | Value |
|---|---|
| Integration branch | `integration/main-merge-2026-12-03`, created from `origin/main` `6947dcc` (v0.6.1.0) |
| Merged branch | `codex/two-hole-identity-product-entry` at `1ff6b28` (59 commits above merge base `0353a5f`) |
| Conflicts | 19 files / 48 blocks, resolved without `-X ours` and without committed markers |
| Typecheck | PASS |
| Lint | PASS |
| Unit suite | **1407 PASS / 3 SKIP / 0 FAIL** (212 files) |
| Production build | PASS (`bun run build`) |
| Serial native OpenSCAD suite | **NOT RUN** — explicit user exception |
| Thirteen-family gate | **NOT RUN** — explicit user exception |
| CI wait before merge | **SKIPPED** — explicit user exception |

Conflict policy: the local lineage superset was taken where it extends released
behaviour (checker version `assembly-evidence/v18-*`, the `PoseWitness` witness
type, the repair mechanism-dimension guard, assembly revision comparison, gear
and planetary evidence, sampled tool access and source-pose diagnostics). The
assembly evidence log and the reported limitations of `verify-assembly-bundle`
keep both sides. One `sameReplayPose` helper that both sides added was
de-duplicated.

Known gaps are unchanged: no complete V8 assembly, no independent hidden
evaluation, no paid-model trial on this tree, no physical manufacture or
endurance evidence and no user acceptance. The full merge gate was not run on
this tree at the time of that merge, so the last recorded thirteen-family gate
then (125 cases, 422/618 observed layers, generated 2026-11-22) did not describe
this tree. The current gate is recorded in `bench/README.md`.
