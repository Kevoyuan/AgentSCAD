# Portfolio brief: AgentSCAD

This file is for resume writing, interview prep and a cold read of the project. It is not part of the product documentation.

## 30-second version

**中文**

AgentSCAD 是一个本地优先的 AI CAD 工作区。它把自然语言变成可编辑的参数化 OpenSCAD，然后用确定性代码在真实 STL 上测量配合、运动、保持、拆卸顺序和重构。项目最有价值的部分不是生成，而是证据：13 个装配族、126 个用例、27 个研究者编写的参考提交、93 个对抗提交，以及明确的五态证据边界（L1/L2 6 任务模型基线为 6/6 饱和，L3–L5 自主基线仍为 NOT_RUN）。它把"形状看着对"和"机构真的能工作"分开。

**English**

AgentSCAD is a local-first AI CAD workspace. It turns natural language into editable parametric OpenSCAD, then measures fit, motion, retention, removal order and reconstruction on the rendered STL. The interesting part is not generation. It is evidence: 13 assembly families, 126 cases, 27 researcher-authored references, 93 adversarial submissions, and explicit five-state coverage (6/6 saturated on the 6-task L1/L2 assembly baseline; autonomous L3–L5 model baselines remain NOT_RUN). It separates "the shape looks right" from "the mechanism actually works."

## Resume bullets

- Built **AgentSCAD**, a local-first AI CAD workspace that turns natural-language requests into parametric OpenSCAD and validates fit, motion, retention and disassembly on rendered STL meshes.
- Designed a **13-family, 126-case adversarial benchmark** with 27 reference and 93 adversarial submissions; the self-check fails if a reference stops passing, a cheat starts passing, or an adversarial case stays unresolved.
- Implemented a **deterministic geometry verifier** (BVH collision, section/clearance measurement, version-bound evidence snapshots) and an explicit **PASS/FAIL/SKIP/ERROR/NOT_RUN** evidence model.
- Audited the benchmark self-check and found that adversarial `NOT_RUN`/`ERROR` were silently accepted; tightened the contract, added contract and mutation-style tests, and explicitly listed 11 unsupported cases instead of counting them as rejected.
- Integrated native and checksum-pinned WASM OpenSCAD with Next.js 16, React 19, Bun, Prisma/SQLite and Three.js; 1,560 unit tests, 84 native OpenSCAD checks, and a changed-only local native gate.
- Designed a coverage-vs-gate metric and separated harness verification (13-family self-check) from model capability (6/6 single-sample L1/L2 baseline on DeepSeek v4 flash; L3–L5 autonomous baselines explicitly `NOT_RUN`).

## Numbers

| Measure | Value |
|---|---:|
| Native benchmark families | 13 |
| Cases | 126 |
| Reference submissions | 27 |
| Adversarial submissions | 93 |
| Evidence layers observed | 426 / 624 |
| Unit tests (last full local run) | 1,560 passed, 4 skipped |
| Native OpenSCAD checks | 84 passed, 1 skipped |
| Recorded L1/L2 model baseline (`bench/assembly`) | 6 / 6 PASS (DeepSeek v4 flash, temp 0, saturated) |
| Autonomous L3–L5 model baselines | NOT_RUN |
| Commits | 611 |

## Five interview talking points

1. **Why a binary gate is not enough.** A 14/15 candidate and a 0/15 candidate both score 0. The benchmark reports gate and coverage separately, so progress is visible without weakening correctness.
2. **Why `NOT_RUN` is a first-class state.** Most pipelines collapse "not measured" into "looks fine." Keeping `NOT_RUN` visible is the difference between an honest report and a confident wrong answer.
3. **Why the negative controls matter.** A checker that only sees correct inputs proves nothing. Each family has adversarial submissions, and the self-check fails if a cheat starts passing.
4. **Why the model is not in the measurement path.** The model proposes geometry and repair candidates. Deterministic code parses the STL, measures the geometry and binds the report to hashes and a checker version.
5. **Why the project separates harness verification from autonomous capability.** The 27 gate references are researcher-authored. On the standardized 6-task L1/L2 assembly set (`bench/assembly`), DeepSeek v4 flash passed 6/6 (single sample at temp 0, saturated), while autonomous model baselines on the harder L3–L5 mechanism ladder remain `NOT_RUN`. Keeping those separate prevents benchmark theater.
6. **Why the self-check contract matters.** The v8 family's inline check reported OK while two adversarial cases were unresolved. The aggregate contract caught them. The full gate now reports 82 rejected, 11 unsupported and 0 unresolved instead of a false green.

## 60-second demo script

1. Show the guided slider-crank workspace. State the prompt and the six separately exported parts.
2. Open the evidence report. Show one `PASS`, one `FAIL` and one `NOT_RUN` in the same view.
3. Show the wrong-order adversarial case. Explain that wrong removal order is blocked deterministically (`guide_front` blocking key-first removal on the 6-part guided slider-crank, or `guide_lock_right` blocking guide-first removal on the 9-instance L4 fixture).
4. Show the version binding: source SHA, spec SHA, part hashes, checker version.
5. Close on the boundary between harness verification and model autonomy. Explain that L1/L2 is saturated at 6/6, while L3–L5 autonomous model baselines are explicitly `NOT_RUN`, and the benchmark exists to keep that gap measurable.

## What not to claim

- Do not claim the parts are physically validated. They are not.
- Do not claim continuous motion. The evidence is sampled.
- Do not claim the benchmark is an independent hidden evaluation. Development copies report `independentHiddenEvaluation = NOT_RUN`.
- Do not claim autonomous model capability on L3–L5 mechanisms. Only the 6-task L1/L2 assembly baseline has a recorded 6/6 run; L3–L5 model baselines remain `NOT_RUN`.
- Do not claim STEP/BOM/drawing support. The current output is OpenSCAD/STL/PNG plus a version-bound evidence bundle.

## Links

- [Benchmark report](../BENCHMARK_REPORT.md)
- [Benchmark model](../../bench/README.md)
- [Failure atlas](../FAILURE_ATLAS.md)
- [Case study](../CASE_STUDY.md)
- [Evidence model](../EVIDENCE_MODEL.md)
- [GitHub](https://github.com/Kevoyuan/AgentSCAD)
- [Live demo](https://agentscad.vercel.app)
