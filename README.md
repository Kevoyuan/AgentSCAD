**English** | [中文](./docs/zh-CN/README.md)

<p align="center">
  <img src="./public/logo.png" width="100" height="100" style="border-radius: 20%;" alt="AgentSCAD Logo" />
</p>

<h1 align="center">AgentSCAD</h1>

<p align="center">
  <strong>An open-source CAD agent that designs, verifies, and iterates.</strong>
</p>

<p align="center">
  <a href="https://agentscad.vercel.app"><img src="https://img.shields.io/badge/Live_Demo-open-orange" alt="Live Demo" /></a>
  <a href="#cadgenbench--benchmarks"><img src="https://img.shields.io/badge/CADGenBench-0.7914_(81%2F81_valid)-2ea44f" alt="CADGenBench 0.7914" /></a>
  <img src="https://img.shields.io/badge/Assembly_Benchmark-13_families-2ea44f" alt="Assembly Benchmark" />
  <img src="https://img.shields.io/badge/OpenSCAD-Native_%7C_WASM-blue" alt="OpenSCAD" />
  <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" />
</p>

Describe a part or import a dimensioned engineering drawing locally to generate editable OpenSCAD, an STL/STEP solid and a PNG preview. Edit existing STEP solids in plain English offline. After every change, inspect independent geometric evidence — HLR drawing diffs, section-cut overlays, bidirectional Boolean proofs and assembly checks — before trusting the output.

[Live workspace](https://agentscad.vercel.app) · [CADGenBench](#cadgenbench--benchmarks) · [Quick start](#quick-start) · [Deployment](#deployment) · [Drawing & STEP](#import-a-drawing-or-edit-a-step-file) · [Coding agents](#use-agentscad-from-coding-agents) · [Docs](./docs/README.md)

![Light workspace with a guided slider-crank, editable dimensions, checks and the Composer](./docs/images/agentscad-workspace-light-en.png)

### What AgentSCAD does

- **Text & drawing to parametric CAD** — Generate editable OpenSCAD, STL meshes and STEP solids from natural language or dimensioned PNG/JPEG/WebP drawings.
- **Offline natural-language STEP editing** — Modify bores, hole spacing, hole removal and planar extensions on existing STEP solids locally, with bidirectional Boolean material proofs.
- **Independent geometric verification** — Validate outputs with orthographic and 3D section-cut HLR projection diffs (`drawing.diff`), mesh/wall checks and multi-part assembly checks.
- **Built for both humans and coding agents** — Use the browser workspace, CLI, MCP server (`modeling`, `verification`, `cad-import`) or TypeScript SDK.

## CADGenBench & benchmarks

### CADGenBench — 0.7914 overall · 81 / 81 valid STEP (100%)

[CADGenBench](https://huggingface.co/spaces/HuggingAI4Engineering/CADGenBench) evaluates CAD systems on two tracks: **Drawing → STEP** (49 dimensioned engineering drawings) and **Natural-language STEP editing** (32 solid edits).

On 23 December 2026, AgentSCAD 0.6.2.0 CLI ([commit `5453cc8`](https://github.com/Kevoyuan/AgentSCAD/commit/5453cc8)) achieved **0.7914 overall** (**+45.1%** vs Dec 22; **+83.5%** vs Dec 16) with **81/81 (100.0%) structurally valid STEP files** on CADGenBench v0.1.0 (revision `f76f96558581`).

| Track | Baseline (Dec 16) | Offline CLI (Dec 22) | Waves 1–3 + HLR (Dec 23) | ROI + unique match (Dec 23) | Valid STEP |
| --- | ---: | ---: | ---: | ---: | ---: |
| Drawing → STEP | 0.5472 | 0.7077 | 0.8206 | **0.8333** | **49 / 49 (100.0%)** |
| Natural-language STEP editing | 0.2538 | 0.2975 | 0.6970 | **0.7274** | **32 / 32 (100.0%)** |
| **Overall** | **0.4313** | **0.5456** | **0.7717** | **0.7914** | **81 / 81 (100.0%)** |

![CADGenBench score progression across five AgentSCAD submissions from 0.4313 (58/81 valid) to 0.7914 (81/81 valid), with WebMesh v4.3 validated reference line at 0.8756](./docs/images/cadgenbench-progression.svg)

- **Snapshot standing (2026-12-22):** Against 1,295 completed submissions on the same benchmark revision, **0.7914** ranks **129th (top 10.0%)** overall (124th among 1,275 unvalidated submissions). Top validated systems remain higher (WebMesh v4.3: **0.8756**).
- **Methodology & scope:** Automatic scoring is complete; manual validation is pending (`unvalidated`). The `5453cc8` run is an **incremental multi-commit run** informed by earlier evaluation reports rather than a blind holdout run, with zero hardcoded sample IDs across the audited runner/core modules. Structural validity does not establish dimensional fidelity or physical manufacturability.

[Leaderboard](https://huggingface.co/spaces/HuggingAI4Engineering/CADGenBench) · [Public score records](https://huggingface.co/datasets/HuggingAI4Engineering/cadgenbench-submissions) · [Full score history, assembly checks & STEP holdout](./docs/evaluations/cad-results.md)

### Functional assembly verification

The **AgentSCAD Functional Assembly Benchmark** covers **13 families and 126 cases** (27/27 researcher references pass; 82/93 adversarial submissions rejected, 11 explicitly unsupported; zero model calls). Run the offline verifier on the included two-part hinge without a model key:

```bash
bun run verify --spec examples/verify/two-part-hinge/verify.json --out report.json
```

The [verifier](./docs/VERIFY_CLI.md) reports `PASS`, `FAIL`, `SKIP`, `ERROR` or `NOT_RUN`. With STL alone, source motion stays `NOT_RUN`, and sampled poses never claim continuous collision-free motion or physical manufacturability.

## Quick start

| Goal | Start here | Requirements |
|---|---|---|
| Design & iterate in the UI *(recommended)* | [Browser workspace](#browser-workspace) | Node.js 22.22+, OpenSCAD and a model provider |
| Self-host with zero host OpenSCAD setup | [Docker Compose](#deployment) | Docker and a model provider |
| Automate rebuilds, jobs or coding agents | [Full CLI](#cli) | Python 3, uv, Bun and OpenSCAD |
| Import drawings or edit STEP solids | [Local drawing & STEP setup](#import-a-drawing-or-edit-a-step-file) | Local workspace or full CLI with Python tools |

### Browser workspace

Clone the repository and run the workspace from the repository root. Make sure `openscad` is on your PATH or set `OPENSCAD_BIN` in `.env`.

```bash
git clone https://github.com/Kevoyuan/AgentSCAD.git
cd AgentSCAD
npm install
cp .env.example .env
mkdir -p db && touch db/dev.db
npm run db:generate
npm run db:push
npm run dev
```

1. Open [localhost:3000](http://localhost:3000) → **Settings → Providers**. Choose a [provider](./src/lib/provider-catalog.ts), enter a key if required, test the connection and save.
2. Select a model in the Composer and try the [mounting plate example](#one-design-loop-in-the-composer). Expand the trace above the input to inspect tool calls and errors.

The local workspace uses SQLite and stores provider settings in `.agentscad/providers.json`. Including `no web` skips web research while still sending model requests to your selected provider. See [development setup](./docs/DEVELOPMENT.md) for Windows PowerShell and platform details.

### CLI

On macOS or Linux, put Python 3, [uv](https://docs.astral.sh/uv/), Bun and `openscad` on your PATH. From the repository root, install the CLI and rebuild the included hinge pin without a model key:

```bash
python3 scripts/package/install-cli.py
export PATH="$HOME/.local/bin:$PATH"
agentscad doctor
agentscad inspect examples/verify/two-part-hinge/pin.stl --json
agentscad rebuild examples/verify/two-part-hinge/pin.scad --set length_mm=16 --out pin-build
agentscad inspect pin-build/pin.stl --json
```

Compare `result.bounds.size` in the two JSON responses: it changes from `[8, 8, 12]` to `[8, 8, 16]` mm, with rebuilt source, mesh and preview in `pin-build/`. Choose a fresh directory to repeat. The [CLI installer](./docs/integrations/CLI.md#running-it) creates a snapshot with its own database and provider settings — rerun it after pulling updates.

<details>
<summary>Standalone offline CLI package (.tgz, Node.js only at runtime)</summary>

The standalone archive is unpublished. Build it from source with Bun via the [packaging guide](./docs/integrations/PACKAGING.md), copy the `.tgz` from `dist/` next to your `model.stl`, and run offline with Node.js 22.22+:

```bash
npx --offline --yes --package=./agentscad-0.6.2.0.tgz agentscad inspect model.stl --json
```

Inspection needs no model key or renderer; native rebuilds require [OpenSCAD](https://openscad.org/downloads.html). Database-backed jobs require the full CLI above.

</details>

## Deployment

| Target | Database & storage | OpenSCAD backend | Drawing & STEP import |
|---|---|---|---|
| **Local workspace** | SQLite (`db/dev.db`) + local disk | Native `openscad` (or WASM) | Supported (with local Python env) |
| **Docker Compose** | SQLite (`./db`) + `./public/artifacts` | WASM by default (`native` optional) | Optional (configure Python env) |
| **Vercel / Cloud** | PostgreSQL + Vercel Blob | WASM | Disabled on hosted demo |

### Docker Compose (self-hosted)

Prepare `.env` in the repository root (at least one provider key such as `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, or `MIMO_API_KEY`), then start the container on port `3000`:

```bash
cp .env.example .env
docker compose up --build
```

- Uses `AGENTSCAD_OPENSCAD_BACKEND=wasm` by default so no host OpenSCAD install is required (set `AGENTSCAD_OPENSCAD_BACKEND=native` and `OPENSCAD_BIN` to use native OpenSCAD).
- Persists SQLite data in `./db` and rendered STL/PNG artifacts in `./public/artifacts`.

### Vercel / Cloud

The repository includes [`vercel.json`](./vercel.json) (`node scripts/prepare-vercel-prisma.mjs && bun run build`). Production cloud deployments use PostgreSQL (`DATABASE_URL`), Vercel Blob for artifacts and the WASM OpenSCAD runtime. Note that `git.deploymentEnabled` is set to `false` by default so deployments only happen on explicit request.

## One design loop in the Composer

| Action | Try it in the bottom input |
| --- | --- |
| Create | Ask for an 80 × 40 × 5 mm mounting plate with two 4 mm through holes. Confirm the interpretation if prompted. |
| Edit | Select a part with editable thickness and enter `set thickness to 6 mm`. A matched parameter rebuilds without another model call. |
| Ask | Enter `/ask Which parameter controls the hole spacing?` to discuss the current design without changing it. |
| Check and repair | Use `check` to rerun checks or `view checks` to inspect existing results. Enter `repair` to request a fix. |
| Reuse | Open **Cases** to use an example or save a parameterized skill. Attach a suggested browser-local reference to include it in a new job. |

### Example · Six-part guided slider-crank

![Six-part guided slider-crank with an orange connecting rod](./docs/images/agentscad-slider-crank-detail.png)

*Illustrative render. Workspace colors distinguish disconnected mesh regions and carry no part identity or verification status.*

The screenshot shows the [benchmark reference source](./bench/slider/submissions/slider-crank-guided-8-28/reference.scad) rendered with an 8 mm crank radius and a 28 mm rod. Try `rod_length = 30` on this design, then rerun the checks for the new version. The [original task](./bench/slider/tasks/slider-crank-guided-8-28.json) tests whether the front guide blocks the eccentric key when removal is attempted out of order.

<details>
<summary>Original benchmark prompt</summary>

> Build a single-cylinder slider-crank with an 8 mm crank and a 28 mm rod, plus an eccentric retaining key and a front guide. A correct removal takes the guide before the key; the wrong order must be blocked by the guide. All six parts must export separately.

</details>

## Import a drawing or edit a STEP file

Use the local workspace at [localhost:3000](http://localhost:3000) (the hosted demo does not accept these imports). The CLI installer already sets up the shared Python environment.

<details>
<summary>Workspace only? Install the Python tools with uv</summary>

```bash
cad_env="$HOME/.local/share/agentscad/.agentscad/python"
test -x "$cad_env/bin/python" || uv venv --python 3.12 "$cad_env"
uv pip install --python "$cad_env/bin/python" 'build123d==0.10.0' 'cadquery-ocp<8' trimesh manifold3d scipy opencv-python-headless pyyaml
```

To use another interpreter, set `AGENTSCAD_CAD_PYTHON` to its absolute path before starting the workspace.

For a locally packed CLI/MCP distribution, the offline STEP workers are included. Install the native Python environment separately and set `AGENTSCAD_CAD_PYTHON` before running `agentscad step inspect part.step --json`. Drawing generation and provider-assisted selection still require the source installation.

</details>

Click the **paperclip** beside the Composer to select or drop a file up to 32 MB. Each successful import creates a job.

- **PNG, JPEG or WebP** — Choose a vision model, add a hint about units or views and select **Build from drawing**. AgentSCAD executes generated OpenSCAD locally, measures the mesh and compares projections (one repair attempt enabled by default). Review uncertain dimensions in **Measurements**.
- **STEP or STP** — For a single solid, try `Shrink the diameter of the largest bore by 5mm.` Supported English edits include selected bore and spacing changes, hole removal and planar extension. **For offline edits, turn off vision before submitting** so ambiguous matches do not send projected views to a model.

![A STEP edit in the Composer with a measured 7 mm bore](./docs/images/agentscad-step-import.png)

Use **STEP** and **Import report** to download the import snapshot. Work with trusted inputs and keep `.agentscad/import-cache` private.

### Geometry verification: HLR drawing diff & Boolean edit proof

AgentSCAD validates both drawing-to-STEP reconstructions and STEP edits against independent geometric evidence instead of trusting structural validity alone:

```mermaid
flowchart LR
  A["Drawing / STEP input"] --> B["Local CLI / MCP operator"]
  B --> C["Readback & bidirectional material proof"]
  B --> D["HLR projection & section diff (drawing.diff)"]
  C --> E["Verified STEP or clarification request"]
  D --> E
```

**Orthographic HLR diff (`drawing.diff`).** Compares the original dimensioned drawing (left), hidden-line projection from the reconstructed STEP (center), and aligned overlay (right). Green edges match, blue dashed lines mark hidden geometry, and orange highlights unmatched dark pixels — here, primarily dimension callouts (`250`, `165`, `Ø60 depth 8`, `21X Ø8.4`). Result: **IoU 0.929 · EdgeF1 0.962 · Chamfer 0.42% · MATCH**.

![Orthographic HLR drawing diff comparing a dimensioned bottom view against the reconstructed STEP projection](./docs/images/drawing-diff-ortho-example.png)

**Section-cut HLR diff (`SECTION B-B`).** Supports true 3D section planes to inspect internal walls, ribs, and slot arrays rather than relying on outer silhouettes alone. Magenta marks the cut plane. Result: **IoU 0.987 · EdgeF1 0.991 · Chamfer 0.27% · MATCH**.

![Section B-B HLR drawing diff showing magenta cut plane alignment against the engineering drawing](./docs/images/drawing-diff-section-example.png)

**Bidirectional Boolean proof for STEP edits.** Cross-sections (`XY` at `Z = 0` and `YZ` at `X = -25.790 mm`) of a horizontal bore shrink (`Ø25 mm → Ø10 mm`) intersecting a vertical `Ø46 mm` bore. The orange region is the exact `model − input` solid (one valid closed sleeve, `16,916.41 mm³` vs `16,916.50 mm³` analytic integral, 5 ppm); `input − model` is empty (`0.0 mm³`), confirming no unintended material removal or damage to neighboring features.

![Bidirectional Boolean cross-section proof showing an exact added annular sleeve and zero removed material](./docs/images/step-edit-section-proof.png)

## Use AgentSCAD from coding agents

| If you want to… | Start here |
|---|---|
| Give a coding agent reusable CAD instructions | In the project run `agentscad skills install codex` or `claude` in place of `codex`. [Skill and optional MCP setup](./docs/integrations/AGENT_SKILL.md#install). |
| Automate a terminal workflow | [Install the CLI](#cli), then use `--help` for examples and `--json` for scripts. |
| Let an MCP client call CAD tools | Configure a local [stdio server](./docs/integrations/MCP.md) and choose a profile below. |
| Embed the engine in TypeScript | Import `createAgentSCAD` from `src/sdk/index.ts`. See the [SDK examples](./docs/integrations/SDK.md). |

### Drawing and STEP commands

**If your coding agent can read the drawing, no second API key is needed.** Have it write `plate.scad`. AgentSCAD renders, measures and reads back the STEP locally. Supply [`--constraints`](./docs/integrations/CLI.md#host-supplied-inputs) to check dimensions from the drawing. Omitting `--source` uses a separately configured vision provider for generation.

```bash
agentscad drawing build plate.png --source plate.scad --out plate-build --json
```

STEP edits run offline by default (example requires a single solid with a bore larger than 2 mm):

```bash
agentscad step inspect part.step --json
agentscad step edit part.step "Shrink the diameter of the largest bore by 2mm." --no-vision --out modified
agentscad step inspect modified/model.step --json
```

Choose new output directories and check `reviewRequired` and measurements in `summary.json` before using the exported solid.

### Choose a CLI task

<!-- task-guide -->
| Task | Examples and usage |
|---|---|
| Check the installation | `agentscad doctor --help` |
| Compare drawing views with a STEP or STL model | `agentscad drawing diff --help` |
| Identify a drawing format offline | `agentscad drawing inspect --help` |
| Validate or generate drawing observations | `agentscad drawing interpret --help` |
| Build from a drawing and optional source | `agentscad drawing build --help` |
| Extrude a DXF or SVG outline | `agentscad drawing extrude --help` |
| Measure a STEP solid offline | `agentscad step inspect --help` |
| Edit a STEP solid in English | `agentscad step edit --help` |
| Change an OpenSCAD parameter | `agentscad edit --help` |
| Render OpenSCAD to STL and PNG | `agentscad render --help` |
| Check an STL against dimensions | `agentscad validate --help` |
| Check supplied assembly meshes | `agentscad verify --help` |
| Start a managed job from text | `agentscad create --help` |
<!-- /task-guide -->

### MCP profiles

Use `modeling` (default) for OpenSCAD, `verification` for assembly checks, `agent` for jobs and knowledge, or `core` for discovery. The `full` profile combines shared tools. Drawing interpretation, image-to-CAD, STEP inspection and editing require the separate [local `cad-import` profile](./docs/integrations/MCP.md#local-drawing-and-step-tools).

```bash
bun src/mcp/server.ts --profile cad-import --workspace "$PWD"
```

Pass `source` or `sourcePath` to `cad_drawing_build` for offline builds. Only enable `vision: true` on STEP edits to allow visual fallback. Remote MCP is disabled by default and excludes the four local import tools.

[Examples](./docs/integrations/EXAMPLES.md) · [Remote MCP](./docs/integrations/REMOTE_MCP.md) · [Packaging](./docs/integrations/PACKAGING.md) · [Security](./docs/integrations/SECURITY.md) · [Integration checks](./docs/AGENT_INTEGRATION.md)

## How the agent works

```mermaid
flowchart TD
  A[Composer] --> L[Import a drawing or STEP solid]
  L --> M[Build from an image or edit a solid]
  M --> N[Read back STEP and save the import snapshot]
  A --> B[Route intent]
  B --> C[Answer or view checks]
  B --> D[Rebuild parameters]
  B --> E[Create or repair]
  E --> F[Runtime and tool registry]
  F --> G[Clarify, plan and generate as needed]
  G --> H[Render with OpenSCAD]
  D --> H
  H --> I[Geometry checks]
  I -->|Failure within budget| J[Revise repair strategy]
  J --> F
  I -->|Pass or review| K[Artifacts and evidence]
```

Simple primitives can run locally. Dimensioned requests can combine interpretation and generation, while complex requests can use a separate intake step. Automatic repair defaults to one attempt. Explore the [architecture](./docs/ARCHITECTURE.md), [skills](./docs/SKILLS.md) and [design memory](./docs/MEMORY.md).

## Development and contributions

Built with Next.js, React, TypeScript and Three.js. Rendering uses native OpenSCAD or WASM.

[Contributing](./.github/CONTRIBUTING.md) · [Development setup](./docs/DEVELOPMENT.md) · [Troubleshooting](./docs/TROUBLESHOOTING.md) · [Changelog](./docs/CHANGELOG.md) · [MIT license](./LICENSE)

<!-- Maintainers: after editing CLI task descriptions in src/cli/guide.ts, run `bun scripts/sync-cli-guide.ts` to refresh both READMEs, CLI docs and the Agent Skill. -->
