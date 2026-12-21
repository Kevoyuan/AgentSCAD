# Warm STEP inspection performance (2026-12-19)

Measured on the same cloud machine, with a persistent MCP server and
`AGENTSCAD_STEP_WARM=1` on both versions. Five previously frozen synthetic
furniture mounting-part cases, repeated twice in one host. Each pair called
ordinary inspection and then the original source-bound edit; previews off.
No LLM requests and no caching of source shapes or results.

| Metric | Baseline control (post-change re-run) | New isolated inspector |
|---|---:|---:|
| 10 inspect + 10 edit calls, total wall time | 63.10 s | 19.77 s |
| Median inspection after first | 5.147 s | 0.100 s |
| Median edit after first | 0.817 s | 0.831 s |

An earlier baseline measured 67.93 s total. The serial after/control runs
indicate ~69% lower total time, ~3.2× throughput for this exact workload;
subsequent inspection median ~52× faster. Actual first call still pays
interpreter import cost (3.60 s). The edit/check first startup is included in
the total. No model or end-to-end agent speed comparison is claimed.

All 30 outputs across the three runs independently matched separately
constructed references with 0 mm³ directed material differences in both
directions. Every inspection report was exactly equal to its baseline JSON,
including source SHA-256. A dedicated inspector reuses imported dependencies,
not geometry; invalid-source status is preserved and an inspection exception
retires the inspector; original editor
and structural checker remain separate. Worker reuse is opt-in and limited
to regular offline STEP requests, owner/workspace scope, idle/recycle/cancel
limits. Special self-check and transition inspection remain cold.
