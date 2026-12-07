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
bun test src/lib/pipeline/__tests__/repair-budget.property.test.ts
bun test src/lib/tools/__tests__/cache-usage.property.test.ts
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
| A001 contract gate contaminated benchmark results | Benchmark mode must not turn an unconfirmed contract or an unimplemented requirement into a model failure. | Documented invariant; integration test pending |
| Verifier CLI accepted conflicting/malformed input | Source/sourceFile conflict, schema version, strict exit and hash binding are rejected. | Existing verifier tests; property test pending |
| Family runners still printed a bare `SELF-CHECK OK` | Only the aggregate contract-derived line is authoritative. | Documented invariant; convergence pending |
| Visual repair rewrote the whole file and deleted correct gear teeth | A visual finding may change only the feature it names; preserve tooth counts, tooth form and colors that were already correct. Prefer a minimal patch over a full rewrite. | `patch-repair.test.ts` visual-feedback patch selection; `repair-controller.test.ts` one-turn image test |
| A large STL silently skipped visual review | A visual review limit must not become a silent visual PASS. Fall back to the exact preview image and report the weaker transport. | `visual-repair-controller.test.ts` preview fallback; pipeline reports V001 `NOT_RUN` on failure |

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
| INV-14 | A001 status is PASS only when every selected evidence layer is PASS; NOT_RUN never becomes PASS | U | status algebra is implemented but not property-tested |
| INV-15 | `AGENTSCAD_BENCHMARK_GEOMETRY_ONLY` ignores only the contract gate, never R001/R003/C001. The separate `cadam-visual` profile deliberately marks R001/R002/A001/M001/M002 `SKIP`; C001 and R003 remain. | U | branch exists; integration test pending |
| INV-16 | Cache usage fields are non-negative and internally consistent if the provider sends consistent data | T / CE | round-trip tested; parser does not clamp inconsistent provider data |
| INV-17 | `DELIVERED` never means accepted; only the outcome ledger records acceptance | U | product invariant; no property test |
| INV-18 | 13-family PASS is a harness contract, not a product capability claim | Definitional | documented in `docs/EVIDENCE_MODEL.md` |
| INV-19 | A visual finding is advisory unless the user explicitly runs a visual gate; it cannot by itself turn a geometry PASS into a blocked delivery | P + T | advisory `V001` option; test asserts `is_critical=false` |
| INV-20 | A visual contact-sheet image is used for one repair turn and is not replayed in the durable conversation | T | repair/patch message tests omit `image_url` from `conversation` |
| INV-21 | Visual feedback prefers a minimal patch; a full rewrite is the fallback | P + T | `shouldTryPatchRepair` visual branch; test |
| INV-22 | A repaired render is not a visual PASS unless the visual review re-ran on that render | P | pipeline writes `V001 NOT_RUN`; no integration test |
| INV-23 | A measured non-closed/CGAL compile warning is a critical `C001 FAIL`, not a benign `WARN` | P + T | `promoteActionableCompileWarnings`; test |
| INV-24 | A visual mismatch from one view is not a geometry failure until a view that can expose the named feature is checked. Rechecking must not become a blanket pass. | U | 01/03/04/06/09/10 corrected by multi-view or source; 05/11/12 resolved by targeted section/X-ray/blade views; 02/13 remain mismatch; case artifacts in the local `.agentscad/experiments/cadam-pilot-20261205/` log |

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

## What is actually proved

Only branch-enforced rules are proved by construction:

- a reference that is not PASS appends a failure;
- an adversarial PASS increments `acceptedCheats` and appends a failure;
- unresolved adversaries append failures;
- `parseScadPatch` rejects missing/duplicate/marker anchors;
- `resolveMaxAutoRepairs` clamps with `Math.min(parsed, 60)`.

Everything else is property-tested or unproven. This is intentional: claiming
"100% validation correctness" would require a formal specification, a formal
model of tessellated geometry, and a proof that the checker implements it. The
repository does not have those.

## Next steps

2. Add an integration property test for the repair loop with mocked
   `runRepair`, render and validation, proving budget termination and the
   `wasRepaired`/`repairedSucceeded` relationship.
3. Add a pure status-algebra helper for A001 and property-test
   `PASS/FAIL/NOT_RUN/UNSUPPORTED` composition.
4. Add property tests for verifier CLI input validation and strict exit codes.
5. Converge all 13 family runners to `formatSelfCheckLine`.
6. Keep the matrix property test in CI when `bench/matrix.json` is present; it
   skips cleanly otherwise.
