# Case study: one part, one declared order, one measured answer

This is the guided slider-crank fixture from the public benchmark. It is a researcher-authored reference, not an autonomous-generation success. Its value is that the whole path is visible: prompt, candidate, measurement, negative control, disposition.

## The brief

```text
Build a single-cylinder slider-crank with an 8 mm crank and a 28 mm rod, plus an
eccentric retaining key and a front guide. A correct removal takes the guide before
the key; the wrong order must be blocked by the guide. All six parts must export
separately.
```

## What the system has to understand

The request is not only a shape. It is a mechanism with a declared intent:

- six separately exportable parts;
- an 8.00 mm crank radius and a 28.00 mm rod;
- an eccentric retaining key and a front guide;
- a removal order: guide first, then key;
- a negative condition: the wrong order must be blocked.

A render can show that the parts exist. It cannot show that the order is enforced.

## The measurement path

```
prompt + confirmed requirements
        │
        ▼
editable OpenSCAD source
        │
        ├── native / WASM OpenSCAD render ──► STL per part
        │
        ▼
deterministic checkers
  ├── parts-identity      distinct exported parts, selectors
  ├── topology            connected solids and frame
  ├── fit                 diametral clearance, bearing/guide/contact gaps
  ├── rigid-motion        sampled poses, collision, motion range
  ├── assembly-path       insertion order
  ├── disassembly-path    removal order
  ├── source-motion       what the source does between poses
  └── reconstruction      export, re-import, reassemble
        │
        ▼
version-bound evidence
  source SHA · spec SHA · part STL hashes · requirement fingerprint · checker version
        │
        ▼
user decision: review, apply, export, accept or reject
```

## What was measured

For the guided slider-crank reference fixture:

| Fact | Observed evidence | Status |
|---|---|---|
| Crank radius | 8.00 mm from the rendered source | `PASS` |
| Rod length | 28.00 mm from the rendered source | `PASS` |
| Diametral clearance | 0.395–0.405 mm on the measured sections | `PASS` for the declared band |
| Sampled motion | Rigid poses measured; collision checked | `PASS` for the sampled poses |
| Correct removal order | Guide before key; the declared path is clear | `PASS` for the declared path |
| Wrong removal order | Blocked at `guide_lock_right` | `FAIL` as expected for the adversarial case |
| Continuous motion | Not established by samples | `NOT_RUN` |
| Physical fit / manufacture | Not measured | `NOT_RUN` |
| Autonomous generation | Separate trial result | `0 / 35` |

The table is deliberately mixed. A mature report has to show `PASS`, `FAIL` and `NOT_RUN` in the same view.

## The negative control

The wrong-order case is the important one. It is not a bug in the reference part. It is a second submission with the removal steps swapped:

1. remove the guide first;
2. then try to remove the key.

The checker executes the declared path and reports `blockedAt.obstacleId = guide_lock_right`. That result is the evidence that the guide is doing retention work, not just occupying space.

Without this negative control, a `PASS` on the correct order could be produced by a checker that never exercises the blocker.

## What this case proves

- The system can render a real multi-part assembly and measure fit, motion and removal order on the resulting STL.
- The evidence is bound to the exact source, specification and checker version.
- The negative control fails for the intended reason.
- The report can keep `NOT_RUN` visible instead of collapsing it into a pass.

## What it does not prove

- The part works in the physical world. No force, friction, tolerance stack, material or manufacture is measured.
- The motion is continuous. Only sampled poses are measured.
- A model can generate this fixture autonomously. The recorded autonomous measured-core is 0/35; this fixture is researcher-authored.
- The benchmark is an independent hidden evaluation. Development copies report `independentHiddenEvaluation = NOT_RUN`.

## Why this is the right vertical slice

The V8 is a better picture. The slider-crank is a better proof. It has a small part count, a closed kinematic loop, a declared removal order and a negative control that can be measured. The same evidence model can later scale to a V8 without changing the claim: measure the mechanism, keep the unknowns visible.

## Links

- [Benchmark report](./BENCHMARK_REPORT.md)
- [Benchmark model](../bench/README.md)
- [Failure atlas](./FAILURE_ATLAS.md)
- [Evidence model](./EVIDENCE_MODEL.md)
- [Assembly evidence log](./ASSEMBLY_EVIDENCE_LOG.md)
- [Visual benchmark page](../bench/index.html)
