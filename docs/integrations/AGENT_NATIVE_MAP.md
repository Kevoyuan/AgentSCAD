# Agent-Native Execution Map and M0 Baseline

Status: M0 baseline recorded (2026-12-29)
Base revision: `bed9512eaea65792aa75a9a89c03002dd6a90329` (AgentSCAD `0.6.2.0`)
Branch: `feat-agent-native-execution`

Reference design only (no runtime dependency, no copied code):
- Sculta architecture, benchmarks, and language/format docs. Historical comparisons in external docs are not AgentSCAD performance claims.

## 1. Existing Architecture Map

| Area | Path | Key Symbols / Contracts | Current Behavior & Gaps |
|---|---|---|---|
| Operation contracts | `src/lib/core/contracts/operations.ts` | `schemas`, `OPERATIONS`, `jsonSchemaForOperation`, `parseOperationInput` | Single Zod source of truth for CLI/MCP/SDK/HTTP. No one-call edit+render+inspect+validate+export operation; no delta-first revision contract. |
| Handler table | `src/lib/core/registry.ts` | `DIRECT_HANDLERS`, `LAZY_HANDLERS`, `IMPLEMENTED_OPERATIONS`, `getHandler` | Direct ops are static imports (no DB/LLM/network). Lazy ops dynamically load `runtime/operations`, `assembly`, `knowledge`, `jobs`, `watch`. |
| Shared runner | `src/lib/core/run-operation.ts` | `runOperation`, `stageForOperation` | Validates input, applies timeout/AbortSignal, wraps outcomes in `AgentScadResponse`. No per-operation render deduplication or transactional commit. |
| Direct CAD handlers | `src/lib/core/direct/*.ts` | `compileHandler`, `renderHandler`, `rebuildHandler`, `inspectHandler`, `validateHandler`, `previewHandler`, `extractParametersHandler`, `updateParametersHandler`, `exportHandler` | Each step is a separate external call. `rebuild` updates params + renders STL/PNG but does not run `inspect`, `validate`, constraint checks, delta computation, STEP/multi-format export, or atomic commit/rollback. `validate` duplicates `checks[]`, `report`, and `evidence[]` (~7.7 KB per call). |
| Renderer & cache | `src/lib/tools/scad-renderer.ts` | `renderStl`, `renderNativeStl`, `renderPng`, `validateGeneratedScadSource`, `validatedStlCache` | Process-local in-memory cache keyed by `mode:csgBackend:scadSource` (max 16 entries / 64 MB). `takeValidatedStl` consumes once; no cross-invocation persistent verified cache, no constraint/output digest binding, no artifact hash check on reuse. |
| Daemon / backend | `src/lib/tools/openscad-daemon-runtime.ts`, `src/lib/tools/openscad-backend.ts` | `shouldUseOpenScadDaemon`, `usesOpenScadWasm`, `resolveCsgBackend` | Selects WASM / daemon / native; `auto` CSG probes native `--help` once. |
| Workspace boundary | `src/lib/core/workspace/paths.ts`, `src/lib/core/workspace/files.ts` | `resolveWorkspacePath`, `workspaceRelative`, `assertTargetsWritable`, `sha256Of`, `artifactRefFor` | Canonicalizes symlinks and rejects `..` / external paths (`PATH_OUTSIDE_WORKSPACE`). Refuses overwrite without explicit `overwrite: true`. |
| Runtime probes & doctor | `src/lib/core/runtime/probe.ts`, `src/lib/core/runtime/operations.ts`, `scripts/doctor.ts` | `probeRuntime`, `doctorHandler`, `capabilitiesHandler`, `toolsListHandler`, `toolsSchemaHandler` | `doctorHandler` reports OpenSCAD, sharp, Python mesh validator, knowledge corpus, DB, and providers. Does not clearly separate offline direct STL/tx capability from OpenSCAD render or CAD Python/OCCT (`AGENTSCAD_CAD_PYTHON`) capability. |
| MCP layer | `src/mcp/tools.ts`, `src/mcp/step-plan-discovery.ts`, `src/mcp/server.ts` | `PROFILES`, `TOOL_NAMES`, `stdioOperations`, `createAgentScadMcpServer`, `thinStepInput`, `registerStepPlanDiscovery` | Profiles: `core`, `modeling` (15 tools), `verification` (19), `agent`, `full` (53), plus stdio-only `cad-import` (15) and `cad-import-thin` (16). No compact modeling/eval/delta/evidence profile. |
| CLI | `src/cli/agentscad.ts`, `src/cli/guide.ts` | `buildInput`, `parseArgs`, `emit`, `USAGE`, `guide` | Shared envelope and exit codes 0-10. No `model eval` / `model evidence` / `model rollback` subcommands. |
| SDK | `src/sdk/index.ts` | `createAgentSCAD`, `AgentSCAD`, `unwrap`, `exitCode` | Thin typed wrapper around `runOperation`. |
| Packaging & reachability | `scripts/package/build-distribution.ts`, `scripts/ci/import-reachability.ts` | `buildDistribution`, `BUNDLE_EXTERNALS`, `analyse` | Builds Node.js `.tgz` with `splitting: true` so `@prisma/client` stays lazy. 894 modules scanned; 432 reachable from product entries; 34 unwired (2 config/CI-referenced, 17 doc-only, 15 unreferenced in `scripts/eval/` and `src/types/`). |
| Agent skill | `agent-skills/agentscad/SKILL.md`, `references/*.md` | Skill table + on-demand references | No compact `model-eval` reference yet. |

## 2. Prior Worktree Overlap (`feat-drawing-verification-loop`, read-only)

Do not modify, merge, or cherry-pick `feat-drawing-verification-loop` (`5200136..ce91831`).
Expected shared-file integration points (kept minimal and additive in this branch):

- `src/lib/core/contracts/operations.ts`
- `src/lib/core/registry.ts`
- `src/lib/core/auth/scopes.ts`
- `src/mcp/tools.ts`
- `src/cli/agentscad.ts`
- `src/cli/guide.ts`
- `src/sdk/index.ts`
- `agent-skills/agentscad/references/` (new file `model-eval.md`, minimal link in `SKILL.md`)

All new logic lives in isolated files:
- `src/lib/core/contracts/model-eval.ts`
- `src/lib/core/direct/model-delta.ts`
- `src/lib/core/direct/workspace-tx.ts`
- `src/lib/core/direct/model-eval.ts`
- `scripts/eval/measure-agent-native.ts`
- `docs/integrations/AGENT_NATIVE_MAP.md`
- `docs/integrations/MODEL_EVAL.md` (added with M1-M4 delivery)

## 3. Minimal Change List

- **M1**: Add additive, versioned `model.eval` (`contractVersion: "model-eval/1"`) reusing existing source loading, parameter writing, STL/PNG rendering, mesh inspection, deterministic validation checks, and STEP/OpenSCAD export. Wire CLI (`agentscad model eval`), SDK (`evalModel`), and MCP (`cad_model_eval`).
- **M2**: Add workspace-scoped immutable snapshot store (`.agentscad/model-state/`), isolated staging, atomic promote on required `PASS` only, optimistic concurrency guard (`expectedParentRevision`), content-digest cache with hash verification (fail closed on corrupt/missing cache or changed constraints), delta-first observation (`unchanged`/`added`/`deleted`/`modified`/`unknown`), full evidence readback (`model.evidence`), and atomic metadata+geometry rollback (`model.rollback`).
- **M3**: Add stdio-only MCP profile `modeling-compact` exposing only distinct eval/evidence/rollback/inspect/discovery tools with compact descriptions and explicit version. Add `agent-skills/agentscad/references/model-eval.md`.
- **M4**: Improve capability-specific `doctor` output (distinguishing offline direct STL/tx, OpenSCAD render, and CAD Python/OCCT). Audit import reachability, bundle output, and isolated temp-dir execution; record exact host packaging blockers honestly.

## 4. M0 Baseline Measurements

Environment:
- Host: Windows `10.0.26300` x64, `13th Gen Intel(R) Core(TM) i5-13600KF` (20 logical CPUs), `31.8 GB` RAM
- Runtime: Bun `1.3.13`
- Revision: `bed9512eaea6`
- Command: `bun scripts/eval/measure-agent-native.ts`
- Tokenizer: **none** (all sizes reported as exact UTF-8 bytes; no token count claimed)
- Repetitions: 1 cold + 5 warm runs per lightweight workflow
- Host toolchain gaps: `openscad` not on PATH; `.openscad-runtime/openscad.js` absent; `node`/`npm` not on PATH; Python mesh validator absent; Prisma client not generated; 0 LLM providers configured. (CAD Python for `drawing.generate` was detected via `cli.test.ts`.)

### Workflow Measurements (M0)

| Fixture / Workflow | Tool Calls | Input Bytes | Result Bytes | Cold (ms) | Warm Median (ms) | Warm Range (ms) | Backend Calls | Verdict / Evidence |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| `mounting-plate:multi-call-no-render` (`parameters.extract` + `parameters.update` + `inspect` + `validate`) | 4 | 183 | 10,315 | 11.831 | 2.089 | 1.845–2.323 | 0 | `B001:PASS C002:PASS B002:SKIP H001:SKIP R001-R003:NOT_RUN` |
| `spacer:validate` (OD 20 / ID 10 / H 8, genus=1) | 1 | 74 | 7,752 | 3.242 | 1.186 | 1.069–1.443 | 0 | `B001:PASS C002:PASS B002:SKIP H001:PASS R001-R003:NOT_RUN` |
| `bracket:validate-synthetic-multibox` (non-unioned 2-box L-bracket) | 1 | 82 | 7,743 | 0.872 | 0.643 | 0.618–0.698 | 0 | `B001:PASS C002:PASS B002:SKIP H001:SKIP R001-R003:NOT_RUN` |
| `mounting-plate:invalid-dimension` (expected `[100,40,5]`) | 1 | 58 | 7,910 | 0.692 | 0.606 | 0.546–0.860 | 0 | `B001:FAIL C002:PASS B002:SKIP H001:SKIP R001-R003:NOT_RUN` |
| `malformed-scad:compile` | 1 | 31 | 589 | — | — | — | 0 | `FAILED / MISSING_DEPENDENCY` (honest missing OpenSCAD) |
| `model-eval:probe` | 1 | 130 | 1,388 | — | — | — | 0 | `FAILED / INVALID_ARGUMENTS` (not yet implemented) |

Note: Local tool elapsed time only; no LLM inference calls were made.

### MCP `tools/list` Payload Size (M0)

| Profile | Tool Count | Serialized `tools/list` Bytes (UTF-8) |
|---|---:|---:|
| `core` | 5 | 2,808 |
| `modeling` | 15 | 14,368 |
| `verification` | 19 | 19,524 |
| `cad-import` | 15 | 105,077 |
| `cad-import-thin` | 16 | 47,101 |
| `full` | 53 | 47,563 |
| `modeling-compact` | — | Not yet implemented |

### Baseline Test Notes (Host Environment)

- `src/lib/core/__tests__/direct.test.ts`: 30 pass, 2 fail on Windows (`fs.symlink` `EPERM` without Developer Mode; `#!/bin/sh` fake renderer cannot spawn on Windows).
- `src/mcp/__tests__/thin-import.test.ts`: 1/1 pass.
- `src/cli/__tests__/cli.test.ts`: `drawing generate --auto` passed (real Python/OCCT HLR detected); POSIX shebang fake runner tests exited 3 on Windows.
- `src/lib/core/__tests__/overwrite.test.ts`: overwrite conflict guards pass on core/SDK/MCP/CLI; CLI authorised render test failed because no OpenSCAD backend is installed.
