# Verify an existing assembly

`bun run verify` binds supplied STL bytes and runs the deterministic assembly
checkers. It does not compile or render OpenSCAD, so it can be used on meshes
from another generator, a printer export, or a saved AgentSCAD artifact.

## Quick start

```bash
bun run verify --spec verify.json --out report.json
```

The CLI writes a JSON report and exits non-zero if any measured layer is `FAIL`
or `ERROR`. `NOT_RUN` does not fail the default exit code, but it is not a pass;
the report names the missing evidence. Use `--strict` to make any `NOT_RUN` fail
the command as well.

## Bundle format

```json
{
  "schemaVersion": "agentscad.verify.v1",
  "spec": { "schemaVersion": 1, "units": "mm", "coordinateSystem": "right-handed", "parts": [], "instances": [] },
  "parts": { "part-id": "part.stl" },
  "source": "optional source text for provenance; not compiled",
  "fitRequirements": [],
  "kinematics": { "connectionId": "joint-1" },
  "assemblyMesh": "optional-complete-assembly.stl"
}
```

- `spec` is the same `AssemblySpecSchema` used by the app. It declares parts,
  instances, connections, motions and operations.
- `parts` maps generated part IDs to STL paths. Paths are relative to the bundle
  file, or to `--parts-dir` when that flag is used. Purchased parts need no STL.
- `source` is provenance only. It is hashed and reported, but the CLI does not
  compile it. Use the app or `test:openscad` for source-motion checks.
- `assemblyMesh` is optional. Without it, reconstruction and whole-assembly
  containment remain `NOT_RUN`.
- `fitRequirements` and `kinematics` are optional; without them, fit and motion
  remain `NOT_RUN`.

A raw `AssemblySpec` is also accepted with `--parts-dir`:

```bash
bun run verify --spec spec.json --parts-dir ./parts --out report.json
```

If a declared `parts` path and `--parts-dir` are both supplied, `--parts-dir`
is the base directory. The bundle's `schemaVersion`, when present, must be
`agentscad.verify.v1`. Use either `source` or `sourceFile`, not both.

## Minimal one-part example

`verify.json`:

```json
{
  "schemaVersion": "agentscad.verify.v1",
  "spec": {
    "schemaVersion": 1,
    "units": "mm",
    "coordinateSystem": "right-handed",
    "parts": [
      { "id": "bracket", "name": "Bracket", "selector": "bracket", "source": "generated", "material": null }
    ],
    "instances": [
      {
        "id": "bracket1",
        "partId": "bracket",
        "subassemblyId": null,
        "transform": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
      }
    ],
    "subassemblies": [],
    "connections": [],
    "groundedInstanceId": "bracket1",
    "motions": [],
    "operations": [],
    "manufacturing": null,
    "assumptions": [],
    "unknowns": []
  },
  "parts": { "bracket": "bracket.stl" }
}
```

```bash
bun run verify --spec verify.json --out report.json
```

A one-part spec has no joints, motion or removal order. Expect `topology` to be
the only measured layer; everything else stays `NOT_RUN` until the spec declares
the corresponding requirement.

## Two-part example

`examples/verify/two-part-hinge/` contains a bored plate, a pin and a bundle that
declares a revolute joint, a fit requirement and a +Z removal. Run it with:

```bash
bun run verify --spec examples/verify/two-part-hinge/verify.json --out report.json
```

The measured layers are `identity`, `topology`, `reconstruction`, `jointFrames`,
`fit:hinge`, `disassembly` and `rigidMotion`. The fit measures 0.390–0.410 mm
against the declared 0.200–0.600 mm band. `requirements`, `geometry`, `assembly`,
`assemblyPath`, `motion`, `sourceMotion` and `physical` remain `NOT_RUN`; the
example README lists why each one is missing. The command exits 0 because there is
no measured `FAIL` or `ERROR`.

See [`examples/verify/two-part-hinge/README.md`](../examples/verify/two-part-hinge/README.md)
for the files and regeneration commands.

## Exit codes

| Code | Meaning |
|---:|---|
| `0` | No measured `FAIL` or `ERROR`. `NOT_RUN` may remain. |
| `1` | At least one measured `FAIL` or `ERROR`; with `--strict`, also any `NOT_RUN`. |
| `2` | Invalid input: malformed bundle, spec, STL, fit requirement or kinematics. |
| `3` | The checker pipeline failed. |

## Report

The report contains:

- `source.kind = "external-stl"` and the exact hashes;
- `specSha256`;
- per-part `sha256` and triangle count;
- the evidence layers and their reasons;
- fit results, when supplied;
- a `summary` count of `PASS/FAIL/ERROR/NOT_RUN/SKIP`.

The verifier does not turn `NOT_RUN` into `PASS`. A missing fit requirement, a
missing motion declaration or an unbound contract stays visible.

## What this does not prove

- No source compile or source-motion check.
- No continuous motion, physical fit, force, friction, manufacture or user
  acceptance.
- A spec describes intent. It does not prove that the STL was produced by the
  intended source or that the declared joints exist as physical features.
- Imported STL bytes are trusted as the measured artifact; the report binds
  their SHA-256 but not their origin.

## Relation to the app

The app still generates OpenSCAD and renders it locally. The CLI is the
generator-agnostic entry point: export STLs from any tool, describe the
assembly in `spec.json`, and get the same evidence vocabulary.
