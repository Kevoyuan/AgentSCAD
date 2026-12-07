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

![AgentSCAD workbench showing the guided slider-crank and its editable motion angle, crank radius, and rod length](./docs/images/agentscad-slider-crank-workspace.png)

AgentSCAD is a local-first, open-source AI CAD workspace. A natural-language request becomes editable parametric OpenSCAD, rendered by a real geometry engine, and checked by deterministic code. It measures the things a render cannot show: fits, motion, retention, removal order and reconstruction.

**Live demo:** [agentscad.vercel.app](https://agentscad.vercel.app)

## The part most text-to-CAD demos skip

Most demos stop at "the shape looks right." That is not the hard part of CAD. The hard part is what happens after the render:

- Does the bore clear the shaft with the declared allowance?
- Does the linkage collide at any sampled angle?
- Can the part be withdrawn in the declared order?
- Does the exported assembly reconstruct, or only the preview?
- Is a missing measurement `FAIL`, or is it `NOT_RUN`?

AgentSCAD answers those with measurements on the actual STL, not a second model opinion. Every result is one of `PASS`, `FAIL`, `SKIP`, `ERROR` or `NOT_RUN`. A missing required fact never becomes a pass.

## Benchmark at a glance

| Measure | Value |
|---|---:|
| Native families | 13 |
| Cases | 126 |
| Reference submissions | 27 |
| Adversarial submissions | 93 |
| Evidence layers observed | 426 / 624 |

The 13-family gate passes because every reference passes and every adversarial submission is either rejected (82) or explicitly unsupported (11); 0 are unresolved. A plain `NOT_RUN`, `SKIP` or `ERROR` on an adversarial case fails the gate. The 11 unsupported cases are listed in [`bench/unsupported-adversarial.json`](./bench/unsupported-adversarial.json) and reported separately. Autonomous generation is a separate and honest result: **0 / 35 recorded batches passed the measured-core gate**, with a best candidate at 14/15 layers and one `NOT_RUN`. The harness is ahead of the model. That gap is the point: the benchmark makes it visible instead of hiding it behind a render.

→ [Benchmark report](./docs/BENCHMARK_REPORT.md) · [Benchmark model](./bench/README.md) · [Visual report](./bench/index.html)

[![AgentSCAD functional assembly benchmark report](./docs/images/benchmark-report-hero.png)](./bench/index.html)

**Slider-crank benchmark prompt**

```text
Build a single-cylinder slider-crank with an 8 mm crank and a 28 mm rod, plus an eccentric retaining key and a front guide. A correct removal takes the guide before the key; the wrong order must be blocked by the guide. All six parts must export separately.
```

[See how AgentSCAD presents an ambiguous request for review.](./docs/images/human_review.png)

## What it measures

| Layer | What is measured |
|---|---|
| Parts | distinct exported parts, selectors, instance identity |
| Topology | connectivity of each solid and the assembly frame |
| Fit | diametral clearance, bearing fit, guide clearance, thread coaxiality, contact gap |
| Motion | sampled rigid motion, collision, motion range |
| Retention | axial retention and unresolved retention |
| Paths | insertion and removal order, tool access |
| Source motion | what the OpenSCAD source does between sampled poses |
| Reconstruction | export, re-import and reassemble the bundle |

The verifier is deterministic. It parses binary STL, builds BVH collision queries, measures sections and contours, and binds every report to source, specification, part hashes and checker version. The model never decides whether its own output passes.

## Verify an existing assembly

The verifier can run on STL files from another generator:

```bash
bun run verify --spec verify.json --out report.json
```

`verify.json` declares parts, instances, joints, motions and operations. The CLI
binds the supplied STL hashes and returns the same `PASS/FAIL/NOT_RUN` report. It
does not compile OpenSCAD, so source-motion and reconstruction checks stay
`NOT_RUN` unless the bundle supplies the missing evidence.

→ [Verify CLI](./docs/VERIFY_CLI.md) · [Two-part external STL example](./examples/verify/two-part-hinge/README.md)

## What it does not prove

- **Sampled, not continuous.** A clear sample is not a proof of continuous motion.
- **No physical validation.** No force, friction, deformation, tolerance stack, manufacture or user acceptance.
- **No autonomous success claim.** The recorded autonomous generation gate is 0/35. The benchmark references are researcher-authored.
- **No independent hidden evaluation yet.** Development copies report `independentHiddenEvaluation = NOT_RUN`.
- **No STEP/BOM/drawings.** The current output is OpenSCAD/STL/PNG plus a version-bound evidence bundle.

These are boundaries, not footnotes. A `PASS` means the declared measurement succeeded on the recorded geometry. It does not mean the part works in the physical world.

## Why it is hard

1. **The easy part is generating geometry.** The hard part is deciding whether it is a mechanism. That needs meshes, axes, transforms, collision queries and a declared intent, not a vision score.
2. **A missing check is not a failure.** Most pipelines collapse "not measured" into "looks fine." AgentSCAD keeps `NOT_RUN` visible and refuses to promote an assembly when a required layer is unresolved.
3. **The evidence has to be replayable.** Every report is bound to source/spec/part hashes and a checker version. A stale report cannot count as a current pass. The outcome ledger is append-only and separate from delivery state.

## Stack

| Layer | Choice |
|---|---|
| Runtime | Bun (primary), Node.js fallback |
| App | Next.js 16, React 19, TypeScript |
| UI | Tailwind CSS v4, shadcn/ui, Three.js / React Three Fiber |
| CAD | OpenSCAD native CLI and checksum-pinned WASM |
| Data | Prisma + SQLite locally, Vercel Blob serverless |
| Models | OpenAI-compatible providers, OpenRouter/DeepSeek/MiMo presets |
| Tests | Bun test, native OpenSCAD suite, 13-family benchmark |

## Reproduce

10-minute path:

```bash
bun install
bun run bench:test
bun run cad:eval:render
bun run bench:assembly:check
```

Full native gate:

```bash
bun run bench:all
bun run test:openscad
bun run test
```

The benchmark makes zero model calls. The app needs a provider key only for generation; rendering and verification run locally.

## Quick start

Prerequisites: [Bun](https://bun.sh) and the [OpenSCAD CLI](https://openscad.org/downloads.html) available as `openscad` on your `PATH` (or set `OPENSCAD_BIN`). Local rendering uses native OpenSCAD by default; serverless builds use the pinned WASM runtime. Installation steps are in [Development](./docs/DEVELOPMENT.md).

```bash
git clone https://github.com/Kevoyuan/AgentSCAD.git
cd AgentSCAD
bun install
cp .env.example .env
bun run db:push
bun run dev
```

Open [http://localhost:3000](http://localhost:3000), then **Settings ⚙️ → Providers**: pick a preset, paste a key, **Test**, **Save**. Keys stay on your machine.

[View the provider settings screenshot.](./docs/images/providers.png)

No Bun? `cp .env.example .env && docker compose up --build`.

Then describe a part and press `⌘/Ctrl + Enter`:

```text
Create a wall-mountable phone holder with rounded corners and two screw holes.
```

You can then nudge the extracted dimensions with the parameter steppers and rebuild without another model call.

## Status

v0.6.1.0. Local-first, no account system. Functional assembly A01–A14 is in progress; the single-cylinder path is the current vertical slice. The V8 rungs are packaging/mechanism carriers, not a complete engine.

Last full local unit run on 2026-12-05: 1,460 tests passed with 3 skipped. The native suite and production build were last verified on 2026-12-04: 84 native OpenSCAD checks passed with 1 skipped; the build passed. The native suite is intentionally not in CI (see [Development](./docs/DEVELOPMENT.md)); run it locally for geometry changes.

## For reviewers

If you are reading this as a portfolio project, start here:

1. [`bench/index.html`](./bench/index.html): the designed visual report. Open it directly; no build step or external dependencies.
2. [`docs/BENCHMARK_REPORT.md`](./docs/BENCHMARK_REPORT.md): what the benchmark measures, the 13-family results and the honest limits.
3. [`bench/README.md`](./bench/README.md): the task ladder, the 12 layers and the gate-vs-coverage model.
4. [`docs/ASSEMBLY_EVIDENCE_LOG.md`](./docs/ASSEMBLY_EVIDENCE_LOG.md): real runs, failures, costs and corrections, including the 0/35 autonomous result.
5. [`src/lib/assembly/`](./src/lib/assembly): the deterministic verifier.
6. [`src/lib/pipeline/execute-cad-job.ts`](./src/lib/pipeline/execute-cad-job.ts): the state machine.

What this project demonstrates: deterministic geometry verification, evidence design with explicit unknown states, native/WASM CAD integration, full-stack TypeScript, and test/benchmark discipline on a hard domain.

## Documentation

- [Benchmark report](./docs/BENCHMARK_REPORT.md)
- [Benchmark model](./bench/README.md) · [Evaluation commands](./docs/BENCHMARK.md)
- [Architecture](./docs/ARCHITECTURE.md)
- [Functional assembly target](./docs/FUNCTIONAL_ASSEMBLY_PLAN.md) (中文)
- [Skills and routing](./docs/SKILLS.md) · [Development and CI](./docs/DEVELOPMENT.md)
- [Design system](./DESIGN.md) · [Changelog](./CHANGELOG.md) · [Contributing](./CONTRIBUTING.md)

## Commands

| Task | Command |
| :--- | :--- |
| Dev server | `bun run dev` |
| Production build | `bun run build` |
| Unit tests | `bun run test` |
| Assembly benchmark self-check (13 families) | `bun run bench:all` |
| Native OpenSCAD checks | `bun run test:openscad` |
| Native gate for changed geometry | `bun run native:gate` |
| Verify supplied STL assembly | `bun run verify --spec verify.json` |
| Reset database | `bun run db:reset` |

More in [`docs/DEVELOPMENT.md`](./docs/DEVELOPMENT.md). In the app, `⌘/Ctrl + K` opens the command palette and `Space` hides every panel for a clean 3D view.

## License

MIT. See [LICENSE](./LICENSE).
