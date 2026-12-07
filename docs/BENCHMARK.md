# AgentSCAD Evaluation and Benchmarking

AgentSCAD uses tagged evidence instead of inferred booleans:

```ts
type EvidenceStatus = "PASS" | "FAIL" | "SKIP" | "ERROR" | "NOT_RUN";
```

A fact can be `PASS` only when the named tool actually ran and attached its observed value. Missing required evidence fails the case gate without being rewritten into a fake pass.

## Current Commands

| Command | Current behavior |
|---|---|
| `bun run cad:eval:fast` | Runs the five simple offline dev fixtures. It exercises fixture parsing, part-family detection, schema loading, and retrieval only. |
| `bun run cad:eval` | Runs dev fixtures plus frozen regression cases. It exits nonzero while any frozen requirement is `FAIL`, `ERROR`, `SKIP`, or `NOT_RUN`. |
| `bun run cad:eval:case <id>` | Runs one case and prints its expected contract, observed evidence, retrieval, artifact statuses, baseline status, timings, and usage. |
| `bun run cad:eval:report` | Parses the canonical JSON evidence in `benchmark-results.txt` and preserves the previous gate exit status. It never converts missing evidence into zero or pass. |
| `bun run cad:eval:render` | Runs one fixed real OpenSCAD WASM fixture, validates the binary STL, measures its bounding box, checks the PNG artifact, and writes `benchmark-render-results.json`. It makes zero model calls. |
| `bun run test:wasm` | Runs real checksum-pinned OpenSCAD WASM integration checks. |
| `OPENSCAD_BIN=openscad bun run test:openscad` | Runs the configured native OpenSCAD integration checks. |

`--model` is rejected by the offline runner because it would imply a model comparison while making no model call. An explicit online evaluator will be added separately.

## Measurement Tools

Two audits answer "where did the time go" and "what is actually dead" with measurements instead of estimates:

| Command | What it reports |
|---|---|
| `bun run audit:render-trace -- bun run bench:assembly:check` | Every OpenSCAD subprocess the nested command started: count, total time, mean/p50/p90/max and a duration histogram. The traced command is unchanged; each render pays one extra Bun process boot, roughly 10 ms. |
| `bun run audit:reachability` | Every module classified as product-reachable, script-only, test-only or unwired. Unwired modules are split by the channel that still points at them: `package.json`/CI config (do not delete), documentation only (update the docs with the deletion), or no reference at all. |
| `bun run audit:bench-reports -- serial.json parallel.json` | Compares two family reports after removing timestamps, timings and raw STL content hashes. Those hashes vary even between two serial runs because OpenSCAD's CGAL facet order is not stable; statuses, requirement rows, bounds, triangle counts and volumes must match. |

Neither tool is a gate. They produce scope-carrying measurements; the decision still belongs to the reviewer.

### Local benchmark concurrency

Every family scores cases serially so a gate run keeps the scheduling it was baselined under. For local iteration, `AGENTSCAD_BENCH_CONCURRENCY=<n>` runs n cases at once through the shared `bench/concurrency.ts` runner; pair it with `AGENTSCAD_RENDER_CONCURRENCY=1` so total render concurrency tracks the core count instead of n times the per-case default of 4. Scheduling is the only thing that changes: each case keeps its own workspace, source and measurements, and the report is expected to be identical to a serial run apart from timestamps. `bun run bench:all` and the per-family `--self-check` invocations remain the reference checks.

The comparison is `bun run audit:bench-reports -- serial.json parallel.json`, not a byte diff: timings, timestamps and raw STL hashes are volatile. The raw STL hash can differ between two *serial* runs because OpenSCAD's CGAL facet order is not stable; the comparison therefore checks case status, every requirement row, bounds, triangle counts and volumes.

Measured on 2026-12-07 while the host was shared (load average 20-200, so wall-clock is a lower bound, not a gate):

| Family | Serial | 4-way | Scheduling-stable report |
|---|---|---|---|
| assembly (20 cases) | 256.4 s | 240.1 s | identical |
| cam (5 cases) | 16.7 s | 15.1 s | identical |

An earlier back-to-back assembly pair on the same branch at load 17-19 was 119.0 s serial → 55.7 s at 8-way. Concurrency is opt-in because a saturated host has no spare cores; it is not a promise of a fixed multiplier.

### CSG backend

`AGENTSCAD_OPENSCAD_CSG_BACKEND=auto|cgal|manifold` selects the OpenSCAD CSG backend; unset keeps the historical invocation. The 2021.01 native binary on this machine has only CGAL. A 2026.01.01 native binary and the pinned 2026 WASM runtime also have Manifold.

Single cold-process render of `bench/gear/submissions/gear-12-24/reference.scad` (same host, measured while other work was running; treat as a scale check, not a gate):

| Renderer | Backend | Wall | Binary STL bytes |
|---|---|---|---|
| OpenSCAD 2021.01 native | CGAL | 3.84 s | 34,684 |
| OpenSCAD 2026.01.01 native | CGAL | 1.01 s | 34,684 |
| OpenSCAD 2026.01.01 native | Manifold | 0.13 s | 36,484 |
| Pinned WASM 2026.01.12 | CGAL | 2.40 s | 34,684 |
| Pinned WASM 2026.01.12 | Manifold | 0.48 s | 38,584 |

Manifold is roughly 8× faster than 2026 CGAL on this gear and ~29× faster than the installed 2021.01 binary, but it emits a different tessellation. That is why the assembly evidence checker moved to `assembly-evidence/v19-*`; v18 snapshots are historical and not backend-comparable.

The fast backend is **experimental, not gate-equivalent**: the full native OpenSCAD suite under 2026.01.01 Manifold is not green. Source-motion surface-difference witnesses become `NOT_RUN` when the Manifold tessellation no longer matches the expected CGAL triangles, and some retention checks become `ERROR`. Use it for local speed exploration, not to claim the same evidence; the default (unset) stays on the historical backend.

## Planetary-Engine Frozen Case

```bash
bun run cad:eval:case planetary-engine-ambiguity
```

The checked-in case requires the product intake to return `AMBIGUOUS`, expose both of these interpretations, and ask the exact high-information question:

- science-fiction planetary propulsion megastructure;
- planetary-gear motor/reduction mechanism;
- `你指的是行星推进用的科幻巨型发动机，还是行星齿轮电机/减速机构？`

It forbids silently assuming printability, cutaway style, tower count, or Functional/Concept mode.

The command currently exits `0` with `intent_ambiguity=PASS`. It invokes the same deterministic `analyzeCadRequest()` implementation used by the real job pipeline, then compares its observed status, ordered interpretations, clarification question, and assumptions with the frozen contract. Expected fixture values and observed product output remain separate in the report.

## Evidence Boundary

Offline evaluation currently records real evidence for:

- fixture parsing and fixture SHA-256;
- the observed part-family result;
- schema loading and parameter count;
- exact names returned by local retrieval;
- request-intelligence status, interpretations, clarification question, and assumptions when a fixture defines that contract;
- per-stage and total harness timing.

Offline evaluation records the following as `NOT_RUN`:

- model generation, token use, and quality;
- SCAD compilation;
- STL/mesh validity;
- measured bounding boxes;
- rendered views and visual fidelity;
- baseline diffs without a matching stored baseline.

The report includes evaluator schema, commit, runtime/platform profile, fixture provenance, case/evidence status counts, timings, artifact status, model-call count, and cost. It intentionally excludes machine hostname and provider secrets.

## Real Render Benchmark

```bash
bun run cad:eval:render
```

This is the bounded, deterministic CAD backend gate. It compiles a fixed parametric washer with the checksum-pinned WASM runtime, parses the actual binary STL triangle table, verifies finite vertices, measures a `20 × 20 × 2 mm` bounding box with an explicit `0.25 mm` per-axis tolerance, and checks the PNG signature. The JSON report contains artifact hashes, byte sizes, runtime provenance, timing, and zero LLM calls/tokens/cost.

The command deliberately reports `manifold_mesh=NOT_RUN` and `visual_fidelity=NOT_RUN`: finite STL structure is not a watertightness proof, and an existing preview is not evidence of semantic similarity. Use mesh-validator integration and a separately declared online visual evaluation for those claims.

## Fixed views for visual review

Generate a local review packet from an existing binary STL. Supply a new
output directory. The command writes isometric, front, right and top PNGs at
one shared scale, with a manifest containing the input STL and per-image
SHA-256 values, camera directions, resolution and visible pixel counts.

```bash
bun scripts/eval/render-review-views.ts input.stl new-output-directory
```

The views use per-pixel depth to resolve visible triangles and shade recessed
surfaces. An edge-on view can contain zero visible pixels, which the manifest records. Oversized meshes
and over-budget views stop the packet generation. These images record visible
mesh surfaces for later review. Dimensional checks and internal geometry need
their own measurements. The command makes zero model calls. The cup and enclosure
[visual fixtures](../scripts/eval/visual-fixtures/README.md) define reference
and failure variations for the [paired trial](../scripts/eval/visual-fixtures/README.md#prepare-and-check-the-paired-trial-locally).

The explicit trial can compare an isometric image with four separate images
or with one deterministic, labelled 2x2 contact sheet:

```bash
bun scripts/eval/run-visual-review-trial.ts packet-dir run-dir \
  --live --provider deepseek --model deepseek-flash --max-calls 12 --compare tiled
```

The contact sheet preserves the four logical image digests and records the
sheet digest and layout. A six-fixture DeepSeek trial reduced total reported
tokens by 31.5% compared with four separate images, but misidentified one
enclosure opening. Visual view policy remains a human review decision until
a larger fixture set and harder variants demonstrate stable accuracy.

## Interpreting Gates

1. `PASS` means every required fact for that case passed.
2. A required `NOT_RUN`, `SKIP`, `ERROR`, or `FAIL` makes the command exit nonzero.
3. Informational geometry facts may remain `NOT_RUN` in offline fixtures without failing those dev fixtures.
4. A model, OpenSCAD backend, or visual evaluator may be compared only in a mode that really invokes it and retains artifact evidence.
5. Never use offline harness results as compile, mesh, bbox, manufacturing, semantic-fidelity, or model-quality percentages.

## Evaluation Layers

- deterministic intelligence/retrieval fixtures under 10 seconds: implemented by `cad:eval:*`;
- one real OpenSCAD WASM case under 2 minutes: implemented by `cad:eval:render`;
- explicit online generation/evaluation with provider/model, prompts and skills, SCAD/STL/views, validation evidence, baseline diff, stage timings, calls/tokens, and cost: still intentionally separate and not implied by either offline command.

## The functional-assembly benchmark (`bench/`)

The commands above answer "did the pipeline produce something". `bench/` answers a different and narrower question: **is the thing a mechanism** — do the parts fit, turn, hold and come apart, measured on geometry rather than on shape similarity.

See [`bench/README.md`](../bench/README.md) for the layer model and the cross-batch scoring, and [`bench/assembly/README.md`](../bench/assembly/README.md) for the task and submission formats.

```bash
bun run bench:all             # the 13-family native gate; writes bench/matrix.json
bun run bench:assembly        # six tasks, references, cheats and recorded model output
bun run bench:assembly:check  # self-check: references pass AND cheats are caught
bun run bench:ladder          # score recorded trial reports; no model, no render, no spend
bun run bench:baseline        # generate submissions from a model and score them
```

The thirteen families are `assembly`, `gear`, `slider`, `l4`, `twin`, `vtwin`, `declaration`, `v8`, `planetary`, `planetary3`, `product`, `thread` and `cam`. Each family has its own reference and adversarial submissions; `bench:all` runs every family self-check and writes one aggregate gate matrix. An external hidden split exists for all thirteen families, but every development copy has `independentHiddenEvaluation = NOT_RUN` until an independent maintainer exists. The gate is not independent hidden evaluation, model ability, physical function, or user acceptance.

The self-check is the part that makes it usable: it fails if a reference stops passing **or if a cheat starts passing**, so a weakened check breaks the benchmark instead of silently inflating a score. It is not wired into CI, by decision; run it on demand with `bun run bench:all` or one family's `:check` command.
