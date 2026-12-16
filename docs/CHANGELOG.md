# Changelog

All notable changes to AgentSCAD are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [Unreleased]

## [0.6.2.0] - 2026-12-16

### Highlights

- Use AgentSCAD from coding agents through the CLI, TypeScript SDK, or MCP. The local CAD import profile is opt-in.
- Reconstruct selected drawings to STEP and edit supported STEP features with measured source preconditions and output checks. The optional natural-language STEP planner produces review drafts, not automatically verified intent.
- Inspect saved assembly evidence in the full scene, replay sampled poses, and review measured repair proposals before applying them.
- Improve rendering and geometry validation with reusable workers, cached part renders, and bounded concurrency.
- Document the official CADGenBench run: 0.4313 overall, 48/49 valid drawing outputs and 10/32 valid STEP edits. It is an Astra-assisted benchmark submission, not a fully autonomous run. See the [score and methodology](../README.md#cadgenbench) for coverage, attribution, and exclusions.

### Changed
- Load `sharp` and `@vercel/blob` lazily and return a `CAPABILITY_UNAVAILABLE` envelope when an operation handler cannot be loaded, so an installation without optional or managed dependencies starts and reports the missing dependency instead of crashing
- Moved the Chinese quick start, design records and license notices under `docs/`. The contributor guide now lives under `.github/`.
- Use `package.json` for the project version. The mesh verifier moved to `scripts/` and keeps its `bun run verify` entry point.

### Added
- Add a local distributable (Phase 9): `scripts/package/build-distribution.ts` packs `agentscad-<version>.tgz` with the CLI, the MCP stdio server, the SDK, the knowledge corpus, licence notices and a dependency-completeness and content audit; `src/lib/core/__tests__/acceptance/clean-install.openscad.test.ts` installs the archive into a clean temporary directory and drives every interface from there. Nothing is published
- Add the headless core under `src/lib/core/`: one operation registry, one workspace path resolver and one response envelope shared by every interface through `runOperation`, with no database, network, model call or browser required
- Add the `agentscad` CLI (`src/cli/agentscad.ts`) with discovery, direct CAD, drawing, assembly and read-only knowledge commands, `--json`/`--strict`/`--dry-run` options and exit codes 0–10
- Add the TypeScript SDK (`src/sdk/index.ts`, `createAgentSCAD`) with a typed method for every implemented operation plus `unwrap` and `exitCode`; result types are imported as types only
- Add the MCP stdio server (`src/mcp/server.ts`) with the `core` (5 tools), `modeling` (14, default), `verification` (18), `agent` (9) and `full` (28) profiles and a bounded workspace file resource
- Add the assembly operation group (`assembly.inspect`, `assembly.verify`, `assembly.verifyBundle`, `assembly.collision`, `assembly.clearance`, `assembly.motion`, `assembly.removal`, `assembly.toolAccess`) as deterministic checkers over supplied STL meshes that render nothing and never promote `NOT_RUN`
- Add read-only knowledge operations (`skill.list`, `skill.get`, `case.search`, `case.get`) that resolve the corpus from the engine installation root with `AGENTSCAD_KNOWLEDGE_ROOT` as the override, label case text `untrusted` and cap documents at 64 KiB
- Add STEP export that writes a faceted B-rep tessellated from the rendered mesh, checked by structural read-back rather than an analytic CAD kernel
- Public functional-assembly benchmark under `bench/`: six frozen tasks across revolute and prismatic joints, eleven evidence layers, eight adversarial submissions, and a self-check that fails when a reference stops passing or a cheat starts passing
- Cross-batch ladder report (`bun run bench:ladder`) that scores recorded trial reports on layer coverage and gap kind instead of the all-or-nothing delivery gate
- Measure an original 12/24 external gear pair and a 12/12/36 fixed-ring planetary stage from regenerated meshes: tooth count, tip/root/pitch estimates, bore axis and centre, marker ratio, centre distance and both input directions, with same-direction, wrong-ratio, static-pose, missing-marker and non-closing-ring negative cases (`bun run cad:eval:gear`)
- Add a separate gear-pair benchmark family under `bench/gear`: a 12/24 external pair, measured tooth count/pitch/centre distance/marker ratio, one reference and five adversarial submissions, and a self-check that rejects every tampered source (`bun run bench:gear:check`)
- Add a separate slider-crank L3 benchmark family under `bench/slider`: four measured parts, crank-circle/rod-length/pin-axis checks from re-rendered meshes, full-mesh collision at five input angles, one reference and seven adversarial submissions (`bun run bench:slider:check`)
- Add a keyed five-part slider-crank task with a frozen correct and wrong removal order: the eccentric retention key must block the wrong order, and the `adversarial-key-out-of-way` case fails only that layer while motion and collision still pass
- Import the six recorded DeepSeek v4 flash model submissions from the public bench history and score them on the local six-task set as a clearly labelled replay (all 6 PASS); no new model calls or spend
- Add an external-only hidden-split harness: frozen task-set hash, path guard, aggregate-only report, and `--require-independent` fail-closed; a dev copy verifies the plumbing but no independent hidden tasks are published
- Add `bench:hidden:freeze` to validate an external hidden set, freeze its task-set hash into `hidden.json`, and refuse accidental re-freezes without `--force`
- Add a declaration-bound L4 benchmark family under `bench/l4`: seven parts, nine instances, eight quarter-turn removal operations, nine-instance motion/collision and a frozen wrong-order check that the guide locks must block
- Block a tampered L4 declaration before rendering and report the changed frozen sections (`motions` in the adversarial case) instead of measuring a different mechanism
- Add an L4.5 inline twin-piston family under `bench/twin`: six instances, one shared Y-axis crank, 180° phase, five-angle slider-position checks and 75 pairwise collision checks; it is explicitly not the V8 V-angle cross-section
- Add the six-part guided/retained A08 slider task under `bench/slider`: nine input angles, 15 pairwise collisions and a frozen wrong order that must be blocked by the front guide
- Add the L5a 90-degree V-twin cross-section under `bench/vtwin`: two banks at ±45 degrees sharing one crankpin, nine angles, 135 pairwise collisions and shared-pin slider-closure checks; it is explicitly not a complete V8
- Add `bench:all`, a unified gate that runs every public family self-check (now seven families including contract-bound declarations) and aggregates cases, references, adversarial submissions and layer coverage into `bench/matrix.json`
- Add the L4.1 contract-bound declaration family: a renamed six-part declaration passes, while missing-guide and wrong-order declarations are rejected before rendering
- Make the contract-bound declaration family usable in external hidden sets (family `declaration`); a dev copy verifies loading and scoring without claiming independence
- Add the L5b V8 phase/packaging carrier: eight cylinders in four 90-degree phase groups with one independent crankpin per cylinder, 18 instances and 765 pairwise collision checks; it is explicitly not a shared-crankshaft V8
- Add the V8 phase carrier to external hidden sets (family `v8`) and the unified eight-family gate
- Upgrade the V8 carrier to four shared crankpins with two rods per pin, while retaining the explicit no-main-shaft/not-a-complete-crankshaft boundary
- Add the epicyclic/planetary gear-train family under `bench/planetary`: fixed ring, sun input, carrier output, positive/negative poses and measured carrier/planet ratios
- Add the planetary family to external hidden sets (family `planetary`) and the unified nine-family gate
- Add a three-planet epicyclic family under `bench/planetary3`: three 120-degree planets, six parts, independent coupling checks and measured residuals
- Add the three-planet family to external hidden sets (family `planetary3`) and the unified ten-family gate
- Add a product-path bench family that calls `prepareContractAssembly` on the six-part guided declaration and scores part identity, topology, reconstruction and disassembly
- Add the product-path family to external hidden sets (family `product`) and the unified eleven-family gate
- Add a scoped eccentric-revolute fit layer to the product-path family, with a pin-clearance adversarial; main-shaft/wrist fit stations remain NOT_RUN
- Add a declared assembly-path layer to the product-path family, measured as the reverse of the declared removal sequence
- Add measured joint-frame evidence for the product eccentric fit, without promoting unmeasured joints
- Translate all public bench task prompts and notes to English; new logs, prompts and commit messages use English
- Add a product joint-offset adversarial where fit still passes but measured joint frames fail
- Lock the A001 confirmed-contract boundary with a native regression test for a multi-joint source
- Translate the product-path and threaded-fastener family documentation to English
- Serialize the native OpenSCAD suite and include the A001 contract regression test
- Refresh the twelve-family gate with the sixth product adversarial and the seven-layer product row
- Translate the planetary, three-planet and V8 family documentation to English
- Add a threaded full-withdrawal exit task and short-thread adversarial
- Refresh the twelve-family gate with the threaded exit task
- Verify the hidden thread family with both geometry and exit tasks
- Record that thread coaxiality remains NOT_RUN because the cylindrical probe rejects threaded/hex sections
- Record a passing Next.js production build on the phase branch
- Add an eccentric disk cam with a flat translating follower bench family
- Include the cam family in the external hidden split
- Refresh the full gate to thirteen families including cam
- Add a square-profile threaded-fastener family under `bench/thread`: two parts, measured pitch/hand/diameters and lead/advance over nine turns
- Add the threaded-fastener family to external hidden sets (family `thread`) and the unified twelve-family gate
- Make the external hidden-split harness family-aware (`assembly`/`gear`/`slider`/`l4`), with family-specific freezing, hashing, scoring and external L4 spec loading; dev copies verify all four dispatches without claiming independence
- Refresh the thirteen-family gate with the fitted retained-key disassembly product row: 105 cases, 318/494 observed layers, overall PASS
- Refresh the thirteen-family gate with the V8 crankcase block/bearing row: 109 cases, 339/518 observed layers, overall PASS
- Refresh the thirteen-family gate with the V8 counterweight row: 110 cases, 349/529 observed layers, overall PASS (a first attempt failed only the product family on wall-clock budgets under an oversubscribed host; the isolated rerun and a green second attempt superseded it)
- Refresh the thirteen-family gate with the cam contact-gap row: 115 cases, 378/565 observed layers, overall PASS
- Add changed-family matrix refresh (`bun run bench:refresh --family <name>`): rerun one family and merge its row into the complete matrix with recorded provenance, so a single-family bench change no longer forces a full thirteen-family rerun; full gate remains required for releases and cross-family changes
- Generate the published gate matrix and totals from `bench/matrix.json` into the README and merge checklist, with `bench:docs` / `bench:docs:check` and a unit test; the gate rows are no longer hand-copied
- Add a below-band bore-clearance decoy to the closed-bore V8 rung and document the declared demonstrator bands and their brackets; correct the stale head-band and ray-count notes (task self-check: 1 reference pass / 5 adversarial rejected)
- Optimize the benchmark workflow: local bench:test/bench:quick/bench:smoke commands, changed-family smoke by default, and a weekly parallel family matrix in CI (v8 split by task) with serial matrix publication on manual dispatch
- Re-run the thirteen-family gate on the optimized harness tree: same rows, overall PASS, about 185 family-minutes under load (the shared geometry module and BVH reuse change no benchmark verdict)
- Optimize the bench harness: shared geometry primitives with synthetic unit tests, per-part BVH reuse in the v8 collision sweep with testedPairs reporting, and CI benchmark lanes (schema tests on every PR, changed-family smoke, nightly fast lane, weekly full gate); measured 2.31x collision-phase speedup but rendering dominates gate time
- Refresh the thirteen-family gate with the tool-access product row: 125 cases, 422/618 observed layers, overall PASS
- Add a sampled tool-access product task (A08 tool-access half): a cylindrical tool must reach the removable front guide over 11 sampled positions without colliding with other instances; reference PASS 4/4, blocked-tool adversary fails only that layer
- Refresh the thirteen-family gate with the nine-pose product row: 123 cases, 415/610 observed layers, overall PASS
- Add a nine-pose source-verification product task (A08 pose coverage): nine listed slider-crank poses inside the 360-degree range are independently verified with the production protocol; reference PASS 5/5, static and wrong-radius adversaries rejected
- Refresh the thirteen-family gate with the V8 independent-throw closed-bore row: 120 cases, 404/595 observed layers, overall PASS
- Add the V8 independent-throw closed-bore rung (contract v6): eight throws on one crank with main journals between webs, a connected block with eight closed cylinder bores, and measured bore/head clearance layers; reference PASS 6/6 layers with a 0.350 mm bore gap and a 2.000 mm minimum head gap
- Add a measured cam contact-gap layer (0.18-0.22 mm) to the cam bench: the reference measures 0.200 mm and a 0.15 mm-gap decoy fails only that layer
- Refresh the thirteen-family gate with the thread coaxiality row: 114 cases, 373/558 observed layers, overall PASS (second attempt; the first failed only the product family on wall-clock budgets under a heavily loaded host)
- Add a measured thread-to-body coaxiality evidence layer to the thread bench: the reference bolt/nut measure 0.000/0.000 mm against the 0.05 mm limit, while an eccentric-nut decoy measures 0.400 mm and is rejected
- Refresh the thirteen-family gate with the V8 guide-channel row: 112 cases, 361/543 observed layers, overall PASS
- Add thin cylinder guide channels to the V8 crankcase task (contract v5) with a ray-sampled slider-to-guide clearance layer: the reference measures a 0.35 mm gap on 80 rays, while no-guide and tight-guide adversaries fail only that layer
- Add measured counterweights to the V8 crankcase task (contract v4): each throw carries a counterweight lobe on its web planes, and a new balance layer measures the opposite-sector and pin-side extents (17 mm / 10.5 mm on the reference) while a no-counterweight adversary fails only that layer
- Add a V8 crankcase block/bearing bench task (contract v3): connected block frame with two main-bearing webs and a top rail, measured bearing clearance 0.989-1.019 mm at 0 deg axis offset, and adversaries that isolate block connectivity, the bearing fit and the connected crankshaft
- Extend the retained-key disassembly product task with the three revolute fits and measured joint frames from the same declaration: the reference passes all seven scored layers at 0.395–0.405 mm measured clearance while the swapped removal order still fails only `disassembly-path`
- Add a retained-key disassembly product task: the real product path measures the declared removal order (eccentric key first) and the mirrored insertion order on rendered part meshes; the swapped-order adversarial fails only `disassembly-path`, missing insertions stay NOT_RUN
- Refresh the thirteen-family gate with the contract-driven slider-crank product row: 100 cases, 300/459 observed layers, overall PASS
- Add a contract-driven product-path slider-crank bench task: derived requirement contract, three revolute fits and joint frames, sampled rigid motion and source-driven poses; the static-source adversarial fails only `source-motion`, showing declared transforms cannot substitute for independent source re-rendering
- Refresh the thirteen-family gate with the connected-crankshaft v8 row (95 cases, 280/424 layers) and report the bench layer model over zero-cost rejudged trial candidates
- Require one connected crankshaft in the V8 phase/packaging carrier (contract v2): pins joined to main journals by webs, an exact edge-connectivity requirement on the rendered crank part, the v1 disconnected-disc reference retained as a rejected adversarial, and a self-check of 1 reference / 7 adversarial submissions
- Record every returned A07 repair proposal — including a no-op identical source, an invariant-violating candidate, an unrenderable source and an oversized reply — as an append-only attempt with exact source up to 256 KiB, byte count, SHA-256 and actual model usage; stale history keeps the digest and redacts the replayable text (issue #63)
- Reject a stored repair candidate whose bytes do not match its claimed SHA-256 or byte length, even when the event envelope hash is recomputed

### Fixed
- Report sampled rigid motion separately from source-driven motion in the trial judge: an unavailable source pose protocol no longer demotes a measured rigid sample to NOT_RUN. The regression was exposed by a zero-cost rejudge evidence diff (`bench/rejudge-diff.ts`) over a retained paid-trial candidate, which also added the added/removed/changed evidence diff to the evaluation tooling
- State six benchmark tasks in the front page and evaluation docs, matching the task set and the recorded matrix, which had said seven
- Remove a duplicated baseline section from `bench/README.md`; the two copies disagreed (5/6 versus 6/6), and the surviving copy now labels run 3 and its 0.391 CNY spend instead of run 1's 0.564 CNY
- Bind repair-proposal replay to the current Job source; a changed Job source now redacts stale candidate text instead of continuing to serve it from the saved declaration's older source hash
- Restore the integrated assembly evidence log, thirteen-family gate records, benchmark report ignore rules and unreleased changelog entries that the compatibility merge resolved to the older side

## [0.6.1.0] - 2026-12-03

### Added

- Hand off a saved removal collision on a declared guided slider-crank to measured repair. Review the candidate before applying it, then rebuild and download a version-bound assembly ZIP.
- Measure the attached guide and eccentric key in the sampled working motion.

## [0.6.0.0] - 2026-10-12

### Added
- Switch between English and Simplified Chinese in Settings → Language, with immediate updates and a saved browser preference
- Synchronize interface language across browser tabs and keep language switching available when browser storage is blocked

### Changed
- Use English by default throughout the workspace, settings, notifications, tooltips, and empty states
- Format displayed dates and times using the selected interface language

### Fixed
- Preserve composer and unsaved provider drafts while switching languages and settings tabs
- Include the required `.env` setup before database initialization in both quick-start guides (#18)

## [0.5.0.0] - 2026-08-13

### Added
- Resume timed-out CAD generation from a persisted, fingerprinted geometry plan instead of repeating completed planning work
- Use a focused SCAD coding stage that consumes approved intent, editable parameters, reviewed libraries, and relevant examples

### Changed
- Reduce phone-case coding prompt size by about 18% and require the coding model to return only the OpenSCAD artifact
- Reserve production request time for compilation, rendering, validation, and persistence while keeping local model generation unrestricted

### Fixed
- Preserve planning history across compiler-guided repair and reject cached plans whenever the request, approved interpretation, family, or parameter values change

## [0.4.2.0] - 2026-08-13

### Fixed
- Automatically send LLM-generated OpenSCAD source and real compiler diagnostics through one bounded repair pass when parsing, CGAL geometry, or an empty top-level object prevents rendering
- Preserve the latest editable SCAD and actionable validation evidence when automatic repair cannot finish, without replacing creative models with product templates
- Prevent compile-repair races from overwriting cancellation or newer work, recover only expired compile-repair leases, and retain prior repair history
- Keep serverless compile repair inside the request budget while leaving ordinary model generation without an application timeout
- Avoid paid model repair for OpenSCAD runtime, capacity, integrity, and queue failures, while preserving provider and runtime error codes

## [0.4.1.0] - 2026-08-02

### Added
- Generate arbitrary, non-template parametric OpenSCAD models through the configured LLM, including explicit generation-path metadata for freeform requests
- Configurable long-running model request timeouts with actionable timeout, authentication, rate-limit, and provider-unavailable diagnostics

### Changed
- Template generation is now opt-in demo behavior instead of a silent production fallback, so unsupported creative requests fail honestly and can be retried with a provider
- Visual repair can be launched for delivered jobs that still need visual evidence, while atomic repair leases prevent duplicate paid work
- Documentation and environment examples now describe the local-first BYO-key workflow and the freeform generation contract

### Fixed
- Preserve the original request's family classification after intent approval instead of routing internal intent IDs to unrelated templates

## [0.4.0.0] - 2026-08-01

### Added
- Ambiguity-aware CAD intake with a frozen `行星发动机模型` benchmark and explicit user approval before any generation or rendering
- Bounded model-assisted intake for requests not covered by the local intent index
- Truthful offline and real OpenSCAD WASM render benchmarks with explicit `PASS`, `FAIL`, `SKIP`, `ERROR`, and `NOT_RUN` evidence
- `bun run doctor` for local runtime, database, provider, OpenSCAD, library, and artifact readiness checks

### Changed
- Validation, visual repair, retrieval, skill loading, and prompt-memory behavior now preserve evidence boundaries and avoid unsupported success claims
- Approved interpretations remain visible and reusable across processing while unsupported requests no longer fall back to unrelated CAD templates
- Public production deployments use encrypted per-browser BYO provider keys; shared environment credentials require `API_SECRET`
- Documentation now describes AgentSCAD as a local-first, account-free parametric CAD Web App with OpenSCAD as its geometry engine

### Fixed
- Concurrent intent approvals and visual-repair requests can no longer overwrite one another or duplicate paid work
- Post-repair visual validation is rerun against rendered pixels and cannot silently downgrade to a text-only model
- Validation warnings, incomplete evidence, and operational errors retain distinct server and UI semantics
- Reprocessing restores validated intake evidence instead of repeating paid model calls, and stale artifacts are cleared before clarification

### Security
- Production fails closed for deployment-owned provider credentials unless administrative bearer access is configured
- Public visual-repair errors no longer expose filesystem paths or upstream provider details

## [0.3.3.0] - 2026-07-16

### Added
- Official checksum-pinned OpenSCAD 2026.01.12 WebAssembly rendering on Vercel
- Server-side STL mesh projection for 800×600 PNG previews when OpenGL is unavailable
- Strict OpenSCAD WASM integration tests covering standard-library models and secret isolation

### Changed
- Serverless renders use the WASM child-process boundary while local development keeps native OpenSCAD
- CAD generation guidance avoids fonts and external files unsupported by the serverless renderer
- Long-running render routes allow up to five minutes on supported Vercel plans

### Security
- OpenSCAD receives a minimal environment without provider keys, Blob tokens, or application secrets
- Untrusted SCAD is restricted to stdin-only geometry: external libraries, imports, surfaces, and fonts are rejected, while a child-process filesystem guard exposes only a fresh empty working directory
- Serverless render starts use Blob-backed atomic slots for a deployment-wide 20-per-minute ceiling; SCAD input, STL output, stderr, execution time, local concurrency, heap, and artifact size are also bounded
- Build and license audits verify the official archive, extracted runtime, GPL notice, and corresponding source commits

## [0.3.2.0] - 2026-07-16

### Added
- Durable Vercel Blob persistence for generated STL and PNG artifacts while keeping stable application URLs
- Serverless artifact lifecycle cleanup for deleted jobs, superseded renders, partial uploads, and temporary workspaces

### Changed
- Vercel rendering now uses isolated `/tmp` workspaces instead of the read-only deployment filesystem
- Artifact downloads are streamed through AgentSCAD so Blob storage paths are not exposed to users
- Serverless mesh validation and learning writes fail safely without attempting to modify the deployed application

### Fixed
- `ENOENT` failures caused by creating `/var/task/public/artifacts` during CAD generation
- Concurrent renders overwriting one another or publishing artifacts after a job was cancelled or deleted
- Internal Blob metadata leaking through public job API responses

## [0.3.1.1] - 2026-07-16

### Fixed
- Refresh the Create Job engine list whenever the dialog opens or Provider Settings change

## [0.3.1.0] - 2026-07-16

### Added
- Session-only Provider Save on Vercel, with API keys encrypted in HttpOnly browser cookies
- One-click **Clear keys** control for immediately removing provider credentials from the browser session
- Provider model recommendations grouped by flagship, balanced, fast, reasoning, vision, and code use cases
- Anthropic and Google Gemini presets through their OpenAI-compatible endpoints
- Provider catalog and model-route regression tests covering environment detection, routing IDs, metadata, and multimodal capability checks
- `CONTRIBUTING.md` with step-by-step contributor setup guide including fork workflow
- GitHub Issue templates for bug reports and feature requests
- `Prerequisites` section in README/README_CN with Node.js, Bun, and OpenSCAD install links
- OpenSCAD PATH warning: jobs stuck in `GEOMETRY_FAILED` state without renderer in PATH
- `Try Example` button in Job Composer (visible when textarea is empty, auto-fills sample prompt)
- `CONTRIBUTING.md` and `CHANGELOG.md` links in README Deeper Docs section

### Changed
- Provider connections in production are restricted to trusted HTTPS preset URLs or an operator-managed allowlist
- Next.js updated to 16.2.6 and GitHub Actions pinned to reviewed commit SHAs

### Fixed
- Restored the Provider Settings **Save** button on Vercel without sharing credentials between visitors
- Protected nested Provider API routes with route-level authorization and middleware coverage
- Blocked provider connection-test SSRF and stopped returning raw upstream error bodies

## [0.3.0] - 2026-05-02

### Added
- Progressive CAD generation pipeline: one LLM call produces structured CAD intent, modeling plan, validation targets, and library-backed OpenSCAD
- AgentSCAD standard OpenSCAD library (`openscad_lib/agentscad_std.scad`) with 11 reusable modules (mounting plates, brackets, enclosures, fasteners, ribs, hole patterns)
- Local keyword-based example retrieval (`cad_knowledge/`) — zero LLM tokens, injected into generation prompts
- Deterministic validation checks: compile (C001), bounding box match (B001), connected components (C002), through-hole count via Euler characteristic (H001)
- Validation-driven auto-repair: one LLM repair attempt on validation failure with re-render and re-validation
- User-triggered visual repair: VLM-based image analysis runs only when you click "Visual Repair" in the preview
- Benchmark suite with 14 test cases across simple/medium/hard difficulty, eval CLI (`bun run cad:eval`)
- Dockerfile (non-root user), docker-compose.yml, CI workflow (GitHub Actions)
- Memory system v3.0: structured numerical observations, append-only JSONL, pipeline-triggered writes, prompt injection defense on user SCAD content, quality feedback loop (delivery rate, repair rate)

### Changed
- Updated 21 provider presets and 50 model recommendations to current July 2026 API model IDs
- Environment-backed providers now expose qualified recommendation IDs while inactive local servers stay hidden until explicitly configured
- Provider settings now offer one-click recommended model selection
- Model dropdown in Job Composer now shows only your configured providers (not auto-detected placeholders)
- Visual validation (VLM) is no longer part of the default pipeline — runs only when you click "Visual Repair"
- SCAD repair skill now uses structured CAD intent with validation feedback for targeted fixes
- Architecture docs, skills docs, and CLAUDE.md updated for v2.0 module structure

### Fixed
- Vercel provider settings no longer attempt to write API keys into the read-only `/var/task` filesystem; production now guides users to environment-managed provider keys
- 304 duplicate React key errors from model dropdown (distinct defaultModel names for providers)
- Repair route was calling OpenSCAD render twice per repair — now reuses first render result
- Shell argument quoting in mesh validator (`--min-wall` parameter)
- Docker container now runs as non-root (`USER bun`)
- CI third-party action pinned to commit SHA for supply chain security
