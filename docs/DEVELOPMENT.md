# AgentSCAD Development

This document holds the longer setup, testing, and CI notes that would otherwise make the main README too heavy.

For setup failures and common runtime issues, see [Troubleshooting](./TROUBLESHOOTING.md).

For the normative workflow rules (merge gate, evidence semantics, branch cleanup, and planned agent runs), see [Development Rules](./DEVELOPMENT_RULES.md).

Reviewed third-party license obligations are tracked in [THIRD_PARTY_NOTICES.md](./legal/THIRD_PARTY_NOTICES.md). Run `bun run license:audit` before changing package dependencies or OpenSCAD library policy.

## Windows PowerShell Setup

```powershell
bun install --frozen-lockfile
if (!(Test-Path .env)) { Copy-Item .env.example .env }
New-Item -ItemType Directory -Force db
if (!(Test-Path db/dev.db)) { New-Item -ItemType File db/dev.db }
bun run db:push
bun run doctor
bun run dev
```

## Configuration

Model providers are optional for UI/deterministic-tool exploration and required for real LLM-assisted generation/repair quality. The primary product path is to start the app and configure your own key under **Settings → Providers → Test → Save**. Environment variables remain useful for unattended or shared deployments.

Local development saves custom Provider Settings to `.agentscad/providers.json`. In public production, set `PROVIDER_SETTINGS_SECRET` to enable per-browser Provider Save without writing credentials to the application filesystem or database. The server encrypts settings into an HttpOnly session cookie; visitors can remove it immediately with **Clear keys**. Closing a tab alone is not a guaranteed wipe because browsers control session restoration. When `API_SECRET` is unset, production ignores environment- and file-backed provider credentials. Shared environment providers are available only to private administrative deployments protected by `API_SECRET`.

| Variable | Required | Purpose |
|---|---:|---|
| `DATABASE_URL` | Yes | SQLite database path used by Prisma. Defaults to `file:../db/dev.db` in `.env.example`. |
| `OPENSCAD_BIN` | Optional | Path to the external OpenSCAD CLI. Defaults to `openscad`. When explicitly set, bypasses `.openscad-runtime/openscad-daemon`. |
| `AGENTSCAD_OPENSCAD_BACKEND` | Optional | Selects `native` or `wasm`. Vercel and AWS Lambda default to the verified WASM runtime. |
| `AGENTSCAD_OPENSCAD_DAEMON` | Optional | Enables (`1`, default locally when `.openscad-runtime/openscad-daemon` is executable and `OPENSCAD_BIN` is unset) or disables (`0`) the persistent headless native OpenSCAD daemon pool for STL validation and STL rendering. |
| `AGENTSCAD_OPENSCAD_DAEMON_BIN` | Optional | Overrides the path to the headless `openscad-daemon` executable (defaults to `.openscad-runtime/openscad-daemon`). |
| `AGENTSCAD_OPENSCAD_DAEMON_CONCURRENCY` | Optional | Warm daemon worker pool size (`1..16`, defaults to `min(8, max(2, availableParallelism))` locally or `AGENTSCAD_RENDER_CONCURRENCY`). |
| `AGENTSCAD_OPENSCAD_DAEMON_MAX_JOBS` | Optional | Jobs per daemon worker before recycling (`1..5000`, default `256`). |
| `AGENTSCAD_OPENSCAD_REF` | Optional | OpenSCAD Git ref used by `bun run runtime:openscad:daemon:build` (defaults to pinned `21780e0987e72f6ea9ceaa5a8e2d41f58fe66b96`). |
| `MIMO_API_KEY` | Optional | Enables MiMo generation fallback and MiMo-backed visual validation where supported. |
| `OPENROUTER_API_KEY` | Optional | Enables OpenRouter model routing. |
| `DEEPSEEK_API_KEY` | Optional | Enables DeepSeek model routing. |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `DASHSCOPE_API_KEY`, etc. | Optional | Enable additional configured providers and their recommended model lists. |
| `AGENTSCAD_OPENSCAD_LIBRARY_DIR` | Optional | Overrides the managed OpenSCAD library directory. |
| `OPENSCAD_LIBRARY_PATHS` | Optional | Adds extra local OpenSCAD library search paths. |
| `CRON_SECRET` | Conditional | Required when the production cron endpoint is enabled. |
| `API_SECRET` | Optional | Enables bearer-token administrative API access and permits environment-backed shared provider credentials. Without it, production uses same-origin browser requests, HttpOnly job-session scoping, and encrypted per-browser BYO provider keys only. This is not an account system. |
| `PROVIDER_SETTINGS_SECRET` | Vercel | Encrypts per-browser provider settings in an HttpOnly session cookie. Generate at least 32 random characters; rotating it invalidates saved sessions. |
| `PROVIDER_BASE_URL_ALLOWLIST` | Optional | Comma-separated exact HTTPS base URLs for trusted custom providers in production. |
| `AGENTSCAD_LLM_TIMEOUT_MS` | Optional | Application-level model timeout in milliseconds. Unset or `0` disables it; positive values are opt-in. Hosting platforms may still enforce their own function duration limit. |
| `AGENTSCAD_MAX_AUTO_REPAIRS` | Optional | Automatic repair budget. Defaults to 1, accepts 0 to disable, caps at 60. |
| `AGENTSCAD_AUTO_VISUAL_REPAIR` | Optional | Set to `1` for an advisory visual probe and up to one visual feedback turn within the repair budget. |
| `AGENTSCAD_TEMPLATE_FALLBACK` | Optional demo only | Set to `true` only for deterministic legacy-template diagnostics. Disabled by default and never required for arbitrary/freeform CAD. |

Built-in production presets are already trusted. To enable a custom OpenAI-compatible endpoint, add its exact base URL, without a trailing slash, for example:

```dotenv
PROVIDER_BASE_URL_ALLOWLIST="https://llm.example.com/v1"
```

HTTP URLs, URL credentials, query strings, fragments, redirects, and endpoints outside the preset list or this allowlist are rejected in production.

## Testing

Run core checks:

```bash
bun run lint
bun run typecheck
bun run test:unit
bun run test:wasm
bun run build
```

Run the official checksum-pinned OpenSCAD WASM integration checks:

```bash
bun run test:wasm
```

The first install/build downloads the reviewed upstream snapshot into the
ignored `.openscad-runtime` directory and verifies its archive, runtime, and
license checksums. Run native OpenSCAD integration checks locally with:

```bash
OPENSCAD_BIN=openscad bun run test:openscad
```

If OpenSCAD is not installed, install it first and make sure `openscad` is available in PATH.

### Local native gate

CI does not run native OpenSCAD. Before merging geometry work, run:

```bash
bun run native:gate
```

It maps changed paths since `origin/main` (plus staged, unstaged and untracked files) to the native test files that cover them, prints the mapping, and runs only those files. `--list` prints the mapping without rendering; `--full` runs the whole native suite. Docs, UI and other non-geometry changes exit without rendering. A change under `benchmarks/` runs the full native suite; a change under `bench/` is reported separately because the benchmark has its own self-check.

The gate is local only. It does not add a GitHub Actions job, so ordinary PRs stay at Core CI time.

On Linux:

```bash
sudo apt-get update
sudo apt-get install -y openscad
```

On macOS, install OpenSCAD from <https://openscad.org/downloads.html> and set `OPENSCAD_BIN` if the executable is not in PATH.

On Windows, install OpenSCAD and set `OPENSCAD_BIN` to the executable path if it is not in PATH.

Test categories:

- Unit tests: no OpenSCAD, no external model APIs, safe for every PR.
- OpenSCAD integration tests: require OpenSCAD and may render filesystem artifacts.
- Model/API tests: should be mocked by default and should not require paid provider keys in CI.

### Reading Evaluation Results Correctly

The offline evaluator exercises fixture loading, the shared request-intelligence analyzer, part-family detection, family schema loading, and local retrieval. Facts use `PASS|FAIL|SKIP|ERROR|NOT_RUN`; unexecuted LLM, compile, mesh, bbox, and visual facts remain `NOT_RUN`. Do not quote the offline suite as CAD generation quality. `bun run cad:eval` includes frozen regression requirements and exits nonzero whenever required evidence regresses; use `bun run cad:eval:fast` for the smallest harness smoke path. See [Benchmarking](./BENCHMARK.md).

For a CAD pipeline change today, pair unit tests with at least one real backend check:

```bash
bun run test:wasm
# or, for a local native installation
OPENSCAD_BIN=openscad bun run test:openscad
```

`bun run cad:eval:case planetary-engine-ambiguity` invokes the same deterministic analyzer as the product pipeline and verifies the frozen two-option clarification contract. It still reports SCAD/STL/views/validation/baseline data as `NOT_RUN`.

`bun run cad:eval:render` is the separate real-backend gate. It invokes the pinned OpenSCAD WASM runtime, parses the generated binary STL, measures the expected bounding box, verifies the PNG artifact, and writes ignored JSON evidence. It does not call a model and therefore leaves manifold and visual fidelity as `NOT_RUN`. Online model quality/cost evaluation remains a separate future mode.

## CI Strategy

AgentSCAD CI runs a single job, Core CI. Native OpenSCAD is not run in CI.

### Core CI

Core CI runs on pull requests and pushes to `main`, and can also be run manually. It checks the application without requiring system-level CAD tooling:

- dependency installation
- Prisma / SQLite setup
- linting
- type checking
- unit tests with mocked or deterministic dependencies
- Next.js build

This job is strict: failures fail the workflow.

### OpenSCAD Checks

CI installs the checksum-pinned official WASM runtime, audits its license and
integrity metadata, runs the WASM renderer suite, and verifies the traced
standalone runtime. Native OpenSCAD checks remain separate because the system
CLI and OpenGL behavior can vary across environments, and the full native
suite takes about ten minutes.

OpenSCAD integration checks cover:

- SCAD to STL rendering
- STL to PNG preview generation without OpenGL
- WASM child-process filesystem and secret isolation
- runtime checksum tamper detection and render capacity recovery
- mesh/manufacturing validation on rendered artifacts when Python mesh dependencies are available
- render pipeline smoke tests that require the OpenSCAD executable

The native suite runs only locally, with OpenSCAD installed:

```bash
OPENSCAD_BIN=openscad bun run test:openscad
```

There is no GitHub Actions job for it, so CI cannot fail on a native OpenSCAD regression. Run `bun run native:gate` for a changed-only pass, or `bun run native:gate --full` before a release, on changes that touch SCAD generation, parametric rebuild, STL, assembly, collision or export.


## Headless engine core (CLI, SDK, MCP)

`src/lib/core/` is the shared headless core: the operation registry, contract types,
response envelope, workspace path resolution and exit codes. Direct, assembly and
knowledge operations run with no database, no network, no model call and no browser.
This is a separate surface from the product verifier: `bun run verify` and
`bun run cad:assembly:verify` keep their own entry points and exit codes.

```bash
bun run agentscad -- doctor --json                          # src/cli/agentscad.ts
bun run agentscad -- tools list --implemented-only --json
bun run agentscad -- schema render --json                   # exact input schema
bun run agentscad:mcp -- --workspace . --profile modeling   # src/mcp/server.ts
```

The SDK is `src/sdk/index.ts` (`createAgentSCAD`). All three entry points call the same
operation through `runOperation` and return the same envelope, so an input-schema or
evidence change reaches every interface at once. Read the input schema with
`agentscad schema <operation>` instead of keeping a second copy.

`capabilities` reports `implemented` (a handler exists) and `available` (every declared
requirement is satisfied now) as separate fields with an actionable
`unavailableReason`; a missing runtime dependency makes an implemented operation
unavailable rather than removing it.

### Assembly group

`src/lib/core/assembly/` holds eight operations: `assembly.inspect`, `assembly.verify`,
`assembly.verifyBundle`, `assembly.collision`, `assembly.clearance`,
`assembly.motion`, `assembly.removal` and `assembly.toolAccess`. They read a
specification plus the STL meshes it names (`specPath`, optional `partsDir`, optional
`parts`) and render nothing. Part paths resolve from the operation's `parts` map, then
the bundle's `parts` map, then `partsDir/<partId>.stl`. The supplied fixture is
`examples/verify/two-part-hinge/`.

Evidence is five-state (`PASS`, `FAIL`, `SKIP`, `ERROR`, `NOT_RUN`) and `NOT_RUN` is
never promoted. A measured `FAIL` is a completed verification with a `FAIL` row, not an
error. The checkers are synchronous CPU work, so a timeout or cancellation takes effect
at the next stage boundary. Sampled poses and sampled stations are not continuous or
physical evidence. `assembly.verify` returns a summary unless `detail: "full"`;
`--strict` exits 6 when a `NOT_RUN` row exists. `assembly.verifyBundle` checks the
internal consistency of an archive (entries, digests, declarations) only: it does not
authenticate the producer and does not recompute geometry evidence.

### Knowledge group and the knowledge root

`src/lib/core/knowledge/` reads skills and design cases from the engine installation
root, never from the caller's workspace and never from the current working directory.
`AGENTSCAD_KNOWLEDGE_ROOT` relocates the corpus, and an operation's environment wins
over the process environment. Every knowledge result states
`knowledgeSource: "engine" | "env"` and paths relative to the knowledge root, and case
text is marked `untrusted: true`. A missing corpus is `CAPABILITY_UNAVAILABLE` (stage
`knowledge`, exit code 3) and appears as a `knowledge-corpus` check in `doctor`.

The external agent skill lives in `agent-skills/agentscad/`, not `skills/`: the internal
skill registry test requires every directory under `skills/` to be declared in
`skills/manifest.json`, and an external integration skill must stay distinct from the
internal prompt skills. The verification record for these interfaces is
[Agent integration](./AGENT_INTEGRATION.md).

## Assembly ZIP integrity verification

After downloading a generated assembly ZIP, run:

```bash
bun run cad:assembly:verify path/to/agentscad-assembly.zip
```

The offline verifier checks ZIP entry names and size limits, SHA-256 of the
archived `model.scad`, the canonical assembly specification and each generated
STL, valid binary STL triangle tables, declared part IDs and manufacturing
quantities, and exact manifest/specification instance transforms. Purchased
parts are intentionally listed without an STL. On success it prints JSON with
`status: "PASS"` and `sourceVerified: true` for schema v2;
on failure it prints a machine-readable error and returns a nonzero exit code.
No API key, model call, OpenSCAD executable, database or server is needed.

To recompute the saved external-gear or fixed-ring planetary measurements
from the retained pose STLs, use:

```bash
bun run cad:assembly:verify path/to/agentscad-assembly.zip --remeasure-gear
```

The verifier derives the gear binding from the archived declaration and reruns
the matching checker on the archived mesh bytes. `gearRemeasurement.status`
describes reproducibility. `gearRemeasurement.measurementStatus` is the replayed
sampled verdict, so a reproduced sampled FAIL can have a successful replay.
The flag exits 1 for an integrity or remeasurement mismatch and 3 if saved
gear evidence, retained pose bytes or support for the recorded checker version
is unavailable. Default integrity verification keeps its existing behavior.
Replay uses the same deterministic checker with independently read mesh bytes.
Source rerendering is a separate check. For a self-contained archived SCAD source,
use the bundled OpenSCAD WASM runtime to reproduce each selected pose:

```bash
bun run cad:assembly:verify path/to/agentscad-assembly.zip --rerender-gear
```

For a trusted local archive produced by native OpenSCAD, use the local native
renderer with `--rerender-gear-native`. Either source flag can be combined with
`--remeasure-gear`. Source replay compares both surfaces in the recorded
coordinate frame at 0.001 mm tolerance, including any local planetary ring
reference. The report records the archived and replay renderer backends and
the outcome for each input and selector. A witnessed difference exits 1.
Missing evidence, unresolved surface comparisons, unavailable render inputs or
the 180-second cumulative deadline exit 3 unless a difference was already
witnessed. For differently tessellated meshes, the gear verifier clips convex
fragments and subdivides the remaining fragments. It requires a guarded distance
bound for all fragments in both directions. Backend-dependent tessellation
that exceeds those coverage or execution limits remains unresolved. The bundled archive supplies the SCAD source,
so external libraries, files and fonts need separate reproduction. Between-sample
motion and physical function remain unverified.

**Evidence boundary:** this verifies internal consistency of a downloaded ZIP,
not its origin or whether the part is mechanically sound. The ZIP is not signed.
Schema v2 embeds the exact UTF-8 source and checks it against `sourceSha256`;
legacy schema v1 remains readable but reports `sourceVerified: false`.
README text, recorded validation verdicts, unobserved joint behavior and
physical function are not independently validated.
Do not interpret an integrity PASS as an assembly-function PASS.


## Offline assembly layout reconstruction (M2)

Create a separate, **unmerged** assembly-pose STL from the manufacturing parts
and instance transforms inside an already-verified ZIP:

```bash
bun run cad:assembly:reconstruct assembly.zip layout.stl
```

- Each declared generated instance is placed using its row-major local-to-world
  rigid transform. Identical designs used multiple times remain distinct
  instances in the output; this is not a Boolean union.
- Missing purchased-part geometry prevents full reconstruction by default.
  Use `--allow-partial` only for an explicitly incomplete layout.
- The command prints the source, archive, specification and reconstruction
  SHA-256 digests, per-instance part IDs and triangle counts, world-space bounds,
  purchased-instance gaps and reference-comparison status.
- For an independent **single-pose** geometry check, first produce an assembled
  STL from the original source separately (for example by OpenSCAD) and run:

```bash
bun run cad:assembly:reconstruct assembly.zip layout.stl --reference independent-pose.stl
```

  With a reference, the command exits successfully only if the reference
  matches the reconstructed triangulated surface within the checker tolerance.
  A clear bounds difference is FAIL. If surface correspondence is inconclusive,
  the offline command can report FAIL with a bounded point-to-surface witness,
  even when the bounds coincide. The witness records the point, distance,
  tolerance and distance tests. An unresolved comparison remains NOT_RUN.
  Invalid inputs are ERROR. The report retains the exact archive and reference
  hashes and carries through a verified tool-access evidence digest when present. If no reference is
  provided, the comparison remains NOT_RUN. Purchased geometry cannot be
  silently invented or counted as an independently reconstructed instance.

**Evidence boundary:** a successful reconstruction establishes only that a
rigid layout STL was deterministically produced from the archive. Even a
matching independently rendered STL checks a single tessellated pose, not
joint kinematics, interference, manufacturing fit, tools, strength or physical
function. The reference source and its origin must be independently trusted;
matching a reference derived from the ZIP itself is circular evidence.

## Functional assembly roadmap and measured evidence UI

The ordered, evidence-gated task breakdown is [`ASSEMBLY_EXECUTION_BACKLOG.md`](./ASSEMBLY_EXECUTION_BACKLOG.md) (A01–A14). The UI's **Run assembly geometry checks** button calls `GET /api/jobs/{id}/assembly/evidence?sourceSha256=<64hex>&specSha256=<64hex>` only on user demand. When the user explicitly selects **Require continuous translation certificate**, it adds `evidenceMode=continuous-translation`. The authenticated route takes the same execution lease as the ZIP export; it renders original generated parts, runs the selected disassembly mode, checks the job/source/spec and confirmed requirement contract again, and returns a bounded JSON report. No LLM call or background polling is involved.

The response carries source/spec/archive hashes, `evidence` statuses and reasons, contract confirmation, raw/gated disassembly results, sampled pose counts/steps, first blocking instance and optional fit measurements. **No result is persisted in A01**, and no `accepted`, `validated`, or `exported` outcome is recorded. On confirmation or source changes the user must run the check again; A02 explicitly covers durable snapshots and invalidation. A printed `PASS` only applies to its exact sampled method, artifact versions and requirements; a raw PASS under an unconfirmed contract is exposed but not promoted. No browser preview, simulation or physical test is silently inferred.

## A08.1 — explicit continuous-translation removal certificates

`checkRigidPosePath` accepts an opt-in `requireContinuousTranslation` mode for paths
made from explicit poses. Consecutive poses with unchanged orientation are evaluated as
translation intervals. The moving mesh's endpoint world AABBs define a swept AABB. A gap
greater than `1e-6 mm` from every stationary obstacle AABB certifies that interval without
sampling assumptions. An overlapping envelope is recursively subdivided under an explicit
depth, interval-count and wall-clock budget. Rotation, unresolved overlap and budget
exhaustion remain `NOT_RUN`; a witnessed sampled collision remains `FAIL`.

The same option is propagated through declared disassembly, reversed declared assembly and
`prepareAssembly`. The Assembly panel now has an explicit **Require continuous translation
certificate** mode. Both the one-shot evidence GET and the immutable snapshot POST accept
`evidenceMode=continuous-translation`; omission keeps the sampled-only behavior. Reports
record the selected mode on every operation with certified/tested interval counts, bounded
unresolved intervals and minimum certified clearance. Snapshot checker versions are
`assembly-evidence/v19-sampled` and `assembly-evidence/v19-continuous-translation`, so every
pre-v19 record remains inspectable but historical. v19 exists because the renderer can now
select a CSG backend (see the renderer section below); old snapshots were measured under the
previous implicit backend.

The reconstruction checker can match a placed mesh to the delivered mesh when
serialization moves vertices by at most 0.00001 mm. It requires a unique
one-to-one mapping for all vertices and identical oriented faces, including
multiplicity. Missing or ambiguous correspondence falls through to the
existing Boolean check. A matched result records the largest vertex error and
the tolerance. Boolean volume is unmeasured on this path.

Product preparation uses a single 15-second disassembly deadline when the declaration
includes a screw trajectory for removal. Other disassembly keeps the 5-second
default. The pose, candidate, triangle-pair and geometric tolerances are unchanged.
The evidence report records the applied disassembly deadline.


The duplicate legacy verification widget was removed. It posted to a route that no longer
existed and could show a second, nonfunctional **Check assembly** action. The existing
**Run assembly geometry checks** action is now the only product entry point. This is a
conservative broad-phase certificate for translation only. It does not resolve a through-hole
whose AABB crosses the obstacle envelope, and it proves nothing about force, friction,
deformation, tools, tolerances or physical function. Keep every unresolved status visible.

## CSG backend selection (v19 evidence)

OpenSCAD 2021.01 only has CGAL. Snapshots from 2024 onward and the pinned
2026.01.12 WASM runtime expose `--backend=CGAL|Manifold`; Manifold is
substantially faster but tessellates coplanar Booleans differently.
`AGENTSCAD_OPENSCAD_CSG_BACKEND` chooses the backend (default: `auto` when
unset):

| Value | Native | Pinned WASM |
|---|---|---|
| unset / `auto` | probe `--help` once; Manifold when supported, else historical CGAL | `--backend=Manifold` |
| `manifold` | `--backend=Manifold` | `--backend=Manifold` |
| `cgal` | `--backend=CGAL` | `--backend=CGAL` |

The validated-STL cache and the assembly render cache include the selected
backend in their keys, so an STL produced by one backend is never replayed for
another. Explicit `manifold` on a binary that does not support it fails the
render; it does not silently fall back.

Because Manifold changes the measured mesh (including Float32 seam-collapsed or
collinear boundary stitch triangles in Binary STL output), closed-shell topology
checks skip zero-length collapsed seam edges while preserving vertex/edge
incidence checks (`src/lib/geometry/closed-manifold-topology.ts`). Declared
pose disassembly enables per-triangle world AABB pruning
(`pruneTriangleBounds: true` in `src/lib/assembly/declared-pose-disassembly.ts`)
so denser Manifold meshes stay well within the unchanged 5,000 ms sequence budget.
Assembly evidence remains `assembly-evidence/v19-*`; v18 snapshots are historical.

When using pinned WASM locally, `src/lib/tools/openscad-wasm-runtime.ts`
maintains a warm sandboxed worker pool (`scripts/openscad-wasm-worker.cjs`) that
compiles the `WebAssembly.Module` and `vm.Script` once per worker while still
isolating each job in a fresh `vm.Context` + `WebAssembly.Instance` under the
`scripts/openscad-wasm-sandbox.cjs` preload:

- `AGENTSCAD_WASM_WORKER_POOL=0|1`: defaults to `1` locally and `0` on
  ephemeral serverless runtimes (`VERCEL` / `AWS_LAMBDA_FUNCTION_NAME`), which
  use one-shot execution and require `.next/standalone/scripts/` to carry both
  sandbox and worker scripts.
- `AGENTSCAD_WASM_CONCURRENCY=1..8`: worker pool / multi-pose concurrency cap
  (defaults to `min(4, max(1, floor(availableParallelism / 2)))` locally, and
  `1` on serverless or when the pool is disabled).
- `AGENTSCAD_WASM_MAX_JOBS_PER_WORKER=1..1000`: jobs before recycling a worker
  (default `64`, with parent-side filesystem reference counting so `out.stl` reads
  never race with worker retirement).
- Multi-part renders (`assembly-part-renderer.ts`), slider-crank pose sampling
  (`slider-crank-measurement.ts`), and source-pose observation
  (`source-pose-verification.ts`) run concurrent OpenSCAD renders up to the
  backend concurrency limit while preserving deterministic output ordering.

As verified on 2026-12-08:
- Under `AGENTSCAD_OPENSCAD_BACKEND=wasm` (default `auto` -> Manifold + warm worker pool + multi-pose concurrency), all 16 non-hardcoded-native `test:openscad` suites (81 pass, 1 pre-existing skip, 0 fail in `199.71 s`) and the `gear`, `slider`, and `v8` benchmark self-checks pass with zero verdict regressions.
- After replacing the host native binary with OpenSCAD `2026.10.11` (`auto` -> `--backend=Manifold`), full `bun run merge:check` (`typecheck`, `test:unit`, all 18 `test:openscad` suites: **84 pass, 1 pre-existing skip, 0 fail in `117.80 s`** vs `1265.85 s` on `2021.01` CGAL, and `next build`) passes green (`exit 0`). Backward-compatible CGAL fallback on `2021.01` was verified prior to the upgrade.

### Headless native OpenSCAD daemon (`--daemon`)

To eliminate macOS/Qt CLI process startup overhead (~68.6 ms/call) on native STL validation and STL rendering (`validateGeneratedScadSource`, `renderNativeStl`), you can build a local Qt-free, OpenGL-free (`-DNULLGL=ON`) native binary via:

```bash
bun run runtime:openscad:daemon:build
```

`scripts/build-openscad-daemon.sh` fetches pinned OpenSCAD commit `21780e0987e72f6ea9ceaa5a8e2d41f58fe66b96` (override via `AGENTSCAD_OPENSCAD_REF`), applies `scripts/openscad-daemon/patch-openscad.mjs` to add an NDJSON `--daemon` loop with persistent in-process `GeometryCache` (128 MiB cap, cleared only on `Manifold <-> CGAL` backend switches) and per-job `SourceFileCache` clearing, and installs the binary to `.openscad-runtime/openscad-daemon` (gitignored, 12 MB arm64 Mach-O with zero Qt/Cocoa-UI/OpenGL/QScintilla links).

When `.openscad-runtime/openscad-daemon` is executable on non-serverless hosts and neither `OPENSCAD_BIN` nor `AGENTSCAD_OPENSCAD_BACKEND=wasm` nor `AGENTSCAD_OPENSCAD_DAEMON=0` is set, `src/lib/tools/scad-renderer.ts` automatically routes STL validation and STL renders through the persistent daemon pool in `src/lib/tools/openscad-daemon-runtime.ts`, while PNG previews (`renderPng`) and missing-binary environments cleanly fall back to the configured `OPENSCAD_BIN` CLI or WASM runtime.

As verified on 2026-12-08 with pinned `openscad-daemon` (`git 21780e0`, `Qt disabled - Commandline Test Version`, `Manifold 3.5.3`, `Clipper2 2.0.1`, `CGAL 6.2.1`):
- Full `bun run merge:check` passed (`exit 0`): `typecheck` passed, `test:unit` passed (`1570 pass, 4 pre-existing skip, 0 fail` across 242 files in `54.69 s`), all 19 `test:openscad` suites passed (**87 pass, 1 pre-existing skip in `cad-manufacturing.openscad.test.ts`, 0 fail in `133.82 s`** under post-compile host loadavg `135.7 -> 16.8`), and `next build` succeeded (`real 229.10 s` total).


## A07.2 — full proposal replay and preserved failed outcomes

A07 repair events now store the exact candidate SCAD for every returned model proposal, including no-op, invariant-violating, unrenderable, still-failing and improved-but-unapproved source. Immutable event SHA binds candidate SCAD SHA, byte count, measured status and actual model usage; the parser refuses tampered candidate content. Accepted or rejected proposals are not user acceptance, and the original delivered Job is unchanged. The ceiling is 256 KiB of proposal source per attempt and 400 KiB per ledger event; larger source is refused, and its digest and byte count are retained without recording bytes. Failed/no-progress/abandoned statuses remain distinct, and history for a changed source/spec/requirement fingerprint redacts proposal text while retaining the SHA and reasoning. Real OpenSCAD repair regression plus standard build, unit, API/DB and native OpenSCAD CI are required for A07 sign-off. API requests still need explicit 1–2 potentially billed model calls and a confirmed current contract.

## A07 — measured-failure geometry repair and immutable attempts

A07 has a strict opt-in production execution path. Start with a DELIVERED source/spec whose exact assembly block is embedded in the source and whose user-frozen RequirementContract is currently confirmed. Explicitly allow 1 or 2 potentially billed model repair proposals in the Assembly details panel. The current geometry is independently rerendered and evaluated with the same frozen contract-derived fit band, one declared revolute joint, 12 disassembly and 24 motion samples. Quantified measured failures (part IDs, bore/shaft clearance, blocked angle/path) are fed into `runRepair`. The candidate's embedded declaration must match the original canonical assembly hash BEFORE any geometry render; changes to part count/selection, joint ranges, frames, orientations, motion or required clearance cannot buy a PASS. All accepted proposals are then rerendered and measured again. Unknown/unrun checks stay NOT_RUN.

Each run writes append-only SHA-bound STARTED / ATTEMPT / FINISHED, ERROR or ABORTED events to `JobVersion`, with original source/spec/confirmed contract/requirement fingerprints, candidate hash, measured evidence, part hashes and actual model usage if reported. The 240-second wall deadline and two-call cap are separate from OpenSCAD individual process limits. Failed/unrenderable/rejected attempts remain in history. A completed passing candidate is saved for manual review/copy only, not auto-applied or recorded as accepted/delivered; applying in the CAD editor is a separate explicit rebuild. An unbound source, unknown mechanism, missing frozen fit role, stale version, unauthorized session or previously changed contract must be refused. Real-world manufacture and feature identity remain NOT_RUN.

## A06 completion checkpoint — controlled source observations + analytic bounded rigid sweep

A user can request 3, 5, 7 or 9 source-controlled poses for a single grounded revolute joint, with the explicit parameter and symmetric angular limits, via the on-demand authenticated Job source-pose API. The canonical binding SHA includes the checker method version and native/WASM backend identity. A witnessed intermediate collision offers a separately triggered, STL SHA-checked A05 3D collision-pair replay; otherwise, the UI displays undecidable ranges and never invents a contact point. The server generates world transforms, renders actual independent full-assembly OpenSCAD STLs, and compares them to the separately rendered local part meshes. The source report displays per-pose PASS/FAIL/NOT_RUN, method, reference/part hash and numerical deviation, plus the largest source-sample step.

For the canonical four-instance slider-crank, the source-pose response also carries nine server-derived rigid transforms, one case per declared input angle. A completed report can open the current authenticated assembly bundle in the full-scene viewer and select those nine cases by angle. The browser validates the pose count, IDs, angle binding and every 4×4 rigid matrix before rendering. This is a discrete sample navigator, not interpolation, continuous motion, collision clearance or physical approval.

Previous/Next and Play/Pause advance only through those recorded pose cases. Playback stops at the final sample, and the scene keeps one Three.js geometry set, camera and canvas while replacing instance matrices. It does not build continuous animation frames from the CAD source.

An optional top-level `toolAccess` declaration now covers sampled cylindrical-tool reachability. `POST /api/jobs/[id]/assembly/tool-access` requires current source/spec hashes and explicit declaration confirmation, holds the assembly lease, renders unique generated part selectors, and tests every declared approach against every other complete instance. The checker shares its cylinder geometry and sampled collision logic with the product bench. A witnessed obstacle/target interference is `FAIL`; pair-budget, ambiguity, timeout or incomplete purchased geometry remains `NOT_RUN` or an explicit rejection. An explicit check appends a record with the measured STL digest for each placed part design. It retains the original measured meshes for export when they fit the 8 MiB total mesh budget. Larger checks still save their digests and verdict. An explicit assembly ZIP download can include the latest record in its manifest when the source, specification, requirement state, and measured meshes still match. The offline verifier checks the evidence digest and archived STL bindings, and reports the verified evidence digest. Assembly verification snapshots remain separate.

The extra analytic-rigid-sweep diagnostic constructs BVHs of each real generated STL. Every original reference angle is collision tested. Each angular interval is cleared **only** if a midpoint AABB expanded by `2 * maximumVertexAxisRadius * sin(intervalRadians/4)` is provably disjoint from all static obstacle AABBs. Otherwise the sampler recurses and collision tests newly chosen midpoints. A hit is FAIL at the observed angle; time/depth/triangle-pair exhaustion or inseparable envelopes are NOT_RUN with explicit unresolved intervals and maximum remaining angular gap. Intentional contacts have no automatic exception. An analytic PASS only establishes non-interference of *the declared rigid rotation*, never that the OpenSCAD source parameter actually generates that trajectory between independently rendered frames. Source parameter semantics, physical fit, forces, mechanisms needing more than a grounded single joint, continuous actual source behavior and manufacturing acceptance remain NOT_RUN.

Adversarial tests include hidden obstacles around 22.5° undetected by original −45°/0°/+45° reference frames, erroneous axes and stale source, bounded unknowns, complete separation, and true native OpenSCAD re-renders. No background render, accepted product-motion outcome, export event or Vercel deployment.

## A06.3.2 — cumulative production-source-pose execution budget

`POST /api/jobs/[id]/assembly/source-poses` now wraps **all three OpenSCAD reference poses and the final version recheck** in a 180s total wall deadline. The upstream lease signal and total deadline combine into one renderer signal; a source/spec/edit cancellation remains HTTP 409, while a deadline returns HTTP 503 with `Retry-After: 30` and no approval or persisted result. Both timers and event listeners are cleaned up. A monotonic elapsed-time recheck prevents a renderer that ignores abort or blocks the event loop from returning a false late PASS. Deterministic tests cover success, timeout, ignored abort, synchronous CPU block, invalid budgets and upstream abort priority.

## A06.3.1 — read-only source pose inspection for current Jobs

`POST /api/jobs/[id]/assembly/source-poses` is user-triggered. Hinge and slider-crank observations are read-only. Hinge mode receives the current `sourceSha256`, `specSha256`, grounded `connectionId`, `sourceParameter` and `rotationDeg`. A bounded schema refuses arbitrary matrices, selector paths or additional keys. Only a current, complete generated assembly (<=8 parts, 2–12 instances) with matching declared revolute frames and an applicable [-rotation, +rotation] degree range qualifies. The server computes the true world axis from the grounded part's row-major 4×4 transform and supports explicit 3/5/7/9 source-pose sampling. Slider-crank mode recognizes the canonical frame/crank/rod/slider core and derives nine server-owned poses. A declaration may explicitly bind up to four extra working-pose instances to core carriers with `sourceInput.workingPoseAttachments`. The checker derives their carrier-relative transforms from the declared zero pose and independently checks every posed selector and the full assembly at each input. Disassembly connections remain separate from the declared working-pose assumptions. Derived matrices are normalized to 12 decimal places for stable protocol hashes across Bun and Next contexts. Both modes independently re-render source selectors, compare actual STL surfaces, preserve surface/area budgets and keep product motion plus physical function `NOT_RUN`.

The same endpoint supports `kind: "external-gear-pair"` and `kind: "fixed-ring-planetary"` with the two version hashes and `confirmedBinding: true`. For the fixed-ring topology with one to three planets, the grounded ring has revolute connections to the sun input and the carrier. Each planet has its own revolute connection to the carrier and gear connections to the sun and ring. Planets may share one manufactured part design and have separate posed selectors and orbit centres. Declare +Z-parallel axes, distinct `sourceInput.poseSelectors` and two `sourceInput.planetaryMarkerBands` (`ring` and `carrier`, each with `minRadiusMm` and `maxRadiusMm`). Give the ring an asymmetric radial index in its marker band. The server places the local ring surface by its declared matrix and compares it to the independently rendered ring at each of five inputs. The measured carrier angle predicts each planet bore position. Marker slopes yield per-instance ratios in the assembly and carrier frames. The checker compares posed planet meshes in world coordinates. Matching or unresolved surfaces leave the affected instance measurements NOT_RUN, with their STL hashes and pair comparison retained. Tooth contact, backlash, continuous motion, loaded reversal and physical function remain unverified.

A completed gear check appends a digest-bound report and, within an 8 MiB limit, the exact independently rendered pose meshes. The planetary reference ring is retained separately from the five sampled poses. The gear panel reads paginated history through an authenticated GET on the same endpoint. Jobs with saved records keep a history entry point when the current assembly declaration is stale, absent, invalid or unsupported. Expand a record to see the saved ratios, input angles, checker version and source, specification, requirement and evidence digests. Source, specification, requirement fingerprint, delivered state and checker version determine current standing. An explicit assembly ZIP download includes the latest current report and any verified retained pose meshes under `gear-evidence/`. The offline verifier checks the report binding and every included STL byte digest and triangle count. The verifier checks archive consistency and does not rerun the sampled kinematics.


The `lockAssemblyExport` lease provides authentication, source/spec and requirement-version isolation, heartbeat, abort and post-render revalidation. There is no export/download flag, paid-model call, background execution or JobOutcome. UI requires an explicit check box; source parameter semantics are *user-declared, not independently authenticated*. The top-level response always returns `productMotionApproval: NOT_RUN` and `physicalFunctionApproval: NOT_RUN`. A sampled geometry PASS must not become acceptance of full rotation, fit, continuous motion or real-world assembly. Only the first constrained single-grounded-revolute flow is implemented; multi-joint, generic production binding and physical motion remain A06.3 follow-ups.

## A06.2 — triangulation-independent sampled surface comparison

Original native OpenSCAD source-pose comparisons reported hinge 0° PASS but −45°/+45° NOT_RUN, even when independent rendered surface **bounds** matched exactly. Because a correct CAD source may split a planar face into new triangles when evaluating a rotated Boolean assembly, A06.2 adds a bounded **bidirectional coplanar triangle-area coverage** method. Exact triangle-vertex matching remains a fast path. On correspondence failure it projects coplanar facet pairs to 2D, clips convex triangles, sums overlapping area for each source facet, and repeats in reverse. Plane distances, bounding boxes, per-facet numerical area budgets and a capped pair count prevent a triangle count or matching bounding-box false PASS.

Diagnostic fields (algorithm name, pair count, triangles checked, largest observed area mismatch and numerical budget) propagate into reference and source-pose reports. Negative cases include removed patches with unchanged outer bounds, duplicate surfaces, extra internal facets, bent/coplanar-projection impostors, degenerates and exhausted budgets. The result is **only** a measured tessellated-surface comparison at explicitly supplied source parameters—not continuous mechanism motion, volume identity, true closed manifold, physically calibrated error or manufacturing acceptance. An inconclusive patch is NOT_RUN, never promoted on insufficient evidence.

## A06.1 — source-driven native pose reference

The new `src/lib/assembly/source-pose-observer.ts` implements a bounded, explicitly invoked source-pose reference workflow. For each requested original OpenSCAD source parameter (for example hinge_angle at −45°, 0°, +45°), it independently renders the **whole source** using the declared selector while separately placing the previously rendered local-part STL meshes using supplied rigid 4×4 matrices. `reconstructAssemblyBundle` verifies part archive hashes and checks real triangles against the independently rendered reference. Reports retain source SHA, base and posed specification SHA, part meshes, reference STL SHA, reconstruction SHA, archive hash, comparison status and method per sampled pose.

Native OpenSCAD hinge observations currently give PASS at 0° (808 matched triangles), NOT_RUN at −45°/+45° (bbox errors 0 mm but triangulations cannot be bijectively matched), and FAIL for wrong-axis rotation (bbox error >16 mm). This is **not** three verified motion poses. An additional synthetic test confirms the generic orchestration genuinely returns PASS for two independently matching translated meshes and FAIL for an incorrectly bound source parameter. A modified source, altered expected specification, and invalid non-rigid matrices must be rejected **before rendering**. This is a focused original-fixture proof, not a product-wide runtime motion verifier or an independent user-intent calibration. No implied continuous motion, mechanism force, contact tolerance or physical manufacturing evidence is promoted; A06 remains partial.

## A05.3 — browser 3D replay of a hash-matched collision pair

On a current A01 report, each first actual FAIL/UNKNOWN collision now has an explicit "View collision pair in 3D" action. Clicking fetches the production version-guarded `assembly/bundle` endpoint **without** an export record and performs browser SHA-256 verification of actual returned ZIP bytes, canonical specification bytes and the two involved STL files against the A05.2 replay witness. The browser only inflates the metadata and the two needed STLs, within preflight ZIP budgets. It resolves moving and obstacle by **instance IDs**, not by part names or the first same-part instance. Repeated instances remain distinct through their own 4×4 world transforms. On a mismatch, no scene is rendered.

A separate Three.js/Z-up viewer places the two exact STL geometries with `THREE.Matrix4.set` using the recorded row-major matrix convention; the witness point is rendered only for `INTERSECT` and labelled a BVH triangle-centroid midpoint approximation. For `UNKNOWN`, no fake collision point is drawn. Orbit/zoom is inspection-only, and no motion is inferred. 3D replay is disabled for stale reports and missing purchased-part STL geometry. No extra paid-model calls or background rendering.

The Assembly panel now also has a separate explicit full-scene action for complete generated-part assemblies. It fetches the current authenticated bundle without a download flag, verifies the bundle header, specification bytes, every declared root STL hash and triangle count, then places every instance with its declared rigid matrix. Repeated instances share part geometry, and archive, entry, per-part triangle and total placed-triangle budgets are bounded. Purchased or missing instance geometry prevents a full-scene claim. Declared `allowedContact` entries are shown as declaration text only. Panel load performs no request and creates no WebGL context.

## A05.2 — collision reproduction with exact witness poses

For each first sampled collision or undecidable BVH query, `rigid-pose-path` now captures the exact validated 4×4 row-major transforms of the **moving** and **obstacle** meshes used in that query, along with their actual rendered STL SHA-256 hashes. These values travel through the bounded A01 inspection and append-only A02 snapshots in `blockedAt.replayFrame` / `undecidedAt.replayFrame`. The UI provides expandable, selectable matrices. Regression tests re-run the independent triangle collision checker from the recorded matrices, including translated obstacles and an UNKNOWN mesh. Exact matrix output is evidence for a *single sampled pose*, not an exact contact point or sweep.

**Viewport boundary:** `ThreeDViewer` still visualizes the single job STL. A05.4 adds a separate on-demand full generated-part scene with verified ZIP parts and instance placements. A saved blocked pose can load its retained archive, verify both selected mesh hashes, overlay those two measured transforms and highlight both instances across the complete scene. The scene remains sampled evidence and does not imply continuous clearance, allowed-contact semantics, motion or physical fit. A production standalone build was verified in headless Chromium with SwiftShader WebGL, an orbit drag that changed the canvas pixels, responsive reflow, a 390×844 purchased-instance rejection state, no page errors, no failed assets and no outcome/model ledger writes. Motion playback, contact-depth measurement and broader device/browser coverage remain pending. Existing readout is intentionally read-only. The mode-specific v15 evidence versions make earlier snapshot reports historical.

## A05.1 — collision pair evidence and undecided positions

The deterministic `checkRigidPosePath` returns the first blocking (FAIL) sample as `blockedAt`, including `poseIndex`, `obstacleId`, collision status, the actual number of triangle-pair tests in that comparison, and `collisionReason`. If the BVH finds an intersecting pair, it also returns the indices of those two triangles and `witnessCentroidPointMm` (centroid midpoint as computed by the collision backend, **not** a precise intersection/contact coordinate). Containment may report no triangle witness; the UI must not fabricate one.

For `UNKNOWN`, the same checker returns a bounded `undecidedAt` with the specific zero-based pose, obstacle instance, reason, tested pairs, and whether the triangle-pair budget was exhausted. It records `testedTrianglePairs` across the evaluated sequence, plus the original sampling bounds. The A01/A02 evidence report and UI display these details; status remains NOT_RUN for undecided and FAIL for actual blocking observations. Checks are still only at discrete declared poses; no swept volume, minimum clearance, contact depth, tools, loading or physical assembly is established. Evidence checker v3 marks pre-v3 saved reports historical.


## A04.4 — explicit local circular-void identity binding

A connection can declare `boreIdentityToleranceMm` together with its existing
`boreInstanceId`. The value must be greater than zero and no more than 5 mm. At each
selected `frameA` station, the verifier extracts closed circular contours independently
of the declared centre, classifies each candidate centre as solid or void, clusters
concentric contours within `1e-3 mm`, and counts distinct void centres within the explicit
target tolerance. Every station must have exactly one candidate for `BOUND`. A second
near-target circular void produces `AMBIGUOUS`; no candidate, no declared tolerance,
unsupported topology or unavailable section scan remains `NOT_RUN`.

The fit report includes candidate counts, bounded candidate offsets, omitted candidate
counts and the maximum bound-centre offset. Numeric fit remains separate: its raw
`measuredStatus` may pass, while assembly evidence cannot pass without `BOUND` identity.
`manifest.fitBinding.featureIdentityStatus` aggregates the result. This establishes
identity relative to the declared local axis and tolerance only. It is not calibrated
metrology, whole-bearing coverage, physical fit or user-intent inference. The
mode-specific evidence versions advance to v8 because assembly identity and
axial-continuity sampling semantics changed.

## A04.5 — bounded bore-axis continuity sampling

A connection can declare `boreContinuityMaxGapMm` together with `boreInstanceId`. The value
must be greater than zero and no more than 5 mm. Between every adjacent pair of measured
stations, the verifier divides the interval into bounded subintervals and classifies each
midpoint against the actual closed solid. An outside-material classification contributes
to sampled `PASS`. An inside-material observation returns `FAIL` with the interrupting
coordinate. An ambiguous surface, invalid topology, missing gap or more than 4096 planned
probes remains `NOT_RUN`.

The report records probe count, declared and actual maximum spacing, interruption
coordinate and explicit coverage. This covers only bounded axial centre-line samples. It
does not establish full-diameter clearance throughout each interval, continuous volume
separation, thread engagement, roundness, physical fit or user acceptance. A witnessed
bridge is included in assembly evidence and prevents an overall PASS.

## A04.6 — bounded radial bore-continuity probes

`boreContinuityRadialSamples` is an optional integer from 0 through 64. It requires both
`boreInstanceId` and `boreContinuityMaxGapMm`; zero preserves centre-line sampling. A
positive value checks deterministic angular probes on two rings at 50% and 90% of the
measured inscribed bore radius at every axial subinterval midpoint. Centre and ring probes
share the cumulative 4096-point budget.

The report records angular count, sampled radii, maximum sampled radius, probe count and
the ring radius of any interruption. An off-centre solid bridge therefore fails even when
the exact axis remains open. The outer numerical annulus, directions between angular
samples and axial volume between stations remain unsampled. This is discrete polar
sampling, not continuous full-diameter clearance, calibrated metrology, roundness,
physical fit or user acceptance.

## A04.7 — continuous cylindrical inner-channel certificate

`boreContinuousClearanceRadiusFactor` accepts a value from 0.1 through 0.98 and requires
`boreInstanceId`. For each adjacent measured station interval, every actual STL triangle
whose axial extent overlaps the interval is transformed into axis/tangent coordinates,
clipped by the two station planes, projected to 2D and tested against the guarded circular
disk. Any intersection fails with a triangle index and interval. Every interval midpoint
must classify as void. A final `PASS` also requires exact edge-connectivity as one closed
surface. The cumulative triangle-slice budget is 2,000,000.

The guarded radius is the measured inscribed radius times the requested factor minus
`max(1e-5 mm, factorRadius * 1e-4)`. This proves a continuous inner cylindrical channel for
that guarded radius and finite station span in the stored triangulation. The numerical
annulus outside the factor, axial regions outside the first/last station, self-intersections
elsewhere, source semantics, roundness, calibrated tolerance, manufacture, physical fit and
user acceptance remain outside scope.

## A04.8 — near-boundary identity classification guard

Bore identity applies a classification guard of `max(1e-6 mm, declaredTolerance * 1e-4)`.
When exactly one centre lies inside the declared tolerance and a second lies within the
guard outside that boundary, the result is `AMBIGUOUS`. Reports retain the nearest outside
candidate, minimum outside margin and guard value.

This keeps float32 and geometric-centre arithmetic from turning a near-boundary decoy into
a unique identity. It is a classification guard, not calibrated uncertainty. The declared
tolerance and guard still require independent comparison with manufactured geometry.

## A04.3 — sampled radial enclosure guard against false nominal clearance PASS

A nominal diametral interval may match the frozen requirement even if the shaft is too far off-axis to fit the bore. The deterministic `fit-measurement` module now transforms **measured** local section centres on both generated meshes into assembly coordinates. For each matching sampled axial station it measures their lateral offset and computes a conservative local radial margin: bore inscribed radius − shaft circumscribed radius − lateral offset. The report includes `radialEnclosure.stations[]` with station position, offset, and margin, plus the worst observed margin and a 0.001 mm *numerical safety reserve*. This reserve is a software guard, **not** a calibrated error bar or a claim about print shrinkage or physical tolerances.

If the worst observed margin cannot exceed the reserve, `assessFit` returns NOT_RUN, not PASS. An off-axis condition is not itself an observed triangle collision, so FAIL is not invented. Independently asserted offset/angle limits and out-of-band diameter requirements continue to yield FAIL. With fewer than two stations, the radial enclosure is NOT_RUN. This A04-era change introduced checker v4; current snapshots use the mode-specific v15 versions. This work reduces false positives but does not establish intended bore/shaft identity, independent centre uncertainty, continuous clearance, or an all-geometry contact guarantee; parent A04 is still open.

## A04.2 — observed section topology of actual candidate features

The deterministic `observeSectionFeatureRole` tool observes the STL at 2–16 specified axial stations. It requires cut contours made of closed degree-two edge loops and samples 29 non-tangent rays from the candidate centre per station. Odd nonzero ray crossing parity suggests local solid, even nonzero parity suggests local void. A real hinge's outer arm can add pairs of crossings along some rays without changing void classification. A solid insert inside a tube changes the centre to solid. Open cuts, vertex/grazing rays, offset seeds and inconsistent parity/stations return `NOT_RUN`. The result appears on each fit as `boreRoleCheck` and `shaftRoleCheck` in the manifest and bounded A01/A02 evidence report, with a warning in the UI if the declared bore/shaft label contradicts the geometry.

The check alone cannot establish that the local void is the user's *intended* bore, that a hole is free of material between sparse sampling planes or that the full mesh is watertight/manifold. A04.5/A04.6 add bounded axial and polar sampling, and A04.7 adds a triangle-vs-cylinder inner-channel certificate. The role check does not calibrate feature-centre or ray-sampling uncertainty. No automatic fit is promoted to PASS; even explicitly supplied fit checks cannot return PASS if observed topology contradicts the role or is undecidable, although the raw candidate diameter comparison remains inspectable. This A04-era change introduced checker v2; current snapshots use the mode-specific v15 versions. The A04 parent task still requires calibration and broader hidden/decoy validation.

## A04.1 — candidate bore/shaft fit from the frozen requirement contract

`prepareAssembly` now connects a **required, applicable, explicitly stated** diameter-clearance range (mm) in the supplied requirement contract to the existing `measureRevoluteFit` tool when a single revolute connection names its bore instance. No client-side manual `fitRequirements` JSON is needed. The renderer supplies the real generated STL bytes, and the manifest/report retains candidate measured diametral clearance, axis offset, raw assessment and original contract bounds.

**Evidence safety:** the role `boreInstanceId` comes from the *assembly declaration*. A declared or well-fitted cylindrical surface is not proof that the measured feature is the user's intended bore/shaft. Consequently, automatic binding remains **NOT_RUN for final assembly fit**, even if the candidate assessment is PASS or FAIL; the raw candidate result remains inspectable. Ambiguous multiple revolute connections, missing bore identity, waived/missing requirements, unsupported units or corrupt spec are not guessed or promoted to PASS. Independently calibrated feature identity and measurement uncertainty remain under parent task A04 (#26). Existing explicitly supplied test fit requirements preserve their old semantics.

## A02 — retained assembly evidence snapshots

An explicit **Save new evidence snapshot** action performs a fresh authenticated, current-source/spec-guarded server render and deterministic measurement (not a client upload). It saves an immutable `JobVersion` row (`field = __assembly_evidence_snapshot`); the row includes the full bounded A01 summary, the archive SHA-256, source/specification hashes, the exact requirement confirmation fingerprint, a mode-specific checker version, a check timestamp and a canonical JSON digest. The snapshot POST receives the same optional continuous-translation mode as the one-shot check. There is no schema migration, no job acceptance event and no automatic model call.

`GET /api/jobs/{id}/assembly/evidence/snapshots` reads the latest ten records, optionally with `limit` (max 20) and `cursor` for older records, and returns `{ snapshots, nextCursor }`. Session authorization is mandatory. Every read recomputes the current source/spec/requirements/DELIVERED binding and accepts both current mode-specific checker versions. A sampled and a continuous-translation snapshot may both be current for the same artifact because each labels its own method. Historic reports remain accessible but return `bindingCurrent: false` with reasons; malformed or modified rows return `integrity: ERROR` and `snapshot: null`. UI offers history inspection and JSON export; unapproved raw measurements are not elevated to PASS.

**Limits:** the SHA-256 record digest detects accidental mutation, not malicious substitution by someone with DB write access. Stored results attest only the measured artifacts and method at the capture instant, not future source revisions, hidden geometric contacts, continuous clearance or physical function. No source ZIP is re-rendered on history GET; always re-measure to get a new current observation. Each record is size-bounded (512 kB), history pages are size-bounded (20 records); records remain append-only and available by pagination. Production backup and external attestation still belong to future tasks.

## Assembly layout export in the UI (M2)

The Assembly panel now offers **Download assembly layout (STL)** alongside
**Download all parts (ZIP)** for delivered jobs with a current source and
assembly specification. The endpoint is `GET /api/jobs/{id}/assembly/layout`;
it accepts the same `sourceSha256`, `specSha256` and optional `download=1`
query arguments as the ZIP route. It reuses `lockAssemblyExport`, a bounded
part renderer, the hash-verified archive reconstruction and a final
`verifyUnchanged()` check before responding. A download logs `exported`
with artifact `assembly_layout`, instance count, source/spec/bundle/layout
hashes and a `referenceStatus: NOT_RUN`; download does not imply acceptance.

Layouts are deliberately only offered when **all instances have generated
geometry**. If any instance is purchased and no geometry was exported, the
endpoint returns HTTP 422 and the UI explains the missing geometry. The ZIP
remains available as the manufacturing inventory. This prevents an incomplete
render from masquerading as the whole assembly.

The returned STL is a transformed triangle collection, not a Boolean union
and not a validated, directly printable assembly. Header
`X-AgentSCAD-Layout-Status: COMPLETE` describes reconstruction completeness,
while `X-AgentSCAD-Reference-Status: NOT_RUN` correctly records that no
independently rendered pose was checked by this request. Collision, fit,
motion, tool access and physical function have not been established.
