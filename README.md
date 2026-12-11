**English** | [中文](./README_CN.md)

<p align="center">
  <img src="./public/logo.png" width="100" height="100" style="border-radius: 20%;" alt="AgentSCAD Logo" />
</p>

<h1 align="center">AgentSCAD</h1>

<p align="center">
  <strong>AI CAD that gets measured, not just rendered.</strong>
</p>

<p align="center">
  <a href="https://agentscad.vercel.app"><img src="https://img.shields.io/badge/Live_Demo-open-orange" alt="Live Demo" /></a>
  <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" />
  <img src="https://img.shields.io/badge/OpenSCAD-Native_%7C_WASM-blue" alt="OpenSCAD" />
  <img src="https://img.shields.io/badge/Benchmark-13_families-2ea44f" alt="Benchmark" />
</p>

![AgentSCAD workbench showing the guided slider-crank and editable parameters](./docs/images/agentscad-slider-crank-workspace.png)

AgentSCAD is a local-first, open-source AI CAD workspace. Natural-language requests become editable parametric OpenSCAD, compiled by a real geometry engine and checked by deterministic code instead of visual guesswork.

**Live demo:** [agentscad.vercel.app](https://agentscad.vercel.app)

## Why AgentSCAD

Most text-to-CAD demos stop at "the shape looks right." For mechanical parts and assemblies, the hard work starts after the render:

- **Deterministic STL measurement.** Parses binary STL meshes, builds BVH collision queries, probes cross-sections and clearances, re-renders controlled source poses, and checks export reconstruction. The model never grades its own geometry.
- **Five explicit evidence states.** Every check returns `PASS`, `FAIL`, `SKIP`, `ERROR`, or `NOT_RUN`. Unobserved or unmeasured checks stay `NOT_RUN` and never turn into a silent pass.
- **Version-bound evidence (`assembly-evidence/v19-*`).** Reports bind source SHA-256, specification SHA-256, confirmed requirement fingerprints, per-part STL hashes, and checker/backend versions. Stale results stay historical and cannot pass for a revised design.
- **Local-first BYO-key workflow.** Jobs, artifacts, SQLite history, and provider keys stay on your machine. Parameters extracted from OpenSCAD can be nudged and rebuilt without another LLM call, and an append-only `JobOutcome` ledger tracks user acceptance separately from pipeline `DELIVERED` state.

## How it works & what it measures

```text
Prompt ─▶ Intent check (clarify if ambiguous) ─▶ Parametric OpenSCAD ─▶ Native / WASM render (STL + PNG) ─▶ Deterministic checks & bounded repair ─▶ Parameter tuning & version-bound export
```

- Ambiguous requests pause in `HUMAN_REVIEW` before generation ([see human review UI](./docs/images/human_review.png)).
- A single-cylinder vertical slice — the 6-part guided slider-crank (`bench/slider`, `slider-crank-guided-8-28`: 8 mm crank, 28 mm rod, eccentric key, front guide; correct removal `guide_front → eccentric_key → slider → rod → crank`, while pulling key/slider first is blocked by `guide_front`) — exercises fits, sampled motion, removal order, and source-driven poses end to end.

![Rendered 6-part guided slider-crank specimen](./docs/images/agentscad-slider-crank-detail.png)

| Layer | What is measured |
|---|---|
| Parts & identity | Distinct exported parts, selectors, instance identity |
| Topology | Solid connectivity and assembly frame connectivity |
| Fit | Diametral clearance, bearing fit, guide clearance, thread coaxiality, contact gap, bore/head clearance |
| Rigid motion | Sampled rigid-body motion, pairwise BVH collision, motion range |
| Retention | Axial retention and unresolved retention requirements |
| Paths & tool access | Declared insertion/removal order and sampled cylindrical tool reachability |
| Source motion | Independent OpenSCAD re-rendering across controlled pose parameters |
| Reconstruction | Exported bundle re-import and instance reassembly |

## Quick start

Prerequisites: [Bun](https://bun.sh) and the [OpenSCAD CLI](https://openscad.org/downloads.html) on your `PATH` (or set `OPENSCAD_BIN`). Local development defaults to native OpenSCAD; serverless and Docker builds use the checksum-pinned OpenSCAD WASM runtime. Full setup notes are in [Development](./docs/DEVELOPMENT.md).

```bash
git clone https://github.com/Kevoyuan/AgentSCAD.git
cd AgentSCAD
bun install
cp .env.example .env
bun run db:push
bun run dev
```

No Bun? Run with Docker Compose:

```bash
cp .env.example .env && docker compose up --build
```

Open [http://localhost:3000](http://localhost:3000), then go to **Settings ⚙️ → Providers**: choose a preset, paste your API key, click **Test**, and click **Save** ([provider settings screenshot](./docs/images/providers.png)). Keys stay local in `.agentscad/providers.json`.

Describe a part and press `⌘/Ctrl + Enter`:

```text
Create a wall-mountable phone holder with rounded corners and two screw holes.
```

Once rendered, adjust the extracted dimensions with the parameter steppers to rebuild STL/PNG locally without another model call.

**CSG backend note:** `AGENTSCAD_OPENSCAD_CSG_BACKEND` defaults to `auto`, which probes the OpenSCAD binary and prefers Manifold when `--backend` is supported (OpenSCAD `2026+` and the bundled WASM runtime), falling back to CGAL on OpenSCAD `2021.01`. Set `AGENTSCAD_OPENSCAD_CSG_BACKEND=cgal` (or `manifold`) to force a specific backend. Manifold is substantially faster, though its tessellation differs from CGAL and is therefore not gate-equivalent to a CGAL mesh. See [CSG backend selection](./docs/DEVELOPMENT.md#csg-backend-selection-v19-evidence).

## Verify any existing STL assembly (CLI)

The standalone verifier checks STL meshes produced by AgentSCAD or any external CAD tool against a declarative specification (`AssemblySpec`):

```bash
bun run verify --spec examples/verify/two-part-hinge/verify.json --out report.json
```

`verify.json` declares parts, instances, joints, fit bands, motions, and removal operations. The CLI hashes the supplied STLs and outputs the same `PASS / FAIL / SKIP / ERROR / NOT_RUN` report. Because it does not compile OpenSCAD, `sourceMotion` stays `NOT_RUN`; pass `--strict` to exit non-zero on any remaining `NOT_RUN`.

→ [Verify CLI guide](./docs/VERIFY_CLI.md) · [Two-part external STL example](./examples/verify/two-part-hinge/README.md)

## Functional assembly benchmark

The `bench/` suite tests whether the deterministic verifier separates working mechanisms from plausible-looking decoys across 13 native families (`assembly`, `gear`, `slider`, `l4`, `twin`, `vtwin`, `declaration`, `v8`, `planetary`, `planetary3`, `product`, `thread`, `cam`).

**13-family public gate (full native run, 2026-12-05, OpenSCAD 2021.01, zero model calls):**

| Measure | Value | Scope / notes |
|---|---:|---|
| Native families | 13 | Overall gate: `PASS` |
| Total cases | 126 | 27 references + 93 adversarial + 6 unscored replays |
| Researcher-authored references | 27 | All 27 `PASS` |
| Adversarial submissions | 93 | 82 rejected (`FAIL` / refusal), 11 explicitly unsupported, 0 unresolved |
| Unscored replays | 6 | Recorded DeepSeek v4 flash replays on `bench/assembly` |
| Evidence layers observed | 426 / 624 | Sum of passed/observed layer entries across cases (not a pass rate) |

The aggregate self-check contract passes only when every reference passes and every adversarial submission is rejected or explicitly listed in [`bench/unsupported-adversarial.json`](./bench/unsupported-adversarial.json). A plain `NOT_RUN`, `SKIP`, or `ERROR` on an adversarial case fails the gate.

**Model baseline status:**

- **L1/L2 assembly baseline (`bun run bench:baseline`, `bench/assembly`, 6 tasks):** DeepSeek v4 flash scored **6 / 6 PASS** in the recorded run (Run 3, English prompt and output contract, 0.391 CNY; prior runs under Chinese prompts scored 4/6 and 5/6; single sample at temperature 0, saturated on L1/L2).
- **L3–L5 mechanism ladder:** Autonomous model baselines across the harder slider-crank, gear, thread, cam, and V8 families remain **`NOT_RUN`**. The 27 passing gate references are researcher-authored fixtures verifying the deterministic harness, not model autonomy.

**Reproduce locally (zero model calls):**

```bash
# ~10-minute path (schema tests, one real WASM render check, assembly self-check)
bun install
bun run bench:test
bun run cad:eval:render
bun run bench:assembly:check

bun run bench:core            # default release gate
bun run bench:extended        # additional mechanism checks
# Full native gate (CPU-bound across all 13 families, requires native OpenSCAD)
bun run bench:all
bun run test:openscad
bun run test
```

→ [Benchmark report](./docs/BENCHMARK_REPORT.md) · [Benchmark model & matrix](./bench/README.md) · [Failure atlas](./docs/FAILURE_ATLAS.md) · [Evidence model](./docs/EVIDENCE_MODEL.md)

## Boundaries — what it does not prove

- **Sampled, not continuous.** Disjoint sampled poses do not prove continuous motion between samples.
- **No physical validation.** No force, friction, material deformation, tolerance stack-up, manufacturing verification, or user acceptance.
- **No L3–L5 autonomous generation claim.** The 6/6 DeepSeek v4 flash baseline covers only the 6 L1/L2 tasks (single sample at temperature 0, saturated); autonomous baselines for L3–L5 mechanisms are `NOT_RUN`, and all 27 gate references are researcher-authored.
- **No independent hidden evaluation yet.** External hidden-split plumbing exists, and development copies report `independentHiddenEvaluation = NOT_RUN`.
- **No STEP / BOM / 2D drawings.** Current outputs are OpenSCAD, STL, PNG, and version-bound evidence bundles.

A `PASS` means the declared deterministic check succeeded on the recorded geometry under its stated scope — never that a physical part is ready for manufacture.

## Tech stack & status

| Layer | Choice |
|---|---|
| Runtime | Bun (primary), Node.js fallback |
| App | Next.js 16, React 19, TypeScript |
| UI | Tailwind CSS v4, shadcn/ui, Three.js / React Three Fiber |
| CAD | Native OpenSCAD CLI / optional headless `openscad-daemon`, plus warm checksum-pinned WASM worker pool, defaulting to `auto` CSG backend selection (Manifold / CGAL) |
| Data | Prisma + SQLite locally; PostgreSQL + Vercel Blob for hosted deployments |
| Models | OpenAI-compatible providers, OpenRouter / DeepSeek / MiMo presets |
| Tests | Bun test, native OpenSCAD suite, 13-family assembly benchmark |

**Status (`v0.6.1.0`):** Local-first workspace with no user account system. Functional assembly milestones A01–A14 are in progress; the single-cylinder slider-crank path is the primary vertical slice, while the V8 rungs (`bench/v8`) serve as multi-throw packaging and clearance carriers rather than a complete combustion engine.

- **Unit tests (2026-12-08):** **1,577 passed, 4 skipped** across **243 files** (`bun run test:unit`; **1,580 passed, 1 skipped** with `AGENTSCAD_MESH_VALIDATOR_PYTHON`; excludes native OpenSCAD and WASM suites).
- **Native OpenSCAD & build (2026-12-08):** **87 passed, 1 skipped** (`19.53 s`, or **88 passed, 0 skipped** in `22.98 s` with `AGENTSCAD_MESH_VALIDATOR_PYTHON`) across **19 files** (`bun run test:openscad`), `bun run test:wasm` passed (**1 passed, 0 failed**), and `bun run build` passed. The native suite is intentionally excluded from CI (see [Development](./docs/DEVELOPMENT.md)); run `bun run native:gate` locally when changing geometry code.

## Commands

| Task | Command |
|---|---|
| Start dev server | `bun run dev` |
| Production build | `bun run build` |
| Unit tests | `bun run test` |
| Bench schema & harness tests | `bun run bench:test` |
| Default release gate | `bun run bench:core` |
| Extended mechanism gate | `bun run bench:extended` |
| Full 13-family native gate | `bun run bench:all` |
| Refresh one benchmark family | `bun run bench:refresh --family v8` |
| Native OpenSCAD suite | `bun run test:openscad` |
| Build headless native daemon (optional) | `bun run runtime:openscad:daemon:build` |
| Changed-file native gate | `bun run native:gate` |
| Verify external STL assembly | `bun run verify --spec verify.json --out report.json` |
| Reset local database | `bun run db:reset` |

In the app, `⌘/Ctrl + K` opens the command palette and `Space` toggles all floating panels for an unobstructed 3D viewport.

## Documentation

- [Architecture](./docs/ARCHITECTURE.md) · [Development & CI](./docs/DEVELOPMENT.md) · [Development rules](./docs/DEVELOPMENT_RULES.md)
- [Benchmark report](./docs/BENCHMARK_REPORT.md) · [Benchmark model](./bench/README.md) · [Evaluation commands](./docs/BENCHMARK.md)
- [Evidence model](./docs/EVIDENCE_MODEL.md) · [Failure atlas](./docs/FAILURE_ATLAS.md) · [Case study](./docs/CASE_STUDY.md) · [Verify CLI](./docs/VERIFY_CLI.md)
- [Property tests & invariants](./docs/PROPERTY_TESTS_AND_INVARIANTS.md) · [Assembly evidence log](./docs/ASSEMBLY_EVIDENCE_LOG.md)
- [Functional assembly plan](./docs/FUNCTIONAL_ASSEMBLY_PLAN.md) (中文) · [Execution backlog](./docs/ASSEMBLY_EXECUTION_BACKLOG.md)
- [Skills & routing](./docs/SKILLS.md) · [Design system](./DESIGN.md) · [Changelog](./CHANGELOG.md) · [Contributing](./CONTRIBUTING.md)

## License

MIT. See [LICENSE](./LICENSE).
