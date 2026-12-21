# Explicit-unit equivalence for furniture editing (2026-12-19)

This regression expands the previous clause-order experiment to four new
household furniture geometries: three cabinet spacers on different native axes
and a furniture foot with a local cap. It covers both existing trim and cap
operators. Each shape has six semantically identical requests expressed as
millimetres, spelled US/UK units, centimetres, inches, or mixed explicit units.
All geometry references are constructed independently from millimetre dimensions.

| Scoped measure | Before | After |
|---|---:|---:|
| Valid and exact STEP edit, 4 shapes × 6 variants | 4/24 | 24/24 |
| Missing, unknown, multiple or out-of-range units rejected | 7/7 | 7/7 |
| Incorrect measured source even after unit conversion rejected | 1/1 | 1/1 |

Root cause: the existing measured-plane intent grammar only recognized a literal
mm token. It required clarification even for exactly equivalent explicit units.
The version-3 parser consumes each entire measurement and normalizes it to mm
using decimal unit factors, without inferring a missing unit. All measured source
constraints and original geometry verification remain unchanged; converted
coordinates retain the original absolute range (< 1,000,000 mm). Unsupported
units, conflicting source measurements, and mixed edits still fail closed.

Positive checks use both preflight and the real offline edit path, import the
generated STEP and check its validity, compare both directed material differences
with independently constructed references (< 1e-7 mm³ each), verify exact
original source bytes, and compare the compiled plans in both paths.

The 24 variants are correlated, not 24 independent engineering problems.
This result demonstrates unit-expression coverage, not an official CADGenBench
score increase or additional native geometry operators. No model calls, no
tolerances loosened.

Verification: 32 unittest tests passing across the new test module and existing
furniture clause-order, source-bound intent, bore-intent binding, STEP
preflight and workspace preflight modules. The pre-change new module had 20
failures, all equivalent explicit-unit requests that preflight rejected.
