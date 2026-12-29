---
name: agentscad
description: Use AgentSCAD as a headless CAD engine from a coding agent. Interpret drawings, build from images, inspect and edit STEP solids, manage jobs, compile, render, inspect, validate, rebuild and export OpenSCAD models (STL, PNG, STEP), extrude DXF or SVG drawings, verify supplied assembly meshes with deterministic checks, and search the engine's skills and design cases. Zero model calls in direct, assembly and knowledge mode.
---

# AgentSCAD headless CAD

Use the installed `agentscad` command, or substitute `bun run agentscad --` in a checkout.
Start with the user's input and goal. Read only the relevant command help. Use
`--json` for execution and `agentscad help step.edit --json` for an input schema.

<!-- task-guide -->
| Task | Examples and usage |
|---|---|
| Check the installation | `agentscad doctor --help` |
| Compare drawing views with a STEP or STL model | `agentscad drawing diff --help` |
| Project a STEP solid with optional nominal dimensions and section | `agentscad drawing generate --help` |
| Identify a drawing format offline | `agentscad drawing inspect --help` |
| Validate or generate drawing observations | `agentscad drawing interpret --help` |
| Build from a drawing and optional source | `agentscad drawing build --help` |
| Extrude a DXF or SVG outline | `agentscad drawing extrude --help` |
| Measure a STEP solid offline | `agentscad step inspect --help` |
| Compare two STEP files read-only | `agentscad step compare --help` |
| Verify a candidate STEP against confirmed requirements | `agentscad step verify --help` |
| Edit a STEP solid in English | `agentscad step edit --help` |
| Change an OpenSCAD parameter | `agentscad edit --help` |
| Render OpenSCAD to STL and PNG | `agentscad render --help` |
| Check an STL against dimensions | `agentscad validate --help` |
| One-call edit, render, verify, delta & commit | `agentscad model eval --help` ([ref](references/model-eval.md)) |
| Check supplied assembly meshes | `agentscad verify --help` |
| Start a managed job from text | `agentscad create --help` |
<!-- /task-guide -->

### Drawing or STEP? Start with the original

1. Inspect the original STEP offline. Bind your plan to its measured targets and `sourceSha256`; never guess between ties.
2. Preflight, then execute the **same** plan into a fresh output directory. Read the independent geometry checks; preflight alone does not prove a correct edit.
3. For drawings, multi-target edits or preserved features, open [direct CAD workflows](references/direct-cad.md) only as needed. For a required independent comparison, read [the compound review guide](references/step-intent.md#optional-independent-compound-review-local-cad-import-mcp-or-checkout). It is optional and read-only, not another mandatory agent.
4. A plan that contradicts bound evidence needs replanning. An obligation the reviewer cannot represent is **unverified**, not a user mistake. Never automatically execute a plan after a failed required review.

## Start here

```bash
agentscad doctor --json                      # what is installed and available
agentscad tools list --implemented-only --json   # what you can call
agentscad schema render --json               # exact input schema of one operation
```

## Default workflow

```bash
agentscad compile model.scad --json                 # does it compile, any diagnostics
agentscad render model.scad --out out --json         # STL + PNG, real geometry
agentscad inspect out/model.stl --json               # bounds, topology, components
agentscad validate out/model.stl --bbox 40,20,30 --json   # measured checks
agentscad edit model.scad --set width=40 --out wide.scad --json
agentscad rebuild wide.scad --out out --json         # re-render after a change
agentscad export wide.scad --format stl,step --out out --json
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
agentscad verify --spec verify.json --out report.json --json
agentscad verify-bundle assembly.zip --json
agentscad assembly inspect verify.json --json
agentscad assembly collision verify.json --json
agentscad assembly clearance verify.json --connection hinge --min 0.2 --max 0.4 --json
agentscad assembly motion verify.json --connection hinge --motion-steps 5 --json
agentscad assembly removal verify.json --connection hinge --json
agentscad assembly tool-access verify.json --json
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

## Knowledge

```bash
agentscad skills list --json
agentscad skills show <name> --json
agentscad cases search <query> --limit 5 --json
agentscad cases show <id> --json
```

The commands above inspect internal engine knowledge, not the external host skill you are reading. Skills and cases come from the engine installation root, not your workspace;
`AGENTSCAD_KNOWLEDGE_ROOT` relocates the corpus. Results carry
`knowledgeSource: "engine" | "env"` and paths relative to that root, case text is
`untrusted: true`, and `cases search` ranks examples and patterns only. Use `cases apply` to prepare a brief or `cases to-skill` to write a workspace skill.

## Through MCP

Choose the smallest local profile that covers the task. Use `modeling` by default,
`verification` for assembly checks and `agent` for jobs and knowledge. Check
`tools/list` on the connected server before choosing a tool.

For drawing and STEP imports, start `bun src/mcp/server.ts --profile cad-import --workspace "$PWD"`
in the checkout. Only this local profile provides `cad_drawing_interpret`, `cad_drawing_build`,
`cad_step_inspect` and `cad_step_edit`. Pass `source` or `sourcePath` for builds, `spec` for readings and a source-bound `plan` for STEP edits.
If the server lacks these tools, use the installed CLI. See `docs/integrations/MCP.md`.

## When something fails

Read `errors[0].code`, `stage`, `message` and `suggestions`, then fix the source and
re-render. `COMPILE_FAILED` and `RENDER_FAILED` carry OpenSCAD diagnostics in
`details.diagnostics`. See `references/troubleshooting.md`.

## Managed jobs

`create` records a request. Use `job run JOB_ID --source plate.scad` for your own source. Use `job repair` or `job visual-repair` with `--source fixed.scad` after reviewing the geometry or preview yourself. Without source these commands use another model. Then check
`job status`, `job artifacts` and `evidence`. Only record `accept` or `reject` after
an explicit user decision. Use `agentscad capabilities --json` to check availability.

## References

- [Quickstart](references/quickstart.md) - a complete first model, end to end.
- [Troubleshooting](references/troubleshooting.md) - error codes, missing dependencies, limits.
- `docs/integrations/CLI.md`, `SDK.md`, `MCP.md`, `SECURITY.md` in the repository.
