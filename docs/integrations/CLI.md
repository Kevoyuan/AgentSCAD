# agentscad CLI

The CLI shares its operations and JSON response format with the core engine.
A coding agent can supply observations and OpenSCAD directly. Autonomous generation uses a configured provider. Managed jobs use SQLite.

## Standalone CLI for local files

Use Node.js 22.22+ with the [local archive](./PACKAGING.md). The package is unpublished. Run these commands in a project directory containing the archive and your STL file.

```bash
npm install --offline ./agentscad-0.6.2.0.tgz
npx --offline agentscad inspect model.stl --json
```

For a single invocation, see the [standalone quick start](../../README.md#standalone-cli). STL inspection works without OpenSCAD. Install OpenSCAD for native rendering and rebuilding. Managed jobs return `CAPABILITY_UNAVAILABLE` in the standalone package.

## Running it

Use the full installation for managed jobs and saved provider settings.

Install from the checkout on macOS or Linux with Python 3, Bun, uv and OpenSCAD on PATH.

```bash
python3 scripts/package/install-cli.py
agentscad --version
agentscad doctor --json
```

The installer creates a snapshot in `~/.local/share/agentscad` and places the
launcher in `~/.local/bin`. Add that directory to PATH if needed. Run the
installer again after changing the source. It preserves the CLI database and
provider settings. The checkout and installed CLI use separate databases and
settings. Export provider credentials such as `DEEPSEEK_API_KEY` in your shell.
Bun starts in the installed runtime, while input paths, output paths and
relative `--workspace` values use the caller's directory. The source entry point
`bun run agentscad -- --help` remains available for development.

## Choose a command

Run `agentscad step --help` to compare operations or `agentscad step edit --help`
for one example, expected files, model usage and follow-up checks. Replace
uppercase IDs with values returned by your own job, case or version listing.
Help runs locally without reading the input or starting a model call.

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
| Freeze constraints and promote only verified STEP edits | `agentscad step verify-accept --help` |
| Edit a STEP solid in English | `agentscad step edit --help` |
| Change an OpenSCAD parameter | `agentscad edit --help` |
| Render OpenSCAD to STL and PNG | `agentscad render --help` |
| Check an STL against dimensions | `agentscad validate --help` |
| Check supplied assembly meshes | `agentscad verify --help` |
| Start a managed job from text | `agentscad create --help` |
<!-- /task-guide -->

## Commands

### Discovery

| Command | Operation |
|---|---|
| `agentscad --help` | usage |
| `agentscad --version` | `version` |
| `agentscad doctor` | `doctor` |
| `agentscad capabilities` | `capabilities` |
| `agentscad tools list [--implemented-only] [--group <group>]` | `tools.list` |
| `agentscad schema <operation>` | `tools.schema` |
| `agentscad help <command>` | task guide (also accepts operation names) |
| `agentscad help <operation> --json` | input schema |

### Direct CAD

| Command | Operation |
|---|---|
| `agentscad compile <file|->` | `compile` |
| `agentscad render <file|-> [--out <dir>] [--name <base>] [--define k=v]... [--no-preview]` | `render` |
| `agentscad inspect <stl> [--include bounds,topology,components,triangles] [--max-components n]` | `inspect` |
| `agentscad validate <stl> [--bbox x,y,z] [--holes n] [--components n] [--allow-multiple] [--profile standard|cadam-visual]` | `validate` |
| `agentscad preview <stl> [--out <png>] [--width n] [--height n] [--overwrite]` | `preview` |
| `agentscad parameters <file|->` | `parameters.extract` |
| `agentscad edit <file|-> --set k=v... [--out <file>] [--strict] [--overwrite]` | `parameters.update` |
| `agentscad rebuild <file|-> [--set k=v]... [--out <dir>] [--name <base>] [--no-preview]` | `rebuild` |
| `agentscad export <file|-> --format stl,step[,png,off,3mf,wrl] [--out <dir>] [--name <base>] [--step-schema AP214|AP203] [--product-name <name>] [--overwrite]` | `export` |

### Drawing and STEP input

The user installer includes the Python runtime. For development from source, install the [Composer dependencies](../../README.md#import-a-drawing-or-edit-a-step-file) or set `AGENTSCAD_CAD_PYTHON`. Use `--workspace <directory>` to select a different root for relative file paths.

#### Nominal STEP drafts

Run `agentscad drawing generate part.step --spec drawing.json --out draft --preview-png --json` with a new output directory. Or use `--auto --formats svg,png,pdf,dxf` with optional `--auto-orientation`, `--auto-views`, `--auto-section`, and `--sheet-orientation landscape|portrait|auto`. DXF exports AC1015 mm editable entities including native `DIMENSION` entities (linear/aligned/diameter/radius, `ezdxf` audit 0); `associativeDimensions: false`, `autocadValidated: false`, and native `DWG` is out of scope. Compare two generated sheets with `agentscad drawing compare-revisions old/sheet.json new/sheet.json --out revision.json --json`. Set `sourceSha256` to the lowercase SHA-256 digest of the input file. This example assumes that the material crosses Y = 16 mm.

```json
{
  "schemaVersion": "drawing-spec/2",
  "sourceSha256": "<64 lowercase hex characters>",
  "unit": "mm",
  "sheet": { "size": "auto" },
  "projectionConvention": "third-angle",
  "frontViewDirection": [0, -1, 0],
  "upDirection": [0, 0, 1],
  "requestedViews": ["front", "top", "right"],
  "scale": "auto",
  "dimensioning": { "mode": "auto", "maxDimensions": 24 },
  "sectionView": { "planeAxis": "y", "positionMm": 16, "keepSide": 1, "parentView": "top" }
}
```

Omit `sectionView` for standard views. The parent must show the cutting plane edge-on. The section uses exact HLR of the retained half. The loop coordinates in `sheet.json` sample curved boundaries at 0.02 mm deflection. Hatch endpoints come from intersections with the solid.

Automatic dimensions reference the minimum XYZ corner of the part bounds unless you set `datumOriginMm`. This is a geometric reference only. Use `excludeIds` with IDs from `sheet.json`, or specify `"dimensioning": {"mode":"selected","selectors":[{"kind":"bore","axis":"z","diameterMm":12,"id":"mount"}]}` for a single matching bore. Ambiguous, absent or unprojectable selections fail. Selector tolerances apply only to matching. The draft supplies no manufacturing tolerances, independent readback or standards certification. Strict mode exits 6 on incomplete evidence.

`drawing-spec/1` remains undimensioned. Both versions default to a separate attribution strip. Set `branding.enabled` to false to omit it or `branding.text` to change the attribution.

#### Host supplied inputs

Read the drawing in your coding agent and save its self-contained OpenSCAD as `plate.scad`.
Use a fresh output directory for each revision. The following path needs no provider.

```bash
agentscad drawing build plate.png --source plate.scad --constraints checks.json --out plate-build --json
agentscad step inspect plate-build/model.step --json
```

Example `checks.json` for a 50 × 30 × 5 mm plate with one vertical through bore

```json
{"size":[50,30,5],"holes":[{"diameter":12,"count":1,"centers":[[0,0]]}]}
```

All constraints are optional. Sizes are XYZ extents in mm. Bore centers are XY offsets from the bounding box center. For projection comparisons add `"views":[{"plane":"xy","box":[0,0,1000,1000]}]` using the actual left, top, right and bottom of that view in thousandths of the image. Supported planes are xy, xz and yz. Missing sizes or usable views trigger review. A matching box cannot verify the entire drawing.

To make overall dimensions a delivery requirement, pair the existing `size` tuple
with explicit bilateral tolerances in mm:

```json
{"size":[80,null,4],"sizeToleranceMm":[0.2,null,0.05]}
```

At least one axis must have a positive nominal and tolerance. Unchecked axes must be
`null` in both tuples. The gate measures the exported STEP B-rep along its own X/Y/Z
axes, without triangulation, axis swapping, or selecting the orientation with the
best match. It accepts inclusive nominal ± tolerance, records each evaluated axis
under `diagnostics.stepReadback.dimensions`, and does not apply the old 0.5 mm STL
diagnostic tolerance in this mode. If an extent is outside tolerance or the STEP
measurement cannot be established, the CLI fails without delivering an output
directory; the JSON error details distinguish mismatch from inconclusive evidence.
Without explicit tolerances, legacy diagnostic-only behavior is unchanged.
An extent pass still requires review of drawing registration, local dimensions,
features, and conformity; it is not acceptance of the full drawing.
This strict host contract requires `--source` (or inline/source-path input via
the SDK); AgentSCAD rejects host constraints on the model-only drawing path
before contacting a provider. Anchor each nominal dimension and axis to the
input drawing before use. The
supplied tolerances are local acceptance criteria, not manufacturing tolerances
and not CADGenBench scoring settings.

To validate observations separately, run `agentscad drawing interpret plate.png --spec observations.json --json`.
Example `observations.json`

```json
{"units":"mm","views":["top"],"features":[{"name":"bore","view":"top","callout":"Ø12 THRU","confidence":"high","dimensions":[{"name":"diameter","value":12,"unit":"mm"}]}],"uncertainties":["Check depth"]}
```

Use the same file with `drawing build --source plate.scad --spec observations.json` alongside the image path. Observations document the agent's reading. Only explicit constraints drive dimension comparisons. Check `execution.llmCalls` for AgentSCAD calls. The host's own inference is outside that count.

#### Autonomous generation

```bash
agentscad drawing build plate.png --hint "Dimensions in mm" --out plate-build --no-repair --json
agentscad step inspect plate-build/model.step --json
agentscad step edit plate-build/model.step "Shrink the diameter of the largest bore by 2mm." --no-vision --out smaller-bore --json
```

Build and edit require a new output directory. Defaults are the filename stem
followed by `-build` or `-edit`. Results include model.step, model.stl and
summary.json. Build adds model.scad. For STEP editing only, `--no-preview` skips
the STL rendition without skipping geometry verification. Review `reviewRequired` and the diagnostics
before using a result. The checker reads the exported solid locally.
Use trusted drawings because build executes generated OpenSCAD.

Without `--source`, build defaults to DeepSeek Flash with up to one repair. Set `--provider` and
`--model` to select another configured vision model. The same options apply
to the optional visual fallback for ambiguous STEP edits, which sends part
views and candidate dimensions to the provider only with `--vision`. Offline is the default.
On `CLARIFICATION_REQUIRED`, use the reported conflict and any
`errors[0].details.stepEditPreflight` findings to confirm the missing constraint.
When the edit supports a feature-ID override, inspect
`errors[0].details.candidates` and retry with IDs from the same source STEP.
A failed native STEP plan is `PLAN_FAILED` (stage `plan`, exit 5);
it does not indicate that a candidate was built or geometrically checked.
A confirmed native planning conflict uses `CLARIFICATION_REQUIRED` (exit 10).
An explicit candidate verification mismatch remains `VERIFICATION_FAILED`
(stage `verify`). STEP inspection runs locally. For planar faceted models, matching regular
openings with at least 12 sides on opposite faces are treated as possible
bores. Their diameter uses the circumscribed circle. Resizing replaces that
polygonal bore with a circular one. Inspect the reported facet count first. The CLI caches model results under
`.agentscad/cli-cache`. Repeated requests can reuse the cache with a new
output directory.


With `DEEPSEEK_API_KEY` configured, use `agentscad drawing interpret part.png --provider env-deepseek --draft --json`.
This defaults to `deepseek-flash` with thinking disabled. The optional draft adds
`result.scad` to the same response. Review this untrusted source before rendering.
Use `result.usage` for provider-reported token counts when available.

| Command | Operation |
|---|---|
| `agentscad drawing build <image> [--source <scad>] [--constraints <json>] [--spec <json>] [--hint <text>] [--no-repair] [--out <new-dir>]` | `drawing.build` |
| `agentscad step inspect <file.step>` | `step.inspect` |
| `agentscad step edit <file.step> "<instruction>" [--features <ids>] [--vision] [--out <new-dir>]` | `step.edit` |
| `agentscad drawing interpret <image> [--spec <json>] [--draft] [--provider <id>] [--model <id>] [--hint <text>]` | `drawing.interpret` |
| `agentscad drawing inspect <file>` | `drawing.inspect` |
| `agentscad drawing extrude <file.dxf|file.svg> --height <mm> [--out <dir>] [--name <base>] [--center] [--scale n] [--no-preview]` | `drawing.extrude` |

A positional `-` reads the OpenSCAD source from stdin. Paths may contain spaces and
Unicode. Artifact names are derived from the source basename with every character
outside `A-Za-z0-9._-` replaced by `_`, so a non-ASCII source name yields an ASCII
artifact name; pass `--name` to choose one.

### Assembly

Deterministic checkers over supplied STL meshes. Nothing is rendered: the input is an
assembly specification plus the meshes it names.

| Command | Operation |
|---|---|
| `agentscad verify --spec <bundle.json> [--parts-dir <dir>] [--part id=path]... [--source <file>] [--assembly-mesh <stl>] [--out <report.json>] [--overwrite] [--detail summary\|full]` | `assembly.verify` |
| `agentscad verify-bundle <archive.zip> [--remeasure-gear]` | `assembly.verifyBundle` |
| `agentscad assembly inspect <spec.json>` | `assembly.inspect` |
| `agentscad assembly collision <spec.json> [--epsilon <mm>] [--max-pair-tests <n>]` | `assembly.collision` |
| `agentscad assembly clearance <spec.json> [--connection <id>] [--bore-instance <id>] [--min <mm>] [--max <mm>] [--stations <mm,...>] [--detail summary\|full]` | `assembly.clearance` |
| `agentscad assembly motion <spec.json> --connection <id> [--motion-steps <n>] [--slider-crank]` | `assembly.motion` |
| `agentscad assembly removal <spec.json> [--connection <id>] [--path-steps <n>] [--detail summary\|full]` | `assembly.removal` |
| `agentscad assembly tool-access <spec.json>` | `assembly.toolAccess` |

Every assembly command also accepts `[--parts-dir <dir>] [--part id=path]...`. A part
path is taken from the operation's `--part` entries first, then the bundle's `parts`
map (relative to `--parts-dir` or the bundle directory), then
`<parts-dir>/<partId>.stl`.

`verify` returns a summary by default; `--detail full` adds the manifest, identity,
kinematics, reconstruction and full fit rows. `--out` writes a `verify-report`
artifact and refuses an existing file without `--overwrite`. `--strict` exits 6 when
a row is `NOT_RUN`. Evidence is five-state (`PASS`, `FAIL`, `SKIP`, `ERROR`,
`NOT_RUN`) and `NOT_RUN` is never promoted; a measured `FAIL` is a completed
verification, not an error. The checkers are synchronous CPU work, so a timeout or
cancellation takes effect at the next stage boundary. Sampled poses and sampled
stations are not evidence of continuous motion. Without a confirmed requirement
contract the requirements layer stays `NOT_RUN` and a warning states that `PASS` rows
are measurements against the declared specification, not user approval.

`verify-bundle` checks internal consistency only (entries, digests, declarations). It
does not authenticate who produced the archive and does not recompute geometry
evidence.

### Knowledge (read-only)

| Command | Operation |
|---|---|
| `agentscad skills list` | `skill.list` |
| `agentscad skills show <name>` | `skill.get` |
| `agentscad cases search <query> [--limit <n>]` | `case.search` |
| `agentscad cases show <id>` | `case.get` |

Skills and design cases are read from the engine installation root, never from the
workspace or the current directory; `AGENTSCAD_KNOWLEDGE_ROOT` relocates the corpus.
Every knowledge result states `knowledgeSource: "engine" | "env"` and paths relative
to the knowledge root. Case text is marked `untrusted: true`, documents are capped at
64 KiB, and `cases search` ranks examples and patterns only.

Use `agentscad cases apply CASE_ID` for a brief or `agentscad cases to-skill CASE_ID`
for a workspace skill. See `agentscad memory --help` for import and export.

## Managed jobs with a coding agent

`agentscad create "Make a plate" --json` records a job without a model call. Replace JOB_ID with `result.job.id`.

```bash
agentscad job run JOB_ID --source plate.scad --json
agentscad job repair JOB_ID --source fixed.scad --json
agentscad job visual-repair JOB_ID --source reviewed.scad --json
```

Each supplied revision updates source history and runs local checks. Inspect the preview yourself before submitting a visual revision. AgentSCAD does not independently score that image. Omitting `--source` selects managed model execution. `modelWhen` in tool discovery describes conditional calls.

## Global options

| Option | Behaviour |
|---|---|
| `--json` | one JSON document on stdout |
| `--quiet` | no human summary |
| `--verbose` | progress events on stderr (JSON lines in `--json` mode) |
| `--workspace <dir>` | workspace root; default is the current directory |
| `--timeout <ms>` | operation budget |
| `--strict` | exit 6 when any evidence row is `NOT_RUN` |
| `--dry-run` | validate the input and report the plan; nothing executes |
| `--backend <native|wasm>` | OpenSCAD backend for this process |

Run `agentscad create --help` for provider, model and repair options.
Use `agentscad job --help` to find status, clarification and repair commands.

## Output contract

- stdout carries the result: one JSON document in `--json` mode, a short human summary
  otherwise.
- stderr carries progress, warnings and library logging. `console` output from library
  code is redirected to stderr so it can never corrupt the JSON document.
- Exit codes: 0 ok, 1 execution failure, 2 invalid input, 3 missing dependency, 4 compile
  or render failure, 5 validation failure, 6 missing evidence in strict mode, 7 timeout,
  8 authentication, 9 cancelled, 10 clarification required.
- A missing knowledge corpus exits 3 (`CAPABILITY_UNAVAILABLE`, stage `knowledge`).
  `capabilities` and `tools list` then report the knowledge operations as implemented
  but not available, and `doctor` shows the `knowledge-corpus` check.
- `capabilities` reports `implemented` (a handler exists) and `available` (every
  declared requirement is satisfied now) separately, with an actionable
  `unavailableReason`.
- `bun run verify` keeps its historical 0 / 1 / 2 / 3 codes; it is a separate command.

## Examples

```bash
# Render and print the envelope
agentscad render model.scad --out out --json

# Validate a measured requirement and fail the shell on a measured failure
agentscad validate out/model.stl --bbox 40,20,8 --holes 1 || echo "geometry does not meet the requirement"

# Change a parameter and rebuild without touching the original file
agentscad edit model.scad --set width=60 --out wide.scad
agentscad rebuild wide.scad --out out

# Export STL and STEP, refusing to replace existing files
agentscad export model.scad --format stl,step --out final

# Source from stdin
echo 'cube([10, 20, 30]);' | agentscad render - --out out --name cube --json

# Verify supplied assembly meshes against a bundle specification
agentscad verify --spec examples/verify/two-part-hinge/verify.json --out report.json --json

# Search the engine's design cases
agentscad cases search hinge --limit 5 --json
```

The supplied fixture is `examples/verify/two-part-hinge/` (`verify.json`, `base.stl`,
`pin.stl`, `assembly.stl`).

## Files

- Default output directory: `<workspace>/.agentscad/out` (git-ignored).
- Scratch files: `<workspace>/.agentscad/tmp`.
- `render` and `rebuild` replace files with the same name in the output directory.
  `export`, `preview` and `edit --out` refuse an existing target without `--overwrite`.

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
