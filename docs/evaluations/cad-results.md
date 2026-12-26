# CAD evaluation results

[AgentSCAD](../../README.md) · [中文](./cad-results.zh-CN.md)

## Assembly verification

**AgentSCAD Functional Assembly Benchmark, 2026-12-05** · 13 families and 126 cases. All 27 researcher-authored references passed. Of 93 adversarial submissions, 82 were rejected and 11 explicitly unsupported. Six replays were unscored. This run made zero model calls. Autonomous generation baselines for L3–L5 remain `NOT_RUN`.

[Full report](../BENCHMARK_REPORT.md) · [Reproduction steps](../../bench/README.md) · [Evidence scope](../EVIDENCE_MODEL.md) · [Failure atlas](../FAILURE_ATLAS.md)

## Recent STEP editing holdout

On five new ordinary mounting-part edits plus one ambiguous request, both GPT-6.2 Astra Ultra with general CAD tools and the same model with AgentSCAD achieved **5/5 exact geometry and 1/1 correct clarification**. AgentSCAD executed all five edits through native MCP, with zero two-way reference material difference. This pilot establishes a reusable checked execution path, not a score or speed advantage over the baseline. [Results and limitations](../evaluations/step-holdout-20261219.md).

## CADGenBench

[Leaderboard](https://huggingface.co/spaces/HuggingAI4Engineering/CADGenBench) · [Public score records](https://huggingface.co/datasets/HuggingAI4Engineering/cadgenbench-submissions) · [Evaluated commit](https://github.com/Kevoyuan/AgentSCAD/commit/5453cc8) · [Runner and checker](../../bench/cadgenbench/README.md)

**CAD Score: 0.7914 (+45.1% vs Dec 22; +83.5% vs Dec 16).** AgentSCAD 0.6.2.0 CLI, commit `5453cc8` (merged via PR #104), scored on 2026-12-23. CADGenBench v0.1.0, data revision `f76f96558581`. The external evaluator has completed automatic scoring; the submission is **unvalidated** (not manually reviewed).

| Track | Baseline (Dec 16) | Offline CLI (Dec 22) | Waves 1–3 + HLR (Dec 23) | ROI + unique match (Dec 23) | Valid STEP |
| --- | ---: | ---: | ---: | ---: | ---: |
| Drawing → STEP | 0.5472 | 0.7077 | 0.8206 | **0.8333** | **49 / 49 (100.0%)** |
| Natural-language STEP editing | 0.2538 | 0.2975 | 0.6970 | **0.7274** | **32 / 32 (100.0%)** |
| Overall | 0.4313 | 0.5456 | 0.7717 | **0.7914** | **81 / 81 (100.0%)** |

An intermediate milestone (`Typed ops + proof fallbacks`, commit `cc27aba`, 2026-12-22) scored **0.7068** overall (drawing **0.8206**, 49/49; editing **0.5325**, 22/32; 71/81 valid). Full column mapping: `ee43140` → `cc8abd4` → `cc27aba` → `5a15fcb` → `5453cc8`.

![CADGenBench score progression across five AgentSCAD submissions from 0.4313 (58/81 valid) to 0.7914 (81/81 valid), with WebMesh v4.3 validated reference line at 0.8756](../images/cadgenbench-progression.svg)

**Where it stands (snapshot: 2026-12-22).** Compared against the 2026-12-22 snapshot of 1,295 completed submissions on the same benchmark version and data revision (counting submissions rather than distinct systems), **0.7914** would place 129th (top 10.0%; 124th among 1,275 unvalidated submissions). Top validated systems on that snapshot still score higher (WebMesh v4.3: **0.8756**).

**What changed across the December runs.** Adding general typed STEP-edit operators (Waves 1–3), HLR drawing-diff verification (`drawing.diff`) with ROI view semantics, preview remesh deflection retries, and unique-semantic-match fallbacks with explicit warnings raised valid outputs from 61/81 (`cc8abd4`) to **81/81** (`5453cc8`), while keeping source-bound checks and zero-hardcoded-ID gates. Structural validity does not establish dimensional fidelity or manufacturability.

**Methodology and limitations.** The `5453cc8` submission is an **incremental multi-commit run** (`cc8abd4` → `cc27aba` → `5a15fcb` → `5453cc8`), not a single clean-room run from scratch, and its submission metadata is unvalidated. Several drawing rebuilds and operator refinements (including the unique-match fallback) were informed by prior evaluation reports, so the score trajectory reflects feedback-guided iterative engineering rather than a blind holdout evaluation. A local read-only audit of all 55 non-test `bench/cadgenbench/*.py` modules and 16 `src/lib/core/` STEP/CAD/edit/drawing modules found zero hardcoded sample IDs or sample-specific coordinates (a few narrow dimensional/topology heuristics remain and are documented as future generalization work). In addition, the `_verify_cylinders` guard added in `5453cc8` catches a non-target cylinder scar on one thin-shell edit case (`241`) that was still carried over from the `5a15fcb` staging file.
