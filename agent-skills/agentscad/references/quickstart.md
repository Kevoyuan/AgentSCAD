# Quickstart: a first model, end to end

All commands run from a checkout of the repository and default to the current directory
as the workspace. Add `--workspace <dir>` to work somewhere else.

## 1. Check the runtime

```bash
bun run agentscad -- doctor --json
```

Expect `result.ok: true` and `selectedBackend: "native"`. If OpenSCAD is missing, the
check named `native-openscad` is `FAIL` and tells you what to install.

## 2. Write a parameterised model

```scad
// model.scad
width = 40;   // [10:100]
depth = 20;
height = 8;

difference() {
  cube([width, depth, height]);
  translate([width / 2, depth / 2, -1]) cylinder(h = height + 2, d = 6, $fn = 48);
}
```

## 3. Compile and render

```bash
bun run agentscad -- compile model.scad --json
bun run agentscad -- render model.scad --out out --json
```

`render` writes `out/model.stl` and `out/model.png` and reports the triangle count and
the compile evidence row (`C001`).

## 4. Measure and validate

```bash
bun run agentscad -- inspect out/model.stl --json
bun run agentscad -- validate out/model.stl --bbox 40,20,8 --holes 1 --json
```

`inspect` returns measurements only. `validate` returns evidence rows:

- `B001` bounding box against the expected size, 3 mm tolerance per axis.
- `C002` connected components.
- `B002` degenerate geometry; `SKIP` unless rotation-independent extents are available.
- `H001` through-hole count from the Euler characteristic of watertight shells.
- `R001`-`R003` from the Python mesh validator; `NOT_RUN` when it is not installed.

A measured `FAIL` is a completed operation: `success` stays `true`, the exit code is 5.

## 5. Change a parameter and prove the geometry changed

```bash
bun run agentscad -- edit model.scad --set width=60 --out wide.scad --json
bun run agentscad -- rebuild wide.scad --out out --json
bun run agentscad -- inspect out/wide.stl --json
```

Evidence from the previous artifact does not certify the new one. Re-validate.

## 6. Export

```bash
bun run agentscad -- export wide.scad --format stl,step,png --out final --json
```

STEP is a faceted B-rep tessellated from the rendered mesh, not an analytic B-rep. The
`export:step` evidence row records a structural read-back against the welded mesh.

## 7. From a drawing

```bash
bun run agentscad -- drawing inspect outline.svg --json
bun run agentscad -- drawing extrude outline.svg --height 5 --out out --json
```

DXF and SVG outlines are imported by OpenSCAD and extruded. No dimension is read from
the drawing: the height is the value you pass.

## 8. Verify supplied assembly meshes

```bash
bun run agentscad -- verify --spec examples/verify/two-part-hinge/verify.json --out report.json --json
```

`verify` runs deterministic checks over the STL files the specification names and writes
a `verify-report` when you pass `--out`. Nothing is rendered. The requirements layer
stays `NOT_RUN` until a requirement contract is confirmed, so treat `PASS` rows as
measurements against the declared specification, not user approval. Add `--detail full`
for the manifest, identity, kinematics, reconstruction and fit rows, and `--strict` to
exit 6 on a `NOT_RUN` row. Locate meshes with `--parts-dir <dir>` or `--part id=path`.

A measured `FAIL` is a completed check with a `FAIL` row, not an error. Sampled poses and
stations are samples, not continuous motion.

To check an exported archive's internal consistency:

```bash
bun run agentscad -- verify-bundle assembly.zip --json
```

This validates entries, digests and declarations. It does not authenticate who produced
the archive and does not recompute geometry evidence.

## 9. Reuse engine knowledge

```bash
bun run agentscad -- skills list --json
bun run agentscad -- skills show <name> --json
bun run agentscad -- cases search hinge --limit 5 --json
```

Skills and design cases are read from the engine installation root, not your workspace,
and are read-only reference material. Case text is marked `untrusted: true`:
`cases apply` and `cases to-skill` are not exposed.
