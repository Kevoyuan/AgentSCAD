# CADGenBench generation and STEP editing

Run from the repository root with Bun, OpenSCAD, Python 3.12 and a checkout of
[huggingface/cadgenbench](https://github.com/huggingface/cadgenbench).
Use a disposable environment for generated OpenSCAD. The runner executes model
output and the supplied checker. The external-reference filter is only a guardrail.

```sh
uv venv --python 3.12 .venv
uv pip install 'build123d==0.10.0' 'cadquery-ocp<8' trimesh manifold3d scipy opencv-python-headless pyyaml
PYTHONPATH=/path/to/cadgenbench/src .venv/bin/python bench/cadgenbench/run.py \
  /path/to/cadgenbench-data /tmp/generation \
  --check /path/to/cadgenbench-data/sanity_check_submission.py --limit 1
```

Set DEEPSEEK_API_KEY or specify provider-qualified models with --vision and
--repair. Both default to provider:env-deepseek:deepseek-flash. Each fresh
drawing uses one draft call and one independent constraint extraction call.
One repair call is allowed when diagnostics flag a discrepancy, unless
--no-repair is set. Use a fresh output directory when changing model settings,
prompts or input descriptions. Calls are cached by sample and drawing digest.
Each run writes a separate summary.json and results/<sample>/output.step
for candidates passing the supplied checker. The work directory holds model
responses, source code, mesh reports, overlays and checker logs.

The pilot handles single-image generation folders with description.yaml.
Generation is the default. Use --limit to bound the number of attempted samples.
Review failures in summary.json even when other samples pass.

## Rib datum clarification

For an unqualified instruction like "Thicken the ribs from 4 mm to 7 mm",
the CLI asks which sides or midplane to hold fixed. It does not choose one.
With a stated original thickness, `errors[].details.candidates` may include
`sampledOpposedPlanes` hints: opposed axis-aligned planar faces separated
by that thickness, with one continuous material chord at the negative face's
centroid. The chord does not establish feature identity, positional qualifiers,
full-wall thickness or sweep clearance. No hint guarantees an edit.
At most 256 axis-aligned faces, 64 matched probes and 32 returned pairs are
considered; larger face sets skip sampling. A concave face or a void can
leave no hint. Confirm the geometry and datum before supplying a measured,
source-bound plan. A clarification is not an output or a benchmark pass.

## Drawing hole feedback

An unmatched vertical through-hole request keeps its original error and
review requirement. When the input STL is a volume, `localBoreEvidence`
can distinguish a missing visible XY aperture from a closed circular rim
above other geometry. It reports regular faceted rims on upward lands,
their circumscribed diameter, XY center relative to the plan bounding-box
midpoint and file-axis Z. An unpaired upper rim can belong to a blind hole.
A paired wall is local evidence only. `projectedBlocker` is one horizontal
triangle's positive projected overlap below the aperture, not total
obstruction area or a line-of-sight proof. At most 32 rings, 12–512 sides
per ring, and 512 nearby planar triangles per ring are considered; no
witness does not imply clearance. This diagnostic is not STEP validation,
does not change candidate rank and never certifies throughness.

## Drawing solid gate

Drawing reports carry `stepTopologyVersion: drawing-step-shells/4` and,
when available, the STEP writer's `stepTopology` (closed and open shell
counts). This gate applies to drawing candidates, not general surface export.
A closed solid accompanied by a stray open surface is not a valid drawing
delivery. Multiple closed solids are not rejected by shell count alone.
Missing evidence blocks selection. Topology failures feed the existing
bounded repair when enabled. Host-supplied source never invokes a model;
known failures retain the CLI error category and expose a machine-readable
`errors[].details.drawingFailure` for the caller's next attempt.

Before STEP serialization, the drawing path opts into the writer's
`--step-closed-solids any` (all shells closed; count unrestricted) or
`--step-closed-solids N` (also require N planned material solids, 1–128).
Plain `export` still supports open surfaces. A separate STL explicitly
requested from `export` may survive a STEP refusal; `drawing build` publishes
neither on failure. The writer uses the same welded mesh, oriented edge
uses and cavity ownership plan as serialization, without a second render.

For a one-piece drawing, put `{"expectedSolidCount":1}` in `constraints.json`
and run `agentscad drawing build plan.png --source part.scad --constraints constraints.json --out attempt --json`.
On early refusal, inspect `errors[].details.measurementStage` (`pre_step_export`)
and `errors[].details.stepPreflight` (`step-mesh-preflight/1`). The same
evidence reaches the configured repair model in the trial report. Successful
mesh checks are in `summary.json` under `diagnostics.stepPreflight`.

* `STEP_SOLID_COUNT_MISMATCH`: compare planned material bodies with the
  drawing. Use the shell bounds to check placements and over-cuts, not as
  proof of contact. Do not add bridges or delete pieces to hit a count.
* `STEP_NO_SOLID` / `STEP_OPEN_SHELL`: inspect boundary, inconsistent
  winding or non-manifold edge endpoints in model coordinates (mm).
* `STEP_NESTED_SHELL_UNSUPPORTED`: cavity ownership is inconclusive, not
  proof of extra parts. Do not fill the cavity to silence the warning.

An unavailable plan has null solid/void counts. At most eight 1-based shell
records and six bad edges are shown; `truncated` flags omissions. A mesh
preflight PASS is not native validity, drawing agreement or a benchmark score.
Rebuild corrected source through the same constraints and independent checks.

Local STEP readback also checks every shell for closure and requires a
non-empty triangulation for each face after preview export. This does not
replace the independent checker, certify a single part, or establish that a
drawing's dimensions are correct. Older readbacks are historical evidence.

For host-supplied drawings, set `expectedSolidCount` in the constraints
only when the expected number of connected material solids is known.
A disagreement with native STEP readback blocks delivery and returns
`STEP_SOLID_COUNT_MISMATCH`; omitting the field preserves the existing
multi-solid review behavior. Legitimate voids are shells, not extra solids.

STL-to-STEP export preserves a verified subset of cavities: exact axis-aligned
rectangular cavity shells strictly inside an exact rectangular container,
with one nesting level, clearance from the outer wall, and disjoint voids.
The export uses `BREP_WITH_VOIDS` with actual advanced face/edge topology;
both `solidCount` and `voidCount` are reported separately from shell count.
Drawing diagnostics preserve the STL boundary-component count and do not
call the certified cavity boundaries separate material components.
An independent native readback is still recommended for dimensional or
material acceptance. Touching, overlapping, non-rectangular, or unproven
nested shells stop with `STEP_NESTED_SHELL_UNSUPPORTED`; use a native solid
STEP exporter for those designs. The interoperability and shape scope do
not imply arbitrary void support.

## Measurement scope

The mesh is projected along the three coordinate axes. Red lines show projected
boundaries on the model-selected drawing crops. Edge support measures proximity
to ink within five pixels at 384 square, weighted by aspect ratio agreement.
Dimensions and annotation lines can inflate this value. The comparison assumes
aligned views. Through-bore checks match near-circular openings in the XY
projection against explicit through callouts corroborated by the second read.
Matching uses diameter and optional center distance in mm. Tolerance is the
larger of 0.5 mm and three raster pixels. Blind holes, threads, countersink
profiles and nonvertical bores need separate checks.

Candidates are ranked by fewer diagnostic errors and then by higher summed edge
support. A valid STEP can still disagree with the drawing. The official CAD
Score requires the private reference geometry.

A failed CLI export retains its structured error and STEP readback reasons in
the case report instead of collapsing to a trailing renderer warning.
Provider limits or authentication errors occur before geometry validation and
should be reported separately from rejected CAD. For the CADGenBench #102 pilot,
STEP writer 1.1 preserves the original mesh coordinates and computed directions
through decimal serialization; the same STL no longer triggers four off-plane
faces in the writer's readback. The strict plane tolerance is unchanged.

## STEP editing

### Bore target selection before geometry changes

Without an edit instruction, `step inspect --json` also reports
`planarWallEvidence`. It lists signed, native planar faces with inner loops,
separates complete circular rims from non-circular or unresolved loops, and
records bore IDs only when the native bore graph confirms an opening on that
face. Same-coordinate pairs use the existing bore measurement tolerance and
are grouped by exact host face. A report can be truncated and never assigns a
face the semantic role “primary wall” or authorizes an edit.

For a bounded two-wall instruction that describes opposite signed walls and a
same-coordinate small through-bore pair, focused inspection checks the
declared STEP frame and reports alternative matches among the 24 right-handed
axis mappings. Each match includes native host face IDs, bore IDs, large
circular landmarks, and whether both walls are at measured outer bounds.
An alternative match is a clarification, not a silent frame conversion or
a passed edit. Complete circular rim geometry alone is not proof of a passage.

`step inspect` lists individual measured features and a versioned
`boreRelations` inventory. A through or stepped passage is grouped only
when native topology proves a shared full circular rim or annular shoulder.
Coincident axes alone do not link cavities. Unresolved, interrupted or
unsupported ends remain visible; only a native inner rim on an oriented
planar face is a directional opening.

Diameter instructions can add `crossing Z=8 mm` to identify a stage whose
axis and strict interior span match the station, or `opening toward +Z`
to require a proven planar opening on that side. These clauses do not
override the original diameter. If a direction, station or source dimension
cannot be established, the editor asks for clarification rather than letting
vision change the instruction. A tied generic diameter request can use
vision to rank only the stages that passed the deterministic filters.
Views show projected candidate endpoints and captions matching visual table
IDs; a projection does not prove that the endpoint is exposed.

The selected stage keeps an original feature ID and source SHA-256 in
`diagnostics.boreSelection`. The persisted STEP readback verifies the target
and the other originally measured complete analytic stages. The existing
outside-region material proof and its tolerances still apply. The inventory
does not assert complete coverage of oblique, interrupted or faceted bores,
or infer a nearby feature from arbitrary relative language.

For an external agent, use a [source-bound STEP plan](../../docs/integrations/STEP_EDIT_PLANS.md)
when the intended geometric operation is known. The typed route does not
depend on the benchmark wording or delegate verification to the model.

Use the same command with `--task editing` for STEP inputs or `--task all` for a mixed batch.
Each editing folder needs one STEP file and a description.yaml with
`task_type: editing` and an English `description`. The editor uses build123d
and OpenCascade locally. When several measured candidates satisfy the same
diameter or unqualified spacing request, the editor can send a four-view
preview, the instruction and candidate table to the configured vision model.
Use `--no-edit-vision` for offline editing. Vision cannot resolve conflicting
measurements, discard a fixed-side constraint or choose a missing datum.
Responses are cached by STEP content, preview, query, model and bridge source.
The model selects an existing candidate ID or declines. The editor records
choices.json, views.png and selection.json under work/<sample>. Conflicting
starting distances stop the edit. Valid candidates with conflicting axes or
other reported ambiguities go to review/<sample>/output.step for inspection.
A successful validity check alone does not establish the intended target.

Supported requests use relative lengths in mm. Examples include

- "On the furthest face in the -Y direction, remove these three holes."
- "Increase the diameter of the central bore to 310mm."
- "Shrink the diameter of the largest bore by 5mm."
- "Widen the central bore along the Y axis by 2mm in diameter."
- "Extend the furthest surface in the +Z direction by 10 mm."
- "Two holes with axes collinear with Z are aligned along the X axis. Increase their spacing from 20mm apart to 30mm apart."

The editor targets a single solid and axis-aligned features. Centered bores
use the bounding-box center unless the CLI caller explicitly selects a bore
with `--features` using an ID from `agentscad step inspect`. For diameter
edits, `to` sets the final diameter and `by` specifies the change.

Spacing alone preserves the pair midpoint. For a pair along the native X
axis, append **one** sentence such as `Keep the left hole fixed at X=-10mm.`
or `Keep the right hole fixed.` Left means lower X. The stated coordinate,
if present, must agree with the source. Given centers −10 and +10 mm, a new
30 mm spacing yields −15 and +15 by default, −10 and +20 with the left hole
fixed, or −20 and +10 with the right hole fixed. The fixed-side route
requires one unambiguous measured pair; conflicting or extra clauses stop
the edit instead of silently restoring the midpoint. The separate “far end”
form supports only an axis-aligned rectangular plate with one through-bore
pair closer to the specified positive end than to its opposite. Otherwise
confirm the source frame and supply a measured plan.

On a failed spacing selection, `step inspect --instruction ... --json` can
report measured distances and native source axes for certified, co-hosted
planar through-bores. It never substitutes a measured distance for the
requested original spacing, resolves a far-end datum, or rewrites axes.
Only complete cylindrical walls qualify for these edits. The feature inventory
also records external cylinders, partial cylinders and planar capsule openings.
Ambiguous targets, complex feature changes and unrecognized instructions can fail.
Inspect work/<sample>/features.json and the run summary for the measured scope.

STEP readback checks the edited dimension to 0.0001 mm, compares the net
volume of added and removed solids with the analytic change, and bounds the
remaining Boolean differences outside the editing tools to 0.001 cubic mm.
For cylindrical bore enlargement the cutter removes only the annular increment,
preserving recessed material inside the original bore. The editor checks both
differences before export, then uses OpenCascade GlueShift for the coincident
faces on STEP readback and checks both differences again. See
`diagnostics.timingsSeconds` for native edit stages. Successful runs also expose
`diagnostics.runnerTimingsSeconds` for input staging, the edit worker, the
independent structural checker, optional preview, and artifact publication.
Worker durations include interpreter startup; they are not pure geometry time.
Drawing projection dependencies load only when needed. The edit and check
subprocesses, timeouts, and acceptance rules are unchanged. A timeout reports
the active stage within the 300-second edit budget.

The runner copies conflict-free results to results/<sample>/output.step after the
official local validity check succeeds.

Run the fixture suite with
`.venv/bin/python -m unittest discover -s bench/cadgenbench`.

## Experimental warm STEP execution

A long-lived local MCP server or SDK host can opt into interpreter reuse:

```sh
AGENTSCAD_STEP_WARM=1 bun src/mcp/server.ts --profile cad-import --workspace "$PWD"
```

The browser's local import route uses the same Core operation and can use this
setting when its server is started with the opt-in environment variable.
Disable vision for STEP edits; regular STEP inspection also reuses an isolated
interpreter. Drawings, special material/circular-transition inspections,
model-assisted edits, retained review candidates, Windows and ephemeral hosts
use the cold path.
An independent checker still imports and verifies each completed STEP. The
warm worker only reuses imported dependencies, not source shapes or accepted
geometry. Requests have distinct temporary directories. The coordinator
starts the separate inspector, editor and checker lazily, retires after 32 requests or 60 seconds idle,
and kills its process group on cancellation; a busy host or different workspace/browser owner uses the original
cold path. Startup fallback is allowed only before a request is dispatched.
There is no automatic replay of a failed or cancelled edit. Optional preview
still uses the existing bounded subprocess and can dominate browser latency.
A one-shot CLI does not amortize interpreter startup; leave the opt-in off
for one-shot calls. Persistent MCP/SDK amortizes startup; SDK hosts can call `disposeWarmStepRuntime()` when shutting down. Default behavior is cold, with no change to gate or
tolerance semantics.

The browser API also accepts a JSON `plan` form field in lieu of text, model
or vision. The shared source-bound plan validator and error envelope apply;
the frontend may continue sending ordinary instruction text.

## Selecting a through bore by diameter

For a complete inventory of straight, single-stage through-bores, “fill the
smallest round through-hole” ranks the measured diameters. Use “smaller” when
comparing two diameter classes. A tie within the existing comparison tolerance
returns `CLARIFICATION_REQUIRED`, with measured candidates and no output STEP.
Select a candidate by its two native transverse coordinates, for example:

```sh
agentscad step edit part.step 'Fill the round through-hole whose axis crosses X=-12 mm and Y=0 mm. Keep everything else unchanged.' --out edited
```

The same source binding, material proof and STEP readback still apply. The
selector does not compare incomplete inventories or stepped through passages.

## Declarative source-bound bore selector

An external coding agent can use the existing typed plan envelope without
manually copying a face ID, center or diameter from each candidate. Inspect
the source to get its actual SHA, then write a JSON plan such as:

```json
{
  "version": 1,
  "sourceSha256": "<64-character SHA from the original STEP inspection>",
  "operation": {
    "kind": "selectStraightThroughBore",
    "selector": {
      "axis": "Z",
      "coordinateMm": {"Y": 9},
      "rank": {"by": "diameter", "order": "max"}
    },
    "mutation": {"kind": "resize", "targetDiameterMm": 8.4}
  }
}
```

```sh
agentscad step inspect part.step --plan plan.json --json
agentscad step edit part.step --plan plan.json --out edited --no-preview --json
```

This scope is only certified, axis-aligned, straight single-stage through
bores. Combine optional exact diameter and one/two transverse coordinate
filters; rank optionally by diameter or native transverse X/Y/Z using min
or max **after filtering**. Use `{"kind":"fill"}` to fill one selected bore.
The engine requires a complete inventory and unique measured target. It
rejects stale source hashes, conflicting predicates and axial ranks; ties
within existing measurement tolerance require clarification. Preflight
returns a source-bound `compiledPlan` only when eligibility is established.
The editor repeats binding against the original source and executes the
existing verified fill/resize operator. No model is called by these commands;
the host interprets the user's words into the explicit query. English parsing
is unchanged; this is not a general natural-language solver.

## Atomic compound bore editing

Use the same selector and mutation schema to compose two to eight distinct
straight through-bores in a single plan. Every action specifies its exact
expected target count; ties are only accepted when the explicit count includes
the whole tied set. Example operation within a version-1 source-bound plan:

```json
{
  "kind": "composeStraightThroughBoreEdits",
  "actions": [
    {"selector": {"axis":"Z","diameterMm":4},
     "mutation":{"kind":"fill"}, "expectedCount":2},
    {"selector": {"axis":"Z","coordinateMm":{"Y":12},"rank":{"by":"diameter","order":"max"}},
     "mutation":{"kind":"resize","targetDiameterMm":9}, "expectedCount":1}
  ]
}
```

All selections are bound on the original STEP once, before any mutation.
Original IDs provide evidence, not identity on edited files: each next stage
rebinds the locked measured location, diameter and axial span against the
previous verified STEP. Ranks never change during execution. Duplicate targets,
wrong counts and overlapping/touching affected bounds refuse the entire plan.
Each native fill/resize uses its original proof and a separate STEP readback;
the cumulative measured outside material change stays within 0.001 mm³.
The final inventory confirms preserved and edited straight through-bores, and
the outer structural checker remains independent. Intermediate files live in a
temporary transaction directory; no partial candidate is published on failure.
Preflight only reports eligibility, not verification. This intentionally does
not support conflicting changes to the same bore, interacting swept regions,
arbitrary CAD scripts, or unknown operation families.

## Filling a measured pair of through bores

Use `agentscad step inspect part.step --json` to identify two distinct complete
cylindrical through bores. For a source with several nearby holes, choose and
confirm the two source IDs before editing. A `fillThroughBorePair` operation has
`members` (exactly two source references) and `sharedCoordinateAxis` (`X`,
`Y`, or `Z`). Each member has `featureId`, `axis`, `centerMm`,
`expectedDiameterMm`, `expectedStartMm`, and `expectedEndMm`, as for
`fillThroughBore`. Put the operation in the version-1 plan envelope and copy
the `sourceSha256` from inspection. Run
`agentscad step edit part.step --plan plan.json --out edited --no-preview`.

The shared coordinate must be transverse to both bores. The planner checks
the actual source measurements and requires the same two planar host faces
for both bores. An open-edge notch, blind bore, split host, or intersecting
proof region is not eligible. The CLI writes neither hole if any binding or
material check fails. Both edits share one STEP readback and the existing
0.001 mm³ two-way material error budget. This is a typed plan, not an
expanded interpretation of free-form requests.

## Editing a stepped bore through the AgentSCAD CLI

Run `agentscad step inspect part.step --json`. In the result, `counterbores`
lists candidate adjacent, coaxial, complete cylindrical wall pairs (X/Y/Z).
Use the selected entry as the operation object, adding
`"kind": "setCounterboreDepth"` and a positive `targetDepthMm`. Wrap the
operation with `version: 1` and the inspection's `sourceSha256`. Pass the
saved file to `agentscad step edit part.step --plan plan.json --out edited`.
No model or prompt matching is needed.

Depth is the large stage's axial length, measured from its fixed outer end
toward the pilot. Direction points from pilot to large stage. Both original
diameters, feature IDs, axis, centerline and starting depth must match.
The pilot and large stage must both survive. This operation moves one
shoulder; it does not widen either stage, relocate the axis or choose a
feature based on a benchmark ID. Intersected, faceted and non-axis-aligned
walls are outside this selector. Inspect output is a candidate, not an
acceptance certificate: the command checks measured stage extents and
diameters after STEP export, verifies the signed analytic annular volume,
and compares reference vs exported material in both directions in axial
slabs under one 0.001 mm³ budget. No physical fit claim is implied.

### Diagnose an inherited non-manifold mesh edge

After an independent mesh rejection, compare the emitted STEP with the
unmodified source using the same installed evaluator, without changing
either STEP or the official result:

```sh
PYTHONPATH=/path/to/cadgenbench/src python -B bench/cadgenbench/mesh_defect_provenance.py \
  original.step candidate.step
```

The optional repeatable `--edit-box XMIN YMIN ZMIN XMAX YMAX ZMAX` asks the
diagnostic to independently certify all changed oriented STEP trims inside
those boxes. An inherited-outside classification additionally requires each
matched edge's **entire** incident triangle envelope to be disjoint from the
verified boxes. Exact XYZ endpoints, all third vertices and their directed
edge incidence must match one-to-one at the same tessellation deflection;
numeric vertex IDs, coincident-but-distinct candidate edges, and matching
error text alone prove nothing. A newly observed or changed signature does
not by itself assign fault to the edit rather than tessellation.

The JSON describes this limited replay only. Its successful command exit
means the report was emitted; it is **not** a validity/score result, is
never called by the edit CLI, and cannot waive independent rejection.
Other mesh failure categories, noncomparable rungs and exhausted budgets
return an inconclusive diagnosis. Inputs are hashed before and after;
the process is time-bounded and only reads the two supplied STEP files.

### Fillet a flange's outer perimeter

This route is for a widest, interior planar flange with a measured circular
bolt pattern, a sharp outer edge on one face and an already rounded opposite
outer edge. State the section plane, bolt count, opposite and target sides,
and the new radius. The operation edits the complete sharp outer loop (a
circle or tangent circular arcs), not a hole rim or just one segment.

The bounded English entry consumes each stated fact and reports its source-bound
compiled plan and original clause spans. Coding agents can use the same
readback-verifying path through `step edit --plan plan.json` with no model key.
See the [flange plan contract](../../docs/integrations/STEP_EDIT_PLANS.md#complete-an-already-identifiable-flange-perimeter).

The engine requires one flange whose through passages join the two measured
planes and whose opposite rim is a matching, toroidally rounded profile.
A contradictory sign in the actual native axis is rejected. If the described
axis is different, the flange can bind only when the full asymmetric
geometry uniquely identifies the target relative to its opposite. The edit
report records the described and measured signed axes; it does not assert a
complete frame rotation or transform the STEP. Unsupported curve types,
overlapping radii, disconnected loops, and ambiguous or extra edits stop
before delivery.

`step inspect --instruction ... --json` can report this binding without
building a candidate. The editor checks the full outer arc/radius coverage
and all bolt passages on serialized STEP readback, then compares both
directed material differences against independently revolved arc wedges.
Added, extra, missing and accounting errors share the 0.001 mm³ limit.
Subtraction of two whole-solid integrals is not the material proof.

### Reposition a measured through-bore pair

Use the version-1 source-bound plan envelope from `step inspect`. Set
`operation.kind` to `relocateBorePair`, supply two `members` with the same
source references as `fillThroughBorePair`, and add `spacingAxis`,
`expectedSpacingMm` and `targetSpacingMm`. Omit `fixedFeatureId` to preserve
the midpoint, or set it to the original feature ID of one of those members
to move only the other. The member order does not select the fixed bore.
Neither diameter changes.
For example, two equal Z-axis bores at X = −11 and +11 mm with the same
Y use `spacingAxis: "X"`, `expectedSpacingMm: 22` and `targetSpacingMm: 26`.
Verify the original distance and axes first. Never substitute measured values
for conflicting user instructions without clarification.

The typed route and fixed-side English instructions require single-stage
bores on the same pair of planar hosts with private STEP geometry, explicit
circular rims and one seam per wall. The English route records its bound
`compiledPlan` and `spacingConstraints`. Both routes reject unsupported
representations, shared points and touching proof boxes. Readback verifies
both absolute centers and protected oriented trims, including the stationary
bore wall and rims when fixed. Each moving bore needs both directed local
material differences, even for overlapping old/new hole footprints, under
one shared 0.001 mm³ budget. See `roundtripProof.materialCells` and, for a
fixed bore, `roundtripProof.fixedFeatureId` and `roundtripProof.fixedCenterMm`.

Only on this relocation path, after exact source ownership, oriented boundary,
dimension and signed local material checks succeed, a finite discrepancy
between whole-solid integration and the signed local change above 0.001 mm³
is reported as `RELOCATION_WHOLE_VOLUME_DRIFT`, not used to replace the
local proof. `roundtripProof.wholeVolumeAccounting` retains both measurements,
the signed residual and threshold. A local mismatch, uncertain Boolean, changed
protected trim or nonfinite result still stops delivery.

## Declarative planar caps and mixed atomic edits

A `selectPlanarFace` operation selects a **single-wire, axis-aligned planar
face** from the original STEP using a signed native normal, optional measured
center coordinates/area, and optional min/max rank. It compiles to the existing
`extendPlanarFace` operator; selection is not a geometry acceptance claim.

```json
{
  "kind": "selectPlanarFace",
  "selector": {"axis": "Z", "direction": 1, "coordinateMm": {"X": 22}, "areaMm2": 120},
  "mutation": {"kind": "extend", "distanceMm": 3}
}
```

With `composeStepEdits`, the same selection mechanism can bind multiple
independent planar caps and straight through-bores in a single transaction.
Every action specifies its family and exact expected count (2–8 total).
For example, extend a mounting pad and enlarge a separate bore:

```json
{
  "kind": "composeStepEdits",
  "actions": [
    {"family": "plane", "selector": {"axis": "Z", "direction": 1, "coordinateMm": {"X": 22}, "areaMm2": 120},
     "mutation": {"kind": "extend", "distanceMm": 3}, "expectedCount": 1},
    {"family": "bore", "selector": {"axis": "Z", "diameterMm": 4},
     "mutation": {"kind": "resize", "targetDiameterMm": 6}, "expectedCount": 1}
  ]
}
```

Place the operation in the ordinary version-1 envelope with the inspected
`sourceSha256`. Use the same plan in STEP inspect and edit. All target locks
are made before the first edit. Ranking is applied after filtering, with ties
accepted only if the explicitly requested count matches. A pad is rebound
using its original normal, center, area and bounding box; final readback must
also find its translated cap. Each intermediate undergoes the original native
material proof and a separate structural check. The original certified bore
inventory must still match the requested final state, and the total outside
material difference remains subject to the existing 0.001 mm³ budget. No
intermediate output is published on failure.

This is deliberately scoped to isolated outward extensions of planar caps
(such as flat mounting pads) and straight through-bores. It does not imply
support for arbitrary surfaces, local trims, overlapping/contacting mutations,
slots, or all boss geometries. An eligible preflight can still fail at native
construction or verification. The existing bore-only compound format remains
compatible.

## Measured straight through-slot resizing

`step inspect` lists advisory `throughSlotCandidates` by pairing capsule-shaped
openings on opposing local planar host faces of the source. `selectThroughSlot` binds a
native passage axis, optional transverse length axis, measured coordinates,
width/length and optional min/max rank. Overall length includes the two round
ends. Width and length can be set independently; center, axis, orientation
and passage depth stay fixed.

```json
{
  "kind": "selectThroughSlot",
  "selector": {"axis": "Z", "lengthAxis": "X", "coordinateMm": {"X": -18}, "widthMm": 6},
  "mutation": {"kind": "resize", "targetLengthMm": 24, "targetWidthMm": 8}
}
```

As with other typed operations, wrap in the version-1 envelope with
`sourceSha256`; preflight with `step inspect --plan`, then use
`step edit --plan`. Ranking follows filtering and ties require clarification.
Paired openings are not a proof of an unobstructed passage.

The native edit checks that the original capsule is empty and that a continuous
local material collar surrounds both old and proposed contours before editing.
It then verifies the exact intended material additions/removals in both Boolean
directions, exports and reads back the new slot dimensions and position,
and compares the STEP roundtrip in both directions. Since STEP can repartition
arc edges, the reimported shape must independently match the entire new
capsule void and its surrounding material collar. If the four-edge opening
pattern is absent but those geometric and roundtrip proofs pass, the report
labels the dimensions material-verified rather than claiming an edge-based
measurement. All material discrepancies
share the existing 0.001 mm³ budget. The separate structural checker still
runs before product output. A failed operation does not publish a STEP.

Scope: isolated straight capsule through-slots between opposing local
planar openings, with a native passage axis and unobstructed straight outward
approach to the exterior. The measured centerline can have
an arbitrary in-plane direction; the optional lengthAxis filter only matches
native-aligned centerlines. Blind, oblique passage axes, internally obstructed
and interacting slots are outside this scope. The collar is a conservative
geometric applicability check, not a manufacturing or structural certification.
Certified isolated slots can also be members of a mixed transaction, as described below.

### Through-bore fill of a placed STEP body

On a source-bound, certified single straight through-bore, source-record
grafting remains preferred. Some valid exported solids are wrapped in a
STEP placement relationship, so the raw-record graft cannot bind geometry
in the imported coordinate frame. If graft **preparation** is unsupported,
the editor may fill the exact same measured native passage and re-export the
solid. It verifies the exported B-rep directly against the original and the
intended addition in both Boolean directions, using the existing shared
0.001 mm³ budget. An unsupported or failed proof **after** a graft candidate
has been built never switches routes. The alternative preserves verified
geometry, not the original STEP entity text. Separate output structure checks
still apply. This does not broaden pair-fill or unsupported bore selections.


### Circular bores and capsule slots on one STEP solid

An interrupted cylinder is not automatically a bore or a slot. The bore
selector may account for an otherwise unresolved wall only if **both distinct
half-cylinder end stages** of the same measured paired slot match in axis,
center, diameter and axial span, and the original source proves an empty
capsule and complete surrounding material collar. Unaccounted or ambiguous
walls still block inventory-based selection. The certificate is exposed as
`classifiedSlots`; slot ends never participate in circular-bore ranking.

`composeStepEdits` accepts a slot action with `family: "slot"`, the same
selector and resize mutation as `selectThroughSlot`, and `expectedCount: 1`.
Together with bore and planar-cap actions, it uses the existing 2–8 original
target lock and atomic execution. The affected regions must be disjoint;
overlap with any original certified slot or bore is rejected. Final readback
recertifies both inventories, including unchanged slots and the dimensions
of resized slots. A failed stage never publishes a partial model.

This is limited to complete, isolated native-axis through capsules and the
existing supported bore/planar-cap operations. In-plane slot direction may
be rotated. Blind/obstructed slots, open notches, unresolved cylinder walls,
overlapping edits and arbitrary freeform geometry remain unsupported.


Local slot mouths need not be at the global extrema of the part. For
example, an unrelated raised mounting pad may stand above the local slot
deck. The source and final material proofs additionally require the straight
approach prism from each local opening to the solid's outer bounds to be
empty. This certifies exterior access instead of merely allowing internal
paired cavities; an overhead bridge that blocks the approach is rejected.

### Exact separation when affected boxes overlap

Bore and compound STEP plans first reject any unresolved target, then use
axis-aligned bounding boxes as a fast separation screen. Overlapping boxes
are not proof of interference. In that case the native cylinder, slot
collar or matched planar sweep must independently show positive clearance
above the existing 0.0001 mm margin and zero common solid material. The
positive evidence is reported in `nativeClearances`; touching, containment,
real intersection and unresolved native proofs still refuse. The source
target locks, material verification budget and atomic execution are unchanged.
