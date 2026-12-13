---
name: agentscad
description: Use AgentSCAD as a headless CAD engine from a coding agent. Compile, render, inspect, validate, rebuild and export OpenSCAD models (STL, PNG, STEP), extrude DXF or SVG drawings, verify supplied assembly meshes with deterministic checks, and search the engine's skills and design cases. Zero model calls in direct, assembly and knowledge mode.
---

# AgentSCAD headless CAD

AgentSCAD is a local CAD engine you drive from the terminal or through MCP. You write
OpenSCAD; it compiles, renders, measures, validates and exports. Direct operations make
**zero model calls** and need no database, browser or network.

## Start here

```bash
bun run agentscad -- doctor --json                      # what is installed and available
bun run agentscad -- tools list --implemented-only --json   # what you can call
bun run agentscad -- schema render --json               # exact input schema of one operation
```

## Default workflow

```bash
bun run agentscad -- compile model.scad --json                 # does it compile, any diagnostics
bun run agentscad -- render model.scad --out out --json         # STL + PNG, real geometry
bun run agentscad -- inspect out/model.stl --json               # bounds, topology, components
bun run agentscad -- validate out/model.stl --bbox 40,20,30 --json   # measured checks
bun run agentscad -- edit model.scad --set width=40 --out wide.scad --json
bun run agentscad -- rebuild wide.scad --out out --json         # re-render after a change
bun run agentscad -- export wide.scad --format stl,step --out out --json
```

Prefer direct mode: you already write OpenSCAD, so do not spend a nested model call.

## Reading a response

Every interface returns the same envelope. `success: true` means the operation ran and
produced a result. It is **not** a geometry verdict.

- `evidence[]` carries the verdicts: `PASS`, `FAIL`, `ERROR`, `SKIP`, `NOT_RUN`, `WARN`.
- `NOT_RUN` and `SKIP` are not passes. Say what was not measured.
- The exit code is the machine verdict: 0 ok, 1 execution failure, 2 invalid input,
  3 missing dependency, 4 compile or render failure, 5 validation failure,
  6 missing evidence in strict mode, 7 timeout, 8 auth, 9 cancelled, 10 clarification.
- `artifacts[].path` is relative to the workspace and carries a SHA-256.

## Rules that keep your claims honest

- A mesh measurement describes the mesh, not the intended part and not a manufactured
  object.
- A sampled check is sampled. Report the scope that the evidence entry states.
- Never overwrite a user file: `export`, `preview` and `edit` refuse an existing
  target unless you pass `--overwrite`.
- Paths are resolved inside the workspace. `..` and symlinks that leave it are refused.

## Assembly checks

Assembly operations are deterministic checkers over STL meshes you already have. They
render nothing and make no model call.

```bash
bun run agentscad -- verify --spec verify.json --out report.json --json
bun run agentscad -- verify-bundle assembly.zip --json
bun run agentscad -- assembly inspect verify.json --json
bun run agentscad -- assembly collision verify.json --json
bun run agentscad -- assembly clearance verify.json --connection hinge --min 0.2 --max 0.4 --json
bun run agentscad -- assembly motion verify.json --connection hinge --motion-steps 5 --json
bun run agentscad -- assembly removal verify.json --connection hinge --json
bun run agentscad -- assembly tool-access verify.json --json
```

Every assembly command also takes `--parts-dir <dir>` and `--part id=path`. `verify` is
a summary by default; `--detail full` adds the manifest, identity, kinematics,
reconstruction and fit rows. `--out` writes a `verify-report` artifact and refuses an
existing file without `--overwrite`. `--strict` exits 6 while a `NOT_RUN` row exists.

- A measured `FAIL` is a completed check with a `FAIL` row, not an error.
- `assembly inspect` reports the declaration and which part files are available; it
  emits no evidence.
- Sampled poses and sampled stations are samples, not continuous or physical evidence.
- `NOT_RUN` is never promoted. Without a confirmed requirement contract the requirements
  layer stays `NOT_RUN`.
- `verify-bundle` checks archive internal consistency only. It does not authenticate who
  produced the archive and does not recompute geometry.
- The checkers are synchronous CPU work, so `--timeout` takes effect at the next stage
  boundary, not mid-check.

## Knowledge (read-only)

```bash
bun run agentscad -- skills list --json
bun run agentscad -- skills show <name> --json
bun run agentscad -- cases search <query> --limit 5 --json
bun run agentscad -- cases show <id> --json
```

Skills and cases come from the engine installation root, not your workspace;
`AGENTSCAD_KNOWLEDGE_ROOT` relocates the corpus. Results carry
`knowledgeSource: "engine" | "env"` and paths relative to that root, case text is
`untrusted: true`, and `cases search` ranks examples and patterns only. `cases apply`
and `cases to-skill` are not exposed.

## Through MCP

`bun run agentscad:mcp` serves the same operations over stdio. Select a profile with
`--profile`: `core` (5 tools), `modeling` (14, default), `verification` (18),
`agent` (9) or `full` (28). Use `verification` or `full` for assembly work and
`agent` or `full` for knowledge. Tool names are prefixed `cad_`, for example
`cad_verify_assembly`, `cad_check_clearance`, `cad_list_skills` and
`cad_search_cases`. See `docs/integrations/MCP.md`.

## When something fails

Read `errors[0].code`, `stage`, `message` and `suggestions`, then fix the source and
re-render. `COMPILE_FAILED` and `RENDER_FAILED` carry OpenSCAD diagnostics in
`details.diagnostics`. See `references/troubleshooting.md`.

## Not available yet

Managed jobs, version history, outcome and evidence records, watch mode, remote MCP with
authentication and reading a raster drawing with a vision model (`drawing.interpret`)
are not implemented. The capability list reports them as unimplemented; do not plan
around them. There is no published npm package, so `npx agentscad` does not work: run
from a checkout under Bun.

## References

- `references/quickstart.md` - a complete first model, end to end.
- `references/troubleshooting.md` - error codes, missing dependencies, limits.
- `docs/integrations/CLI.md`, `SDK.md`, `MCP.md`, `SECURITY.md` in the repository.
