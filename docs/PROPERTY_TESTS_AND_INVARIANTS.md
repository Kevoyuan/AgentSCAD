# Property Tests and Invariants

Status: DRAFT · 2026-12-06

This document records the bugs found during the benchmark/verification work, the
universal rules they violated, the executable properties that now guard those
rules, and the invariants that are still unproven.

It deliberately does **not** claim that every invariant is formally proved. The
repository has no theorem prover. The practical standard is:

- prove-by-construction where a branch enforces the rule;
- property-test where generated inputs can search for a counterexample;
- list the invariant as unproven when neither holds.

A property test is executable counterexample search, not a proof for all inputs.

## How to run

```bash
bun test bench/self-check.property.test.ts
bun test bench/matrix.property.test.ts
bun test src/lib/repair/__tests__/patch-repair.property.test.ts
bun test src/lib/repair/__tests__/repair-controller.property.test.ts
bun test src/lib/repair/__tests__/visual-repair.property.test.ts
bun test src/lib/pipeline/__tests__/repair-budget.property.test.ts
bun test src/lib/tools/__tests__/cache-usage.property.test.ts
bun test src/lib/validation/__tests__/validation-profile.property.test.ts
bun test src/lib/validation/__tests__/evidence-status.property.test.ts
bun test src/lib/validation/__tests__/assembly-status.property.test.ts
bun test src/lib/validation/__tests__/delivery-readiness.property.test.ts
bun test src/lib/verify/verify-assembly.property.test.ts
bun test src/lib/verify/verify-bundle.property.test.ts
bun test src/lib/repair/__tests__/repair-prompt.test.ts
```

The harness is `src/lib/testing/property.ts`. It is dependency-free, seeded with
`mulberry32`, and prints the failing seed and input. It does not shrink.

## Bug → property ledger

| Bug | Universal rule | Test |
|---|---|---|
| v8 adversarial `ERROR`/`NOT_RUN` counted as rejected; false green | A reference must PASS; an adversarial is rejected only by `FAIL`, explicit refusal, masked required failure, or explicit unsupported. `NOT_RUN`/`SKIP`/`ERROR`/`PASS` never count as rejection. | `bench/self-check.property.test.ts` |
| `unscored` double subtraction | Family totals must equal their parts; unscored cases are not adversarial. | `bench/matrix.property.test.ts` |
| unsupported cases were implicit | Registry keys are unique, shaped `taskId/submission`, and the matrix unsupported total equals the registry size. | `bench/matrix.property.test.ts` |
| Repair only tried once; 60-step cap was not a loop | Budget is an integer in `[0,60]`; default is 1; canonical values are preserved; out-of-range values clamp. | `src/lib/pipeline/__tests__/repair-budget.property.test.ts` |
| Output truncation was non-retryable | `LLM_OUTPUT_TRUNCATED` is retryable regardless of the router flag; auth errors are not. | `src/lib/pipeline/__tests__/repair-budget.property.test.ts` |
| Repair asked for duplicated JSON + SCAD, causing 250k-char output | The full repair prompt requests one SCAD fence and no JSON copy; the current source precedes the variable validation block. | `src/lib/repair/__tests__/repair-prompt.test.ts` |
| Patch repair could be malformed or ambiguous | Every `find` must be a unique exact substring; edits are bounded; assembly declaration anchors are rejected; patch selection follows the size/mode policy. | `src/lib/repair/__tests__/patch-repair.property.test.ts` |
| DeepSeek cache usage was not observable | Cache hit/miss/cached-prompt fields round-trip; missing fields stay absent rather than becoming invented numbers. | `src/lib/tools/__tests__/cache-usage.property.test.ts` |
| A001 contract gate contaminated benchmark results | Benchmark mode must not turn an unconfirmed contract or an unimplemented requirement into a model failure, but a measured A001 `FAIL`/`ERROR` must still block. | `repair-budget.property.test.ts`; validation profile tests |
| Verifier CLI accepted conflicting/malformed input | Source/sourceFile conflict, schema version, strict exit and hash binding are rejected. | Existing verifier tests; property test pending |
| Family runners still printed a bare `SELF-CHECK OK` | Only the aggregate contract-derived line is authoritative. | Documented invariant; convergence pending |
| Visual repair rewrote the whole file and deleted correct gear teeth | A visual finding may change only the feature it names; preserve tooth counts, tooth form and colors that were already correct. Prefer a minimal patch over a full rewrite. | `patch-repair.test.ts` visual-feedback patch selection; `repair-controller.test.ts` one-turn image test |
| A large STL silently skipped visual review | A visual review limit must not become a silent visual PASS. Fall back to the exact preview image and report the weaker transport. | `visual-repair-controller.test.ts` preview fallback; pipeline reports V001 `NOT_RUN` on failure |
| A validation profile was applied twice and double-prefixed its SKIP message | Profile application must be idempotent: applying the same profile twice must equal applying it once. | `validation-profile.property.test.ts` |
| A validated job with a critical failure was reported as `pending`/wait | A terminal validation state cannot hide a critical failure behind an in-flight action. | `delivery-readiness.property.test.ts`; `VALIDATED` removed from active states |
| A visual response with only `missing_features` was rejected as malformed | `missing_features` is an actionable finding and must be admitted without an `issues` array. | `visual-repair.property.test.ts` |
| `12abc` was accepted as 12 repair attempts | The repair budget accepts only a decimal integer; trailing junk falls back to 1. | `repair-budget.test.ts`; `repair-budget.property.test.ts` |
| Verifier bundle validation was only tested through the CLI | Conflicting `source`/`sourceFile`, wrong schema, non-object `parts` and non-string part paths must fail before any file is read. | `verify-bundle.property.test.ts` |
| Assembly repair could change an instance transform or joint frame | A geometry repair must preserve declared part/instance quantities, selectors, transforms, joint frames and allowed contacts. | `assembly-preservation.property.test.ts`; `repair-findings.test.ts` |

## Invariant ledger

Legend: **P** = proven by construction, **T** = property-tested, **CE** =
counterexample found, **U** = unproven.

| ID | Invariant | Status | Evidence |
|---|---|---|---|
| INV-01 | A passing benchmark gate implies every reference PASS, no accepted cheat, zero unresolved adversaries | P + T | `evaluateSelfCheck` branch; property test |
| INV-02 | An adversarial PASS is never counted as rejected | P + T | `acceptedCheats` branch; property test |
| INV-03 | `cases = references + adversarial + unscored` for every family | T | matrix property test |
| INV-04 | `adversarial = rejected + unsupported + unresolved` for every family | T | matrix property test |
| INV-05 | `passed + failed + notRun = cases`; layer passed ≤ observed | T | matrix property test |
| INV-06 | Unsupported registry keys are unique and total unsupported = registry size | T | matrix property test |
| INV-07 | Repair budget is an integer in `[0,60]`; invalid input falls back to 1 | P + T | `resolveMaxAutoRepairs`; property test |
| INV-08 | Output truncation is retryable; auth errors are not | P + T | `isRetryableRepairError`; property test |
| INV-09 | A patch edits only its anchored span | T | patch property test |
| INV-10 | Missing, duplicate and assembly-declaration anchors are rejected | P + T | `parseScadPatch`; property test |
| INV-11 | Patch size limits are enforced on every path | P + T | `applyScadPatch` now calls `resolvePatchEdits`; direct-call test added |
| INV-12 | Every patch anchor refers to the original source and anchors do not overlap | P + T | `resolvePatchEdits` checks original spans and rejects overlap; tests added |
| INV-13 | Repair loop terminates and never exceeds the budget | U | branches suggest it; no integration property test over mocked repair/render/validate |
| INV-14 | A001 status is PASS only when every selected evidence layer is PASS; NOT_RUN never becomes PASS | P + T | `composeAssemblyStatus`; `assembly-status.property.test.ts` |
| INV-15 | `AGENTSCAD_BENCHMARK_GEOMETRY_ONLY` ignores only unmeasured A001 contract/unsupported evidence, never a measured A001 failure or R001/R003/C001. The separate `cadam-visual` profile deliberately marks R001/R002/A001/M001/M002 `SKIP`; C001 and R003 remain. | P + T | `isBenchmarkModelBlocker`; `repair-budget.property.test.ts`; `validation-profile.property.test.ts` |
| INV-16 | Cache usage fields are non-negative and internally consistent if the provider sends consistent data; the parser does not clamp inconsistent provider data | T / CE | round-trip and inconsistency tests; provider is the authority |
| INV-17 | `DELIVERED` never means accepted; only the outcome ledger records acceptance | U | product invariant; no property test |
| INV-18 | 13-family PASS is a harness contract, not a product capability claim | Definitional | documented in `docs/EVIDENCE_MODEL.md` |
| INV-19 | A visual finding is advisory unless the user explicitly runs a visual gate; it cannot by itself turn a geometry PASS into a blocked delivery | P + T | advisory `V001` option; test asserts `is_critical=false` |
| INV-20 | A visual contact-sheet image is used for one repair turn and is not replayed in the durable conversation | T | repair/patch message tests omit `image_url` from `conversation` |
| INV-21 | Visual feedback prefers a minimal patch; a full rewrite is the fallback | P + T | `shouldTryPatchRepair` visual branch; test |
| INV-22 | A repaired render is not a visual PASS unless the visual review re-ran on that render | P | pipeline writes `V001 NOT_RUN`; no integration test |
| INV-23 | A measured non-closed/CGAL compile warning is a critical `C001 FAIL`, not a benign `WARN` | P + T | `promoteActionableCompileWarnings`; test |
| INV-24 | A visual mismatch from one view is not a geometry failure until a view that can expose the named feature is checked. Rechecking must not become a blanket pass. | U | 01/03/04/06/09/10 corrected by multi-view or source; 05/11/12 resolved by targeted section/X-ray/blade views; 02/13 remain mismatch; case artifacts in the local `.agentscad/experiments/cadam-pilot-20261205/` log |
| INV-25 | Applying the same validation profile twice equals applying it once | P + T | idempotence guard; `validation-profile.property.test.ts` |
| INV-26 | A critical validation failure can never be reported as `ready` or `export`; a terminal validation state cannot hide it as `pending` | P + T | `delivery-readiness.property.test.ts`; `VALIDATED` is no longer an active state |
| INV-27 | Visual normalization is bounded (`0 ≤ match ≤ 1`, issue count capped, high issues cap match) and a failed review without a finding is rejected | P + T | `visual-repair.property.test.ts` |
| INV-28 | Patch application re-checks edit count, per-edit size and total size; overlapping original-source spans are rejected | P + T | `patch-repair.property.test.ts` direct-limit and overlap tests |
| INV-29 | The repair budget accepts only a decimal integer; malformed strings fall back to 1 | P + T | `resolveMaxAutoRepairs`; `repair-budget.property.test.ts` |
| INV-30 | Verifier bundle validation fails closed before reading any part file | P + T | `validateBundleShape`; `verify-bundle.property.test.ts` |
| INV-31 | Every evidence status is either actionable or unresolved, never both; invalid explicit status becomes `ERROR` | P + T | `evidence-status.property.test.ts` |
| INV-32 | A repair preserves declared part/instance quantities, selectors, transforms, joint frames, allowed contacts, ranges, operations and grounded instance | P + T | `assertRepairPreservesAssembly`; `assembly-preservation.property.test.ts` |

## Counterexamples found

### CE-01: `applyScadPatch` bypassed parse limits (fixed)

`parseScadPatch` enforces 24 edits, 40k replacement chars per edit and 80k
total. `applyScadPatch` accepts a `ScadPatch` built by any caller and does not
re-check those limits. A direct caller can therefore apply an unbounded patch.
The production path always parses first, so this is an API-surface invariant,
not a current pipeline exploit.

Fix: validate limits inside `applyScadPatch`, or make it private and expose only
the parse+apply pair.

### CE-02: a patch anchor could refer to text introduced by an earlier edit (fixed)

```scad
a = 1;
```

First edit: `find: "a = 1;"`, `replace: "a = 2;"`.
Second edit: `find: "a = 2;"`, `replace: "a = 3;"`.

The parser applies both because the second anchor exists after the first edit.
That violates "anchors refer to the original source and are non-overlapping."
It is bounded by the size limits, but it is not a minimal original-source patch.

Fix: resolve every `find` against the original source, record spans, reject
overlaps, then apply.

### CE-03: `parseInt` accepts trailing junk

`resolveMaxAutoRepairs({ AGENTSCAD_MAX_AUTO_REPAIRS: "12abc" })` returns 12.
If the intended contract is a strict integer, this is a counterexample. The
current behavior is deliberate `parseInt`; document it or tighten it.

### CE-04: the parser does not clamp inconsistent cache usage

If a provider returns `prompt_cache_hit_tokens + prompt_cache_miss_tokens >
prompt_tokens`, the fields are preserved as sent. That is faithful parsing, but
it means the parser cannot be used as a proof of provider accounting. The
provider is the authority.

### CE-05: visual repair's full rewrite deleted correct gear teeth (mitigated by patch-first)

On the 09 planetary stage, the only visual finding was that the solid carrier
covered the sun and planets. The full-source visual repair rewrote the 301-line
model into 223 lines, removed the herringbone tooth form, replaced the planet
gears with cylinders, and turned the ring into a slotted disc. The deterministic
gate still passed (`C001`/`R003`), so a geometry PASS did not detect the visual
regression.

Fix: when visual feedback is present, `shouldTryPatchRepair` now tries a minimal
patch even for a short source, and the feedback message requires preserving
tooth counts, tooth form, bores and colors. A failed patch still falls back to a
full rewrite, so this is a risk reduction, not a guarantee. A repaired render
also records `V001 NOT_RUN` unless the visual review actually re-ran on it.

The patch-first rerun preserved the gears and opened the carrier. A close-up
cutaway and a sun-gear render show the V-shaped herringbone teeth; the single
isometric preview had hidden them. The VLM scored the isometric image 0.20 but
the four-panel composite (top, low side, bottom, sun close-up) 0.72 with no
issues. The remaining failure was in the **review coverage**, not the repaired
geometry.

Lesson: a single view is not enough evidence for a feature that is occluded or
runs through the part thickness. "Visual mismatch" from one image must not be
treated as a geometry defect without a view that can actually show the feature.

The same recheck changed 01 (0.65 → 0.75), 03 (0.20 → 0.80), 04 (M5 holes),
06 (lid threads), 09 (herringbone) and 10 (9th cylinder), all to MATCH. 05, 11
and 12 were resolved by targeted checks rather than the assembled view: internal
spanwise holes, a cowl-off X-ray, and a single-blade tip render. The recheck did
**not** rescue 02 (aliased knurl) or 13 (cutaway does not expose the internals).
The recheck is a correction, not a blanket pass.

### CE-06: applying a validation profile twice double-prefixed the SKIP message (fixed)

`applyValidationProfile(rows, "cadam-visual")` mapped an already-skipped row
through the same branch again, producing:

```text
Skipped — not applicable to the CADAM visual profile. Skipped — not applicable ...
```

The status and criticality were stable, but the row was not idempotent. The
property test in `validation-profile.property.test.ts` generated a row whose
message already carried the prefix and found the counterexample.

Fix: an already-SKIP, non-critical, passing row with the profile prefix is
returned unchanged.

### CE-07: `VALIDATED` plus a critical failure was reported as pending (fixed)

`buildDeliveryReadiness` treated `VALIDATED` as an active pipeline state. An
input with `state: "VALIDATED"` and a critical `FAIL` returned:

```text
status: pending
nextAction: wait
blockers: []
```

That hides a blocking failure behind "pipeline running". The property test in
`delivery-readiness.property.test.ts` found the counterexample.

Fix: `VALIDATED` was removed from `ACTIVE_STATES`. A validated job now falls
through to the normal blocked/review/ready branches. Genuinely in-flight states
(`RENDERED`, `REPAIRING`, etc.) may still report pending while a repair is
running.

### CE-08: a visual response with only `missing_features` was rejected (fixed)

A VLM response of the form:

```json
{"confidence":0.4,"summary":"missing fan","missing_features":["fan"]}
```

has no `passed` and no `issues` array. The old normalizer threw "missing an
issues array" even though `missing_features` is an actionable finding. The
property test in `visual-repair.property.test.ts` found it.

Fix: a non-empty `missing_features` array is treated as an empty raw issue list;
the normalizer then appends those features as high-severity issues. A response
with no `passed`, no issues and no missing features is still rejected rather
than silently becoming a visual PASS.

### CE-09: assembly repair could move a declared instance (fixed)

`assertRepairPreservesAssembly` checked part/instance IDs, connection endpoints,
ranges and the bore instance, but did not compare instance transforms or joint
frames. A repair could move a part by editing the 4×4 transform, or rotate a
joint by editing `frameA`/`frameB`, and still pass the preservation guard. The
property test in `assembly-preservation.property.test.ts` generated a transform
change and found that it was accepted.

Fix: the guard now rejects added/removed parts and instances, changed part
selectors/sources/materials, changed instance transforms or subassembly links,
and changed connection frames or allowed contacts. A declared fit measurement
still reports the more specific `requirement-relaxed` violation as well.

## Formal proof sketches

These are by-construction arguments, not machine-checked proofs. The executable
properties are the counterexample search for each.

### `resolveMaxAutoRepairs`

1. Empty/undefined input returns 1.
2. A non-empty value is trimmed and must match `^-?\d+$`.
3. A negative or non-integer result returns 1.
4. Otherwise the result is `min(parsed, 60)`.

Therefore the return value is always an integer in `[0,60]`; a malformed prefix
cannot be truncated into a valid number. Test: `repair-budget.property.test.ts`.

### `composeAssemblyStatus`

The function evaluates branches in a fixed priority:

1. Any selected/assertion `FAIL` or disconnected part → `FAIL`.
2. Any selected/assertion `ERROR` → `ERROR`.
3. Missing selected layer, any selected/assertion not `PASS`, unresolved part,
   unresolved requirement or unchecked requirement → `NOT_RUN`.
4. Otherwise → `PASS`.

`PASS` is returned only by branch 4, whose guard requires every selected status
and assertion to be `PASS`, the selected count to equal the expected layer
count, and all unresolved counters to be zero. `NOT_RUN` therefore cannot be
promoted to `PASS`. Test: `assembly-status.property.test.ts`.

### `applyValidationProfile`

The CADAM mapping is a fixed set membership test on the rule ID. Non-members are
returned unchanged. Members are mapped to `SKIP`, `passed=true`,
`is_critical=false`; an already-mapped row is returned unchanged, so the
operation is idempotent. The standard/printable/functional profiles return a
copy of the input. Test: `validation-profile.property.test.ts`.

### `promoteActionableCompileWarnings`

Only a `C001` row with `status=WARN` and an actionable message is changed, to
`FAIL`, `passed=false`, `is_critical=true`. A promoted row no longer has
`status=WARN`, so a second application is a no-op. All other rows are returned
unchanged. Test: `validation-profile.property.test.ts`.

### `normalizeVisualRepairReport`

- The score is clamped with `max(0, min(1, raw))`.
- A high-severity issue caps it at `0.3`; any other issue caps it at `0.65`.
- A failed review with no actionable issue throws before returning.
- A high-confidence failed review cannot reuse `confidence` as the match score;
  the derived score is based on issue severity.
- `missing_features` is an actionable list and does not require `issues`.

Test: `visual-repair.property.test.ts`.

### `verifyExitCode` and `summarizeEvidence`

`summarizeEvidence` increments exactly one counter per recognized status and
ignores rows without a recognized status. `verifyExitCode` returns 1 iff
`fail > 0`, `error > 0`, or (`strict` and `notRun > 0`), else 0. Test:
`verify-assembly.property.test.ts`.

### `assertRepairPreservesAssembly`

Both declarations are validated first. The guard then checks, in order: ground
instance, motion source-input parameter and pose-selector keys, translation
probes, operation action/instance, exact part IDs and part selector/source/
material, exact instance IDs and canonical instance equality (part, subassembly,
transform), connection endpoints/type/frames/allowed contacts, range shrink,
bore instance, fit stations/frameA, and the contract's minimum reach. `ok` is
true only when the violation list is empty. A pure geometry edit that leaves the
declaration byte-equivalent is accepted. Test:
`assembly-preservation.property.test.ts`.

### `parseScadPatch` / `applyScadPatch`

Every edit anchor is resolved against the original source, spans are sorted and
rejected if they overlap, and the same limits (24 edits, 40k per edit, 80k
total) are checked on both parse and direct application. Applying the patch
replaces only the recorded spans. Tests: `patch-repair.property.test.ts`.

### `getValidationEvidenceStatus`

If `status` is present, the value is parsed case-insensitively; an unknown
string becomes `ERROR`. Otherwise a trimmed `skipped` prefix becomes `SKIP`,
and a boolean `passed` becomes `PASS`/`FAIL`. `isValidationActionable` and
`isValidationUnresolved` are exact set membership on `{PASS,WARN,FAIL}` and
`{SKIP,ERROR,NOT_RUN}`; the sets are disjoint and cover all six statuses.
Test: `evidence-status.property.test.ts`.

### `isBenchmarkModelBlocker`

If benchmark mode is off, every rule blocks. If it is on, every non-A001 rule
blocks. For A001, only `FAIL` and `ERROR` block; `NOT_RUN`, `SKIP` and `PASS`
do not. This is the exact split between the legacy contract gate and a measured
assembly failure. Test: `repair-budget.property.test.ts`.

### `buildDeliveryReadiness`

Counts are computed by one status classifier; `ready` requires all artifacts,
no failures, no warnings and no unresolved evidence; `blocked` requires a
critical failure or a failed state; `pending` is reserved for genuinely
in-flight states. Test: `delivery-readiness.property.test.ts`.

## What is actually proved

Only branch-enforced rules are proved by construction:

- a reference that is not PASS appends a failure;
- an adversarial PASS increments `acceptedCheats` and appends a failure;
- unresolved adversaries append failures;
- `parseScadPatch` rejects missing/duplicate/marker anchors;
- `resolveMaxAutoRepairs` clamps with `Math.min(parsed, 60)` and rejects
  non-decimal input;
- `composeAssemblyStatus` returns PASS only from the all-PASS branch;
- `applyValidationProfile` is a fixed-set mapping and is idempotent;
- `promoteActionableCompileWarnings` changes only C001 WARN + actionable text;
- `normalizeVisualRepairReport` clamps the score and rejects failed reviews
  without a finding;
- `verifyExitCode` is a total function of fail/error/notRun and strictness;
- `assertRepairPreservesAssembly` returns ok only when every declared part,
  instance transform, joint frame, allowed contact, range, operation and
  probe is preserved.

Everything else is property-tested or unproven. This is intentional: claiming
"100% validation correctness" would require a formal specification, a formal
model of tessellated geometry, and a proof that the checker implements it. The
repository does not have those.

## Unproven invariants and why

- **INV-13 — repair-loop termination.** The loop is bounded by
  `resolveMaxAutoRepairs` (0–60) and increments one attempt per iteration, but
  the full body crosses async render, validation, database and model-transport
  boundaries. A proof would need a verified model of all adapters; the
  existing evidence is branch inspection, not a machine-checked proof. A
  mocked integration property test is the next step.
- **INV-17 — `DELIVERED` never means accepted.** The deliver branch does not
  write a `JobOutcome`; only the outcome route does. This is a product
  invariant enforced by route ownership, not by a pure function. It remains
  unproven until an HTTP/DB integration test asserts that no delivery path can
  create an acceptance row.
- **INV-24 — visual review coverage.** A single view can hide a feature behind
  thickness or another part. There is no formal occlusion model for the VLM or
  the rasterizer, so "this view set is sufficient" is empirical. The
  four-panel recheck reduced false negatives but cannot prove coverage.
- **Geometry checkers (BVH, CGAL, tessellation).** These are sampled
  measurements over a specific mesh. A formal proof would require a mesh
  semantics, a correctness proof for the boolean/tessellation engine, and a
  proof that the checker implements that semantics. The project treats them as
  bounded measurements with explicit coverage limits, not theorem-prover
  targets.

## Next steps

1. Add an integration property test for the repair loop with mocked
   `runRepair`, render and validation, proving budget termination and the
   `wasRepaired`/`repairedSucceeded` relationship (INV-13).
2. Keep cache accounting honest: the parser preserves provider values, but
   `prompt_cache_hit_tokens + prompt_cache_miss_tokens ≤ prompt_tokens` is a
   provider invariant, not a parser guarantee (CE-04).
3. Converge all 13 family runners to `formatSelfCheckLine`.
4. Keep the matrix property test in CI when `bench/matrix.json` is present; it
   skips cleanly otherwise.
5. Formal verification of the geometry checkers (BVH, CGAL, tessellation) is
   out of scope; those remain sampled measurements with explicit coverage
   limits, not theorem-prover targets.
