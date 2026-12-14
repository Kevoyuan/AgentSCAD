# AgentSCAD headless engine and agent integration

Status: local integration verified on 2026-12-13. CLI, SDK, stdio MCP and the
browser watch subscriber were exercised locally. The package requires Bun.
Managed jobs require a source installation with Prisma and a database.
Remote MCP is disabled by default and uses scoped bearer tokens. OAuth remains open.
Drawing interpretation has a local provider fixture. Live vision quality remains unverified.

## Latest independent checks

- The unit suite passed 1,909 tests with 4 skipped, including a separate
  process for database-backed job tests. Native OpenSCAD passed 128 with 4
  skipped. TypeScript, ESLint and the production build passed.
- A clean install outside the repository supported CLI rendering, SDK import,
  MCP initialization, listing 14 default tools and calling the doctor tool.
- Chrome loaded updated geometry and the width changed from 12 to 22 after
  a source edit. A clean browser exported and reimported empty design memory.
- A deterministic source fixture replaced model generation for a managed cube
  job. Native rendering and mesh checks ran. Live model generation and repair,
  physical performance and full benchmarks were not evaluated.
- Older session notes below record what was tested at each stage.

Last updated: 2026-12-13 (ninth session)
AgentSCAD exposes its CAD engine to external coding agents through a CLI,
a TypeScript SDK, an MCP server and HTTP routes. Update the capability matrix
alongside any change to a supported operation.

## 1. What an external agent can do today

Without a browser, a database, a model provider or a network connection:

1. Discover what is installed and available (`capabilities`, `doctor`, `tools.list`).
2. Read the JSON Schema of any operation (`tools.schema`).
3. Compile, render (STL + PNG), inspect, validate and preview its own OpenSCAD source.
4. Extract and edit parameters, rebuild, and measure that the geometry changed.
5. Export STL, STEP, PNG, OFF, 3MF and WRL, with a structural read-back check on STEP.
6. Turn a DXF or SVG drawing into a solid (`drawing.inspect`, `drawing.extrude`).
7. Verify supplied STL meshes against an assembly specification, and run the individual
   assembly checks (`assembly.inspect`, `assembly.verify`, `assembly.verifyBundle`,
   `assembly.collision`, `assembly.clearance`, `assembly.motion`, `assembly.removal`,
   `assembly.toolAccess`).
8. Read the engine's own prompt skills and design cases (`skill.list`, `skill.get`,
   `case.search`, `case.get`).

Through the SDK (`src/sdk`), the CLI (`bun run agentscad`) and the MCP stdio server
(`bun run agentscad:mcp`). Every interface calls the same core operation and returns the
same envelope.

Skills and cases are engine assets: they are read from the installation root, never from
the caller's workspace. `AGENTSCAD_KNOWLEDGE_ROOT` relocates the corpus.

## 2. Audit summary

The repository already owned most of the deterministic CAD capability. The work was
extraction, contracts and interfaces, not new CAD algorithms.

### Reusable, already headless-safe

| Area | Entry points | Notes |
|---|---|---|
| Compile / render | `src/lib/tools/scad-renderer.ts` (`validateGeneratedScadSource`, `renderStl`, `renderNativeStl`, `renderPng`, `renderStlPreview`, `countStlTriangles`, `collectOpenScadWarnings`) | Native OpenSCAD through `OPENSCAD_BIN` or `openscad`; WASM and daemon variants exist. Binary STL is requested explicitly. |
| Preview | `src/lib/tools/stl-preview.ts` (`renderBinaryStlPreview`, `renderStlFilePreview`, `inspectBinaryStl`) | sharp + SVG projection, 800x600 by default, binary STL, 100k triangle budget. Width and height are now optional inputs. |
| Parameters | `src/lib/tools/scad-parameter-extractor.ts`, `src/lib/tools/scad-parameter-writer.ts`, `src/lib/tools/scad-definitions.ts` | Pure string transforms. |
| Mesh geometry | `src/lib/geometry/stl-mesh.ts`, `closed-manifold-topology.ts`, `mesh-collision.ts` | Pure, deterministic. |
| Assembly verification | `src/lib/verify/verify-assembly.ts`, `src/lib/assembly/prepare-assembly.ts`, `src/lib/assembly/verify-assembly-bundle.ts` | Pure: spec + STL bytes in, report out. Exposed through `src/lib/core/assembly`, which only loads and bounds the inputs. |
| Deterministic validation | `src/lib/validation/*` | Consumed by the `validate` operation. |
| Retrieval | `src/lib/retrieval/*`, `cad_knowledge/` | Static local index. Exposed read-only through `src/lib/core/knowledge`; search reuses `rankIndexEntries`, so the knowledge operations and the generation prompt rank the corpus the same way. |
| Internal prompt skills | `src/lib/skill-resolver.ts`, `skills/manifest.json` | Pure string transforms over the manifest. Exposed read-only through `src/lib/core/knowledge`. |

### Coupling that was removed or is still open

| Area | Coupling | State |
|---|---|---|
| `src/lib/tools/scad-renderer.ts` | Top-level `import { db }` | Fixed: Prisma is loaded with `await import` inside the two ephemeral-runtime branches of `renderScadArtifacts`. A test asserts that importing the direct layer adds no Prisma module. |
| `src/lib/db.ts` | `new PrismaClient()` at module load | Unchanged. Only operations that declare `requiresDatabase` may load it. |
| `src/lib/pipeline/*`, `version-tracker.ts`, `outcome/*` | Direct Prisma use | Managed operations reuse the existing services. |
| `src/lib/auth.ts`, `job-session.ts` | `NextRequest`, cookies, `API_SECRET` bearer | HTTP layer only. `API_SECRET` is an administrator path and must not be handed to external agents. |
| `src/lib/provider-settings.ts` | environment and file providers | Only autonomous drawing requests use the configured model router. |
| Design memory and case skills | Browser localStorage | No server-side equivalent; needs an explicit persistence decision (Phase 7). |

### Existing command-line surface to preserve

- `bun run verify` -> `scripts/agentscad-verify.ts` (exit codes 0 / 1 / 2 / 3, `--strict`).
- `bun run cad:assembly:verify` -> `scripts/eval/verify-assembly-bundle.ts`.
- `bun run doctor` -> `scripts/doctor.ts`.

All three are untouched.

## 3. Architecture

```
External coding agents
    CLI (src/cli)        MCP (src/mcp)        SDK (src/sdk)        HTTP (/api/core)
        \                    |                    |                     /
         +-------------------+--------------------+-------------------+
                                       |
                       AgentSCAD core services (src/lib/core)
        contracts | workspace | runtime | direct | assembly | knowledge | step | registry | run-operation
                                       |
                       Existing deterministic implementation
        src/lib/tools | src/lib/geometry | src/lib/validation | src/lib/verify | src/lib/assembly
                                       |
                       Managed agent pipeline (Mode B, Prisma required)
                       src/lib/pipeline | src/lib/harness | src/lib/repair
```

Rules the implementation follows:

- One implementation per capability. CLI, MCP and SDK call `runOperation`, which is the
  only place that validates input, applies timeout and cancellation, measures duration
  and maps errors to the envelope.
- Direct mode never imports the job pipeline, never calls a model and never needs a
  database. Database-backed and provider-backed modules are loaded with `await import`
  only from a handler that declares the requirement.
- The web application keeps its current routes and behaviour; the core services are
  additive.
- Evidence states are never promoted. `NOT_RUN` stays visible. Validation `WARN` is
  preserved as its own state.

## 4. Capability matrix

Legend: `yes` exposed, `-` not exposed. Status: `done`, `partial`, `todo`, `blocked`.

| Capability | Core implementation | SDK | CLI | MCP | HTTP | Tests | Runtime requirements | Status | Limitations |
|---|---|---|---|---|---|---|---|---|---|
| capabilities / doctor / version | `src/lib/core/runtime/*` | yes | yes | yes | - | unit | none | done | The probe never opens a network connection and never reads a credential value. |
| tools.list / tools.schema | `src/lib/core/runtime/operations.ts` | yes | yes | yes | - | unit | none | done | Schemas are fetched per operation to keep the default payload small. |
| compile | `renderStl` on the real file | yes | yes | yes | - | unit + openscad | OpenSCAD | done | One OpenSCAD run; `render` compiles again unless it is the same call. |
| render (STL + PNG) | `renderStl`, `renderStlPreview`, `renderPng` | yes | yes | yes | - | unit + openscad | OpenSCAD, sharp | done | PNG is a mesh projection unless the source calls `color()`. |
| inspect mesh | `analyzeStlBuffer` (weld + shell topology) | yes | yes | yes | - | unit | none | done | Measurements only; no evidence entry is emitted. |
| validate mesh | `src/lib/validation/*` | yes | yes | yes | - | unit + openscad | Python mesh validator for R001-R003 | done | B002 stays SKIP without rotation-independent extents. R001-R003 stay NOT_RUN when the validator is not installed; direct mode never installs it. |
| preview | `renderBinaryStlPreview` | yes | yes | yes | - | unit | sharp | done | 100k triangle budget; ASCII STL is re-encoded. |
| parameters (extract) | `extractParameterDefsFromScad` | yes | yes | yes | - | unit | none | done | |
| parameters (edit) | `writeScadParameters` | yes | yes | yes | - | unit | none | done | Without `outputPath` the new source is returned and no file is touched. `strict` refuses a parameter the source does not declare. |
| rebuild | `writeScadParameters` + render | yes | yes | yes | - | openscad | OpenSCAD | done | Writes `<basename>.scad`, `.stl` and `.png` into the output directory. |
| export STL / PNG / OFF / 3MF / WRL | OpenSCAD `-o` | yes | yes | yes | - | openscad | OpenSCAD | done | OFF, 3MF and WRL need native OpenSCAD and use its default CSG backend. |
| export STEP | `src/lib/core/step` | yes | yes | yes | - | unit + openscad | none | done | Faceted B-rep tessellated from the STL, not an analytic B-rep. Structural read-back only; no CAD kernel is installed here. |
| drawing.inspect | `detectDrawingKind` + sharp metadata | yes | yes | yes | - | unit | sharp for pixel size | done | Identifies image, PDF, DXF and SVG; reports what can be read. |
| drawing.extrude | OpenSCAD `import()` + `linear_extrude` | yes | yes | yes | - | openscad | OpenSCAD | done | DXF and SVG only. No dimension is read from the drawing. |
| drawing.build | local import | yes | yes | cad-import | - | CLI fixture | Python, optional vision | partial | Review the generated model and uncertainties. |
| step.inspect and step.edit | local import | yes | yes | cad-import | - | stdio | Python | partial | Offline by default. Vision requires opt-in. |
| drawing.interpret | model router | yes | yes | cad-import | - | CLI fixture | optional vision provider | partial | Structured drawing observations and reusable job request. |
| verify assembly (spec + STL) | `verifyAssembly` | yes | yes | yes | - | unit | none | done | Measures the supplied STL bytes; nothing is compiled or rendered. Without a user-confirmed contract the requirements layer stays `NOT_RUN`. A declared but absent file is `IO_ERROR` (exit 1); an unresolvable or non-binary STL is `INVALID_INPUT` (exit 2). |
| verify assembly bundle (ZIP) | `verifyAssemblyBundle` | yes | yes | yes | - | unit | none | done | Internal consistency only: no signature, no origin authentication, no recomputed geometry evidence. |
| assembly checks (collision, clearance, motion, removal, tool access) | `src/lib/assembly/*`, `declared-pose-collision.ts` | yes | yes | yes | - | unit | none | done | Sampled poses and sampled stations only. A textual contact claim leaves an intersection undecided; it is never tolerated. |
| assembly.inspect | `src/lib/core/assembly/inspect.ts` | yes | yes | yes | - | unit | none | done | Emits no evidence: it reports the declaration and file availability. |
| managed job (create / get / list / cancel / logs / artifacts / events) | `src/lib/core/jobs` over `db.job`, `appendLog` | yes | yes | yes | - | unit (isolated DB) | Prisma | done | `job.events` is a snapshot of execution progress and recent log events, not a live stream. Artifacts report the stored path; a path that does not resolve inside the workspace is reported as unavailable, never invented. |
| job.process | `executeCadJob`, `claimJobExecution` | yes | yes | yes | - | none | Prisma, provider | partial | Wrapped exactly as the HTTP route does (claim, run, release). Not executed here: no authorised model call exists in this environment. |
| job.edit (parameters) | `updateJobParameters` | yes | yes | yes | - | none | Prisma, OpenSCAD | partial | Wrapped; re-renders and re-validates the job. Not executed here. A natural-language `instruction` is refused as `NOT_IMPLEMENTED`. |
| job.clarify / job.repair / job.visualRepair | `src/lib/pipeline/job-agent-services.ts` | yes | yes | yes | yes (the three job routes) | unit (contract, delegation, isolated-DB recovery) | Prisma, provider | partial | One implementation: the SDK, CLI, MCP and `src/app/api/jobs/[id]/{intent,repair,visual-repair}/route.ts` all call the shared service (section 15). Host revisions use local rebuild and validation without a provider. `job.clarify` takes the interpretation id or label, not free text. `job.repair` runs one round and refuses when the job's repair budget is exhausted; the HTTP route opts out of that refusal to keep its existing behaviour. The vision-capability pre-check stays in the HTTP route. |
| versions (list / get / compare / restore) | `JobVersion`, `trackVersion` | yes | yes | yes | - | unit (isolated DB) | Prisma | done | `list` hides the twelve internal fields. `compare` is new code (bounded line diff). `restore` appends a new history row, clears stored validation evidence and moves a `DELIVERED` job to `HUMAN_REVIEW`; it never deletes history. |
| outcome (accept / reject) | `recordJobOutcome`, `summarizeJobOutcomes` | yes | yes | yes | - | unit (isolated DB) | Prisma | done | Requires `confirm: true`; the ledger records `recordedBy: external-agent`. |
| evidence (get / export) | stored `validationResults`, artifact versions, outcome ledger | yes | yes | yes | - | unit (isolated DB) | Prisma | done | Stored evidence only: nothing is recomputed and nothing is inferred. A missing status stays `NOT_RUN`. Evidence is marked `stale` when the current source hash differs from the latest artifact version. The exported bundle has no signature. |
| skills / cases (read-only) | `src/lib/core/knowledge/*` | yes | yes | yes | - | unit | none | done | Read from the engine installation root (`AGENTSCAD_KNOWLEDGE_ROOT` relocates it), never from the caller's workspace. A missing corpus is `CAPABILITY_UNAVAILABLE` (exit 3). `case.apply` and `case.toSkill` are implemented in `src/lib/core/knowledge/case-apply.ts`. |
| watch mode (watch.start / watch.sync) | `src/lib/core/watch/*`, `src/components/cad/workspace/watch/*` | yes | yes | - | - | unit | OpenSCAD, workspace | partial | Session, include tracking, debounce, supersede, last-valid retention, conflict-preserving sync and the read-only 127.0.0.1 bridge are implemented and tested without a renderer; a separate Chrome test confirmed native OpenSCAD reloads. The React workspace now subscribes to the bridge (`WatchViewportPanel`, `useWatchBridge`): the real `ThreeDViewer` renders the published generation, camera direction and relative zoom are preserved across a geometry swap, parameters refresh per generation, a failed build keeps the last valid geometry, and a non-loopback `?watch=` URL is refused.  No MCP or HTTP exposure, and the job id is recorded but never written to the database. |
| case.apply / case.toSkill | `src/lib/core/knowledge/case-apply.ts` | yes | yes | yes | yes | unit | none | done | Deterministic and local: no model call, no job, no database. Case text is copied into a brief as untrusted data and never executed. `case.apply` writes or records only when asked; `case.toSkill` writes `.agentscad/case-skills/<name>/SKILL.md` in the workspace and never touches the engine `skills/` directory. An existing file is never replaced without `overwrite: true`. |
| design memory (memory.list / export / import) | `src/lib/core/knowledge/memory.ts` | yes | yes | yes | yes | unit | none | done | Phase 7 persistence decision: workspace-local versioned JSON under `.agentscad/memory/`, no database, nothing uploaded. `memory.export` also carries the two browser localStorage keys; `memory.import` accepts a headless bundle, a single envelope, a browser snapshot or a bare browser array. Rows outside the schema are reported, never silently kept. `mode: replace` requires `overwrite: true`. Caps match the browser: 30 design-memory rows, 200 case skills, 5000 characters per brief. The browser side is wired into Settings -> Data (`MemoryTransferPanel`): export writes a file, import replaces the browser copy after validating every row (section 16). |
| remote MCP | `src/mcp/remote.ts`, `src/lib/core/auth/*` | - | - | yes (remote, off by default) | - | unit + integration through a real client | scoped token | done | Resource server only: no authorization server, no OAuth, per-token job ownership, per-process rate limiting, single-node JSON token store. See section 13 and [integrations/REMOTE_MCP.md](integrations/REMOTE_MCP.md). |
| local distributable (Phase 9) | `scripts/package/build-distribution.ts` | yes (packaged) | yes (installed bin) | yes (installed bin) | - | clean-install acceptance test | Bun, optional sharp | done | Unpublished, Bun-only; Node and `npx` untested; managed operations return `CAPABILITY_UNAVAILABLE` in the package. See section 12. |
| HTTP routes for the core | `src/app/api/core/route.ts` | - | - | - | yes | unit | Next.js | partial | `GET` lists operations, `POST` runs one, with the same envelope and exit-code mapping. Disabled unless `AGENTSCAD_CORE_TOKEN` is set and sent as a bearer token; `API_SECRET` is not accepted. `AGENTSCAD_CORE_WORKSPACE` must name the workspace, so the server working directory is never exposed. Operations declared `http: false` (watch) are refused, and model- or database-backed operations are refused unless `AGENTSCAD_CORE_ALLOW_MANAGED=1`. No streaming, no per-user scoping, no rate limiting. |

## 5. Phase status

| Phase | Scope | Status |
|---|---|---|
| Audit | Repository inspection and capability matrix | done |
| 1 | Headless core and TypeScript SDK | done for the exposed surface: direct, runtime, drawing, assembly, knowledge, job, version, outcome and evidence operations have typed SDK methods. `job.process`, `job.edit`, `job.repair` and `job.visualRepair` are wrapped but were never executed against a provider here |
| 2 | Full CLI (`agentscad`) | done for the exposed surface: discovery, direct, drawing, assembly, knowledge, job, version, outcome, evidence and watch commands. `agentscad ask` is not implemented; there is no free-text clarification command |
| 3 | Unified machine-readable contracts | done |
| 4 | Official external agent skill (`agent-skills/agentscad`) | done |
| 5 | MCP server (stdio) | done for the exposed surface: five shared profiles and the local cad-import profile. Watch operations have no tool name |
| 6 | Live workspace integration (watch) | partial: the watch session, conflict-preserving sync, the local bridge and the workspace-side subscriber are done (real viewport, camera preservation, parameter refresh); Chrome and native OpenSCAD smoke tested, camera preservation unit tested |
| 7 | Project and knowledge integration | done for the headless surface: case application, case-to-skill, workspace design memory and explicit browser import/export are implemented and tested. The browser still keeps its own localStorage copy, and the transfer helpers in `src/components/cad/workspace/memory-transfer.ts` are now wired to explicit export and import controls in Settings -> Data (section 16) |
| 8 | Remote MCP and authentication | done as a scoped resource server, disabled by default: Streamable HTTP, ten scopes, out-of-band tokens, origin validation, body cap, rate limit, concurrency gate, audit log, RFC 9728 metadata. No authorization server, no OAuth, per-token job ownership (section 13) |
| 9 | Packaging and distribution | done locally: one package, three entry points, built and verified by a real clean-installation test. Nothing is published; Node and `npx` are untested (section 12) |
| Extra | STEP export | done |
| Extra | Drawing to generation input | CLI and SDK expose a reviewable job request through `drawing.interpret`. |

## 6. Contracts (implemented)

Source: `src/lib/core/contracts`. One schema per operation, generated to JSON Schema with
`z.toJSONSchema`.

- **Envelope** (`envelope.ts`): `schemaVersion`, `operation`, `success`, `status`,
  `execution`, `result`, `artifacts`, `evidence`, `warnings`, `errors`.
  `success` means the operation executed and produced a result. It is not a geometry
  verdict: a completed validation that measured FAIL is `success: true` with a `FAIL`
  evidence entry.
- **Structured errors** (`errors.ts`): `code`, `stage`, `message`, `recoverable`,
  `details`, `suggestions`. Any thrown value is mapped; unknown values become
  `INTERNAL`. OpenSCAD failures are classified with the renderer's own repairability test:
  a source diagnostic becomes `COMPILE_FAILED`, an operational failure `RENDER_FAILED`,
  a missing binary `MISSING_DEPENDENCY`.
- **Exit codes** (`exit-codes.ts`): 0 ok, 1 execution failure, 2 invalid input, 3 missing
  dependency, 4 compile or render failure, 5 validation failure, 6 missing evidence in
  strict mode, 7 timeout, 8 authentication, 9 cancelled, 10 clarification required.
  `bun run verify` keeps its historical 0 / 1 / 2 / 3.
- **Evidence** (`evidence.ts`): `PASS`, `FAIL`, `ERROR`, `SKIP`, `NOT_RUN` plus the
  existing validation `WARN`. Every entry carries its measurement scope and provenance.
- **Capability discovery** (`capability-report.ts`): `implemented` (a handler exists) and
  `available` (every declared requirement is satisfied now) are separate fields, with an
  actionable `unavailableReason`.

## 7. Security boundaries

- **Workspace boundary** (`src/lib/core/workspace/paths.ts`): every path is resolved
  against the workspace root and canonicalised, so `..` segments and symlinks cannot
  reach outside it. Verified for traversal, absolute paths and symlinks.
- **Knowledge root** (`src/lib/core/knowledge/root.ts`): skills and design cases are engine
  assets. They are resolved from the installation root and never from the caller's
  workspace or the current directory, so a directory an agent creates cannot pose as the
  official skill set. `AGENTSCAD_KNOWLEDGE_ROOT` relocates the corpus, an operation's
  environment wins over the process environment, and a missing corpus is
  `CAPABILITY_UNAVAILABLE` (exit 3). `capabilities` then reports the four operations as
  implemented but not available.
- **Overwrite policy**: every operation that writes a file refuses an existing target
  unless `overwrite: true`: `render`, `rebuild`, `drawing.extrude`, `export`, `preview`,
  `parameters.update`, the `assembly.verify` report and the `evidence.export` bundle.
  `render`, `rebuild` and `drawing.extrude` check every file they would write (the
  inline-source copy, the STL and the preview) **before the renderer starts**, so a
  refused operation leaves the workspace byte-for-byte unchanged. The refusal is
  `CONFLICT` (exit 1) and names the path. `--no-preview` only protects the artifacts
  that are actually written. The default output directory is
  `<workspace>/.agentscad/out`. Regression tests cover the core, the SDK, the CLI and
  the MCP tool (`src/lib/core/__tests__/overwrite.test.ts`).
- **Headless job ownership**: a headless job carries `browserSessionId`
  `headless:<owner>`, where the owner is `AGENTSCAD_HEADLESS_OWNER` (default
  `default`). Every job query filters on it, so a headless caller can never read,
  cancel or restore a browser session's job, and two agents with different owners
  cannot see each other's jobs. This is a separate space from the browser session
  hash, not a relaxation of it.
- **Renderer isolation**: native OpenSCAD runs as a child process with the caller's
  environment plus the library search path. WASM runs in an isolated child process. These
  are not equivalent isolation levels and are not claimed to be.
- **Budgets**: every operation takes a timeout; the runner classifies its own timeout and
  cancellation from the signal that fired, even when a child process wraps the error.
  STL and drawing inputs are size-capped; the preview projection is capped at 100k
  triangles. Assembly inputs are capped at 16 MiB for a specification, 64 MiB per part
  mesh, 256 MiB for an assembly mesh or an archive and 4 MB for a source file; knowledge
  documents are capped at 64 KiB of returned text.
- **Credentials**: provider keys live in `.agentscad/providers.json` and never appear in
  output. The probe counts configured providers without reading a value and never
  classifies a model as vision-capable, because that would need a model call.
- **`API_SECRET`** is an administrator bearer token. It is not a scoped credential and
  must not be given to external agents.
- **Direct mode** never installs a runtime dependency, never opens a network connection
  and never constructs a database client.

## 8. Commands executed and verification results

| Command | Result |
|---|---|
| `bun add @modelcontextprotocol/sdk` | Installed 1.32.2. Lockfile change is limited to the SDK and its transitive dependencies. |
| `bun run typecheck` | Passed (exit 0) after every phase of this work. |
| `eslint src/lib/core src/sdk src/cli src/mcp src/lib/tools/scad-renderer.ts src/lib/tools/stl-preview.ts` | Passed (exit 0). |
| `bun test src/lib/core/contracts` | 20 pass / 0 fail. |
| `bun test src/lib/core/step` | 29 pass / 0 fail. |
| `bun test --timeout 60000 src/lib/core/step/__tests__/step-export.openscad.test.ts` | 5 pass / 0 fail. |
| `bun test src/lib/core/__tests__/direct.test.ts src/cli/__tests__/cli.test.ts` | 47 pass / 0 fail. |
| `bun test --timeout 60000 --max-concurrency=1 src/lib/core/__tests__/direct.openscad.test.ts src/mcp/__tests__/mcp.openscad.test.ts` | 19 pass / 0 fail. |
| `bun run test` | 1763 pass / 3 skip / 0 fail across 261 files. |
| `bun run test:openscad` | 120 pass / 4 skip / 0 fail across 24 files (56 s). The four skips are pre-existing: three daemon tests need a built daemon and one needs CGAL booleans. |
| CLI smoke run | `render` 307 ms, `validate` 769 ms (Python validator), `doctor` 209 ms on a 12-triangle cube; exit codes 0, 2 and 5 observed. |
| `bun test src/lib/core/knowledge src/lib/core/contracts src/lib/core/step src/lib/core/__tests__/direct.test.ts src/cli/__tests__/cli.test.ts` | 119 pass / 0 fail. |
| `bun test src/lib/core/__tests__/assembly.test.ts` | 26 pass / 0 fail: eight assembly operations, including an archive built by the exporter with a stub renderer and a corrupted archive. |
| `bun test --timeout 60000 --max-concurrency=1 src/mcp/__tests__/mcp.openscad.test.ts src/lib/core/__tests__/acceptance/*.openscad.test.ts src/lib/core/__tests__/direct.openscad.test.ts` | 31 pass / 0 fail. |
| `./node_modules/.bin/tsc --noEmit` | Passed (exit 0). |
| `eslint src/lib/core src/sdk src/cli src/mcp src/lib/assembly/declared-pose-collision.ts src/lib/assembly/path-and-motion.ts src/lib/assembly/prepare-assembly.ts` | Passed (exit 0). |
| CLI assembly smoke on `examples/verify/two-part-hinge/verify.json` | `verify` 197 ms, `inspect` 23 ms, `collision` 29 ms, `clearance` 40 ms, `motion` 34 ms, `removal` 46 ms, `tool-access` 24 ms; all exit 0. Single runs, not a benchmark. |
| CLI knowledge smoke | `skills list`, `skills show`, `cases search` and `cases show` exit 0; `cases apply` exits 2 as an unknown subcommand; with `AGENTSCAD_KNOWLEDGE_ROOT=/nonexistent` every knowledge command exits 3 with `CAPABILITY_UNAVAILABLE`. |
| `verify-bundle` on an archive built by `buildAssemblyBundle` with a stub renderer (no OpenSCAD) | A 6,250-byte archive returned `PASS` with `verify:bundle=PASS` and `verify:bundle:geometry=NOT_RUN`; a truncated archive returned `INVALID_INPUT` with `details.bundleCode: "INVALID_ZIP"` and exit 2. No archive produced by a real OpenSCAD export was checked. |
| MCP profile probe through a real client | `core` 5 tools, `modeling` 14, `verification` 18, `agent` 9, `full` 28. `cad_list_skills` returned 16 skills from the engine corpus and `cad_check_collision` returned `collision:declared-pose=PASS`. |

Measured on this machine with OpenSCAD 2026.10.11. These are single runs, not a benchmark.

## 9. Known issues and blockers

- **Full unit suite**: `bun run test` reports 1763 pass / 3 skip / 0 fail across 261
  files. The three skips are pre-existing.
- **STEP output can only be checked structurally here.** No CAD kernel (FreeCAD,
  OpenCASCADE, cadquery, OCP, trimesh) is installed.
- **Drawing interpretation** uses a single bounded request. The CLI test exercises
  a local provider fixture. Real drawings still require a configured vision model.
- **A declared but absent input file is `IO_ERROR` (exit 1) in every operation**, because
  the shared workspace boundary classifies a missing file that way. An unresolvable part
  path, or an STL that is not a binary mesh, is `INVALID_INPUT` (exit 2).
- **Sub-agent delegation**: the wide audit children were cancelled or failed earlier, so
  the audit was done directly. Bounded work was then delegated to DeepSeek-Flash workers
  (knowledge handlers, acceptance tests A and B, the knowledge tests, the assembly tests
  and the surrounding documentation); every result was re-run in this session before it
  was recorded here.
- **The `agentscad` npm name is not published** (registry returns 404), so `npx agentscad`
  is a future target, not a current capability. The local commands are
  `bun run agentscad` and `bun run agentscad:mcp`.
- **Packaging (Phase 9) is done locally and not published.** `bun scripts/package/build-distribution.ts`
  packs `dist/agentscad-<version>.tgz`; `npm install` of that archive needs no registry access.
  The bins require Bun (tested with 1.3.13); Node and `npx` execution are untested and not
  claimed. See [integrations/PACKAGING.md](integrations/PACKAGING.md) and section 12.

## 10. Handoff

Completed: audit, contracts, workspace boundary, runtime probe, direct CAD operations
(compile, render, inspect, validate, preview, parameters, rebuild, export with STEP),
drawing inspect and extrude, the eight assembly operations, the four read-only knowledge
operations with their engine-root resolution, the shared runner, the typed SDK, the CLI
and the MCP stdio server with five profiles, the external agent skill and the integration
documents.

At that stage the remaining work included rewiring `src/app/api/jobs/[id]/{intent,repair,visual-repair}/route.ts` to the
shared services, case application and case-to-skill, watch mode, remote MCP, HTTP routes for
the core, packaging, and `drawing.interpret`.

Third session: the ignored `job.create` settings are wired. `noWeb` is recorded on the
job and gates both research paths in `execute-cad-job.ts` (the pre-intake stage and the
combined-turn research tool) with an `AGENTSCAD_WEB_RESEARCH=off` environment guard;
`maxRepairs` is the job-level repair budget consumed by `resolveMaxAutoRepairs` in
`job.process` and enforced by `job.repair`; a requested provider is resolved headlessly
and stored provider-qualified, and an unconfigured provider or an unsupported reasoning
effort is rejected instead of being recorded and ignored. `job.clarify`, `job.repair` and
`job.visualRepair` are implemented in `src/lib/pipeline/job-agent-services.ts` and exposed
through the SDK, the CLI and MCP. Headless job settings live in the `JOB_CREATED` log entry
rather than a column, so no migration is required.

Second session (this one): overwrite protection for `render`, `rebuild` and
`drawing.extrude` across the core, SDK, CLI and MCP, with regression tests; the
database-backed job group (`job.create`, `job.get`, `job.list`, `job.cancel`,
`job.logs`, `job.artifacts`, `job.events`, `job.process`, `job.edit`), the version
group (`list`, `get`, `compare`, `restore`), `outcome.accept` / `outcome.reject`
and `evidence.get` / `evidence.export`, exposed through the SDK, the CLI and MCP.

Verification of the second session, on an isolated temporary SQLite database built by
the test itself (never the development database; no Prisma schema engine is available in
this environment, so `prisma db push` could not be used):

| Command | Result |
|---|---|
| `bun test --timeout 30000 src/lib/core/__tests__/overwrite.test.ts` | 12 pass / 0 fail: core, SDK, CLI and MCP refusals, and the authorised path. |
| `bun test --timeout 30000 src/lib/core/__tests__/jobs.test.ts` | 13 pass / 0 fail. |
| `bun test --timeout 30000 src/lib/core/__tests__/jobs.test.ts src/lib/core/__tests__/overwrite.test.ts src/cli/__tests__/cli.test.ts src/lib/core/__tests__/direct.test.ts src/lib/core/knowledge src/lib/core/contracts` | 110 pass / 0 fail. |
| `./node_modules/.bin/tsc --noEmit` | Passed (exit 0). |
| `./node_modules/.bin/eslint src/lib/core src/sdk src/cli src/mcp` | Passed (exit 0). |

Two existing assertions changed because the capability changed, not to weaken them:
`direct.test.ts` and `mcp.openscad.test.ts` asserted that `job.create` had no handler;
they now assert that `job.create` is implemented and that `job.clarify` still is not.

Next concrete step: extract `job.repair` and `job.visualRepair` from
`src/app/api/jobs/[id]/{repair,visual-repair}/route.ts` into a library module, or
start `watch.start`, which is the first remaining group with no implementation at all.

The external agent skill lives in `agent-skills/agentscad/`, not in `skills/`: the
internal skill registry test requires every directory under `skills/` to be declared in
`skills/manifest.json`, and an external integration skill must stay distinct from the
internal prompt skills.

Nothing is committed yet: the whole headless work is an uncommitted working tree on
`feat/workspace-case-skills`, and a commit plan has to be approved before anything is
committed.

Next concrete step: the managed job group (`job.*`). It is the largest remaining group
and the first one that is not zero-dependency: it needs Prisma and a model provider, so
its handlers must load those modules with `await import` and declare `requiresDatabase`
and `requiresLLM`. No interface may advertise an operation before its handler exists.

## 11. Fourth session: Phase 7 and the core HTTP route

Persistence decision (Phase 7): **local workspace storage with versioned JSON records**,
under `.agentscad/memory/`. No database, no browser and no network are involved, nothing
is uploaded, and the records are readable with ordinary file tools. Browser compatibility
is explicit: `memory.export` writes a bundle that carries the versioned records and a
`browser` block with the two localStorage keys the existing workspace already uses
(`agentscad.rebuild-memory.v1`, `agentscad.case-skills.v1`), and `memory.import`
accepts a headless bundle, a single envelope, a browser snapshot or a bare browser array.
`src/components/cad/workspace/memory-transfer.ts` exports and imports the same snapshot
in the browser; it is additive and no existing browser behaviour changed.

New operations, all in the knowledge group and all zero-dependency:

| Operation | Behaviour |
|---|---|
| `case.apply` | Reads a case from the engine corpus, extracts the parameters of a SCAD example, and returns a deterministic brief. Writes a file only with `outputPath` and records into design memory only with `record: true`. No model call, no job. |
| `case.toSkill` | Builds a browser-compatible case skill (placeholders for the case parameters), writes `.agentscad/case-skills/<name>/SKILL.md` in the workspace and records it in the store. |
| `memory.list` | Lists the workspace design memory and case skills. |
| `memory.export` | Writes a versioned, browser-importable bundle; refuses to replace an existing bundle. |
| `memory.import` | Merges (default) or replaces the store from a bundle or browser snapshot; `replace` requires `overwrite: true`. |

The engine `skills/` directory is never written, because it is a read-only engine asset
and the internal registry test requires every directory there to be declared in
`skills/manifest.json`.

HTTP route `/api/core` (`src/app/api/core/route.ts`): `GET` returns `tools.list`,
`POST` runs `{ operation, input }` through the same `runOperation` and returns the same
envelope, with the HTTP status derived from the shared exit code. It is disabled unless
`AGENTSCAD_CORE_TOKEN` is set and sent as `Authorization: Bearer`; `API_SECRET` is not
accepted. `AGENTSCAD_CORE_WORKSPACE` must name the workspace. Operations declared
`http: false` (watch) are refused, and model- or database-backed operations are refused
unless `AGENTSCAD_CORE_ALLOW_MANAGED=1`. See [integrations/HTTP.md](integrations/HTTP.md).

Verification of this session, on temporary directories and temporary knowledge roots
(never the development database and never the engine corpus):

| Command | Result |
|---|---|
| `bun test --timeout 30000 src/lib/core/knowledge/__tests__/case-memory.test.ts` | 13 pass / 0 fail: case.apply, case.toSkill, memory export/import, browser snapshot import, overwrite and workspace boundaries. |
| `bun test --timeout 30000 src/app/api/__tests__/core-route.test.ts src/lib/core/knowledge` | 37 pass / 0 fail across 3 files. |
| `./node_modules/.bin/tsc --noEmit` | Passed (exit 0), whole project. |
| `./node_modules/.bin/eslint src/lib/core/knowledge src/app/api/core src/app/api/__tests__/core-route.test.ts src/sdk src/cli src/mcp src/components/cad/workspace/memory-transfer.ts` | Passed (exit 0). |
| `bun test --timeout 30000 src/app/api/__tests__/core-route.test.ts src/lib/core/knowledge src/cli/__tests__/cli.test.ts src/lib/core/contracts src/lib/core/__tests__/direct.test.ts` | 104 pass / 0 fail across 6 files. |

Known limitations of this session:

- Browser import and export are now available in Settings → Data (section 16).
- `case.apply` produces a brief, not geometry: turning a case into a model still needs
  the caller's own OpenSCAD work or a managed job.
- The HTTP route has no streaming, no per-user scoping and no rate limiting; it is a
  single-token local surface, not a multi-tenant API.

## 12. Fifth session: Phase 9 — local distributable

One package, three entry points, nothing published. `scripts/package/build-distribution.ts`
bundles the CLI, the MCP stdio server and the SDK with `Bun.build` (target `bun`, code
splitting), copies the read-only engine assets (`skills/`, `cad_knowledge/`,
`agent-skills/agentscad/`), ships the import closure of the three entry points as type
sources, generates the manifest, README and `THIRD_PARTY_NOTICES.md`, audits the content
and packs with `npm pack`. The generated manifest keeps `private: true`, has no runtime
`dependencies` and lists `sharp` as an optional peer dependency.

Core changes this session, all additive to the existing behaviour in a checkout:

- `src/lib/tools/stl-preview.ts` loads `sharp` lazily; `src/lib/core/direct/preview.ts`
  maps a missing `sharp` to `CAPABILITY_UNAVAILABLE` (exit 3) instead of `PREVIEW_FAILED`.
- `src/lib/tools/artifact-store.ts` and `src/lib/tools/render-capacity.ts` load
  `@vercel/blob` lazily, so the direct graph never needs it at module load.
- `src/lib/core/run-operation.ts` returns a `CAPABILITY_UNAVAILABLE` envelope when a
  lazy handler cannot be loaded, instead of crashing the process.
- `src/lib/core/knowledge/root.ts` and `readEngineVersion` find the engine installation
  by walking up to the corpus / the nearest `agentscad` manifest, so a bundle in
  `dist/` resolves the packaged assets; the checkout result is unchanged.
- Code splitting is required in the build: without it the bundler hoists the external
  `@prisma/client` import of the lazily loaded job modules to the top of the entry file
  and the package fails at startup.

Verification of this session, on temporary directories only (never the development
database, never a credential, no network access, no publication):

| Command | Result |
|---|---|
| `bun scripts/package/build-distribution.ts --out <tmp>` | 351 entries, 1,530,309 bytes, 197 source files; bundled packages `@modelcontextprotocol/sdk`, `ajv-formats`, `fast-deep-equal`, `fast-uri`, `fflate`, `zod`, `zod-to-json-schema`; import closure complete; content audit passed. |
| `bun test --timeout 300000 --max-concurrency=1 src/lib/core/__tests__/acceptance/clean-install.openscad.test.ts` | 8 pass / 0 fail, 419 assertions: archive contents and notices, offline `npm install`, installed CLI `--version` / `doctor` / `capabilities`, `render` / `inspect` / `validate` / `export` / `parameters`, `preview` and `job list` as `CAPABILITY_UNAVAILABLE` exit 3, MCP through a real client, SDK import and render from `node_modules/agentscad`. |
| `./node_modules/.bin/tsc --noEmit` | Passed (exit 0), whole project. |
| `./node_modules/.bin/eslint` on every changed file | Passed (exit 0). |
| `bun test --timeout 30000` on direct, cli, contracts, knowledge, assembly, overwrite, watch, job-settings, jobs | 169 pass / 0 fail across 10 files. |

Known limitations of this session:

- The distributable is Bun-only and unpublished; `npx agentscad` does not exist.
- Managed jobs (`job.*`, `version.*`, `outcome.*`, `evidence.*`) return
  `CAPABILITY_UNAVAILABLE` in the package because no Prisma client is generated there;
  `capabilities` still lists them, because the handler table is static.
- PNG previews need `sharp` installed next to the package; mesh rules R001-R003 stay
  `NOT_RUN` because the Python validator belongs to the application runtime.
- SDK types are shipped as TypeScript sources with the `@/` alias; a consumer needs a
  `paths` mapping for editor type-checking. There is no generated `.d.ts` bundle.
- `docs/zh-CN/README.md` and `docs/README.md` were not updated for this phase.

## 13. Sixth session: Phase 8 — remote MCP and scoped authorization

Remote MCP is implemented over Streamable HTTP and is **disabled by default**: without `AGENTSCAD_REMOTE_MCP=1` the endpoint answers 404, publishes no metadata and the server refuses to start. See [integrations/REMOTE_MCP.md](integrations/REMOTE_MCP.md) for the enable flags, the scope table, the isolation guarantees and the limitations.

New code:

| File | Responsibility |
|---|---|
| `src/lib/core/auth/scopes.ts` | The ten scopes and a total operation-to-scope table. |
| `src/lib/core/auth/tokens.ts` | Token model (`ascad_<id>_<secret>`, SHA-256 secret, constant-time compare), memory and file stores, issue, authenticate, revoke, expiry, clamped per-token limits. |
| `src/lib/core/auth/guard.ts` | Request guard: bearer extraction, origin validation, declared body cap, fixed-window rate limit, concurrency gate, JSON Lines audit sink. |
| `src/mcp/tools.ts` | The MCP tool and resource layer, extracted from the stdio server so both transports register the same handlers, schemas and annotations. |
| `src/mcp/remote.ts` | Remote Streamable HTTP server: enable gate, per-request stateless server narrowed by the token's scopes, token workspace, budgets, audit, RFC 9728 metadata, `WWW-Authenticate` challenge. |
| `scripts/auth/tokens.ts` | Out-of-band token administration: `issue`, `list`, `revoke`. |

`src/mcp/server.ts` keeps its behaviour and now delegates to `src/mcp/tools.ts`.

Capability matrix additions:

| Capability | SDK | CLI | MCP (stdio) | MCP (remote) | HTTP | Tests | Status | Limitations |
|---|---|---|---|---|---|---|---|---|
| scoped tokens (issue / list / revoke) | - | `bun scripts/auth/tokens.ts` | - | - | - | unit | done | Out-of-band issuance; the plaintext is printed once. Single-node JSON store. |
| remote MCP transport | - | - | - | yes (off by default) | - | integration through a real client | done | No authorization server, no OAuth flow, per-token job ownership, per-process rate limiting. |

Verification of this session, on temporary workspaces, temporary token stores and a loopback endpoint (no OpenSCAD, no database, no credential, no network beyond 127.0.0.1):

| Command | Result |
|---|---|
| `bun test --timeout 30000 src/lib/core/auth/__tests__/auth.test.ts src/mcp/__tests__/remote.test.ts` | 36 pass / 0 fail, 176 assertions. |
| `./node_modules/.bin/tsc --noEmit` | Passed (no diagnostics), whole project. |
| `./node_modules/.bin/eslint src/lib/core/auth src/mcp scripts/auth` | Passed (exit 0). |

Known limitations of this session:

- Remote authorization is a resource server only: no authorization server, no dynamic client registration, no OAuth flow.
- Managed operations (`job.*`, `version.*`, `outcome.*`, `evidence.*`) are not registered remotely unless `AGENTSCAD_REMOTE_ALLOW_MANAGED=1`. Each token ID maps to a separate job owner. Remote MCP is not multi-tenant.
- The token store is a single-node JSON file and the rate limiter and concurrency gate are per process.
- Mounting `createRemoteMcpApp().fetch` in a Next route is possible (it is web-standard) but is not wired and not tested; the file store would need persistent storage first.
- No OpenSCAD, database or model call was executed through the remote transport in this session, and the full unit suite was not re-run.

## 14. Seventh session: documentation audit and targeted regressions

This session changed **no production code**. It audited the documented surface against the
implementation, corrected the claims that were wrong, added the two integration documents
that the brief requires and were missing, and re-ran the headless regressions.

Corrections, each verified against the code in the same change:

| Claim that was wrong | Where | Corrected to |
|---|---|---|
| `agent` profile has 9 tools and "managed job tools do not exist yet"; `full` has 28 | `docs/integrations/MCP.md` | `agent` 28, `full` 52, counted from `PROFILES` and `TOOL_NAMES` in `src/mcp/tools.ts`; the job, version, outcome, evidence, case and memory tools are listed |
| "`cad_apply_case` is not registered because `case.apply` has no implementation" | `docs/integrations/MCP.md` | `cad_apply_case` and `cad_case_to_skill` are registered and implemented |
| "Not available: managed job tools, version tools, outcome and evidence tools" | `docs/integrations/MCP.md` | Drawing interpretation requires local cad-import. Watch mode remains outside MCP. |
| "`render` and `rebuild` ... replace same-named artifacts" | `docs/integrations/SECURITY.md` | Every writing operation refuses an existing target without `overwrite: true`, and `render`, `rebuild` and `drawing.extrude` check before the renderer starts (matches `overwrite.test.ts`) |
| Duplicate `outcome (accept / reject), evidence` row marked `todo` | this file, section 4 | Removed; the implemented row above it is the real one |
| `remote MCP` row marked `todo`, phases 8 and 9 marked `todo` | this file, sections 4 and 5 | Marked done with their limitations, matching sections 12 and 13 |
| Phases 1, 2 and 5 described jobs, versions, outcome and evidence as pending | this file, section 5 | Done for the exposed surface, with the unwrapped/unexecuted parts named |

New documents: `docs/integrations/AGENT_SKILL.md` and `docs/integrations/EXAMPLES.md`.
`docs/README.md`, `docs/zh-CN/README.md` and `README.md` now link the full integration set.

Verification of this session (no database, no credential, no network, no model call):

| Command | Result |
|---|---|
| `./node_modules/.bin/tsc --noEmit` | Passed (exit 0), whole project, before any edit. |
| `bun test --timeout 30000 src/lib/core src/sdk src/cli src/mcp src/app/api/__tests__/core-route.test.ts` | 284 pass / 0 fail, 2254 assertions, across 20 files (14.2 s). |

Not run in this session: `bun run test` (full unit suite), `bun run test:openscad`,
`bun run lint`, `bun run build`, the acceptance tests A–J, the clean-install test and any
OpenSCAD-backed run. The 284-test result covers the headless core, the SDK, the CLI, the MCP
server (including the remote transport) and the core HTTP route; it does not re-verify the
web application.

Remaining work, in the order it should be done:

1. **Managed HTTP routes** now delegate to shared services. See section 15.
2. **Watch mode**: the workspace now subscribes to the 127.0.0.1 bridge (see
   [integrations/WATCH.md](integrations/WATCH.md)). Verify the camera pose numerically in a browser.
3. **`drawing.interpret`**: measure extraction quality against annotated drawings
   with a live vision provider.
4. **Remote MCP**: persistent token storage before mounting in a Next route.

Nothing is committed: the whole headless work is an uncommitted working tree, and a commit
plan has to be approved before anything is committed.

## 15. Eighth session: the three job routes on the shared services

`src/app/api/jobs/[id]/{intent,repair,visual-repair}/route.ts` no longer carry their own
copy of the behaviour. Each route resolves the caller to a job access scope
(`getJobAccessScope`), hands `jobAccessFilter(access)` to the shared service in
`src/lib/pipeline/job-agent-services.ts`, and maps `JobServiceError` to a status
(`NOT_FOUND` 404, `CONFLICT` 409, `INVALID_INPUT` 400). The service is the same one the
SDK, the CLI and MCP reach through `src/lib/core/jobs/agent.ts`.

The service was changed first, so that rewiring could not weaken the routes:

| Route behaviour that had to survive | Change in the shared service |
|---|---|
| An older failed run must never clobber a newer claim | The claim log carries `randomUUID()` and every post-claim write and the failure recovery match `{ id, state: "REPAIRING", executionLogs: claimLog }` |
| The review packet is built before the claim, and its failure is 409 with no claim and no paid call | `loadJobVisualReviewPacket` runs before the claim and throws `CONFLICT`; call accounting is billed only to a run that claimed |
| The export mutex lease is kept alive for the whole paid run | A 20 s heartbeat interval, cleared in `finally` |
| The final read of a clarification stays inside the caller's scope | `db.job.findFirst({ where: { id, ...scope } })` instead of `findUniqueOrThrow` |
| A failed repair is never left parked in `REPAIRING` | Recovery to `HUMAN_REVIEW` in the service, skipped for `JobExecutionConflict` / `JobExecutionStopped`, which must never write |
| The HTTP repair route never refused on a repair budget | `repairJob` takes `enforceBudget`; the route passes `false`, the core keeps the refusal |

Two things deliberately stayed in the HTTP layer: authorization, and the vision-capability
pre-check, because `isModelMultimodal` lives in `src/app/api/models/route.ts`, which imports
`next/server` and the cookie-based provider settings. Importing it into the service would put
a Next.js route module inside the headless core.

Tests: `src/app/api/__tests__/visual-repair-contract.test.ts` was re-pointed at the service and
extended (packet-before-claim, claim-scoped writes, delegation); the new
`src/app/api/__tests__/job-agent-routes.test.ts` asserts that no route carries an inline copy.

Verification of this session (temporary SQLite database created by the recovery test itself; no
development database, no credential, no model call, no network):

| Command | Result |
|---|---|
| `bun test --timeout 30000 src/app/api/__tests__/intent-route.test.ts src/app/api/__tests__/visual-repair-contract.test.ts` | 9 pass / 0 fail, 38 assertions |
| `bun test --timeout 30000 src/app/api/__tests__/job-agent-routes.test.ts` | 3 pass / 0 fail, 15 assertions |
| `bun test --timeout 90000 src/app/api/__tests__/visual-repair-recovery.test.ts` | 1 pass / 0 fail (the child suite runs against a temporary database: preflight 409, claim-scoped recovery, shared lock, confirmed requirement context) |
| `./node_modules/.bin/tsc --noEmit` | Passed (exit 0), whole project |
| `./node_modules/.bin/eslint` on the changed files | See the limitation below |

Known limitations of this session:

- **No repair or visual repair was executed end to end.** No authorised model call exists in
  this environment, so the paid path (`runRepair`, `runVisualRepair`, re-render,
  re-validation) was never run. What is verified is the claim, recovery, authorization and
  delegation behaviour around it.
- **The repair route has no behavioural test.** It was untested before this change and is still
  covered only by the source-level delegation test and by the shared service's own logic; the
  budget opt-out and the recovery path were not exercised against a database.
- **The HTTP repair route still does not enforce a repair budget** (`enforceBudget: false`), so
  the web application keeps its existing unbounded behaviour while the headless core refuses.
- **The vision pre-check is HTTP-only**, so headless `job.visualRepair` does not refuse a
  text-only model before spending a call.
- **`bun run test`, `bun run lint` (whole repository) and `bun run build` were not run**; only
  the targeted tests, the project typecheck and lint on the changed files were.

## 16. Ninth session: browser design-memory import and export in Settings

`src/components/cad/workspace/memory-transfer.ts` was a library with no caller. It is now the
implementation behind two explicit controls in **Settings -> Data**
(`src/components/cad/workspace/MemoryTransferPanel.tsx`, rendered by `SettingsSheet.tsx` inside
the existing `data` tab):

| Control | Behaviour |
|---|---|
| Export design memory | Writes `agentscad-memory-<date>.json` to the browser's downloads: the two localStorage keys (`agentscad.rebuild-memory.v1`, `agentscad.case-skills.v1`) under `browser`, in the same shape `memory.export` writes headlessly. Nothing is uploaded. |
| Import design memory | Reads a chosen `.json` file and **replaces** the browser copy of the keys the file carries. A key the file omits is left untouched. |

Validation, all in `memory-transfer.ts` and all applied before the first `setItem`:

| Rule | Behaviour |
|---|---|
| Document shape | A `browser` block, or the two keys at the top level. Anything else is refused as `Not an AgentSCAD memory snapshot`; nothing is written. |
| Row collections | Each present key must hold an array, otherwise the whole import is refused (`Snapshot rows must be arrays`) before any write. |
| Design-memory row | An object with a `name` of 1-100 characters and an `example` of 1-5000 characters. |
| Case-skill row | An object with a `name` of 1-80 characters, a `template` of 1-5000 characters and a `fields` array of at most 64 fields; each field needs a `key` of 1-64 characters, a finite-number or boolean `value`, and a `unit` that is absent or at most 16 characters. |
| Caps | 30 design-memory rows and 200 case skills, the same caps as the headless store and the browser writer; the overflow is reported, not silently truncated. |
| Size | `MAX_IMPORT_BYTES` (1,000,000) is checked on the file and again on the text, so a pasted document cannot bypass it. |
| Rejections | Unusable rows are dropped and reported with their row number and reason, at most 20 entries; valid rows are still imported. |

Rows are validated but not rewritten, so a browser skill keeps the extra keys the case-skill
panel reads. Import is a replacement, not a merge: the panel states that in both interface
languages, and the headless `memory.import` keeps its own `merge` / `replace` semantics.

Bilingual labels: every `t()` key the panel uses was added to `src/lib/i18n/zh-CN.json` (12
keys). A test asserts that each key the panel calls exists in the catalog, translates, and -
for the labels that render - appears in the Chinese markup.

One defect was found and fixed while testing: `exportMemorySnapshot` returned whatever the key
held, so a key holding a JSON object exported a file that import had to refuse. Export now
emits arrays only.

Verification of this session (no database, no credential, no model call, no network and no
browser; the tests run against an in-memory `Storage` stand-in):

| Command | Result |
|---|---|
| `bun test --timeout 30000 src/components/cad/workspace/__tests__/memory-transfer.test.ts src/components/cad/workspace/__tests__/memory-transfer-panel.test.tsx` | 22 pass / 0 fail, 129 assertions. |
| `bun test --timeout 60000 src/lib/i18n src/components/cad/workspace/__tests__ src/components/cad/__tests__/case-skill.test.ts src/lib/core/knowledge` | 203 pass / 0 fail, 1191 assertions, across 21 files. |
| `./node_modules/.bin/tsc --noEmit` | Passed (exit 0), whole project. |
| `./node_modules/.bin/eslint` on the five changed source and test files | Passed (exit 0). |

Known limitations of this session:

- **No browser was opened.** The panel is verified by a server render in both languages and by a
  source-level wiring assertion on `SettingsSheet.tsx`; the download, the file picker and the
  toasts were not exercised in a real browser.
- **The rejection reasons are English only.** They come from `memory-transfer.ts` and appear as
  a toast description; the labels, the consequence statements and the status line are bilingual.
- **The controls live inside the existing `data` tab**, which `SettingsSheet` renders only when
  `onExportAllData` is passed. `MainWorkspace` always passes it; a caller that does not would
  lose the memory controls with the tab.
- **Import is not atomic across the two keys.** Every row is validated first, but a storage quota
  failure on the second `setItem` leaves the first key written.
- **`bun run test` (full unit suite), `bun run lint` (whole repository), `bun run build` and
  `bun run test:openscad` were not run.**
