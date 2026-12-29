# AgentSCAD MCP server

The MCP server exposes the same core operations as tools over stdio. The tool layer is
transport independent: every tool calls `runOperation`, so a Streamable HTTP transport
can be added without duplicating a handler.

## Local checkout configuration

The npm package is not published, so use the checkout:

```json
{
  "mcpServers": {
    "agentscad": {
      "command": "bun",
      "args": ["run", "agentscad:mcp", "--", "--workspace", "/absolute/path/to/workspace"]
    }
  }
}
```

Equivalent direct invocation: `bun src/mcp/server.ts --workspace <dir> --profile full`.

`npx -y @agentscad/mcp` is a future distribution target, not a working configuration.

## Profiles

`--profile` (or `AGENTSCAD_MCP_PROFILE`) limits how many schemas enter the default
model context. The tool counts below were measured through a real MCP client.

| Profile | Tools | Contents |
|---|---:|---|
| `core` | 5 | capabilities, doctor, version, tools list, tools schema |
| `modeling` (default) | 14 | core + compile, render, preview, parameters, edit parameters, rebuild, export, drawing inspect, drawing extrude |
| `verification` | 18 | core + inspect, validate, export, drawing inspect, drawing extrude + the eight assembly tools |
| `agent` | 28 | core + knowledge (skill, case, memory) + job, version and evidence tools |
| `full` | 52 | All shared tools |
| `cad-import` (local stdio only) | 16 | Core, drawing inspection and extrusion, image interpretation and build, drawing generation and revision comparison, STEP inspection, comparison, verification, verify-accept and editing |

Shared profiles live in `src/mcp/tools.ts` (`PROFILES`). The `full` list is
`Object.keys(TOOL_NAMES)`. `job.edit`, `job.process`, `version.get`, `outcome.accept` and
`outcome.reject` are reachable only through `full`.

## Local drawing and STEP tools

Start a dedicated stdio server from the checkout. Install the [Python dependencies](../../README.md#import-a-drawing-or-edit-a-step-file) first for build and STEP.

```bash
bun src/mcp/server.ts --workspace "$PWD" --profile cad-import
```

| Goal | Tool | Example arguments |
|---|---|---|
| Read dimensions with vision | `cad_drawing_interpret` | `{"path":"plate.png","hint":"Dimensions in mm"}` |
| Build from a trusted image | `cad_drawing_build` | `{"path":"plate.png","sourcePath":"plate.scad","constraints":{"size":[50,30,5]},"outputDirectory":"plate-build"}` |
| Generate an engineering drawing offline | `cad_drawing_generate` | `{"path":"plate.step","auto":true,"autoOptions":{"formats":["svg","png","pdf","dxf"],"autoOrientation":true,"autoViews":true,"autoSection":true},"outputDirectory":"plate-drawing"}` |
| Compare two drawing sheet revisions offline | `cad_drawing_compare_revisions` | `{"oldSheetPath":"old/sheet.json","newSheetPath":"new/sheet.json"}` |
| Inspect a STEP solid offline | `cad_step_inspect` | `{"path":"part.step"}` |
| Compare two STEP files read-only | `cad_step_compare` | `{"sourcePath":"input.step","candidatePath":"candidate.step"}` |
| Verify a candidate STEP against confirmed requirements | `cad_step_verify` | `{"sourcePath":"input.step","candidatePath":"candidate.step","specPath":"requirements.json"}` |
| Freeze constraints, verify candidates, and promote only on PASS | `cad_step_verify_accept` | `{"sourcePath":"input.step","candidatePaths":["c1.step","c2.step"],"promoteTo":"accepted.step","specPath":"requirements.json"}` |
| Compare original circular transitions before drafting a plan | `cad_step_inspect` | `{"path":"part.step","circularTransitions":true}` |
| Edit a bore offline | `cad_step_edit` | `{"path":"part.step","instruction":"Shrink the diameter of the largest bore by 5mm.","vision":false,"outputDirectory":"modified"}` |

Pass `spec` or `specPath` to interpret locally. Supply `source` or `sourcePath` to build locally. Without these inputs the image may be sent to a provider. Build executes OpenSCAD.
STEP editing is offline by default. Use a source-bound typed plan. For declarative one-bore selection, see [the selector protocol](../../bench/cadgenbench/README.md#declarative-source-bound-bore-selector); pass the same plan to inspect first, then edit. For multiple distinct targets pass `composeStraightThroughBoreEdits` with an exact count per action; [compound protocol](../../bench/cadgenbench/README.md#atomic-compound-bore-editing). For axis-aligned single-wire planar caps and mixed independent plane/bore actions, use `selectPlanarFace` or `composeStepEdits` ([protocol](../../bench/cadgenbench/README.md#declarative-planar-caps-and-mixed-atomic-edits)). For isolated straight capsule through-slots, use `selectThroughSlot` ([protocol](../../bench/cadgenbench/README.md#measured-straight-through-slot-resizing)). Certified slot actions (family=slot, expectedCount=1) can also join a disjoint mixed plan; unresolved non-slot walls still require clarification. Confirm ambiguous measured matches rather than guessing. Set `vision:true` only to allow sending views and dimensions.
Use fresh output directories and inspect `summary.json` and the exported `model.step` before relying on dimensions.
The nine import/verification/drawing-generation tools are exclusive to this local profile (`cad-import` and `cad-import-thin`). Neither `full` nor remote MCP exposes them. `cad_step_compare`, `cad_step_verify`, and `cad_drawing_compare_revisions` are read-only, idempotent, zero-LLM, and never execute arbitrary scripts. `cad_step_verify_accept` freezes confirmed edit constraints, verifies ordered candidates without model trust, and atomically promotes only when all required checks PASS (preserving the original otherwise). `cad_drawing_generate` outputs SVG and optional PNG/PDF/DXF plus `sheet.json`, `evidence.json`, and `spec.json` (when `auto: true`). DXF exports AC1015 mm editable entities including native `DIMENSION` entities (linear/aligned/diameter/radius, `ezdxf` audit 0); `associativeDimensions: false`, `autocadValidated: false`, and native `DWG` is out of scope. Standards compliance remains `NOT_RUN`.

## Tools

| Tool | Operation |
|---|---|
| `agentscad_capabilities`, `agentscad_doctor`, `agentscad_version` | runtime |
| `agentscad_tools_list`, `agentscad_tools_schema` | discovery |
| `cad_compile`, `cad_render`, `cad_inspect`, `cad_validate`, `cad_preview` | direct |
| `cad_parameters`, `cad_edit_parameters`, `cad_rebuild`, `cad_export` | direct |
| `cad_drawing_inspect`, `cad_drawing_extrude` | drawing |
| `cad_inspect_assembly`, `cad_verify_assembly`, `cad_verify_bundle` | assembly |
| `cad_check_collision`, `cad_check_clearance`, `cad_check_motion` | assembly |
| `cad_check_removal`, `cad_check_tool_access` | assembly |
| `cad_list_skills`, `cad_get_skill`, `cad_search_cases`, `cad_get_case` | knowledge |
| `cad_apply_case`, `cad_case_to_skill` | case application (deterministic, no model call) |
| `cad_list_memory`, `cad_export_memory`, `cad_import_memory` | workspace design memory |
| `cad_create`, `cad_job_status`, `cad_job_list`, `cad_job_cancel` | managed job (Prisma) |
| `cad_job_logs`, `cad_job_artifacts`, `cad_job_edit`, `cad_job_run` | managed job (Prisma) |
| `cad_job_clarify`, `cad_job_repair`, `cad_visual_repair` | managed job (Prisma, provider) |
| `cad_history`, `cad_get_version`, `cad_compare_versions`, `cad_restore_version` | versions (Prisma) |
| `cad_accept_job`, `cad_reject_job` | outcome (Prisma, `confirm: true`) |
| `cad_get_evidence`, `cad_export_evidence` | stored evidence (Prisma) |

Managed, version, outcome and evidence tools need a generated Prisma client and a
workspace database; `capabilities` reports them as implemented but not available when the
database is missing. `job.process`, `job.repair` and `job.visualRepair` use a model only when both `source` and `sourcePath` are absent. `cad_job_edit` accepts parameter values only: a natural-language
`instruction` is refused with `NOT_IMPLEMENTED`.

Each tool returns the AgentSCAD envelope as JSON text and sets `isError` when the
envelope carries a structured error. A completed validation that measured `FAIL` is not
a tool error; read the evidence rows.

Annotations state the real side effects. Read-only tools are the discovery tools,
`cad_inspect`, `cad_validate`, `cad_parameters`, every assembly tool except
`cad_verify_assembly`, and the four knowledge tools. `cad_verify_assembly` and
`cad_preview` write only when the caller names an output path and never replace an
existing file without an explicit overwrite flag, so they are neither read-only nor
destructive. A measured assembly `FAIL` is a completed verification with a `FAIL` row,
not an error; `NOT_RUN` rows are never promoted.

Paths in tool input are resolved inside the workspace root, except for knowledge tools,
which read the engine corpus (see below).

## Resources

`agentscad://file/{+path}` reads a file inside the workspace: text up to 256 KB, binary
up to 1 MB. Larger artifacts are referenced by path instead of being inlined, so an STL
never lands in the model context. Listing exposes the files under
`<workspace>/.agentscad/out`.

## Knowledge corpus

The knowledge tools read the engine's own corpus, not the workspace:
`AGENTSCAD_KNOWLEDGE_ROOT` relocates it, a missing corpus is
`CAPABILITY_UNAVAILABLE` (stage `knowledge`, exit code 3), and every result states
`knowledgeSource: "engine" | "env"`. Paths in a knowledge result are relative to that
corpus. The corpus is read from the engine installation root and never from the
workspace or the current working directory.

## Behaviour

- No diagnostic output on stdout: library logging is redirected to stderr before the
  transport starts.
- The tool callback passes the request's `AbortSignal` to the operation, so client
  cancellation aborts the operation; on the native backend the OpenSCAD child process is
  killed. The synchronous assembly checkers run to their own budgets and observe
  cancellation at the next stage boundary.
- Errors are the shared structured errors; the exit-code table in `CLI.md` applies to
  the CLI only.

## Verified

A real MCP client test (`src/mcp/__tests__/mcp.openscad.test.ts`) covers initialisation,
tool discovery with schemas, rendering a real STL from submitted source, inspecting and
validating it, a measured failure, editing a parameter and confirming the geometry
changed, a failing call with `isError`, a workspace resource read, a refused
out-of-workspace resource and clean shutdown.

## Other transports

Watch mode (`watch.start`, `watch.sync`) remains local to the CLI and SDK. Remote MCP with Streamable HTTP **is** implemented and disabled by default: see
[REMOTE_MCP.md](./REMOTE_MCP.md) for the enable flag, the scope table, the isolation
guarantees, the verification and the limitations (no authorization server, no per-user
isolation for managed jobs, single-node token store). The stdio server is unchanged and
shares the tool layer in `src/mcp/tools.ts` with the remote transport.

## Install from the local distributable

The packed distribution (see [PACKAGING.md](./PACKAGING.md)) installs an
`agentscad-mcp` bin. After `npm install ./agentscad-<version>.tgz`, point an MCP
client at the installed launcher:

```json
{ "command": "node", "args": ["<install-dir>/node_modules/agentscad/bin/agentscad-mcp.js"] }
```

The launcher accepts the same `--workspace` and `--profile` options as
`src/mcp/server.ts`. The package is built for Node.js and unpublished; managed job tools
return `CAPABILITY_UNAVAILABLE` there because no Prisma client is generated.

## Drawing profiles

New `drawing generate --auto` drawings accept `--standard din-iso|third-angle|custom` (MCP and SDK `autoOptions.standard`). The default `din-iso` uses first-angle projection and mm. The `third-angle` profile uses third-angle and mm. The `custom` profile defaults to first-angle and permits either convention. Explicit `--convention` wins. A conflicting prescription produces `REVIEW_REQUIRED` and records both values. Choose `custom` for an intentional override. Saved specs without a profile retain their explicit convention. Only v2 accepts a `standard` field and emits `standardsProfile` and `standardsReport` in sheet and evidence JSON.

The report checks selected drafting conventions. Formal ISO/DIN compliance and tolerance-zone interpretation remain `NOT_RUN`. No certification, ASME conformity, native DWG support or AutoCAD validation is claimed. Manufacturing intent must come from the user.

Official references for the drafting checks

- [ISO 128-1](https://www.iso.org/standard/65296.html)
- [ISO 128-2](https://www.iso.org/standard/83355.html)
- [ISO 128-3](https://www.iso.org/standard/83356.html)
- [ISO 129-1](https://www.iso.org/standard/64007.html)
- [DIN EN ISO 129-1](https://www.dinmedia.de/de/norm/din-en-iso-129-1/333197796)
- [ISO 5455](https://www.iso.org/standard/11500.html)
- [ISO 5456-2](https://www.iso.org/obp/ui?_escaped_fragment_=iso%3Astd%3Aiso%3A5456%3A-2%3Aed-1%3Av1%3Aen)
- [ISO 5457](https://www.iso.org/standard/29017.html)
- [ISO 7200](https://www.iso.org/standard/35446.html)
- [DIN EN ISO 1101](https://www.dinmedia.de/de/norm/din-en-iso-1101/258479779)
