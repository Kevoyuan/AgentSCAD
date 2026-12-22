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
  <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" />
  <img src="https://img.shields.io/badge/OpenSCAD-Native_%7C_WASM-blue" alt="OpenSCAD" />
  <img src="https://img.shields.io/badge/Benchmark-13_families-2ea44f" alt="Benchmark" />
</p>

Describe a part or import a dimensioned drawing locally to generate editable OpenSCAD, an STL mesh and a PNG preview. You can also edit an existing STEP solid locally. After each change, inspect the rebuilt geometry and see which checks ran.

[Live workspace](https://agentscad.vercel.app) · [Quick start](#quick-start) · [Drawing and STEP](#import-a-drawing-or-edit-a-step-file) · [Coding agents](#use-agentscad-from-coding-agents) · [Benchmarks](#geometry-checks-and-benchmarks) · [Docs](./docs/README.md)

**External CADGenBench evaluation:** **0.5456 CAD Score**, 49/49 structurally valid drawing-to-STEP outputs and 61/81 valid outputs overall (2026-12-22, automatically scored; unvalidated). [Methodology and limitations](#cadgenbench).

![Light workspace with a guided slider-crank, editable dimensions, checks and the Composer](./docs/images/agentscad-workspace-light-en.png)

## Quick start

Install [Bun](https://bun.sh) and [OpenSCAD](https://openscad.org/downloads.html). Clone the repository once, then choose the workspace or CLI. You can use either independently.

```bash
git clone https://github.com/Kevoyuan/AgentSCAD.git
cd AgentSCAD
```

### Browser workspace

Make sure `openscad` is on your PATH or set `OPENSCAD_BIN` in `.env` before starting the server.

```bash
bun install --frozen-lockfile
cp .env.example .env
mkdir -p db && touch db/dev.db
bun run db:generate
bun run db:push
bun run dev
```

1. Open [localhost:3000](http://localhost:3000) → **Settings → Providers**. Choose a [provider](./src/lib/provider-catalog.ts), enter a key if required, test the connection and save.
2. Select a model in the Composer and try the [mounting plate example](#one-design-loop-in-the-composer). Expand the trace above the input to inspect tool calls and errors.

The local workspace uses SQLite and saves provider settings in `.agentscad/providers.json`. The phrase `no web` skips web research. Model requests still go to the selected provider. For platform-specific instructions, see [development setup](./docs/DEVELOPMENT.md).

To run the workspace in Docker, prepare `.env` in the repository root and run `docker compose up --build`.

### CLI

On macOS or Linux, put Python 3, [uv](https://docs.astral.sh/uv/), Bun and `openscad` on your PATH. From the repository root, install the CLI and try the included hinge pin without a model key.

```bash
python3 scripts/package/install-cli.py
export PATH="$HOME/.local/bin:$PATH"
agentscad doctor
agentscad inspect examples/verify/two-part-hinge/pin.stl --json
agentscad rebuild examples/verify/two-part-hinge/pin.scad --set length_mm=16 --out pin-build
agentscad inspect pin-build/pin.stl --json
```

Compare `result.bounds.size` in the two JSON responses. It should change from `[8, 8, 12]` to `[8, 8, 16]` mm. The rebuilt source, mesh and preview are in `pin-build/`. Choose a fresh directory to repeat the example.

The [CLI installer](./docs/integrations/CLI.md#running-it) creates a snapshot with its own database and provider settings. Rerun it after updating the checkout. Add `~/.local/bin` to your shell profile for future sessions.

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

The screenshot shows the [benchmark reference source](./bench/slider/submissions/slider-crank-guided-8-28/reference.scad) rendered with an 8 mm crank radius and a 28 mm rod. Try `rod_length = 30` on this design, then rerun the checks for the new version.

The [original task](./bench/slider/tasks/slider-crank-guided-8-28.json) asks whether the front guide blocks the eccentric key when removal is attempted out of order. The screenshot shows the geometry. The versioned measurement report records the removal checks.

<details>
<summary>Original benchmark prompt</summary>

> Build a single-cylinder slider-crank with an 8 mm crank and a 28 mm rod, plus an eccentric retaining key and a front guide. A correct removal takes the guide before the key; the wrong order must be blocked by the guide. All six parts must export separately.

</details>

## Import a drawing or edit a STEP file

Use the local workspace at [localhost:3000](http://localhost:3000). The hosted demo does not accept these imports. The CLI installer already sets up the shared Python environment.

<details>
<summary>Workspace only? Install the Python tools with uv</summary>

```bash
cad_env="$HOME/.local/share/agentscad/.agentscad/python"
test -x "$cad_env/bin/python" || uv venv --python 3.12 "$cad_env"
uv pip install --python "$cad_env/bin/python" 'build123d==0.10.0' 'cadquery-ocp<8' trimesh manifold3d scipy opencv-python-headless pyyaml
```

To use another interpreter, set `AGENTSCAD_CAD_PYTHON` to its absolute path before starting the workspace.

For a locally packed CLI/MCP distribution, the offline STEP workers are included. Install the native Python environment separately and set the same variable before running `agentscad step inspect part.step --json`. No benchmark checkout, corpus or model credentials are needed. Drawing generation and provider-assisted selection still require the source installation.

</details>

Click the **paperclip** beside the Composer to select or drop a file up to 32 MB. Each successful import creates a job.

- **PNG, JPEG or WebP** — Choose a vision model, add a hint about units or views and select **Build from drawing**. The model receives the image. AgentSCAD executes generated OpenSCAD locally, measures the mesh and compares projections. One repair attempt is enabled by default. Review uncertain dimensions in **Measurements**.
- **STEP or STP** — For a single solid, try `Shrink the diameter of the largest bore by 5mm.` Supported English edits include selected bore and spacing changes, hole removal and planar extension. **For offline edits, turn off vision before submitting.** Otherwise an ambiguous match can send projected views and dimensions to a model.

![A STEP edit in the Composer with a measured 7 mm bore](./docs/images/agentscad-step-import.png)

Use **STEP** and **Import report** to download the import snapshot. The local readback checks solid validity. Work with trusted inputs and keep the response cache in `.agentscad/import-cache` private.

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

STEP edits run offline by default. This example needs a single solid with a bore larger than 2 mm.

```bash
agentscad step inspect part.step --json
agentscad step edit part.step "Shrink the diameter of the largest bore by 2mm." --no-vision --out modified
agentscad step inspect modified/model.step --json
```

Choose new output directories. Check `reviewRequired` and the measurements in `summary.json` before using the exported solid.

### Choose a CLI task

<!-- task-guide -->
| Task | Examples and usage |
|---|---|
| Check the installation | `agentscad doctor --help` |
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

From the repository root, start the server with a workspace containing your files. Replace `"$PWD"` with the absolute design directory if it is elsewhere.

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

## Geometry checks and benchmarks

From the repository root after installing Bun dependencies, use the supplied two-part hinge to verify existing STL meshes without a model key.

```bash
bun run verify --spec examples/verify/two-part-hinge/verify.json --out report.json
```

The [verifier](./docs/VERIFY_CLI.md) checks meshes against a specification and reports `PASS`, `FAIL`, `SKIP`, `ERROR` or `NOT_RUN`. With STL alone, source motion stays `NOT_RUN`. Passing sampled poses cannot establish collision-free continuous motion or physical manufacturability.

**AgentSCAD Functional Assembly Benchmark, 2026-12-05** · 13 families and 126 cases. All 27 researcher-authored references passed. Of 93 adversarial submissions, 82 were rejected and 11 explicitly unsupported. Six replays were unscored. This run made zero model calls. Autonomous generation baselines for L3–L5 remain `NOT_RUN`.

[Full report](./docs/BENCHMARK_REPORT.md) · [Reproduction steps](./bench/README.md) · [Evidence scope](./docs/EVIDENCE_MODEL.md) · [Failure atlas](./docs/FAILURE_ATLAS.md)

### Recent STEP editing holdout

On five new ordinary mounting-part edits plus one ambiguous request, both GPT-6.2 Astra Ultra with general CAD tools and the same model with AgentSCAD achieved **5/5 exact geometry and 1/1 correct clarification**. AgentSCAD executed all five edits through native MCP, with zero two-way reference material difference. This pilot establishes a reusable checked execution path, not a score or speed advantage over the baseline. [Results and limitations](./docs/evaluations/step-holdout-20261219.md).

### CADGenBench

[Leaderboard](https://huggingface.co/spaces/HuggingAI4Engineering/CADGenBench) · [Public score records](https://huggingface.co/datasets/HuggingAI4Engineering/cadgenbench-submissions) · [Submitted commit](https://github.com/Kevoyuan/AgentSCAD/commit/cc8abd4f92745df713df5be9a51054c35b7e4e74) · [Runner and checker](./bench/cadgenbench/README.md)

**CAD Score: 0.5456 (+26.5% relative to the preceding submission).** AgentSCAD 0.6.2.0 CLI, commit `cc8abd4`, independently submitted on 2026-12-22. CADGenBench v0.1.0, data revision `f76f96558581`. The external evaluator has completed scoring; the submission is **unvalidated** (not manually reviewed).

| Track | Dec 16 score | Dec 22 score | Dec 22 valid STEP |
| --- | ---: | ---: | ---: |
| Drawing → STEP | 0.5472 | **0.7077** | **49/49 (100%)** |
| Natural-language STEP editing | 0.2538 | 0.2975 | 12/32 (37.5%) |
| Overall | 0.4313 | **0.5456** | **61/81 (75.3%)** |

**Where it stands (snapshot: 2026-12-22).** Ranked 256th of 1,295 completed submissions (top 19.8%) on the same benchmark version and data revision, counting submissions rather than distinct systems; 250th of 1,275 unvalidated submissions. Comparable aggregate scores include GPT-6.2 Sol Medium (0.5451, unvalidated) and GPT-5.6 Sol xhigh + build123d-mcp (0.5319, validated). Leading validated systems still score substantially higher (WebMesh v4.3: 0.8756).

**What the result demonstrates.** Drawing reconstruction is the strongest track. All 49 drawing outputs were structurally valid, but this is not 100% geometric accuracy. Editing remains the principal limitation: 20 editing tasks have no submitted candidate and count as zero. Supported edits use measurable source-bound operations; unsupported, ambiguous, or failed cases are not claimed as correct results.

**Evaluation scope.** The Dec 22 submission notes describe a fresh independent run using the CLI and the local official validity checker, without ground-truth access, history reuse or sample-ID hardcoding; these workflow claims have not been independently audited. Model details were not specified in the public submission. The Dec 16 run used a mixed workflow with Astra assistance and previously authored drawing plans, so the improvement is between submissions, not an isolated AgentSCAD or model ablation. Structural validity, geometric score and manufacturing readiness are different measures.

## Development and contributions

Built with Next.js, React, TypeScript and Three.js. Rendering uses native OpenSCAD or WASM. Hosted deployments use PostgreSQL and Vercel Blob.

[Contributing](./.github/CONTRIBUTING.md) · [Troubleshooting](./docs/TROUBLESHOOTING.md) · [Changelog](./docs/CHANGELOG.md) · [MIT license](./LICENSE)

After changing CLI task descriptions in `src/cli/guide.ts`, run `bun scripts/sync-cli-guide.ts` to refresh both READMEs, the CLI guide and the Agent Skill.
