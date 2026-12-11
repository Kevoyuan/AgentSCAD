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

`AGENTSCAD_OPENSCAD_CSG_BACKEND=auto|cgal|manifold` selects the OpenSCAD CSG backend and defaults to `auto` when unset: native probes `--help` once (using CGAL on `2021.01` and `--backend=Manifold` on `2026+`), while pinned `2026.01.12` WASM uses `--backend=Manifold` alongside the warm sandboxed worker pool (`AGENTSCAD_WASM_WORKER_POOL=0|1`) and parallel multi-pose rendering.

Single cold-process render of `bench/gear/submissions/gear-12-24/reference.scad`:

| Renderer | Backend | Wall | Binary STL bytes |
|---|---|---|---|
| OpenSCAD 2021.01 native (historical 2026-04-xx) | CGAL | 3.84 s | 34,684 |
| OpenSCAD 2026.01.01 native (historical 2026-04-xx) | CGAL | 1.01 s | 34,684 |
| OpenSCAD 2026.01.01 native (historical 2026-04-xx) | Manifold | 0.13 s | 36,484 |
| Pinned WASM 2026.01.12 | CGAL | 2.40 s | 34,684 |
| Pinned WASM 2026.01.12 | Manifold | 0.48 s | 38,584 |
| OpenSCAD 2026.10.11 native (2026-12-08) | CGAL | 0.46 s (`462 ms`) | 34,684 |
| OpenSCAD 2026.10.11 native (2026-12-08) | Manifold | 0.07 s (`72 ms`) | 38,584 |

Measured end-to-end suite and benchmark wall times on 2026-12-08 (same Apple M2 macOS arm64 host; `wasm-cold` runs `AGENTSCAD_WASM_WORKER_POOL=0 AGENTSCAD_WASM_CONCURRENCY=1`; `wasm-pool` runs `AGENTSCAD_OPENSCAD_BACKEND=wasm` with default `auto` Manifold + warm pool + multi-pose concurrency; `Native 2026.10.11 CLI` runs `AGENTSCAD_OPENSCAD_DAEMON=0`; `Daemon (pre-opt)` runs `.openscad-runtime/openscad-daemon` before collision optimization; `Daemon + BVH/Geometry Opt` combines `.openscad-runtime/openscad-daemon` with Tier 1+2 collision optimization, persistent Python `mesh-validator` NDJSON daemon, shared schema setup for DB-isolated OpenSCAD suites, scalar `surface-cover.ts` / `reconstructed-mesh-check.ts`, wedge-pruned `castRadialProfile` / `castGearProfile`, and concurrent `planetary-gear-observation` / pre-rotated `checkTranslationProbe`):

| Benchmark / Suite | Native 2021.01 CGAL | WASM Warm Pool (Manifold) | Native 2026.10.11 CLI (Manifold) | Native Headless Daemon (`21780e09`, pre-opt) | **Daemon + BVH/Geometry Opt** | Speedup (`Daemon+Opt` vs `2021.01` / vs `2026.10.11` CLI) |
|---|---|---|---|---|---|---|
| `bun bench/gear/run.ts --self-check` (6 cases: `1 PASS, 4 FAIL, 1 NOT_RUN`) | 39.47 s | 2.06 s | 3.64 s (`4.67 s` load 10) | 0.63 s (`0.50 s` 1-worker) | **0.65 s** (`0.62 s` pre-geometry-opt) | **60.7x** / **5.6x** |
| `bun bench/slider/run.ts --self-check` (17 cases: `3 PASS, 14 FAIL, 0 NOT_RUN`) | 197.67 s | 62.13 s | 49.31 s | 33.46 s (`50.23 s` load 10) | **2.70 s** | **73.2x** / **18.3x** |
| `bun bench/v8/run.ts --self-check` (21 cases: `3 PASS, 16 FAIL, 2 NOT_RUN`) | >600 s (timeout) | 150.47 s | 110.14 s | 38.51 s (`58.01 s` load 10) | **6.12 s** (`6.07 s`--`6.24 s`) | **>98.0x** / **18.0x** |
| `bun run cad:eval:slider-crank` (CLI, `PASS`) | 14.96 s | 2.95 s | 2.41 s | 0.90 s | **0.48 s** | **31.2x** / **5.0x** |
| `slider-crank-product-source.openscad.test.ts` (6 tests) | 261.82 s | 14.02 s | 14.40 s | 21.16 s (load 74 -> 17) | **4.44 s** (`4.50 s` wall) | **59.0x** / **3.2x** |
| `test:openscad` (18/19 files) | 1265.85 s (18 files: 84/1/0) | 199.71 s (16 files: 81/1/0) | 117.80 s (18 files: 84/1/0) | 133.82 s (19 files: 87/1/0, load 136 -> 17) | **19.53 s** (19 files: 87/1/0; full `merge:check` `79.27 s`; down from `30.55 s`) | **64.8x** / **6.03x** |

In-process phase & micro-benchmark breakdown (same M2 host, `cache: false` for render comparisons):

| Microbenchmark | Native 2021.01 CGAL | Native 2026.10.11 CLI | Sculta (Rust WASM B-Rep) | Native Headless Daemon (`21780e09`) |
|---|---|---|---|---|
| 7-case `two_hole_hinge` (14 STL parts) | 4,848 ms | 734.73 ms | 150.31 ms | **23.67 ms** warm (**122.11 ms** cold spawn) |
| 9-pose `slider_crank` (`sampleSliderCrankSource`) | 7,739 ms | 1,162.08 ms | 928 ms | **346.9 ms** warm (BVH-pruned; **545.54 ms** pre-opt) |
| `v8-block-bearings-8/reference` pure render (90 STLs) | — | 1,694 ms (of 4,167 ms total) | — | **193.9 ms** warm (of 4,040.87 ms pre-opt `scoreV8Submission`) |

With both the Qt/macOS CLI startup tax (~68.6 ms/render), redundant narrow-phase BVH triangle checks (`testedPairs` reduced **27.29x** on `slider`: `16,363,467 -> 599,632`, and **21.49x** on `v8`: `108,248,034 -> 5,037,508`), Python `mesh-validator` per-call import overhead (via `--daemon` NDJSON worker), duplicate `prisma db push` invocations across DB-isolated tests, and allocation-heavy geometry checks eliminated, the full 21-case `v8` gate finishes in `6.12 s` (`bench/slider` in `2.70 s`, `bench/planetary` in `0.54 s`, `bench/planetary3` in `0.62 s`, full 19-file `test:openscad` suite in `19.53 s`, and full `merge:check` in `79.27 s`).

Equivalence and scheduling-stability checks on the 2026-12-08 runs:

- `bun run audit:bench-reports` returned `MATCH` (exit 0) for `gear` (`wasm-cold` vs `wasm-pool`), `slider` (`wasm-cold` vs `wasm-pool`), `v8` (`wasm-pool-serial` vs `wasm-pool`), under the headless daemon for `gear` (`CONCURRENCY=1` at `0.50 s` vs default concurrency at `0.63 s`, and `AGENTSCAD_OPENSCAD_DAEMON=0` CLI at `4.67 s` vs daemon at `0.63 s`), after Tier 1+2 BVH optimization for `v8` (`serial` vs `AGENTSCAD_BENCH_CONCURRENCY=4`), and after the geometry/raycast optimization pass for both `planetary3` (`CONCURRENCY=1` vs default) and `v8` (`CONCURRENCY=1` vs default).
- Strict pre-vs-post Tier 1+2 equivalence comparison across all 17 `slider` cases (`3 PASS, 14 FAIL, 0 NOT_RUN`) and all 21 `v8` cases (`3 PASS, 16 FAIL, 2 NOT_RUN`) confirmed **0 differences** in canonical JSON output after stripping only timestamps, raw STL hashes, durations, and `testedPairs`/`trianglePairs` work counters (while reducing `testedPairs` 27.29x on `slider` and 21.49x on `v8`).
- Cross-backend verdict parity (`native` 2021.01 CGAL vs `wasm-pool` 2026.01.12 Manifold) had 0 status, layer, or result diffs across `gear` and `slider`. Both `2026.10.11` CLI and pinned `21780e09` headless `openscad-daemon` preserve identical verdicts across all 19 `test:openscad` files (87 pass, 1 pre-existing skip, 0 fail), `gear` (`1/4/1`), `slider` (`3/14/0`), `v8` (`3/16/2`), and `cad:eval:slider-crank` (`PASS`). Comparing `v8` `wasm-cold` vs `wasm-pool` showed identical summary (`cases: 21, passed: 3, failed: 16, notRun: 2`), 0 status/layer/result/clearance/bounds diffs, and 1 coplanar facet-count delta (`2748` vs `2758` facets on `v8-phase-8/adversarial-connected-crank` crank at 0 deg with identical `[-12,-42,-10]..[12,42,10]` bounds, traced to Emscripten `cwd` path length).

Scope and residual boundaries:

- Native host OpenSCAD CLI is `2026.10.11` (`openscad@snapshot`) and `.openscad-runtime/openscad-daemon` is built from pinned commit `21780e0987e72f6ea9ceaa5a8e2d41f58fe66b96` (`runtime:openscad:daemon:build`); when `.openscad-runtime/openscad-daemon` is absent or `OPENSCAD_BIN` is set, execution falls back to CLI `openscad` (`2021.01` CGAL fallback was verified before the upgrade) or WASM.
- Mesh and geometric checks establish sampled digital clearance, path separation, and topology only; they do not qualify physical manufacture, tolerance stack-up, friction, or endurance.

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
bun run bench:core            # default release gate
bun run bench:extended        # extended mechanism gate
bun run bench:all             # full 13-family gate, writes bench/matrix.json
bun run bench:assembly        # six tasks, references, cheats and recorded model output
bun run bench:assembly:check  # self-check: references pass AND cheats are caught
bun run bench:ladder          # score recorded trial reports; no model, no render, no spend
bun run bench:baseline        # generate submissions from a model and score them
```

The thirteen families are `assembly`, `gear`, `slider`, `l4`, `twin`, `vtwin`, `declaration`, `v8`, `planetary`, `planetary3`, `product`, `thread` and `cam`. Each family has its own reference and adversarial submissions; `bench:all` runs every family self-check and writes one aggregate gate matrix. An external hidden split exists for all thirteen families, but every development copy has `independentHiddenEvaluation = NOT_RUN` until an independent maintainer exists. The gate is not independent hidden evaluation, model ability, physical function, or user acceptance.

The self-check is the part that makes it usable: it fails if a reference stops passing **or if a cheat starts passing**, so a weakened check breaks the benchmark instead of silently inflating a score. It is not wired into CI, by decision; run it on demand with a scoped gate, the full gate or one family's `:check` command. See the [gate inventory](../bench/README.md#on-demand-benchmark-workflow).
