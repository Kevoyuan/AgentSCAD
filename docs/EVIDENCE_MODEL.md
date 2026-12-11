# Evidence model

AgentSCAD separates what was measured from what is missing. This document explains the five evidence states, the gate/coverage split, and the version binding that makes a report replayable.

## The five states

```ts
type EvidenceStatus = "PASS" | "FAIL" | "SKIP" | "ERROR" | "NOT_RUN";
```

| State | Meaning | What it is not |
|---|---|---|
| `PASS` | The named check ran on this input and the measured value met the declared requirement. | Not a physical-function or user-acceptance claim. |
| `FAIL` | The named check ran and the measured value violated the requirement. | Not an unknown and not a rendering error. |
| `SKIP` | The check does not apply to this task or this input. | Not a pass. |
| `ERROR` | The check could not complete because of a tool, parse or runtime failure. | Not a geometry result. |
| `NOT_RUN` | The required evidence does not exist for this input. | Not a soft failure and not a pass. |

The rule is simple: a missing required fact never becomes a `PASS`. It stays `NOT_RUN` until a tool actually runs and attaches its observed value.

## Why `NOT_RUN` exists

Most pipelines have two outcomes: success and failure. That is not enough for CAD:

- a continuous motion proof may be unsupported because the checker only samples poses;
- a physical fit may be unmeasured because there is no material or force model;
- a source-pose check may be inconclusive because the triangulation changed;
- a reconstruction may exceed its wall-clock budget;
- an interface may be ambiguous because two features match the declared tolerance.

Collapsing those into `FAIL` invents a failure. Collapsing them into `PASS` hides a gap. `NOT_RUN` keeps the gap visible and names the reason in the report.

## Gate and coverage

The benchmark reports two numbers:

| Number | Definition | What it guards |
|---|---|---|
| **Gate** | Every required evidence layer is `PASS`. | Correctness. |
| **Coverage** | Passed layers divided by observed layers. | Progress. |

A candidate at 14/15 and a candidate at 0/15 both fail the gate. A single binary number hides the difference. Coverage keeps it visible, and the report lists the missing layer separately.

The 13-family matrix currently records 426 passed layers out of 624 observed. That is not a 68% success rate. It is a statement about how many layers the recorded tasks declared and exercised.

### Benchmark self-check

The core, extended and full benchmark gates apply the same self-check contract
to every selected family.

- A reference submission must be `PASS`.
- An adversarial submission is rejected only when it is measured as `FAIL`.
- A declaration refusal or a required layer `FAIL` behind a later `ERROR` also counts as rejected.
- A plain `NOT_RUN`, `SKIP` or `ERROR` is unresolved and fails the gate.
- A case in `bench/unsupported-adversarial.json` is reported as unsupported, never as rejected.

The unsupported list is a triage record. Remove an entry when the checker can measure the missing feature or refusal as `FAIL`.

The default release gate is `bench:core`. The core and extended gates archive
fresh reports for their selected families and list the families outside their
scope. A scoped PASS covers that run's families. Major releases and publication
of a fresh 13-family matrix require `bench:all`.

## Product delivery

A001 keeps its evidence verdict. Product delivery blocks on an A001 `FAIL` or
`ERROR`, or when a required, applicable check from the request or confirmed
contract is missing. This includes requested paths, motion, and fit. A requested
clearance without a usable band also needs review. A shaft dimension tolerance
alone supplies no fit criterion.

When the remaining gaps come from inferred questions such as unspecified hinge
fit, the report keeps `NOT_RUN` and the job can be delivered. Legacy rows without
a scoped decision still require review until rechecked. A requested count of
distinct exported designs can use the current source-bound part identity check.
Contract-gated fit, path and motion measurements retain their confirmation
requirements. Delivery does not establish physical function or user acceptance.

## Validation profiles

`AGENTSCAD_VALIDATION_PROFILE` selects which questions a run is asking. It does
not change a measured value; a rule that is not applicable keeps its measured
row but is reported as `SKIP`.

| Profile | Behaviour |
|---|---|
| `standard` (default) | Applicable rules are reported, including applicable checks that could not run. |
| `printable` | Recognised, currently the same as `standard`. |
| `functional` | Recognised, currently the same as `standard`. |
| `cadam-visual` | A CADAM-style visual/concept profile: R001, R002, A001, M001 and M002 are `SKIP`; C001, R003, B001, B002, C002, H001 and V001 remain when applicable. A001 keeps an explicit `SKIP` row instead of disappearing. |

A measured OpenSCAD warning that says the mesh is not closed or that CGAL could
not convert it is promoted to a critical `C001 FAIL`. It is a measured geometry
defect, not a benign compiler warning, and the repair loop must see it. Benign
compile warnings stay `WARN`.

V001 is advisory unless the user explicitly runs a visual gate. An automatic
visual repair turn may use a contact sheet as feedback, but a visual finding
cannot replace the deterministic geometry verdict.

## The 12 layers

| Layer | Evidence ids | Repair target |
|---|---|---|
| `compile` | `compile` | SCAD compilation |
| `parts-identity` | `distinct-exported-parts`, `measured-part-identity` | selectors, parting strategy |
| `topology` | `part-connectivity`, `frame-connectivity` | booleans, wall thickness, connectivity |
| `joint-frames` | `measured-joint-frames` | declared axes and transforms |
| `fit` | `diametral-clearance`, `bearing-fit`, `guide-clearance`, `thread-coaxiality`, `contact-gap`, `bore-clearance`, `head-clearance` | bore/shaft dimensions, tolerance, guide gap, thread alignment |
| `balance` | `counterweight-balance` | crank counterweights and throw phase |
| `retention` | `axial-retention`, `unresolved-axial-retention` | retention features and latches |
| `assembly-path` | `assembly-path` | insertion path |
| `disassembly-path` | `disassembly-path` | removal order |
| `rigid-motion` | `rigid-motion`, `sampled-motion`, `motion-range-*` | kinematics and collision |
| `source-motion` | `source-motion` | SCAD parameterisation between poses |
| `reconstruction` | `assembly-reconstruction` | export, re-import, reassemble |

Layers are not a mirror of the storage taxonomy. A layer exists only if it has a repair target no other layer shares. `intent-preserved`, declaration preconditions and repair-preservation are reported but not mapped to a layer.

## Version binding

Every report binds:

- the source SHA;
- the specification SHA;
- the requirement confirmation fingerprint;
- the SHA of every measured part STL;
- the checker version;
- the evidence mode, when a stricter mode exists.

A stale report is retained for history but cannot count as a current `PASS`. The outcome ledger is separate and append-only: `DELIVERED` means the artifacts exist, not that the user accepted the part.

## Data flow

```
source + spec + confirmed requirements
        │
        ▼
render (native or WASM OpenSCAD)
        │
        ▼
mesh + per-part STL hashes
        │
        ▼
deterministic checkers
  compile · identity · topology · frames · fit · balance
  retention · paths · motion · source motion · reconstruction
        │
        ▼
evidence report (PASS / FAIL / SKIP / ERROR / NOT_RUN)
        │
        ├── user review: apply, export, accept or reject
        └── snapshot: version-bound history
```

The model is not in the measurement path. It can propose a candidate and a repair, but it cannot decide whether the candidate passes.

## How to read a report

1. Check the source, spec and requirement hashes match the version you care about.
2. Read the gate first. If it is not `PASS`, find the failed layer.
3. Read the coverage second. A low coverage with a green gate means the task did not declare much, not that the part is proven.
4. Read every `NOT_RUN` with its reason. Ask whether the missing evidence matters for the decision you are about to make.
5. Never read a `PASS` as a physical-function claim. It is a measured fact on the recorded geometry.

## What a `PASS` does not prove

- continuous motion between samples;
- physical fit, force, friction, deformation or tolerance stack;
- manufacture, material or surface finish;
- user acceptance or intent;
- independent hidden evaluation.

These are separate evidence layers, and they are not implied by a green geometry gate.

## Related

- [Benchmark report](./BENCHMARK_REPORT.md)
- [Failure atlas](./FAILURE_ATLAS.md)
- [Case study](./CASE_STUDY.md)
- [Evaluation commands](./BENCHMARK.md)
