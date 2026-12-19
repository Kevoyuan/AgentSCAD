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
| Identify a drawing format offline | `agentscad drawing inspect --help` |
| Validate or generate drawing observations | `agentscad drawing interpret --help` |
| Build from a drawing and optional source | `agentscad drawing build --help` |
| Extrude a DXF or SVG outline | `agentscad drawing extrude --help` |
| Measure a STEP solid offline | `agentscad step inspect --help` |
| Edit a STEP solid in English | `agentscad step edit --help` |
| Change an OpenSCAD parameter | `agentscad edit --help` |
| Render OpenSCAD to STL and PNG | `agentscad render --help` |
| Check an STL against dimensions | `agentscad validate --help` |
| Check supplied assembly meshes | `agentscad verify --help` |
| Start a managed job from text | `agentscad create --help` |
<!-- /task-guide -->

### Drawing and STEP workflow

- **Opt-in, checkout only:** For an evidence-bound natural-language STEP draft with a host coding agent, read [the intent protocol](references/step-intent.md). Run the offline preparation step, reason over its source measurements, then provide data only. This experimental helper never accepts or scores drafts. Normal direct commands are unchanged.

- Use your own vision and reasoning first. Read the trusted drawing, write self-contained OpenSCAD, then call `agentscad drawing build plate.png --source plate.scad --constraints checks.json --out build --json`. A minimal checks file is `{"size":[50,30,5]}` in mm. Omit unknown checks. Do not invent dimensions.
- For observations alone, validate your reading with `drawing interpret plate.png --spec observations.json`. Inspect the spec schema with `agentscad help drawing.interpret --json`. Omitting the spec or building without source delegates to another provider. Use that mode only when requested.
- For STEP, inspect locally first and bind a typed plan to the returned `sourceSha256`. For one complete straight through-bore fill or absolute resize, prefer `selectStraightThroughBore`: express the source axis, measured coordinates/diameter and optional min/max rank instead of guessing a feature ID. Inspect with `--plan` first; eligible preflight returns the exact compiled native plan, not a verification claim. Execute with `step edit --plan`. Confirm measured candidates when selection is ambiguous; never select a tie arbitrarily. Other operations can use measured exact plans. Only `--vision` enables external matching.
- For two to eight distinct straight through-bores, use `composeStraightThroughBoreEdits` with an exact `expectedCount` per action. All targets are locked on the original source before mutation; rank is never re-evaluated after another edit. The engine executes validated fill/resize actions only in disjoint affected regions and publishes no intermediate artifact. Preflight first, confirm any count/region conflict, then execute the one source-bound compound plan.
- For single-wire axis-aligned planar caps, `selectPlanarFace` binds a signed normal and optional measured center coordinates/area/min-max rank to the native outward extension operator. `composeStepEdits` accepts family-tagged plane and bore actions with exact counts (2–8 total). All original targets are locked once and swept regions must be disjoint; original bore geometry and shifted cap readbacks are checked at the end. Use inspect preflight first; do not treat eligibility as successful geometry verification.
- For isolated straight capsule through-slots on ordinary flat plates, inspect `throughSlotCandidates` and use `selectThroughSlot` to change absolute overall length or width at fixed center. Filter by native axis, measured transverse coordinates, width/length or rank. Only execution proves the original unobstructed passage, surrounding material, and readback. For disjoint mixed edits, use a family=slot action (expectedCount=1); the engine certifies both original slot end walls and surrounding material before circular-bore ranking, then checks the final bore and slot inventories.
- Choose a fresh output directory. Read `summary.json`, check `reviewRequired` and inspect the resulting STEP. Report uncertain dimensions and stop for clarification when targets are ambiguous.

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

Skills and cases come from the engine installation root, not your workspace;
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

- `references/quickstart.md` - a complete first model, end to end.
- `references/troubleshooting.md` - error codes, missing dependencies, limits.
- `docs/integrations/CLI.md`, `SDK.md`, `MCP.md`, `SECURITY.md` in the repository.
