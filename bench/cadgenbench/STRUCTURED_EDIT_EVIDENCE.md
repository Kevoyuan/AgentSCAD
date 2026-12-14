# Structure-first repair evidence

Public CADGenBench inputs: revision `f76f965585817c621d6ea0d150d745adf670e66e`.
Local validity checker: `huggingface/cadgenbench` at `33304cf`.
These targeted replays do not revise the complete run's coverage or measure
CAD Score. Private reference shapes were not used.

| Case | Replay | Result |
|---|---|---|
| 209 | Original STEP; typed +Z planar extension of 2.5 mm | CLI readback and official local validity passed. Exterior plane moved from 17.07681037013 to 19.57681037013 mm. Measured outside-region difference: 0 mm³. |
| 238 | Original STEP (SHA-256 `614b3004651ca70199acfa51e6a2784781dbb4b19f9a6cea05a59ffa1e5e9785`); source-bound Z trim from approximately [-27.5, 27.5] to [-25, 25] mm | CLI readback measured thickness 50.0000002 mm with 0 mm³ outside-region change; the official local validity checker passed. Centered trim is an explicit interpretation of the underspecified anchoring, not a match claim against the private reference. |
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
