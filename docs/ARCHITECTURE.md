# AgentSCAD Architecture

AgentSCAD is a local-first, open-source parametric CAD web app. The default author/user flow has no account system: run the app, configure a model provider and API key, create jobs, and keep the job database, artifacts, and provider configuration on the local machine.

It is organized as an LLM-assisted CAD pipeline rather than a single prompt demo. Markdown skills guide model behavior; OpenSCAD is the core CAD execution engine; deterministic code owns side effects and measurable evidence.

## Stack

- **Frontend**: React 19 + Next.js 16 App Router + Tailwind CSS v4 + Shadcn UI
- **Backend API**: Next.js Route Handlers
- **Persistence**: SQLite and local artifacts by default; PostgreSQL and Vercel Blob are supported for the secondary hosted deployment mode
- **Runtime CAD dependency**: native OpenSCAD CLI locally, or the checksum-pinned official OpenSCAD WebAssembly Node CLI in serverless deployments

## Responsibility Boundaries

| Component | Responsible for | Must not be treated as |
|---|---|---|
| LLM + skills | Request interpretation, OpenSCAD generation/repair, chat, optional visual judgment | The source of truth for whether geometry compiled, is manifold, or meets measured dimensions |
| OpenSCAD | Compiling the generated program and producing actual geometry | Semantic proof that the result matches the user's intent |
| Deterministic validators | Compile/render status and supported measurable mesh/manufacturing checks | A complete aesthetic, functional, or user-acceptance evaluation |
| Human/user | Clarifying ambiguous intent and accepting or rejecting the result | An outcome that can be inferred from `DELIVERED` |

Model requests go to the configured provider. Product and standards lookups can also trigger external research. Include `no web` or `不联网` to skip research. This still allows model calls. AgentSCAD itself does not require user registration, cloud object storage, or a multi-tenant account service.

## Repo Mental Model

| Layer | What it owns | Where to look |
|---|---|---|
| Agent workflow | Job state machine, retries, SSE progress, automatic workspace refresh | `src/lib/pipeline/`, `src/app/api/jobs/[id]/process/route.ts`, `src/app/api/cron/route.ts` |
| Skills | CAD reasoning contracts, repair strategy, validation review, library usage policy | `skills/scad-*`, `skills/RESOLVER.md` |
| Tools | Deterministic render, validation, SCAD sanitization, parameter extraction, artifact IO | `src/lib/tools/`, `scripts/validate_stl.py` |
| Repair | Validation-driven repair and optional visual feedback | `src/lib/repair/`, `src/app/api/jobs/[id]/repair/route.ts`, `src/app/api/jobs/[id]/visual-repair/route.ts` |
| Validation | Compile, bbox, component, hole count, mesh checks | `src/lib/validation/`, `src/lib/mesh-validator.ts`, `src/lib/visual-validator.ts` |
| Retrieval | Ranked local example/pattern retrieval for generation prompts, driven by the `cad_knowledge/retrieval-index.json` alias table | `src/lib/retrieval/`, `cad_knowledge/` |
| Std Library | Reusable OpenSCAD modules (plates, brackets, enclosures, fasteners) | `openscad_lib/agentscad_std.scad`, `openscad_lib/README.md` |
| Memory | Job state, version history, artifacts, browser references and experimental learned patterns | `src/components/cad/workspace/design-memory.ts`, `prisma/schema.prisma`, `src/lib/version-tracker.ts`, `src/lib/improvement-analyzer.ts` |
| Workspace UI | CAD viewport, job queue, Composer, execution trace and parameter editing | `src/components/cad/`, `src/app/` |
| Headless core | Operation registry, contracts, shared response envelope, workspace path resolution and exit codes | `src/lib/core/` |
| Headless entry points | CLI, MCP stdio server and SDK over the same core operations | `src/cli/agentscad.ts`, `src/mcp/server.ts`, `src/sdk/index.ts` |
| Assembly checks | Eight deterministic assembly operations over supplied STL meshes, with no rendering | `src/lib/core/assembly/` |
| Knowledge | Read-only skills and design cases resolved from the engine corpus | `src/lib/core/knowledge/` |

## Headless interfaces

The web app is not the only caller. `src/lib/core/` owns the operation registry, the
contract types, the shared response envelope and workspace path resolution. The CLI, the
MCP stdio server and the TypeScript SDK each call the same core operation through
`runOperation` and return the same envelope, so the same operation and evidence rows
reach a terminal, an MCP client and in-process code.

| Interface | Entry point | Run it |
|---|---|---|
| CLI | `src/cli/agentscad.ts` | `bun run agentscad` |
| MCP stdio server | `src/mcp/server.ts` | `bun run agentscad:mcp` |
| SDK | `src/sdk/index.ts` (`createAgentSCAD`) | import from a checkout |

They run from a checkout under Bun. Direct, assembly and knowledge operations need no
database, no network, no model call and no browser. The assembly group
(`src/lib/core/assembly/`) is a set of deterministic checkers over supplied STL meshes
and renders nothing. The knowledge group (`src/lib/core/knowledge/`) is read-only and
resolves skills and design cases from the engine installation root, never from the
caller's workspace or the current directory; `AGENTSCAD_KNOWLEDGE_ROOT` relocates the
corpus. See [CLI](./integrations/CLI.md), [SDK](./integrations/SDK.md),
[MCP](./integrations/MCP.md) and [security boundaries](./integrations/SECURITY.md).

## Runtime Workflow

The [Composer](../src/components/cad/workspace/composer-intent.ts) routes questions, checks and repairs separately from design submissions. Parameter edits rebuild an existing design. Expand the execution trace above the Composer to inspect tool activity.

```mermaid
flowchart LR
  A["New design"] --> B["Local intent and routing"]
  B -->|supported primitive| D["Local source"]
  B -->|ambiguous| R["Human review"]
  B -->|staged| M["Bounded model intake"]
  M -->|ambiguous| R
  M -->|ready or fallback| C["Generation"]
  B -->|resolved or combined| C
  C --> E["Render and validate"]
  D --> E
  E -->|passes required checks| G["Deliver artifacts"]
  E -->|failure with budget| H["Repair and recheck"]
  H --> E
  E -->|unresolved| R
```

[Routing](../src/lib/pipeline/cad-agent-runtime.ts) can combine interpretation and generation for a dimensioned request with no indexed match or extra constraints. Complex unknown requests can use a separate intake call. Eligible research runs before model intake. The runtime checks cancellation, tracks attempts and emits tool events for the [registered tools](../src/lib/pipeline/cad-tool-registry.ts). The job runner persists state and can reuse a matching plan checkpoint.

At runtime, `executeCadJob()` owns the state transitions:

| Stage | State / step | What happens |
|---|---|---|
| Intake | `NEW` / `intent_analyzed` | Inspect the local index and validate any model intake output. Any supported ambiguity moves to `HUMAN_REVIEW` / `intent_clarification_required` before generation or rendering. |
| Intent approval | `HUMAN_REVIEW` → `NEW` | `POST /api/jobs/{id}/intent` validates a candidate, stores the explicit user approval, and lets the UI resume the same job. |
| Generation | `NEW` / `generating_llm` | Use local source for supported primitives or generate SCAD with the selected skills and request evidence. |
| Source of truth | `SCAD_GENERATED` | Persist `scadSource`, `cadIntentJson`, `modelingPlanJson`, `validationTargetsJson`, parameter schema/values. |
| Rendering | `RENDERED` or `GEOMETRY_FAILED` | Run native OpenSCAD or the isolated WASM child process, then publish STL + PNG under `/artifacts/{jobId}/`. |
| Repair | `REPAIRING` | Use validation feedback to select a repair strategy, then render and validate again within the retry budget. |
| Validation | `VALIDATED` or `HUMAN_REVIEW` | Deterministic checks: compile (C001), bbox (B001), components (C002), hole count (H001), mesh (R001-3). Optional visual feedback (V001) is advisory. |
| Delivery | `DELIVERED` | Mark pipeline completion and expose final STL, preview, SCAD, and report paths. This is artifact availability, not semantic acceptance. |

## Runtime Contracts

The HTTP process route is intentionally thin. `src/app/api/jobs/[id]/process/route.ts` validates request state and streams SSE frames, while `src/lib/pipeline/execute-cad-job.ts` owns the current runtime state machine.

Shared tools under `src/lib/tools/` handle rendering, validation, SCAD sanitization, OpenSCAD library resolution, artifact IO, and parameter extraction.

On Vercel, the official OpenSCAD WASM Node CLI runs as a separate child process
with a minimal environment, bounded memory/time/output, a fresh empty working
directory, and host filesystem access denied. It produces binary STL on
standard output; AgentSCAD projects that mesh into the PNG preview. Native
development continues to use `OPENSCAD_BIN` or `openscad`.

## Realtime Updates

Active generation progress is streamed to the browser through SSE. The broader workspace uses lightweight polling to keep job lists current without a separate realtime service.

Automatic repair defaults to one attempt. Set `AGENTSCAD_MAX_AUTO_REPAIRS` to 0 to disable it or choose a budget up to 60. Repeated failures can trigger a revised repair instruction. Unresolved validation issues can require human review.

Visual Repair is available on request. With `AGENTSCAD_AUTO_VISUAL_REPAIR=1`, the pipeline can also run an advisory visual probe and use one visual feedback turn within the repair budget. The visual judge first receives the request and one bounded, labelled 2x2 contact sheet rendered from the exact STL, not SCAD source or generation rationale. The report binds source, STL, per-view and sheet SHA-256 values. Each issue must cite camera, location, confidence and ambiguity. Low confidence or an unlocalized issue triggers one bounded second call with the four independent images. A second unresolved result becomes a manual-review failure and cannot propose a repair. After a visual repair the same review policy evaluates the repaired STL before reporting the result.

`GET /api/jobs/{id}/visual-review/sheet` rebuilds the current sheet without a model call or job mutation. Its PNG response repeats the source, STL, sheet and combined evidence hashes in headers. The Checks panel exposes this view after a visual-repair report exists; client code must treat the image as bounded review input and keep side/location ambiguity `NOT_RUN` until separate views or deterministic measurement resolve it.

## Persistence and Isolation

`JobOutcome` is a separate append-only ledger of what the user did with a result —
`accepted`, `rejected`, `user_edited`, `exported` — plus a strict summary where
`taskSucceeded` is true only when the most recent decision is `accepted`. Edits and
exports are process signals and are never counted as success. The ledger never feeds
prompts, so a noisy or wrong event cannot contaminate generation. Read it at
`GET /api/jobs/{id}/outcome`; record an explicit decision at
`POST /api/jobs/{id}/outcome`.

| Deployment | Jobs/history | Artifacts | Provider settings |
|---|---|---|---|
| Local/default | Prisma SQLite | Local filesystem | `.agentscad/providers.json` in the checkout; contains API keys and should not be shared or committed |
| Vercel/hosted | PostgreSQL through the generated Prisma schema | Vercel Blob | Encrypted HttpOnly browser-session cookie when `PROVIDER_SETTINGS_SECRET` is configured; otherwise provider settings are read-only and no shared credential is used in public mode |

There is no account/organization model. Without `API_SECRET`, production browser access is limited to same-origin requests, jobs are scoped with an HttpOnly browser-session token, and environment/file-backed provider credentials are disabled. Public hosted use therefore requires encrypted per-browser BYO keys through `PROVIDER_SETTINGS_SECRET`. This is lightweight isolation for a local/simple hosted app, not an identity or tenancy system. `API_SECRET` is an optional bearer-token administrative access path for private deployments that intentionally use shared environment providers.

## Evaluation and Memory Status

- The offline evaluator records tagged `PASS|FAIL|SKIP|ERROR|NOT_RUN` evidence and never promotes unexecuted geometry checks. It directly exercises the shared deterministic intake analyzer but does not call an LLM or OpenSCAD. The separate real-render benchmark proves only its named compile/STL/bbox/PNG facts; neither mode implies model or semantic quality. See [Benchmarking](./BENCHMARK.md).
- Static skills/examples are reviewed knowledge. Unmatched retrieval returns honest empty design context. The append-only learned-observation path is experimental and global to a checkout; prompt injection is off by default and cannot run in production. See [Memory](./MEMORY.md).
- `DELIVERED`, deterministic validation, optional visual judgment, and explicit user acceptance are separate evidence levels and should remain separate in future schemas and reports. `JobOutcome` now carries the acceptance level as events rather than inferring it from a pipeline state.

## Related Docs

- [Development and CI](./DEVELOPMENT.md)
- [Benchmarking](./BENCHMARK.md)
- [Memory](./MEMORY.md)
- [Skills](./SKILLS.md)
- [OpenSCAD libraries](./OPENSCAD_LIBRARIES.md)
- [Troubleshooting](./TROUBLESHOOTING.md)
