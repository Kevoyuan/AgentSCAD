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

Describe a part and get editable OpenSCAD source, an STL mesh and a PNG preview. Change a dimension to rebuild the part, then inspect the measurements behind each assembly check.

[Try the workspace](https://agentscad.vercel.app) · [Run locally](#quick-start) · [Documentation](./docs/README.md)

![Light workspace with a guided slider-crank, editable dimensions, checks and the Composer](./docs/images/agentscad-workspace-light-en.png)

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

## Quick start

Install [Bun](https://bun.sh) and the [OpenSCAD CLI](https://openscad.org/downloads.html). Put `openscad` on your `PATH` or set `OPENSCAD_BIN` in `.env`.

```bash
git clone https://github.com/Kevoyuan/AgentSCAD.git
cd AgentSCAD
bun install --frozen-lockfile
cp .env.example .env
mkdir -p db && touch db/dev.db
bun run db:generate
bun run db:push
bun run dev
```

For Docker, prepare `.env` in the cloned repository and run `docker compose up --build`. See [development setup](./docs/DEVELOPMENT.md).

1. Open [localhost:3000](http://localhost:3000) and go to **Settings → Providers**. Choose a preset, enter a key if required, test and save.
2. Select a model in the Composer. [Presets](./src/lib/provider-catalog.ts) include OpenAI, Anthropic, Gemini, DeepSeek, OpenRouter and Ollama. The workspace fetches available models where supported and shows reasoning effort when it recognizes supported levels.
3. Send a request. Expand the trace above the Composer to inspect tool calls, timestamps and failures.

Local mode uses SQLite and local files. Keys stay in `.agentscad/providers.json`. Model requests go to your selected provider. Include `no web` to skip external research while still allowing model calls.

## Import a drawing or edit a STEP file

In the local Composer, click the **paperclip** and drop a file up to 32 MB. Each import creates a new job. Install the optional Python tools from the repository root with [uv](https://docs.astral.sh/uv/).

```bash
cad_env="$HOME/.local/share/agentscad/.agentscad/python"
test -x "$cad_env/bin/python" || uv venv --python 3.12 "$cad_env"
uv pip install --python "$cad_env/bin/python" 'build123d==0.10.0' 'cadquery-ocp<8' trimesh manifold3d scipy opencv-python-headless pyyaml
```

- **PNG, JPEG or WebP** — Choose a vision model, add an optional hint and select **Build from drawing**. AgentSCAD generates OpenSCAD, measures the mesh and compares projections with the drawing. You can enable one repair attempt. Review estimated dimensions and uncertain features in **Measurements**.
- **STEP or STP** — Enter an English instruction such as `Shrink the diameter of the largest bore by 5mm.` Local OpenCascade operations support selected bore, spacing, hole removal and planar extension edits on single solids. When matching fails, optional vision sends projected views and candidate dimensions to the model. Turn it off for offline STEP editing.

![A STEP edit in the Composer with a measured 7 mm bore](./docs/images/agentscad-step-import.png)

**STEP** and **Import report** download the original import snapshot. The local readback checks solid validity. See the [CADGenBench runner](./bench/cadgenbench/README.md) for batch evaluation and official validity checks. Use trusted files in a local environment. The workspace runs generated OpenSCAD and stores model responses in `.agentscad/import-cache`.

Install the [CLI](./docs/integrations/CLI.md#running-it) once from the repository root on macOS or Linux. It includes the same Python environment. With `~/.local/bin` on PATH, run the remaining commands from your design folder.

```bash
python3 scripts/package/install-cli.py
```

```bash
agentscad drawing build plate.png --out plate-build --json
agentscad step inspect plate-build/model.step --json
agentscad step edit plate-build/model.step "Shrink the diameter of the largest bore by 2mm." --no-vision --out smaller-bore
```

### Choose a CLI task

<!-- task-guide -->
| Task | Examples and usage |
|---|---|
| Check the installation | `agentscad doctor --help` |
| Identify a drawing format offline | `agentscad drawing inspect --help` |
| Read dimensions from an image with vision | `agentscad drawing interpret --help` |
| Build a model from a drawing with vision | `agentscad drawing build --help` |
| Extrude a DXF or SVG outline | `agentscad drawing extrude --help` |
| Measure a STEP solid offline | `agentscad step inspect --help` |
| Edit a STEP solid in English | `agentscad step edit --help` |
| Change an OpenSCAD parameter | `agentscad edit --help` |
| Render OpenSCAD to STL and PNG | `agentscad render --help` |
| Check an STL against dimensions | `agentscad validate --help` |
| Check supplied assembly meshes | `agentscad verify --help` |
| Start a managed job from text | `agentscad create --help` |
<!-- /task-guide -->

For MCP, choose the [local `cad-import` profile](./docs/integrations/MCP.md#local-drawing-and-step-tools) for drawing and STEP tools. Pass `vision: false` for offline STEP edits.

## How the agent works

```mermaid
flowchart TD
  A[Composer] --> B[Route intent]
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

Try the supplied two-part hinge to verify existing STL meshes without a model key.

```bash
bun run verify --spec examples/verify/two-part-hinge/verify.json --out report.json
```

The [verifier](./docs/VERIFY_CLI.md) checks meshes against a specification and reports `PASS`, `FAIL`, `SKIP`, `ERROR` or `NOT_RUN`. With STL alone, source motion stays `NOT_RUN`. Passing sampled poses cannot establish collision-free continuous motion or physical manufacturability.

**Public benchmark, 2026-12-05** · 13 families and 126 cases. All 27 researcher-authored references passed. Of 93 adversarial submissions, 82 were rejected and 11 explicitly unsupported. Six replays were unscored. This run made zero model calls. Autonomous generation baselines for L3–L5 remain `NOT_RUN`.

[Full report](./docs/BENCHMARK_REPORT.md) · [Reproduction steps](./bench/README.md) · [Evidence scope](./docs/EVIDENCE_MODEL.md) · [Failure atlas](./docs/FAILURE_ATLAS.md)

## Use AgentSCAD from coding agents

The same CAD engine also runs outside the workspace, from a checkout under [Bun](https://bun.sh):

- **CLI** — `bun run agentscad` runs `src/cli/agentscad.ts`.
- **MCP stdio server** — `bun run agentscad:mcp` runs `src/mcp/server.ts`.
- **TypeScript SDK** — `src/sdk/index.ts` exports `createAgentSCAD`.

```bash
bun run agentscad -- doctor --json
bun run agentscad -- render model.scad --out out --json
bun run agentscad -- verify --spec examples/verify/two-part-hinge/verify.json --out report.json
bun run agentscad -- cases search hinge --limit 5 --json
```

Every interface calls the same core operation and returns the same response envelope. Direct, assembly and knowledge operations need no database, network, model call or browser. The `agentscad` npm name is not published, so `npx agentscad` does not exist.

A local distributable is available: `bun scripts/package/build-distribution.ts` packs `dist/agentscad-<version>.tgz`, and `npm install ./dist/agentscad-<version>.tgz` installs the `agentscad` CLI, the `agentscad-mcp` server and the `agentscad/sdk` package outside the repository (Bun runtime, not published).

[CLI](./docs/integrations/CLI.md) · [SDK](./docs/integrations/SDK.md) · [MCP](./docs/integrations/MCP.md) · [Examples](./docs/integrations/EXAMPLES.md) · [Agent skill](./docs/integrations/AGENT_SKILL.md) · [Remote MCP](./docs/integrations/REMOTE_MCP.md) · [Packaging](./docs/integrations/PACKAGING.md) · [Security boundaries](./docs/integrations/SECURITY.md) · [Agent integration verification record](./docs/AGENT_INTEGRATION.md)

## Development and contributions

Built with Next.js, React, TypeScript and Three.js. Rendering uses native OpenSCAD or WASM. Hosted deployments use PostgreSQL and Vercel Blob.

[Contributing](./.github/CONTRIBUTING.md) · [Troubleshooting](./docs/TROUBLESHOOTING.md) · [Changelog](./docs/CHANGELOG.md) · [MIT license](./LICENSE)
