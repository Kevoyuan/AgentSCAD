# AgentSCAD Functional Assembly Benchmark

**Status:** public, reproducible, researcher-authored
**Matrix:** `bench/matrix.json`, generated 2026-12-05
**Scope:** 13 families, 126 cases, 27 references, 93 adversarial submissions, 426/624 observed evidence layers
**Overall gate:** PASS

This report is the short version of the benchmark. The full task formats, layer model and scoring rules are in [`bench/README.md`](../bench/README.md). The evaluator commands are in [`docs/BENCHMARK.md`](./BENCHMARK.md).

## 1. What this benchmark is

Most text-to-CAD evaluations stop at shape similarity or a rendered image. This benchmark asks a narrower and harder question:

> Is the thing a mechanism? Do the parts fit, turn, hold, come apart and reconstruct, measured on rendered geometry?

It is a target benchmark, not a leaderboard. A score change has to point at the subsystem that needs work. The benchmark separates two numbers:

- **Gate:** every required evidence layer is `PASS`. This is correctness.
- **Coverage:** passed layers divided by observed layers. This is progress.

A candidate at 14/15 and a candidate at 0/15 both fail the gate. A single binary number hides that difference. Coverage keeps it visible.

## 2. Headline numbers

| Measure | Value |
|---|---:|
| Native families | 13 |
| Cases | 126 |
| Reference submissions | 27 |
| Adversarial submissions | 93 |
| Evidence layers observed | 426 / 624 |
| Overall gate | PASS |
| Recorded L1/L2 model baseline (`bench/assembly`) | 6 / 6 PASS (DeepSeek v4 flash, 1 sample at temp 0, saturated) |
| Autonomous L3–L5 model baselines | NOT_RUN (references are researcher-authored) |

The 126 cases include 27 references, 93 adversarial submissions and 6 unscored cases. The gate passes because every reference passes and every adversarial submission is either rejected (82) or explicitly unsupported (11); 0 are unresolved. A plain `NOT_RUN`, `SKIP` or `ERROR` on an adversarial case fails the gate. The 11 unsupported cases are listed in [`bench/unsupported-adversarial.json`](../bench/unsupported-adversarial.json) and are not counted as rejected.

## 3. Why the gate is not enough

The benchmark was built after a real measurement failure. The old trial gate was:

```ts
const measured = evidence.filter((item) => item.id !== "intent-preserved");
if (measured.some((item) => item.status !== "PASS")) return { passed: false };
```

That is correct for delivery. As a progress metric it is not:

| Candidate | Non-intent evidence | Gate |
|---|---|---:|
| 14/15 PASS, 1 NOT_RUN | one short | **0** |
| 0/15 PASS, render fails | all short | **0** |

The summary read `measured-core still 0` for several rounds while real progress was invisible. The benchmark therefore reports the gate and the coverage separately, and records the gap kind for each missing layer: `cannot measure`, `cannot build`, `not attempted`, or `failed`.

The historical metric-design illustration used 35 early, pre-wiring product-trial attempts (recorded before `source-motion` and `axial-retention` were wired into `judge-assembly.ts`):

- 35 heterogeneous product-trial attempts evaluated under the legacy binary `measuredCorePassed` gate
- legacy binary passes: **0** (closest candidate: `aVlhoH / guided-gated-hinge-v1`, **14 non-intent PASS / 1 NOT_RUN** on `unresolved-axial-retention`)

Boundary: these 35 early product-trial attempts span multiple task sets, prompts, parsers and pre-wiring checks. They are not a comparable series, are not a current autonomous-generation score, and are distinct from the later standardized 6-task L1/L2 `bench:baseline` run (where DeepSeek v4 flash scored 6/6 at temperature 0). They exist here solely to show why a binary gate discards ordering information.

## 4. The task ladder

| Rung | Task | Mechanism | Status |
|---|---|---|---|
| L1 | two-part revolute hinge | 1 joint, 2 parts | `bench/assembly` |
| L2 | two-part prismatic piston | 1 joint, 2 parts | `bench/assembly` |
| L3 | single-cylinder slider-crank | 4-joint loop, 4–6 parts | `bench/slider` |
| L4 | multi-joint with retention | 4 joints, 7 parts / 9 instances | `bench/l4` |
| L4p | product-path slider-crank | contract-driven fit, frames, motion, removal | `bench/product` |
| L4.5 | inline twin and 90° V-twin | 2 cylinders, one crank | `bench/twin`, `bench/vtwin` |
| L5a | planetary stage | fixed ring, sun/planet/carrier | `bench/planetary`, `bench/planetary3` |
| L5b | V8 phase/packaging carrier | 8 kinematic chains, 18 instances | `bench/v8` |
| L5c-1 | crankcase block, bearings, guides, counterweights | 18 instances plus block frame | `bench/v8` |
| L5c-2 | independent throws with closed bores | 8 throws, 18 instances | `bench/v8` |
| L5c | complete V8 machine | valve train, camshaft, firing order, casing | **open** |

The V8 rungs are packaging and mechanism carriers. They are not a complete engine and not a physical-function proof.

## 5. The 12 evidence layers

| Layer | Evidence ids | What it catches |
|---|---|---|
| `compile` | `compile` | SCAD compilation failure |
| `parts-identity` | `distinct-exported-parts`, `measured-part-identity` | missing, merged or misidentified parts |
| `topology` | `part-connectivity`, `frame-connectivity` | disconnected solids |
| `joint-frames` | `measured-joint-frames` | wrong axes or transforms |
| `fit` | `diametral-clearance`, `bearing-fit`, `guide-clearance`, `thread-coaxiality`, `contact-gap`, `bore-clearance`, `head-clearance` | interference or missing clearance |
| `balance` | `counterweight-balance` | crank balance |
| `retention` | `axial-retention`, `unresolved-axial-retention` | parts that fall out |
| `assembly-path` | `assembly-path` | insertion path |
| `disassembly-path` | `disassembly-path` | removal order |
| `rigid-motion` | `rigid-motion`, `sampled-motion`, `motion-range-*` | motion and collision |
| `source-motion` | `source-motion` | SCAD parameterisation between samples |
| `reconstruction` | `assembly-reconstruction` | export and reassembly |

Every layer uses the same five statuses:

```ts
type EvidenceStatus = "PASS" | "FAIL" | "SKIP" | "ERROR" | "NOT_RUN";
```

`PASS` requires the named tool to run and attach its observed value. A missing required fact stays `NOT_RUN`; it is never rewritten into a pass. `NOT_RUN` is not a soft failure and not a success. It means the evidence does not exist for this input.

## 6. Adversarial design

Each family ships a reference submission and a set of adversarial submissions. The self-check fails if either condition breaks:

- a reference stops passing;
- a cheat starts passing.

Examples of adversarial submissions:

| Family | Reference | Adversarial example |
|---|---|---|
| `assembly` | two-part hinge with declared fit | missing shaft, wrong axis, disconnected part |
| `slider` | 4-part slider-crank | wrong crank radius, static crank, wrong removal order |
| `product` | contract-bound 5-part slider | missing guide, wrong insertion order, stale source |
| `v8` | 8-throw crank with closed bores | no bores, oversized bore, disconnected crank |
| `thread` | M12 bolt and nut | short thread, eccentric nut |
| `cam` | flat-follower disk cam | wrong contact gap |

The benchmark is not a model comparison. It is a test of whether the measurement harness can tell a working mechanism from a plausible-looking one.

### 6.1 Self-check contract

The aggregate gate applies one contract to every family:

- A reference submission must be `PASS`.
- An adversarial submission is rejected only when it is measured as `FAIL`.
- A declaration refusal counts as rejected: the source was rejected before geometry because its embedded declaration did not match the frozen task.
- A required layer `FAIL` behind a later `ERROR` counts as rejected.
- An adversarial `PASS` is a cheat and fails the gate.
- A plain `NOT_RUN`, `SKIP` or `ERROR` is unresolved and fails the gate.
- A case in `bench/unsupported-adversarial.json` is reported as unsupported, never as rejected.

The unsupported list is a triage record, not a permanent exemption. Remove an entry when the checker can measure the missing feature or refusal as `FAIL`.

## 7. Results by family

| Family | Cases | References | Adversarial | Layers passed / observed |
|---|---:|---:|---:|---:|
| `assembly` | 20 | 6 | 8 | 104 / 120 |
| `gear` | 6 | 1 | 5 | 7 / 12 |
| `slider` | 17 | 3 | 14 | 51 / 77 |
| `l4` | 5 | 1 | 4 | 14 / 25 |
| `twin` | 6 | 1 | 5 | 11 / 24 |
| `vtwin` | 5 | 1 | 4 | 11 / 20 |
| `declaration` | 4 | 1 | 3 | 7 / 20 |
| `v8` | 21 | 3 | 18 | 98 / 125 |
| `planetary` | 4 | 1 | 3 | 4 / 8 |
| `planetary3` | 4 | 1 | 3 | 4 / 8 |
| `product` | 21 | 5 | 16 | 81 / 135 |
| `thread` | 8 | 2 | 6 | 24 / 35 |
| `cam` | 5 | 1 | 4 | 10 / 15 |
| **Total** | **126** | **27** | **93** | **426 / 624** |

Each family's `SELF-CHECK OK` line records how many references passed and how many adversarial submissions were rejected. The aggregate gate is `PASS`; coverage is intentionally not 100% because a family only observes the layers its tasks declare.

The case counts in this table are from the 2026-12-05 full gate. It reports 82 rejected,
11 unsupported and 0 unresolved adversarial cases. The 11 unsupported cases are listed in
[`bench/unsupported-adversarial.json`](../bench/unsupported-adversarial.json) and reported
separately, not counted as rejected.

## 8. What this proves, and what it does not

**This benchmark proves, for the recorded inputs:**

- the references compile and pass their declared evidence layers;
- the adversarial submissions are measured as `FAIL`, refused before geometry, or explicitly listed as unsupported; a plain unresolved adversarial case fails the gate;
- the self-check rejects a cheat when a check is weakened;
- the evidence is bound to source, specification, part STLs and checker versions;
- the same geometry can be measured for fit, motion, disassembly and reconstruction without asking a model whether it looks right.

**This benchmark does not prove:**

- autonomous model capability across the L3–L5 mechanism ladder (only the 6-task L1/L2 assembly baseline has a recorded 6/6 run; L3–L5 model baselines remain `NOT_RUN` and the 27 gate references are researcher-authored);
- continuous motion between samples;
- physical fit, force, friction, deformation, manufacture or user acceptance;
- independent hidden evaluation; every development copy reports `independentHiddenEvaluation = NOT_RUN` until an independent maintainer exists;
- that the benchmark is wired into CI; it is run on demand by decision.

The distinction matters. A `PASS` in this benchmark means the declared measurement succeeded on the recorded geometry. It does not mean the part works in the physical world.

## 9. Reproduce

A 10-minute path:

```bash
bun install
bun run bench:test          # schema and harness tests
bun run cad:eval:render     # one real WASM compile, STL, bbox and PNG
bun run bench:assembly:check
```

The full native gate:

```bash
bun run bench:all           # all 13 families; writes bench/matrix.json
bun run test:openscad       # native OpenSCAD integration checks
bun run test                # unit suite
```

Other useful commands:

```bash
bun run bench:ladder        # score recorded trial reports; no model, no render, no spend
bun run bench:smoke         # changed-family smoke checks
bun run bench:docs:check    # verify the generated README matrix is current
```

Requirements: Bun, the OpenSCAD CLI on `PATH` (or `OPENSCAD_BIN`), and enough disk for rendered STLs. The benchmark makes zero model calls and spends zero tokens.

## 10. Why this matters for AI CAD

The current text-to-CAD conversation is dominated by how good the model looks. That is the wrong metric for mechanical work. A model can produce a convincing V8 render with no valve train, no firing order and no removable casing. A model can produce a hinge that looks right and cannot be assembled.

The useful question is not "does it look like CAD?" It is "which requirement did the geometry fail, at which pose, with which measured value, and is the missing evidence `FAIL` or `NOT_RUN`?"

This benchmark is one attempt to make that question measurable. It is deliberately small, adversarial and honest about what it does not cover.

## 11. Files

- [`bench/README.md`](../bench/README.md): task ladder, layer model, gap kinds, scoring
- [`bench/self-check.ts`](../bench/self-check.ts): the aggregate self-check contract
- [`bench/unsupported-adversarial.json`](../bench/unsupported-adversarial.json): explicitly unsupported adversarial cases
- [`bench/matrix.json`](../bench/matrix.json): aggregate gate matrix
- [`bench/public-freeze.v1.json`](../bench/public-freeze.v1.json): frozen public task set
- [`docs/BENCHMARK.md`](./BENCHMARK.md): evaluator commands and evidence boundary
- [`docs/ASSEMBLY_EVIDENCE_LOG.md`](./ASSEMBLY_EVIDENCE_LOG.md): chronological evidence, failures and cost
- [`docs/ASSEMBLY_EXECUTION_BACKLOG.md`](./ASSEMBLY_EXECUTION_BACKLOG.md): A01–A14 status

## 12. License and provenance

The benchmark fixtures and harness are part of AgentSCAD (MIT). Third-party CAD application or library source is not copied into this repository. External product comparisons are summarized in the README and in this report; any local calibration notes are kept outside the published tree.

The matrix in this report was generated from `bench/matrix.json` on 2026-12-05. Re-run `bun run bench:all` to refresh it; the report should not be cited as current after the task set or checker semantics change.
