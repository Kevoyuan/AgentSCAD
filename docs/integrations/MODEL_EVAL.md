# Agent-Native Execution: `model.eval`, Transactional State, and `modeling-compact`

Status: locally implemented and verified (2026-12-29)
Contract version: `model-eval/1`
Base revision: `bed9512eaea65792aa75a9a89c03002dd6a90329` (AgentSCAD `0.6.2.0`)
Branch: `feat-agent-native-execution`

For the M0 architecture map, prior worktree overlap, and baseline data, see [`AGENT_NATIVE_MAP.md`](./AGENT_NATIVE_MAP.md).

## 1. Quickstart Walkthrough

One command evaluates a parameter change, renders once in isolated staging, runs structural/dimensional/topological checks, computes the delta against the previous accepted revision, and atomically commits **only if every required check returns `PASS`**:

```bash
bun run agentscad -- model eval mounting-plate.scad --units mm --set width=80 --bbox 80,40,5 --json
```

Compact response (`3,687` UTF-8 bytes in stubbed harness run vs `10,315` bytes for the 4-call M0 sequence):
- `result.verdict`: `PASS | FAIL | NOT_RUN | ERROR`
- `result.committed`: `true` only when `verdict === "PASS"` and `commit: true`
- `result.delta`: explicit `added | deleted | modified | unchanged | unknown` changes for source, mesh, STEP, parameters, bbox, volume, triangle count, component count, genus, watertightness, and check statuses
- `result.evidenceRef`: points to the immutable manifest under `.agentscad/model-state/revisions/<revisionId>/manifest.json`
- `evidence[]`: every check verdict (`PASS`, `FAIL`, `ERROR`, `SKIP`, `NOT_RUN`, `WARN`) preserved

Read the full stored manifest (with optional source text) or roll back both metadata and geometry atomically:

```bash
bun run agentscad -- model evidence --include-source --json
bun run agentscad -- model rollback <revisionId> --json
```

Start MCP with the compact stdio-only profile (`6` tools, `6,838` bytes vs `15` tools / `14,368` bytes for `modeling`):

```bash
bun src/mcp/server.ts --profile modeling-compact --workspace "$PWD"
```

SDK usage:

```ts
import { createAgentSCAD } from "@/sdk";

const cad = createAgentSCAD({ workspace: process.cwd() });
const ev = await cad.evalModel({
  sourcePath: "mounting-plate.scad",
  units: "mm",
  values: { width: 80 },
  constraints: { expectedBbox: [80, 40, 5] },
  outputs: ["stl", "step"],
});
const full = await cad.getModelEvidence({ revisionId: ev.result?.revisionId ?? undefined });
```

## 2. Guarantees and Boundaries

- **Single geometry engine**: reuses existing `loadSource`, `writeScadParameters`, `renderScadToStl`, `renderPreviewPng`, `analyzeStlBuffer`, `checkBoundingBox`, `checkComponents`, `checkDegenerateGeometry`, `checkHoleCount`, `probeMeshValidator`, `writeStepFromStl`, and `exportWithOpenScad`.
- **No silent weakening or substitution**: `bboxToleranceMm` is capped at `3` mm (existing `B001` tolerance). Backend mismatches fail closed (`CAPABILITY_UNAVAILABLE`). Custom `minWallThicknessMm` stays `NOT_RUN` rather than silently evaluating against default Python validator limits. Required `SKIP` or `NOT_RUN` checks never produce `PASS`.
- **Immutable snapshots & atomic promotion**: `.agentscad/model-state/revisions/<revisionId>/` stores immutable source, verified dependency snapshots (`deps/<relPath>`), artifacts, and `manifest.json`. `head.json` is published atomically via sibling temp file + `fsync` + `rename` **before** mirroring `accepted/`; cache write errors never delete a committed revision. `verifyRevisionIntegrity` checks SHA-256 of both artifacts and committed `deps/` snapshots.
- **Zero-TOCTOU dependency staging & warning gate**: `resolveScadDependencies` reads transitive workspace-local `include`/`use` files once (bounded to depth 8, 64 files, 4 MB/file, 16 MB total), writes those exact hashed bytes into isolated `<staging>/src/<lexicalRelPath>` preserving nested relative paths, and rejects traversal/symlink escapes (`PATH_OUTSIDE_WORKSPACE`), non-literal directives (`INVALID_INPUT`), missing/unresolved includes (`COMPILE_FAILED`), and WASM local includes (`CAPABILITY_UNAVAILABLE`) before rendering. `C001` reuses `checkCompile` across both `warnings` and raw diagnostics, failing closed on `Can't open/find include file|library`, `Ignoring unknown module|function`, `unknown module|function|variable`, and `ERROR:` lines even when OpenSCAD exits `0` with fallback geometry.
- **Optimistic concurrency & crash recovery**: advisory exclusive `.lock` (`wx`) with PID/token-verified stale recovery, plus `expectedParentRevision` CAS check (`CONFLICT` on stale revision). `recoverStaleStaging` removes orphaned `tx-*` staging directories without touching `head.json` or `revisions/`.
- **Verified cache**: content digest binds `schemaVersion`, `contractVersion`, effective `sourceSha256`, transitive workspace-local SCAD `include`/`use` dependency SHA-256 digests, `libraryEnvHash` (`OPENSCADPATH`/`OPENSCAD_LIBRARY_PATHS`), full `runtimeIdentity` (backend, CSG backend, executable/WASM/daemon path+fingerprint+version, WASM worker/sandbox script hashes, and Python mesh validator path+script hash), normalized parameters, `units`, sorted `outputs`, canonical `constraints`, `strict`, `basename`, `compactStep`, and STEP options. Changing constraints, runtime, CSG backend, validator, or included files invalidates reuse. Cache reuse is **disabled (fail closed)** whenever runtime identity or dependencies cannot be verified (missing/unreadable binary, policy mismatch, external/unresolved `include`/`use`, non-literal directives, or depth/file cap exceeded). Traversal/symlink escapes in `include`/`use` fail with `PATH_OUTSIDE_WORKSPACE`. Any missing/corrupt cache entry or SHA-256 mismatch fails closed and triggers recomputation.
- **Separate STEP verifier**: `model.eval` handles OpenSCAD parametric models and faceted mesh-derived STEP export only. Independent analytic B-rep verification stays in `step.verify`.
- **No hidden dependencies**: zero database, Prisma, network, or LLM provider imports in direct operations.

## 3. M0 vs Final Measurements

Environment: Windows `10.0.26300` x64, `13th Gen Intel(R) Core(TM) i5-13600KF` (20 CPUs), `31.8 GB` RAM, Bun `1.3.13`.
Tokenizer: **none** (all sizes are exact UTF-8 bytes; no token count is claimed).
Local tool time only (zero LLM inference calls).

| Metric | M0 Baseline | Final | Change |
|---|---:|---:|---:|
| External tool calls (edit + render + inspect + validate) | 4 calls (`parameters.extract` + `parameters.update` + `inspect` + `validate`, no render) | 1 call (`model.eval`, includes render + delta + commit) | **-75% calls** |
| Serialized response bytes (mounting plate) | 10,315 B (4-call) / 7,752 B (single `validate`) | 3,687 B (compact cold) / 3,224 B (cache hit, stubbed harness) | **-64.3%** cold / **-68.7%** cached vs 4-call |
| MCP `modeling` vs `modeling-compact` `tools/list` | 15 tools / 14,368 B | 6 tools / 6,838 B | **-60% tools / -52.4% bytes** |
| MCP `full` vs `modeling-compact` `tools/list` | 53 tools / 47,563 B (M0) / 56 tools / 53,076 B (final) | 6 tools / 6,838 B | **-87.1% bytes** |
| Bun Node-target bundle (`splitting: true`) | — | 136 chunks / 5,699,533 B (CLI 75,416 B, MCP 771,395 B, SDK 12,033 B) | No DB/Prisma hoisted |

Note: Real native OpenSCAD render timing and WASM parity are **NOT_RUN** on this host. Native `openscad` is absent. The existing SHA-256-verified WASM runtime at `C:\Users\Kevo\Documents\ChatGPT\AgentSCAD\.openscad-runtime\openscad.js` (`29ce0da7a06d1ba5324ee832a0c9749d4f4404d08f9db72e625664f1d52a2011`, matching `config/openscad-wasm-runtime.json`) was tested read-only in pool mode, `AGENTSCAD_WASM_WORKER_POOL=0` (Manifold and CGAL), raw direct invocation with absolute and relative paths, and `--version`; **every mode failed identically with exit `1` and uncaught Emscripten exception `1126072` on Windows x64** (matching the independent report under Node v24.24.0). End-to-end `model.eval` lifecycle tests use a compiled test-local stub executable and are explicitly labelled as harness-stubbed (not real OpenSCAD geometry parity).

## 4. Doctor and Isolated Delivery Audit (M4)

- `doctorHandler` now explicitly reports:
  - `direct-stl-tx` (`PASS` offline with zero OpenSCAD, Python/OCCT, DB, or provider)
  - `openscad-backend` (required for `compile`, `render`, `rebuild`, `export`, `model.eval`)
  - `cad-python-occt` (optional interpreter check for `step.*` and `drawing.generate`; `AGENTSCAD_PROBE_DRAWING=1` for HLR import check)
- Isolated temp-dir execution (no repository cwd, no API keys, Bun-bundled `agentscad.js`, `server.js`, `index.js`):
  - CLI `inspect plate.stl --json`: exit `0`, bounds `[60, 40, 5]`
  - CLI `model eval plate.scad --json`: exit `3`, `MISSING_DEPENDENCY` (honest)
  - CLI `doctor --json`: `direct-stl-tx:PASS`, `cad-python-occt:PASS`, `image-preview:PASS`, `openscad-backend:FAIL`, `python-mesh-validator:FAIL`, `database:FAIL`, `providers:FAIL`
  - SDK `createAgentSCAD().inspect(...)`: exit `0`, `{"ok":true,"size":[60,40,5]}`
  - MCP `server.js --profile modeling-compact`: exit `0`, 6 tools (`6,838` B), `cad_inspect` `isError: false`
- Packaging blocker on this host: `node` and `npm` are not installed in PATH, so `scripts/package/build-distribution.ts`'s `npm pack` `.tgz` step could not be run on this machine. All unaffected Bun bundling and isolated temp-dir runtime checks passed.

## 5. Prior Worktree Overlap (`feat-drawing-verification-loop`, untouched)

Shared files modified minimally and additively:
- `src/lib/core/contracts/operations.ts` (3 new operation entries)
- `src/lib/core/registry.ts` (3 static direct handler entries)
- `src/lib/core/auth/scopes.ts` (3 scope entries)
- `src/mcp/tools.ts` (3 tool names, `model.evidence` read-only, stdio-only `modeling-compact` profile)
- `src/cli/agentscad.ts` (`model` command branch + boolean flags)
- `src/cli/guide.ts` (3 guide entries)
- `src/sdk/index.ts` (3 typed methods + result type exports)
- `agent-skills/agentscad/SKILL.md` (1 table row linking `references/model-eval.md`)

Isolated new files (no overlap):
- `src/lib/core/contracts/model-eval.ts`
- `src/lib/core/direct/model-delta.ts`
- `src/lib/core/direct/workspace-tx.ts`
- `src/lib/core/direct/model-eval.ts`
- `src/lib/core/direct/__tests__/model-eval.test.ts`
- `src/mcp/__tests__/modeling-compact.test.ts`
- `agent-skills/agentscad/references/model-eval.md`
- `scripts/eval/measure-agent-native.ts`
- `docs/integrations/AGENT_NATIVE_MAP.md`
- `docs/integrations/MODEL_EVAL.md`

## 6. Codex Usage and Review Evidence

- **Worker 1 (`workspace-write` attempt)**: Codex CLI `0.180.0`, model `gpt-6.3-astra`, effort `low`, session `01a2c359-6eb8-7ab3-97dc-90e3beb0ab5d`. Blocked by Windows Codex sandbox/trust policy (`feat-agent-native-execution` not in trusted projects); 0 files written, no bypass attempted.
- **Independent diff review (`read-only`)**: Codex CLI `0.180.0`, model `gpt-6.3-astra`, effort `low`, ephemeral session (log in step 142). Identified 8 real issues (unforwarded `minWallThicknessMm`/`maxDimensionMm`, required `SKIP` fallthrough, post-head cache error deleting revision, `accepted/` symlink check, `readRevisionSource` symlink check, stale-lock token re-check, missing `basename`/`compactStep` in cache digest, `head.json` vs `accepted/` publish order). All 8 were fixed and re-verified with `typecheck`, scoped `eslint`, and unit/e2e tests.
- No remote push, PR, merge, publish, deploy, or benchmark upload was performed.
