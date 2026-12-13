# Worked examples

Every command below runs from a checkout under [Bun](https://bun.sh) and needs OpenSCAD on
`PATH` (or `OPENSCAD_BIN`). Direct, assembly and knowledge operations need no database, no
network, no credential and no model call. Managed job examples are listed separately because
they need a generated Prisma client and, for `job.process` / `job.repair`, a model provider.

## 1. Render your own source and read the measurements

```bash
bun run agentscad -- render model.scad --out out --json
bun run agentscad -- inspect out/model.stl --json
bun run agentscad -- validate out/model.stl --json
```

`render` writes the STL and a PNG preview and refuses to replace an existing file without
`--overwrite`. `inspect` reports mesh measurements only and emits no evidence row.
`validate` returns `success: true` with a `FAIL` evidence row when a rule measured a
failure: a completed check that failed is not a tool error.

## 2. Change a dimension and prove the geometry changed

```bash
bun run agentscad -- parameters model.scad --json
bun run agentscad -- edit model.scad --set width=100 --out model-100.scad
bun run agentscad -- rebuild model-100.scad --out out --json
bun run agentscad -- inspect out/model-100.stl --json
```

Evidence from the previous version never certifies the new artifact: re-run `validate`.

## 3. Verify an assembly from supplied meshes

```bash
bun run agentscad -- verify --spec examples/verify/two-part-hinge/verify.json --out report.json --json
bun run agentscad -- assembly collision examples/verify/two-part-hinge/verify.json --json
bun run agentscad -- assembly motion examples/verify/two-part-hinge/verify.json --json
```

The specification and the STL files are measured as supplied; nothing is compiled or
rendered. Sampled poses and sampled stations stay sampled evidence, and without a
user-confirmed requirement contract the requirements layer stays `NOT_RUN`.

## 4. SDK

```ts
import { createAgentSCAD } from "@/sdk"; // from a checkout; "agentscad/sdk" in the package

const cad = createAgentSCAD({ mode: "local", workspace: "./workspace" });

const rendered = await cad.render({ source: "model.scad", outputDirectory: "out" });
const inspection = await cad.inspect({ mesh: rendered.artifacts.stl });
const validation = await cad.validate({ mesh: rendered.artifacts.stl });
```

Every call returns the shared envelope; `validation.evidence` carries the states.

## 5. MCP

```json
{
  "mcpServers": {
    "agentscad": {
      "command": "bun",
      "args": ["run", "agentscad:mcp", "--", "--workspace", "/absolute/path/to/workspace", "--profile", "modeling"]
    }
  }
}
```

Profiles: `core` 5, `modeling` 14, `verification` 18, `agent` 28, `full` 52 tools.
See [MCP.md](./MCP.md).

## 6. Knowledge and design memory

```bash
bun run agentscad -- skills list --json
bun run agentscad -- cases search hinge --limit 5 --json
bun run agentscad -- cases apply <case-id> --json
bun run agentscad -- memory export --out memory.json --json
```

Skills and cases are read from the engine installation root, never from the caller's
workspace; `AGENTSCAD_KNOWLEDGE_ROOT` relocates the corpus and a missing corpus is
`CAPABILITY_UNAVAILABLE` (exit 3). `cases apply` returns a deterministic brief, not geometry.

## 7. Managed jobs (database and provider required)

```bash
bun run agentscad -- create "Design a parametric mounting bracket" --json
bun run agentscad -- job list --json
bun run agentscad -- job status <id> --json
bun run agentscad -- job run <id> --json
bun run agentscad -- job artifacts <id> --json
bun run agentscad -- evidence <id> --json
```

`job run`, `job repair` and `job visual-repair` call a model provider; they are wrapped
exactly as the HTTP routes do and were not executed against a provider in this environment.
`accept` / `reject` always send `confirm: true` (the CLI sets it; the SDK and MCP require it
explicitly) and record `recordedBy: external-agent`; an external agent must not record
acceptance on behalf of the user.

## Exit codes

0 ok · 1 execution failure · 2 invalid input · 3 missing dependency · 4 compile or render
failure · 5 validation failure · 6 missing evidence in strict mode · 7 timeout · 8
authentication · 9 cancelled · 10 clarification required.

## Verification status

The operation names, flags and exit codes above were checked against `src/cli/agentscad.ts`,
`src/lib/core/contracts` and `src/mcp/tools.ts` in this session, and the headless unit
regressions pass (284 tests across `src/lib/core`, `src/sdk`, `src/cli`, `src/mcp`). The
OpenSCAD-backed runs of examples 1–3 were **not** re-executed in this session; earlier
sessions recorded them in [AGENT_INTEGRATION.md](../AGENT_INTEGRATION.md) section 8.
