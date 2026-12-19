# STEP editing: matched-agent holdout pilot (2026-12-19)

The tested code tree is `379afb60641e30f24b99a53e69c858ef0e5290f3`.

Two separate GPT-6.2 Astra Ultra agents received the same six new synthetic
civil furniture mounting-part STEP inputs and natural-language requests.
Both could use build123d/OCP, with a 10-minute and 15-terminal-call budget.
Only the treatment agent could additionally use AgentSCAD's actual MCP
inspection/edit tools. Reference geometries were prepared before either agent
started; neither was given reference access or scoring feedback. No code
tuning during the run. The two agents shared a workspace, so this is a
procedurally blinded pilot, not a cryptographically isolated evaluation.

| Metric | General CAD tools only | General + AgentSCAD |
|---|---:|---:|
| Exact valid edited geometry | 5/5 | 5/5 |
| Correct clarification (no output) | 1/1 | 1/1 |
| Native AgentSCAD edits | 0 | 5/5 |
| Observed command-to-output wall time | ~26 s | 57.23 s |
| Terminal invocations | 4 | 10 |

The independent OCP evaluator required a valid single solid, original input
hashes, and at most 1e-6 mm³ in **each direction** of the Boolean material
difference against a separately constructed reference. All ten outputs had
0 mm³ in both directions. The ambiguous request was correctly left empty by
both arms.

Cases: partitioned round through-hole, hexagonal pad + hole, angled capsule,
stepped hole, multi-hole edit, ambiguous equal-size holes. The treatment used
basic native face measurement to identify the hexagonal face, then AgentSCAD
for all five edits without a general-CAD fallback. Both used the same model;
attempted GPT-6.3 launches failed before execution.

**Interpretation:** This supports the value of a reusable, independently
checked execution interface. It does not show higher correctness than a
strong general coding agent for this small pilot. The treatment used separate
MCP invocations while the baseline batched its edits in one generated script;
the elapsed times include those differences and are not an engine-only
performance comparison. Provider token/cost telemetry is unavailable.
The shared fixtures are synthetic, use a single CAD kernel, and do not support
claims about all STEP sources, statistical superiority, or CADGenBench
improvement. The older external score is unchanged.

[Machine-readable results and input/output hashes](step-holdout-20261219.json)
