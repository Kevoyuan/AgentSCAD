# Source-bound STEP edits

The host agent decides **what** to change; the CAD engine decides **whether the
requested change is supported and geometrically verified**. Do not send code
or translate a typed plan back to natural language to execute it.

1. Run `agentscad step inspect part.step --json`. Use `sourceSha256`,
   `features[].id`, each feature's `axis` and `center`, or a measured
   `extremeFaces` entry with exactly one planar face. Axes are those of the
   imported solid, not inferred directions in a drawing.
2. Form one typed operation with both the measured precondition and the intended
   dimension. Get the live schema with `agentscad schema step.edit --json`.
3. Use `agentscad step edit part.step --plan plan.json --out edited --json`.
   Local MCP (`cad_step_edit`) and the SDK accept the same inline `plan`.
4. Read the resulting `summary.json` and `model.step`. The requested dimension,
   expected material change and outside-region change must be verified.
   If any verification fails, a candidate is not a successful output.

### Optional offline applicability check

Run `agentscad step inspect part.step --instruction '…' --json` or
`agentscad step inspect part.step --plan plan.json --json`. Inspection is
read-only and uses neither a model nor the STEP writer. With either flag,
it returns focused preflight facts instead of the full bore/opening inventory.
Inspect without flags for that full inventory. Both modes also return
`sourceStatus`: `parseFailed`, `noSolid`, `multipleSolids`, `invalidSolid`,
or `validSingleSolid`. `readStatus` reports the STEP reader result,
`kernelValid` mirrors the legacy `valid` flag, and
`eligibleForSingleSolidEdit` only describes source eligibility. A parsed
sheet and a truncated file can both have zero solids and a legacy
`valid: true`; neither is eligible. The
`stepEditPreflight` object records the source digest, the scoped operation
family, and what was established or is still missing. A result of
`eligible` only allows an attempt; it never certifies that a candidate
exists or that STEP readback or acceptance passed. If the operation is
outside the advisory's current coverage, the result says
`notEvaluated`, not that the normal editor cannot handle it.

On a legacy instruction failure within the same supported advisory
scope, `errors[].details.stepEditPreflight` may explain the target datum,
unsupported family, or unsupported geometry. The original CLI failure,
source/verification gates and independent benchmark results are unchanged.

Example plan (substitute the actual digest and features from inspection):

```json
{
  "version": 1,
  "sourceSha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "operation": {
    "kind": "resizeBore",
    "featureId": 2,
    "axis": "Z",
    "centerMm": [18, 12, 0],
    "expectedDiameterMm": 8,
    "targetDiameterMm": 10
  }
}
```

| Operation | Measured precondition | Edit |
|---|---|---|
| `removeInternalBoreGroove` | Axis, measured axis center, expected nominal and larger groove diameters, and measured start/end positions | Fill one source-bound annular groove; keep verified perpendicular bores open |
| `replaceCircularTransitions` | One or two coaxial complete circular transitions between a signed plane and measured perpendicular cylinders | Restore an explicit sharp corner or replace an old circular chamfer/fillet with a new fillet |
| `filletFlangePerimeter` | One widest interior flange, a common circular bolt pattern, and uniquely opposed rounded and sharp outer rims | Round the complete measured sharp perimeter; keep the other rim and all bolt passages |
| `resizeBore` | Feature ID, axis, center and original bore diameter | Set one absolute diameter |
| `fillThroughBore` | Feature ID, axis, center, `expectedDiameterMm`, and the ordered measured axial `expectedStartMm` / `expectedEndMm` | Fill one straight analytic through-bore with two verified planar openings |
| `resizeOuterCylinders` | Full exterior reference feature ID, 1–8 full parallel off-axis feature IDs, stated original diameter | Shrink the selected spans to one absolute diameter, keeping their axes and axial extents |
| `extendExtremeFace` | Axis, direction (-1 or +1), original signed plane position, one planar face | Move that boundary outward by a positive distance |
| `extendPlanarFace` / `extendPlanarFaces` | Axis, outward direction, centroid and area of each unique measured cap | Extrude one local profile, or 2–16 mutually disjoint profiles atomically, along their outward normals |
| `extendAnnularSpans` | Axis, expected pair count, opening diameters and span of opposed circular rings | Increase the end-to-end span symmetrically about each original midpoint |
| `extendAnnularCapToOpening` | Signed axis, one sharp annulus center and two diameters, and a distinct same-facing round bore center and diameter | Sweep outward, keeping both rim diameters, to the bore's opening plane |
| `shortenRoundedHexTerminal` | Signed axis, measured centroid and area of one regular hex cap, with a verified straight bridge below rounded terminal | Shift the rounded terminal inward and preserve all outside trimmed faces |
| `extendRoundedRectTerminal` | Signed axis, measured centroids and areas of the rounded rectangular terminal and its fixed attachment face, original and target height | Move the rounded terminal outward using its verified straight wall bridge; keep its measured attachment and protected source faces unchanged |
| `trimToAxialBounds` | Axis and both original signed extrema | Remove only material outside two explicit target planes |
| `thickenEndDisc` | Feature ID, axis, center, direction, original axial thickness and a complete circular datum face | Set a greater axial thickness |

### From explicit measured instructions to a plan

The local CLI can compile two more families of English requests without a model:
an inward trim of a named native outer plane that keeps the opposite measured plane
fixed, or an outward extension of one planar cap whose two transverse center
coordinates and original axial coordinate are explicit. For example:

- `Trim the top surface from Z=8 mm down to Z=4 mm; keep the bottom at Z=-7 mm fixed and retain the through-hole.`
- `Raise just the shorter post centered at X=-13 mm and Y=3 mm from Z=5 mm to Z=7 mm. Leave the taller post and base alone.`

Use the coordinates of the imported STEP. `top`/`bottom` refer to native +Z/−Z;
other trim directions need an explicit signed axis. The first example binds both
extrema and checks for one straight axial through-hole spanning them before trimming.
The second binds a planar cap by its measured center and outward normal, and checks
for a higher same-facing source cap when the request uses that relation. The operator
sweeps only the selected profile, with the original clearance and material checks.
Neither route infers hidden CAD history or accepts additional edit actions.

A two-wall bore pair also accepts the action-first form describing the pair's
shared coordinate, its signed offset from the big opening, and the number of large
openings on the opposite face. It uses the same native two-wall binding as the
wall-first form. It still requires a unique pair of complete through-bores.

Inspect with `step inspect --instruction` before editing if desired. The
`compiledPlan` is bound to the exact source SHA-256. An eligible inspection is
not proof that a STEP was constructed or verified. A conflicting plane, missing
or ambiguous target, or extra action does not authorize a partial edit.

### Complete an already identifiable flange perimeter

A coding agent can pass a plan directly, without configuring a model in
AgentSCAD. The `filletFlangePerimeter` operation requires the same measured
flange and the same STEP readback and directed-material checks as the English
edit. It does not expose a bypass, per-edge override or arbitrary fillet.

```json
{
  "version": 1,
  "sourceSha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "operation": {
    "kind": "filletFlangePerimeter",
    "referenceFrame": "native",
    "requestedAxis": "Z",
    "requestedDirection": 1,
    "boltCount": 6,
    "radiusMm": 0.9
  }
}
```

Substitute the actual source SHA-256 from inspection. All fields are required.
`native` requires the actual imported STEP axis and sign. Use
`flange-relative` only when the intended signed rim is identified by the
full asymmetric flange description, not by an absolute native coordinate.
A relation may bind a differently named STEP axis, but only with the
complete unique geometric witness; it cannot flip an explicit sign on the
same native axis. The result records both axes without transforming the part.

The operation binds 3–64 equally spaced single-stage through passages between
the same two planes, one widest interior flange and one matching opposite
toroidally rounded perimeter. The selected sharp perimeter is the full
circle or closed chain of supported circular arcs. A radius outside the
perimeter's supported geometry, missing opposite-round evidence, or multiple
matches stops the edit. The engine is not choosing an unspecified target.

For a bounded English instruction, state all of these facts: the widest
interior flange and its section plane, the number of holes on its bolt
circle, which signed rim is already rounded, which opposite signed rim is
sharp, and the requested radius on the sharp outer rim. For example:

> Use the widest interior flange in the XY plane. The flange carries a ring
> of six through bolt holes. The -Z face is already rounded; the +Z face is
> sharp. Fillet the outer perimeter of the +Z flange face with a radius
> of 0.9 mm.

English facts may be reordered when each is explicit. Unsupported or
additional clauses are not ignored. The English route records a
`compiledPlan` and the exact consumed clause spans in `instructionEvidence`.
An eligible English `step inspect` reports these under its observations;
it has not built, verified, or delivered a STEP. The typed route records
the caller's `structuredPlan`. Both execute through the same bounded
native geometry path and retain the same 0.001 mm³ directed-material limit.

### Discover original circular transitions

Run `agentscad step inspect part.step --circular-transitions --json`.
The SDK and local MCP `cad_step_inspect` accept the same mode through
`{"path":"part.step","circularTransitions":true}`. This mode is offline and
mutually exclusive with `--instruction`, `--plan` and `--material-self-check`.
It never calls a model, writes a STEP, runs the edit, or compares completed
geometry with a reference.

The report shows the original file's SHA-256, native principal-axis cap plane
and outward normal, transverse cylinder center, cylinder support radius,
measured cap and wall trim positions, radial and axial old legs, and either
the old toroidal fillet radius or the old chamfer. `capLoopRole` describes an
inner or outer loop of that plane, not whether the wall belongs to a hole
or an exterior solid. Use `cylindricalWallRole` for that distinction:
`exteriorSurface` has an outward radial material normal, and `boreSurface`
has an inward radial material normal. An exterior boss root can bound an
**inner** loop of its supporting shoulder plane. Do not select an outer
diameter by filtering for `capLoopRole: "outer"`.
`coaxialCandidateIds` lists other reported transitions on the same cap and
axis. The topology indices are inspection evidence from this import; they
are not stable identities or an authorization to select after a source change.

Use `selectorStatus` separately from `status`. `unique` describes the original
v38 source rim selector in the scanned geometry, not which rim the user means
or whether a new radius is feasible. A sharp rim can compete with that
selector even when it is not itself a discovered transition: `ambiguous`
reports the matching wires. `truncated` means a scan or output cap was reached
and uniqueness is not established. `completed` with no observed candidates
means no **supported** full circular transition was found in the covered
source; `sourceUnsupported` instead describes an invalid or unsupported
source, such as a file with multiple solids. Noncircular or incomplete
transitions and unsupported curved surfaces are not approximated.

To form a real plan, explicitly select the row or two coaxial rows on the
same plane and choose each `to` after resolving the user's intent. Use the
reported `sourceSha256`, copy `planOperationFields` into the operation, and
set `transitions` to the chosen `planMemberFields` with your explicit
replacement profiles. For example, with one **already chosen** row:

```js
const plan = {
  version: 1,
  sourceSha256: inspection.sourceSha256,
  operation: {
    ...chosen.planOperationFields,
    transitions: [{ ...chosen.planMemberFields, to: { kind: "sharp" } }],
  },
};
```

There is deliberately no proposed `to` in the inventory. Check the completed
plan with `step inspect part.step --plan plan.json --json` before using
`step edit`. Even eligible preflight stays `executionStatus: "notRun"` and
`candidateVerified: false`. A direction in an English request is never
silently mapped to a different source axis, side or cap.

### Walkthrough: restore one corner of a ring

This offline example makes its own STEP files; no benchmark input or model key
is needed. Use a configured AgentSCAD STEP runtime, `jq`, and the same
Python/build123d interpreter. Run the blocks in order in the same shell and
stop if a command fails.

**1. Measure the source.** The fixture is a bored ring with four different
chamfers, one on the outside and one at the bore on each end. The second STEP
is a fixture-specific reference made from the specified cross-section, not a
copy of an AgentSCAD result. The inventory reads only the original ring.

```sh
work="$(mktemp -d)"
cad_python="${AGENTSCAD_CAD_PYTHON:-$HOME/.local/share/agentscad/.agentscad/python/bin/python}"
"$cad_python" - "$work" <<'PY'
from pathlib import Path
import sys
from build123d import Axis, Edge, Face, Solid, Wire, export_step

def annulus(profile):
    points = [(r, 0, z) for r, z in profile]
    edges = [Edge.make_line(a, b) for a, b in zip(points, points[1:] + points[:1])]
    return Solid.revolve(Face(Wire(edges)), 360, Axis.Z)

root = Path(sys.argv[1])
left = [(8, -7.4), (8, 6), (9.1, 8)]
right = [(22, -7), (20.8, -9), (9.3, -9)]
export_step(annulus(left + [(20.3, 8), (22, 5.5)] + right), root / "ring.step")
export_step(annulus(left + [(22, 8)] + right), root / "expected.step")
PY

agentscad step inspect ring.step --circular-transitions --json --workspace "$work" \
  > "$work/discovery.json"
jq -r '.result.circularTransitions.candidates[] |
  [.id, .planOperationFields.axis, .planOperationFields.normalDirection,
   .planOperationFields.planePositionMm, .cylindricalWallRole,
   .planMemberFields.supportRadiusMm, .selectorStatus] | @tsv' "$work/discovery.json"
```

**2. Resolve the intent and record it.** “Remove the chamfer” is ambiguous.
The table should show four candidates: the R22 exterior and R8 bore, each on
native +Z (`z=8` mm) and −Z (`z=-9` mm). Each may be a unique *geometry selector*
but none is a uniquely intended edit without a side and wall. If the user's
drawing says +X but the measured part only offers ±Z, ask the user to confirm
the frame or point to the rim. Do not rank, flip, or pick the first row.

Say the user confirms: “Restore the sharp R22 outside corner on native +Z
at `z=8 mm`; leave the bore and the other end alone.” Bind that exact row,
preserve its measured old chamfer, and explicitly set `to: {kind: "sharp"}`.
This saves the original SHA-256 inside `plan.json`; rerun discovery if the
source is re-exported or otherwise changes. The small comparison tolerance
below is only for matching the synthetic fixture's displayed dimensions;
the measured values go into the plan unchanged.

```sh
jq -e --arg axis Z --argjson sign 1 --argjson cap 8 --argjson radius 22 '
  .result.circularTransitions as $i |
  if $i.status != "completed" or $i.truncated then error("incomplete inventory") else
    [$i.candidates[] | select(
      .cylindricalWallRole == "exteriorSurface" and
      .planOperationFields.axis == $axis and .planOperationFields.normalDirection == $sign and
      ((.planOperationFields.planePositionMm - $cap) | fabs) < 0.000001 and
      ((.planMemberFields.supportRadiusMm - $radius) | fabs) < 0.000001)] |
    if length != 1 or .[0].selectorStatus != "unique" then error("clarify the target") else
      .[0] | {version: 1, sourceSha256: $i.sourceSha256,
        operation: (.planOperationFields + {
          transitions: [.planMemberFields + {to: {kind: "sharp"}}]})}
    end
  end' "$work/discovery.json" > "$work/plan.json"

agentscad step inspect ring.step --plan plan.json --json --workspace "$work" \
  > "$work/preflight.json"
jq -e '.result.stepEditPreflight |
  .status == "eligible" and .reason == "CIRCULAR_TRANSITION_BOUND" and
  .executionStatus == "notRun" and (.candidateVerified == false)' "$work/preflight.json"
```

**3. Run the edit.** Reuse the same source and saved plan. A green preflight
only means the original supports bind; it has not built or verified a
candidate. The edit below also checks the product's directed-material result.
The edited file is `edited/model.step` inside the example workspace.

```sh
agentscad step edit ring.step --plan plan.json --no-preview --out edited \
  --json --workspace "$work" > "$work/edit.json"
jq -e '.status == "COMPLETED" and .execution.llmCalls == 0 and
  (.result.reviewRequired == false) and
  (.result.diagnostics.transitionEvidence | length == 1 and all(.targetVerified)) and
  (.result.diagnostics.roundtripProof | .totalErrorMm3 <= .strictLimitMm3)' \
  "$work/edit.json"
```

**4. Check the actual STEP independently of the edit code.** This separate
reader (using the same CAD kernel, not AgentSCAD's binder or material checker)
requires one valid solid/shell and compares the output to the expected
cross-section in both material directions. A failed Boolean or stray
surface is inconclusive, not zero. Because the reference retains the
bore and the opposite end, either being changed fails this comparison.
Comparing the unchanged original to the same reference is a negative control.

```sh
"$cad_python" - "$work" <<'PY'
from pathlib import Path
import json
import math
import sys
from build123d import import_step
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps
from OCP.TopAbs import TopAbs_COMPOUND, TopAbs_SHELL, TopAbs_SOLID
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS_Iterator

root = Path(sys.argv[1])
source = import_step(root / "ring.step")
expected = import_step(root / "expected.step")
actual = import_step(root / "edited/model.step")
for part in (source, expected, actual):
    assert part.is_valid and len(part.solids()) == len(part.shells()) == 1

def solid_volume(shape):
    assert not shape.IsNull()
    if shape.ShapeType() == TopAbs_COMPOUND:
        children, total = TopoDS_Iterator(shape), 0.0
        while children.More():
            total += solid_volume(children.Value())
            children.Next()
        return total  # A non-null empty compound is the only empty result.
    assert shape.ShapeType() == TopAbs_SOLID, "stray non-solid topology"
    assert BRepCheck_Analyzer(shape).IsValid(), "invalid difference solid"
    shells = TopExp_Explorer(shape, TopAbs_SHELL)
    assert shells.More(), "missing shell"
    shells.Next()
    assert not shells.More(), "unexpected extra shell in this fixture"
    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, props)
    volume = props.Mass()
    assert math.isfinite(volume) and volume > 0
    return volume

def material(a, b):
    cut = BRepAlgoAPI_Cut(a.wrapped, b.wrapped)
    cut.Build()
    assert cut.IsDone(), "inconclusive material comparison"
    return solid_volume(cut.Shape())

extra = material(actual, expected)
missing = material(expected, actual)
no_edit_missing = material(expected, source)
report = json.dumps({"extraMm3": extra, "missingMm3": missing,
                     "noEditMissingMm3": no_edit_missing})
(root / "independent.json").write_text(report + "\n")
print(report)
assert extra + missing <= 0.001 and no_edit_missing > 0.001
PY
```

Keep `discovery.json`, `plan.json`, `preflight.json`, and `edit.json` with the
output and `independent.json`. On a real part, use an independently
defined reference or check the intended geometry and protected regions
directly. A valid/readable STEP alone does not prove the right edit. If
material classification is inconclusive, neither a matching total volume
nor eligible preflight justifies accepting it. Unresolved target or scope
requires clarification; unsupported or unproven output is not a pass.
Discovery and this synthetic example are not an official benchmark score.

### Restore or replace a circular edge transition

Use `replaceCircularTransitions` for one or two physically measured coaxial
circular corners sharing an original plane, not for general curved-surface
repair or arbitrary blend removal. Native STEP coordinates and the original
B-rep are authoritative. In particular, `normalDirection` is the measured
outward normal of the **plane**, not whether its coordinate is positive or
negative. `planePositionMm` is the signed dimension along `axis`;
`axisCenterMm` stores the two transverse coordinates (use zero for its axis
component). A bore and an outer cylinder can be edited in one atomic plan
only with disjoint proof cells. No face IDs are required or trusted.

```json
{
  "version": 1,
  "sourceSha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "operation": {
    "kind": "replaceCircularTransitions",
    "axis": "Z",
    "normalDirection": -1,
    "planePositionMm": 5,
    "transitions": [{
      "axisCenterMm": [20, 2, 0],
      "supportRadiusMm": 24,
      "from": { "kind": "chamfer", "radialMm": 1.5, "axialMm": 2 },
      "to": { "kind": "fillet", "radiusMm": 2.5 }
    }]
  }
}
```

Substitute actual STEP measurements and the source digest. For an original
fillet, `from` is `{"kind":"fillet","radiusMm":R}`. A restored intersection
uses `to: {"kind":"sharp"}`. For a chamfer, the two old lengths are the
absolute radial and axial differences between the sharp support intersection
and its respective cap and cylinder trims, not the sloped face length.
Use the circular-transition inventory to measure supported source legs.
It does not infer which transition should change or what replaces it.

`step inspect --plan plan.json` echoes the measured plane, cylinder and
visible rim radii, convex/concave orientation and number of old transition
faces. `eligible` does not certify construction or material. An edit
reconstructs the analytic meridian at the original dimensions first, then
revolves just the local restoration and replacement wedges. Full source and
output comparisons in both material directions must stay within the
unchanged 0.001 mm³ budget. An uncertain source frame, partial/open ring,
third supporting surface, spline transition, overlapping cases or unresolved
geometry is not approximated by this route.

### No-edit material control

Run `agentscad step inspect part.step --material-self-check --json` (or
set `materialSelfCheck: true` on local `step.inspect`). This offline
diagnostic imports the exact source bytes twice and measures both directed
material differences. It does not generate a preview, edit the source or
produce a candidate. The normal `step inspect` path does not run this
control. Do not combine it with an instruction or plan.

The global comparator returns `pass` only with two valid differences within
the existing shared 0.001 mm³ budget. Invalid differences, a nonzero result
for identical imports beyond that budget, or impossible material accounting
are `inconclusive`, not “an edited part failed” or “the change is safe.”
This result describes one control, not the soundness of every edit on the
part, and never authorizes release of an output.

`analyticPlate` is a separate, bounded control for axis-aligned rectangular
stock with completely measured, non-overlapping round through-passages.
A local analytic equivalence verdict does not convert an inconclusive
global Boolean into a pass. The edit engine may use the complete plate
certificate for supported bore resizing or a counterbore depth change
only after proving all six stock planes, each opening rim, each stage and
shoulder, and the unchanged passages on both construction and STEP
readback. The existing shared material budget includes the certificate's
rounding bound. No fill, hole move, compound, arbitrary blend or unsupported
plate is promoted by this route.


### Bind dimensions before resizing or filling a bore

In the English resize route, an explicit source diameter remains a
precondition even after `--features` or model-assisted selection. For
example, “enlarge the existing 9 mm diameter through hole to 13 mm diameter”
cannot resize a measured 12 mm bore. Unknown extra measurements should be
resolved with a source-bound plan, not discarded when selecting a feature.
If explicitly asking for the largest bore, a selected ID must still satisfy
that constraint in the source.

For `fillThroughBore`, inspect the original file and copy its digest and
all of the measured fields. The operation must establish one analytic
cylindrical stage with two planar mouths. STEP export must preserve the
protected source trims and pass two-way local material proof; the
operation has no broader fallback. A blind or branched bore, unproven
wall or opening, stale source, or incompatible dimension does not yield a
verified STEP. The bounded English request “fill the single round through
hole completely” uses the same operation when the inventory proves the
target unique. A named rectangular through opening is supported only when
the source proves that distinct opening and the local edit preserves it.
The report's legacy `operation` remains `remove`; `compiledPlan` or
`structuredPlan` records `fillThroughBore` and `throughBore` retains
the measured opening evidence.

### Extend a rounded rectangular terminal from a fixed interface

Supply the moving cap as `expectedCenterMm` / `expectedAreaMm2` and the
fixed attachment face as `expectedFixedCenterMm` / `expectedFixedAreaMm2`.
Both are measured on the original STEP, on perpendicular planes along the
declared `axis`. Pick the outward `direction` from the fixed interface
toward the terminal. The signed separation must match `expectedHeightMm`;
`targetHeightMm` must be greater.

The fixed interface is not the opposite bounding-box extreme or an arbitrary
section through the block. The verified source has a straight prismatic
bridge from the actual attachment to the supported rounded terminal,
with no unbound transition. On STEP readback, verify the requested signed
height, protected faces and intended local material addition. If the
native topology cannot establish the bridge or the caller cannot identify
the fixed face, do not submit this typed operation. A raw instruction
such as “make this block 40 mm tall” does not choose the datum.

Before finding or editing targets, the source must load as one valid solid.
`errors[].details.sourcePreflight` distinguishes a wrong solid count from one
solid whose B-rep fails the CAD kernel's validity check. No edit or model-based
selection has run at this point. It does not repair or silently replace the source.

Two narrow English edit forms can use a faster source-preserving proof:

- **Fill a stated count of round through-holes on a signed extreme plane.**
  The fast path must bind both ends of each through-hole to planar inner
  loops. It removes only the matched wall records and aperture loops,
  compares all retained oriented trims, and proves both directions of
  material change in disjoint boxes around the selected holes.
- **Extend one signed extreme flat cap by a stated distance.** The fast
  path preserves the original STEP records outside the shell edit. It
  reconstructs the local solid from the actual readback faces and the
  reversed source cap, checks exact oriented boundary cancellation, then
  compares that solid in both directions with the intended extrusion.

These paths keep the shared **0.001 mm³** material proof budget. They
avoid whole-solid Boolean differences only when a local certificate
establishes what remains unchanged. Unsupported or inconclusive fast
proofs fall back to the original verification path; witnessed material
mismatches are errors, never grounds to retry with a weaker check.

A crossed internal groove is supported only when one annular deficit can be
bound to measured source shoulders and the perpendicular branches have
verifiable trims. This operation preserves the original rim records and
checks the target and protected voids, oriented boundaries outside the edit
box, and two-way material differences on the reimported file. A source
can be watertight yet have a locally inconsistent trim: in that case the
CLI reports `SOURCE_TRIM_INCONSISTENT` with native edge tolerances and
delivers no edit. This does not silently heal or replace the source.

When you only need the edited STEP, use `step edit --no-preview` (or
`preview: false` in the SDK/MCP). This leaves STEP material verification,
readback, one valid solid and closed shells mandatory. It does not generate
or claim a verified STL preview; the result records
`previewMeshing.status: "not_requested"`. Existing callers still request a
preview by default. Native solid and material checks complete first. If the
separate preview worker fails or reaches its budget, the verified STEP is
still delivered, with `previewMeshing.status: "unavailable"` and no
`model.stl`. Preview failure is reported, not silently converted to a mesh
pass. This does not change independent benchmark verification, scoring, or
drawing output.

If final material proof is inconclusive, `step edit --keep-review`
(SDK/MCP: `retainReviewCandidate: true`) can retain `review.step` and
`review.json`. This requires one valid closed solid and a measured target
that agrees with the request. An atomic checkpoint binds those measurements
to the exact candidate STEP hash, independent of verifier phase names.
A proof timeout after that checkpoint is inconclusive, including when
artifact retention is not requested; a timeout before the checkpoint is
not reviewable. Definitive mismatches, invalid input, and
missing readback do not produce a review candidate. A retained file returns
`PARTIAL`, `success: false`, and nonzero exit; it is not `model.step`, a
verified delivery, or suitable for automatic scoring or downstream use.

A direct instruction to grow a part in an explicitly signed direction
(for example, “extend the part in the +Z direction by 2 mm”) uses the same
source-bound cap operation only if exactly one planar cap lies at that
extreme. Several outer caps require explicit selection. A fully identified
disc at a signed extreme with an original and target thickness grows
outward, leaving its attached shoulder fixed. The resulting STEP must prove
the requested new thickness and preservation of the rest of the original
shell. This does not grant an arbitrary growth direction for an unspecified
disc or an instruction targeting a local rib.

When an English rule compiles to a typed operation, the report includes its
source-bound `compiledPlan` (or `resolvedPlan` for terminal shortening)
for inspection and replay. Not all English edit types use this path yet.

A changed source digest or changed measured target invalidates the plan. Inspect
the new source after each edit. A typed edit cannot combine a vision fallback
or a model override. Unsupported operations such as editing threads, moving
unbound faces, and replacing blends are not inferred.

For a natural-language request to resize a central bore, the bounding-box
center can be displaced by asymmetric attachments. If it does not locate a
bore, STEP edit can report coaxial measured bore stages with an overlapping
larger exterior wall (`basis: "coaxial-exterior-overlap"`). These are source
feature IDs, with original diameters, axis, centers and axial ranges. An axis
shared by multiple cylindrical segments does **not** prove they form a continuous
hole or that the largest stage is the intended target. A bare target diameter
returns `CLARIFICATION_REQUIRED` in this case. Confirm a stage, then give a
source-bound `resizeBore` plan or an explicit source diameter (for example
“increase the diameter of the central bore from 18 mm to 20 mm”). The latter
must match exactly one measured stage on a single candidate axis; multiple
candidate axes or duplicate diameters still require explicit selection.
The existing STEP readback and material-change checks are unchanged.

Use `openingDatums` from inspection for a sharp circular annulus and a
separate round bore on a parallel, same-facing plane. A typed plan uses
`axis`, `direction`, `capCenterMm`, `outwardDiameterMm`, `boreDiameterMm`,
`referenceCenterMm` (the center of the hole, not its containing face),
and `referenceDiameterMm`. Both annular rim walls must be straight cylinders
with no blend; the reference must have a measured inward cylindrical wall.
Outward travel, free space and the attachment are checked by the existing
planar sweep verifier. Readback remeasures the annulus and reference plane.
The narrow raw form uses planar distance to the unique nearest other
same-facing opening. Ties, an opening behind the cap, and an unverified
nearest bore remain clarification cases. Do not equate any circular opening
with a proven engineering mounting function.

For exterior-cylinder reductions, `referenceFeatureId` selects a complete
measured cylinder on the retained reference axis. `featureIds` select full,
parallel but off-axis cylinders of the stated original diameter. Only
reductions are supported. Each selected span must have two complete circular
boundary rings at unambiguous axial planes. The intended annular material is
verified in both directions against the source, then the STEP readback must
match the in-memory solid in both directions. The original-axis comparison
cannot be replaced by matching only total volume. A groundable original-text
request must specify the count and before/after diameters and identify the
non-coaxial relationship; several equally plausible main axes prompt
clarification.

Use `planarFaces` from inspection for a non-extreme, axis-aligned cap
or rib side. For one cap, provide `axis`, `direction`,
`expectedCenterMm`, `expectedAreaMm2`, and `distanceMm`. For several,
put those same selectors in `faces` under `extendPlanarFaces`. Outer and
inner wires are swept together, so an annular cap leaves its axial hole open.
The sweeps must be clear of source geometry past their attachment planes and
clear of one another. For a common coordinate axis the verifier first proves
in memory that the added material equals the explicit swept solids in both
directions and that no original material was removed. It then intersects the
validated in-memory solid and imported STEP with the same non-overlapping
slabs at the original cap planes, verifies each slab in both directions,
and checks conservation of the summed partition masses. The edit has one
0.001 mm³ material-difference budget, not one budget per slab. The post-edit
cap measurements must also pass. Mixed-axis batches retain whole-solid
verification. A confirmed set difference reports `MISMATCH`; an invalid
Boolean or conflicting mass checks report `INCONCLUSIVE`. Neither is
delivered. Analytical face area times travel is retained for diagnosis,
but the explicit swept solids define the intended material. This adds material only; it is not a general face-move,
feature-shortening, fillet, or thread operation.

Use `annularSpans` from inspection for a set of identical, axis-aligned
pairs of annular ends. A shaft interrupted by ribs may not have a complete
outer cylindrical face. The two end rings can still be recognized by their
opposed normals, common axis, complete concentric boundaries and identical
diameters. This establishes the end profiles, **not** a through bore or the
shape of the intervening wall. Inspect the returned ends before proceeding.
For example, the following **operation** (inside a source-bound plan)
extends two measured spans by 3.5 mm at each end:

```json
{
  "kind": "extendAnnularSpans",
  "axis": "Z",
  "expectedCount": 2,
  "expectedOuterDiameterMm": 12,
  "expectedInnerDiameterMm": 4,
  "expectedSpanMm": 24,
  "targetSpanMm": 31
}
```

All matching pairs must be intended targets. A count mismatch, more than
eight pairs, a non-increasing span or ambiguous coaxial ends cannot be used
to select a subset. The plan compiles to the same guarded cap sweeps as
`extendPlanarFaces`. Readback also checks each opening's diameters, midpoint
and target length (`measuredSpansMm`). Do not use this for shortening,
one-sided moves or constraints on the internal bore geometry.

Use `trimToAxialBounds` only when the desired operation is a full-section cut,
not when a boss, rib, or individual face needs moving. Supply `expectedMinMm`,
`expectedMaxMm`, `targetMinMm`, and `targetMaxMm` in the imported coordinate
system. An unchanged endpoint preserves that datum; a thickness number alone
does not determine which end should move. The output must be a single valid
solid, attain both planes, add no material, and match the original material
inside the kept interval under the existing two-way verification.

For typed planar additions, the new prism is outside the original extreme
plane. Ordinary two-way Boolean verification proves the limited edit before
export. The STEP is then re-imported and verified again, using coincidence
acceleration only after the pre-export proof. This does not turn a failed
Boolean or an inconclusive readback into a pass.

The existing English instruction route is a convenience adapter. Add reusable
operations and measured preconditions instead of one-off benchmark phrases.

The direct English CLI also supports a conservative subset of symmetric boss
length increases. For example: “Lengthen two hollow bosses with an outer
diameter of 10 mm from 20 mm to 28 mm symmetrically along the Z axis.” It
binds the dimensional request to measured opposed annular faces and delegates
to the same typed operation and verification. It does not choose a subset
when the measured count, axis, or inner diameters are ambiguous. It cannot
guess which side to fix or take `--features` as annular face selectors.

### Split bore with a retained blended mouth

An analytic shrink can take a source-shell graft when the selected bore has
two complete half-cylinder faces, one outward planar mouth whose removable
rim is a complete two-arc inner loop, and two uniquely attached toroidal
faces at the opposite mouth. The positive-axis mouth remains the blend end;
other source topologies use the existing verified routes, not this graft.

The operator preserves source STEP provenance and all protected trims,
reattaches two annular shelves to the original blend edges, and moves only
the selected inner loop on the planar host. Oriented readback trims outside
the bounded aperture and strict two-way kernel differences within its box
are both mandatory. The shared material residual budget remains 0.001 mm³;
an inconclusive proof or witnessed mismatch never publishes the candidate.

### Fill two bores described by a wall relationship

For a directly measurable relationship in the STEP's native coordinates, the
editor can compile a request such as: “On the exterior -X wall, fill the two
smaller through holes on the +Y side of the single large hole that share the
same Y coordinate. The opposite +X wall has two large holes.”

The read-only inspection must find exactly one matching pair on opposite
exterior planes, with two distinct, single-stage through bores sharing both
host faces. A match only in a rotated frame, multiple possible pairs, or
incomplete opening evidence requires clarification. Inspection returns
`WALL_PAIR_NATIVE_BOUND` for an eligible attempt, not a verified edit.
The edit uses the existing atomic `fillThroughBorePair` operation and its
unchanged source, readback and directed-material checks. On success the
report includes the source-bound `compiledPlan` and `wallPairBinding`.
