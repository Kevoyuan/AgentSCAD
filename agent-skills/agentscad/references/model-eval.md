# Compact Model Evaluation (`model.eval`)

One-call workflow for OpenSCAD parameter edits, rendering, mesh inspection, deterministic validation, optional export, delta-first output, and transactional commit/rollback.

Contract version: `model-eval/1`

## CLI Examples

```bash
# Evaluate a mounting plate with a parameter edit and dimension check
agentscad model eval mounting-plate.scad --units mm --set width=80 --bbox 80,40,5 --json

# Spacer with exact through-hole count (topological handle estimate only)
agentscad model eval spacer.scad --units mm --bbox 20,20,8 --holes 1 --out-format stl,step --json

# Read-only candidate evaluation without committing to accepted state
agentscad model eval bracket.scad --units mm --bbox 40,30,30 --no-commit --json

# Fetch full evidence manifest for the accepted revision (or a specific revision ID)
agentscad model evidence --json
agentscad model evidence <revisionId> --include-source --json

# Roll back accepted metadata and geometry atomically to a prior committed revision
agentscad model rollback <revisionId> --json
```

## MCP Profile (`modeling-compact`)

Start stdio MCP with the compact profile:

```bash
bun src/mcp/server.ts --profile modeling-compact --workspace "$PWD"
```

Exposed tools:
- `cad_model_eval` (`model.eval`) — evaluate, verify, and conditionally commit in one call.
- `cad_model_evidence` (`model.evidence`) — retrieve full stored evidence on demand.
- `cad_model_rollback` (`model.rollback`) — restore a prior committed revision (metadata + geometry).
- `cad_inspect` (`inspect`) — measure an existing STL directly.
- `agentscad_tools_list` / `agentscad_tools_schema` — discover advanced operations on demand.

## Verdict and Evidence Rules

- `PASS`: every required check executed and passed. Does not prove physical manufacturability or analytic B-rep equivalence.
- `FAIL`: at least one required check measured a violation. Candidate is not committed.
- `NOT_RUN`: at least one required check could not run (for example R001-R003 without the Python mesh validator). Never treated as `PASS`. With `strict: true` (default), candidate is not promoted to accepted state.
- `ERROR`: compile error, render failure, missing backend, timeout, cancellation, or corrupt artifact. Candidate is not committed.
- Changing constraints changes the content digest, so a cached `PASS` cannot be reused under new constraints.
- For analytic B-rep STEP verification against an immutable source STEP, use `step.verify` separately.
