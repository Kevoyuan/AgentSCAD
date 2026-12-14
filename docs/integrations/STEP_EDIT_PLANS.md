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
| `resizeBore` | Feature ID, axis, center and original bore diameter | Set one absolute diameter |
| `extendExtremeFace` | Axis, direction (-1 or +1), original signed plane position, one planar face | Move that boundary outward by a positive distance |
| `extendPlanarFace` / `extendPlanarFaces` | Axis, outward direction, centroid and area of each unique measured cap | Extrude one local profile, or 2–16 mutually disjoint profiles atomically, along their outward normals |
| `trimToAxialBounds` | Axis and both original signed extrema | Remove only material outside two explicit target planes |
| `thickenEndDisc` | Feature ID, axis, center, direction, original axial thickness and a complete circular datum face | Set a greater axial thickness |

A changed source digest or changed measured target invalidates the plan. Inspect
the new source after each edit. A typed edit cannot combine a vision fallback
or a model override. Unsupported operations such as editing threads, moving
unbound faces, and replacing blends are not inferred.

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
