# Structure-first repair evidence

Public CADGenBench inputs: revision `f76f965585817c621d6ea0d150d745adf670e66e`.
Local validity checker: `huggingface/cadgenbench` at `33304cf`.
These targeted replays do not revise the complete run's coverage or measure
CAD Score. Private reference shapes were not used.

| Case | Replay | Result |
|---|---|---|
| 209 | Original STEP; typed +Z planar extension of 2.5 mm | An earlier targeted CLI/checker replay passed. The current stricter partitioned verifier rejects the original on both the base and candidate revisions; this case is not recovered by the source-shell graft. |
| 238 | Original STEP (SHA-256 `614b3004651ca70199acfa51e6a2784781dbb4b19f9a6cea05a59ffa1e5e9785`); source-bound Z trim from approximately [-27.5, 27.5] to [-25, 25] mm | CLI readback measured thickness 50.0000002 mm with 0 mm³ outside-region change; the official local validity checker passed. Centered trim is an explicit interpretation of the underspecified anchoring, not a match claim against the private reference. |
| 242 | Original STEP; four measured concentric annular end faces, each extended 10 mm outward to enlarge two 100 mm bosses symmetrically | CLI readback verified all four end planes, giving two 120 mm spans. The 875 unchanged trimmed faces matched exactly; both material-difference directions were zero in all four edit boxes. Official local validity passed. |
| 249 | Original STEP; two measured 25 mm rib widths, with the negative Y sides retained as explicit datums and the positive sides extended 5 mm | CLI readback measured both 30 mm widths. The 281 unchanged trimmed faces matched exactly; both material-difference directions were zero in both edit boxes. Official local validity passed. |
| 247 | Original STEP; source-bound feature 25, bore diameter 298 → 310 mm | Structured CLI delivery passed. Readback diameter 310 mm; measured outside-region difference 0 mm³. |
| 215 | Original STEP; source-bound 1 → 2 mm end-disc thickening | Pre-export verification passed. Readback Boolean difference was invalid, so the CLI refused delivery. Separating the parts at the original end plane proved the added prism but did not prove the unchanged interior. |
| 104 | Original generated binary STL, SHA-256 `3c348c6d1d9e296b79ccb778eae61b960866a327c3fad8970601362efd8f4ba9` | Exact zero-area removal and seam subdivision produced one closed shell; official local validity passed. No source geometry was regenerated. |
| 108 | Original generated binary STL, SHA-256 `bfddbc4c1cc41d039301b823acb1c7edba423f3101a550eaf9a7c6ea95bfb929` | Six exact seams were reconciled, but an open shell remains alongside the closed shell. Not counted as a valid solid submission. |

Engineering priority: define typed operations with geometry selectors and
pre/post invariants; do not extend the English matcher with one pattern per
benchmark prompt. Curved offsets, thread editing, blend replacement and unknown
targets remain unsupported rather than being approximated without evidence.

The #238 replay used zero model calls. The removed volume from intersecting the
original solid with the two exterior slabs was 16,028.014 mm³; full readback
difference measured the same volume. The two Boolean differences dominated
runtime (about 172 of 214 wall-clock seconds on that cloud run). This is a
separate performance bottleneck, not a reason to weaken the gate.
The validity checker's general-purpose bounding box uses OCCT's conservative
surface bounds and printed a Z extent of 52.44 mm. Independent tight OCCT bounds
(with and without triangulation reuse) and all exported STL vertices give
50.0000002 mm and 50.0 mm respectively. The conservative box was not used as
the edit's dimensional acceptance measurement.

For the local cap/rib edit, tests cover a non-extreme cap next to a taller
neighbor, an annular cap that preserves a through-hole, an atomic disjoint
batch, a stale selector, duplicate sweeps, overlap, and zero-volume contact
with another wall. #249's spline-edged faces gave 11,135.341 mm³ by default
face area × travel, 11,135.135 mm³ with adaptive face-area integration, and
11,134.525 mm³ for the actual swept solids and the in-memory added difference.
The methods disagree before STEP export, so the 30 mm dimensional match
alone is not evidence that the benchmark edit is verified.

### Partitioned STEP readback

A complete single-axis local edit now verifies the material inside each slab
and the entire union of the slabs, after proving the intended sweep in memory.
Tests include a correct STEP roundtrip, a moved wrong cap, a plugged through
bore, equal-volume off-target changes with unchanged bounding dimensions, and
an invalid difference deliberately injected into the kernel path.

For #242 the first end slab (Y below −54.76579 mm) returned valid zero
differences in both directions in the direct diagnostic. The central slab
(Y from −54.76579 to 45.23421 mm), which is intended to be unchanged, had
an independently measured readback mass difference of −0.62006 mm³ and an
invalid Boolean. That earlier candidate was not a verified delivery. Default,
OCCT LEAST mode, and no-pcurve STEP variation shifted the measured whole
volume by −0.62107, +0.11431, and −4.66110 mm³, respectively; regularizing
the B-rep produced an invalid readback. None was adopted as a fix.
A synthetic annular control also passed the full AgentSCAD CLI and the local
benchmark validity checker after extension from Z=6 to 8 mm. It verified the
preserved hole and both material directions under the same production gate.
This control is not a benchmark fixture or an improvement to the 81-case score.

### Source-preserving capped sweeps

For the STEP subset with an unambiguous single-shell attachment, the exporter
keeps the original STEP entities and replaces only shell membership for the
selected caps. The new faces reuse the original attachment edges and vertices.
The ordinary writer remains the fallback for unsupported source layouts.

The readback gate matches unchanged oriented trimmed surfaces exactly, not by
area or a point sample. All unmatched faces must fit entirely inside disjoint
edit boxes. Identical oriented boundaries outside the boxes establish unchanged
material on their connected exterior. Inside each box, ordinary two-way
material differences, the intended sweep, and global volume accounting must
all agree within the existing combined 0.001 mm³ budget. An equal-volume
off-target mutation and a notch inside the edit box are rejected.

#242 and #249 were replayed with typed plans through the real AgentSCAD CLI
with zero model calls. Both passed the internal material gate and the official
local validity checker. For #249 the actual swept-solid and measured added
material volumes agreed at 11,134.525 mm³; nominal face area × travel was not
used as the proof. Neither fixture was evaluated against private ground truth
or submitted to a public leaderboard.
