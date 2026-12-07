# Two-part hinge: external STLs

This is the smallest example that exercises fit, identity, reconstruction, joint frames, disassembly and sampled rigid motion on meshes that were not produced by AgentSCAD's job pipeline.

## Files

| File | Purpose |
|---|---|
| `base.scad` | Bored plate source, 30 x 30 x 8 mm, 8.4 mm bore. Rendered once to `base.stl`. |
| `pin.scad` | 8.0 mm pin, 12 mm long. Rendered once to `pin.stl`. |
| `assembly.scad` | Imports both STLs to produce `assembly.stl` for reconstruction comparison. |
| `base.stl`, `pin.stl`, `assembly.stl` | Binary STL inputs. The CLI does not compile the SCAD sources. |
| `verify.json` | Bundle: AssemblySpec, part map, fit requirement, kinematics and assembly mesh. |

## Run

```bash
bun run verify --spec examples/verify/two-part-hinge/verify.json --out /tmp/two-part-report.json
```

The command exits 0 because there is no measured `FAIL` or `ERROR`. Use `--strict` if `NOT_RUN` should fail a CI gate.

## Expected result

The measured layers are:

- `identity` PASS
- `topology` PASS
- `reconstruction` PASS
- `jointFrames` PASS
- `fit:hinge` PASS, measured diametral clearance 0.390–0.410 mm against the declared 0.200–0.600 mm band
- `disassembly` PASS, the pin translates +Z out of the bore
- `rigidMotion` PASS, sampled angles between -45° and +45° are free of interference

These stay `NOT_RUN`:

- `requirements`: no confirmed requirement contract was supplied
- `geometry`: full topology and dimensions are not independently checked
- `assembly`: the combined layer remains `NOT_RUN` because the requirement contract and full geometry are missing, even though the fit, identity, joint-frame and reconstruction evidence above passed
- `assemblyPath`: no assembly operations were declared
- `motion`: no source parameter and instance-view binding
- `sourceMotion`: the CLI did not compile a source
- `physical`: no manufacture, load, endurance or user acceptance

A `PASS` here is a measured fact on the supplied STL bytes. It is not a physical-function or user-acceptance claim.

## Regenerate the STLs

With OpenSCAD 2021.01:

```bash
cd examples/verify/two-part-hinge
openscad -o base.stl --export-format binstl base.scad
openscad -o pin.stl --export-format binstl pin.scad
openscad -o assembly.stl --export-format binstl assembly.scad
```

The generated STLs are committed so the CLI example works without OpenSCAD installed.
