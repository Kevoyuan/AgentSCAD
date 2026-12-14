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

For an external agent, use a [source-bound STEP plan](../../docs/integrations/STEP_EDIT_PLANS.md)
when the intended geometric operation is known. The typed route does not
depend on the benchmark wording or delegate verification to the model.

Use the same command with `--task editing` for STEP inputs or `--task all` for a mixed batch.
Each editing folder needs one STEP file and a description.yaml with
`task_type: editing` and an English `description`. The editor uses build123d
and OpenCascade locally. When exact diameter or spacing target selection fails, the editor sends a
four-view preview, the instruction and measured candidate table to the
configured vision model. Use `--no-edit-vision` for offline editing.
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
edits, `to` sets the final diameter and `by` specifies the change. Spacing edits preserve the pair midpoint.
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
`diagnostics.timingsSeconds` for stage durations. A timeout reports the active
stage within the 300-second edit budget.

The runner copies conflict-free results to results/<sample>/output.step after the
official local validity check succeeds.

Run the fixture suite with
`.venv/bin/python -m unittest discover -s bench/cadgenbench`.
