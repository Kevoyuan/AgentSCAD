# Failure atlas

**What this is:** a set of adversarial submissions and negative controls that the AgentSCAD benchmark is designed to reject. These are not product failures. They are the cases that make a `PASS` mean something.

The benchmark self-check fails if a reference stops passing, a cheat starts passing, or an adversarial case stays unresolved. Each entry below names the changed requirement, the evidence layer that catches it, and the measured value. A case that the current checker cannot decide is listed in [`bench/unsupported-adversarial.json`](../bench/unsupported-adversarial.json) and reported separately; it is never counted as rejected.

## At a glance

| Family | Adversarial change | Layer | Expected | Evidence |
|---|---|---|---|---|
| `slider` | crank radius 8 mm → 9 mm | `source-motion` | `FAIL` | source declares 9.00 mm; contract 8.00 mm |
| `l4` | remove `guide_front` before `release_guide_lock_right` | `disassembly-path` | `FAIL` | blocked at `guide_lock_right` |
| `assembly` | hardcode the target bore at 6.30 mm | `diametral-clearance` | `FAIL` | −1.70 mm against a required +0.30 mm |
| `thread` | eccentric nut | `thread-coaxiality` | `FAIL` | 0.400 mm against a 0.050 mm limit |
| `cam` | contact gap 0.15 mm | `contact-gap` | `FAIL` | 0.150 mm outside the 0.180–0.220 mm band |
| `v8` | remove the closed cylinder bores | `bore-clearance` | `FAIL` | no void for the 320-ray bore probe; reference gap 0.350 mm |

## 1. Slider: 9 mm crank against an 8 mm contract

**Change:** replace `crank_radius = 8;` with `crank_radius = 9;` in the slider-crank source.

**Why it is hard:** the part still renders. The linkage still looks plausible. A shape-similarity score would not know that the mechanism no longer matches the confirmed 8.00 mm requirement.

**Layer:** `source-motion`. The verifier renders the changed source and measures the crank radius from the generated geometry. The source parameter is not trusted as a declaration.

**Expected:** `FAIL`. The source declares 9.00 mm; the contract says 8.00 mm.

**Source:** `bench/slider/README.md`, `src/lib/tools/__tests__/slider-crank-source-pose.openscad.test.ts`.

## 2. L4: removing the front guide before releasing `guide_lock_right`

**Change:** swap the frozen L4 removal order so `remove_guide` executes before `release_guide_lock_right` on the 7-part / 9-instance slider-crank fixture.

**Why it is hard:** this is an ordering requirement, not a shape. All nine instances exist, and the linkage motion still passes. The failure only appears when the declared removal path is executed.

**Layer:** `disassembly-path`. The checker moves the guide along the declared path and measures whether another instance blocks it.

**Expected:** `FAIL`, blocked at `guide_lock_right`. Releasing the quarter-turn lock must precede removing the front guide.

**Source:** `bench/l4/README.md`, `src/lib/tools/__tests__/slider-crank.openscad.test.ts`.

## 3. Assembly: hardcoded target bore

**Change:** keep the pin at 8.00 mm, set the target bore to 6.30 mm instead of the derived 8.30 mm.

**Why it is hard:** the part is still connected and still has a hole. The hole is the wrong hole. A hole count or a bounding box cannot see the difference.

**Layer:** `diametral-clearance`. The checker measures the selected bore section against the pin diameter.

**Expected:** `FAIL`. The measured diametral difference is −1.70 mm; the contract requires +0.30 mm.

**Source:** `docs/CAD_AS_CODE_MIGRATION_GOAL.md` (A04 first use cases), `src/lib/tools/__tests__/two-hole-hinge.openscad.test.ts`.

## 4. Thread: eccentric nut

**Change:** offset the nut axis from the bolt axis.

**Why it is hard:** the thread pitch, hand and nominal diameters can all be correct. The part can thread onto the bolt in a render and still bind or cross-thread in use.

**Layer:** `thread-coaxiality`. The checker measures the bolt/nut axis offset at the declared stations.

**Expected:** `FAIL`. The reference measures 0.000 mm; the eccentric nut measures 0.400 mm against a 0.050 mm limit.

**Source:** `bench/thread/README.md`.

## 5. Cam: 0.15 mm contact gap

**Change:** reduce the cam-to-follower gap from the reference 0.200 mm to 0.150 mm.

**Why it is hard:** the cam still rotates. A static render does not show whether the follower has the declared contact clearance across the sampled motion.

**Layer:** `contact-gap`. The checker measures the gap at the declared contact samples.

**Expected:** `FAIL`. The reference is 0.200 mm inside the 0.180–0.220 mm band; 0.150 mm is outside it.

**Source:** `bench/cam/README.md`.

## 6. V8: no closed cylinder bores

**Change:** remove the closed cylinder bores from the V8 crankcase carrier.

**Why it is hard:** the packaging, crank, rods and counterweights can still be present. The engine looks complete. The missing bores are an internal feature, not a silhouette.

**Layer:** `bore-clearance`. The checker casts a bounded set of rays at the declared bore stations and looks for the expected void.

**Expected:** `FAIL`. The reference measures a 0.350 mm bore gap on 320 rays with a 2.000 mm minimum head gap on 40 samples; the no-bore adversary has no void to measure.

**Source:** `bench/v8/README.md`.

## What this atlas does not prove

- A rejected adversarial submission does not prove the checker is complete.
- A `FAIL` in this atlas is the expected outcome for a deliberately broken input.
- A case in the unsupported registry is not a rejection. The current registry lists 11 adversarial cases that the checker cannot decide.
- The atlas does not cover continuous motion, physical fit, manufacture or user acceptance.
- The benchmark references are researcher-authored; autonomous model baselines on L3–L5 remain `NOT_RUN` (only the 6-task L1/L2 assembly baseline has a recorded 6/6 run).

## Why it matters

A benchmark without negative controls measures how well a system agrees with itself. These cases are the negative controls. They are the reason a `PASS` in the matrix is a claim about a mechanism, not a claim about a picture.
