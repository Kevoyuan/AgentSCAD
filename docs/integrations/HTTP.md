# AgentSCAD core over HTTP

`POST /api/core` runs one headless core operation and returns the same envelope as the
SDK, the CLI and the MCP server. `GET /api/core` lists the operations.

## Enabling it

The route is **disabled by default**. Set both variables on the server:

```bash
export AGENTSCAD_CORE_TOKEN="a-long-random-token"   # required; no development bypass
export AGENTSCAD_CORE_WORKSPACE="/path/to/workspace" # required; never the server cwd
# optional: allow model- or database-backed operations
export AGENTSCAD_CORE_ALLOW_MANAGED=1
```

`API_SECRET` is not accepted: it is an administrator token and must not be handed to an
external agent.

## Request and response

```bash
curl -sS -X POST http://localhost:3000/api/core \
  -H "Authorization: Bearer $AGENTSCAD_CORE_TOKEN" \
  -H "content-type: application/json" \
  -d '{"operation":"case.apply","input":{"id":"pipe_clamp","request":"a 30 mm pipe clamp"}}'
```

The body is `{ "operation": string, "input": object }`. The response is the shared
envelope (`schemaVersion`, `operation`, `success`, `status`, `execution`, `result`,
`artifacts`, `evidence`, `warnings`, `errors`). The HTTP status follows the documented
exit code: 200 ok, 400 invalid input, 401 authentication, 403 managed operation disabled,
409 clarification required, 422 compile, render or validation failure, 499 cancelled,
500 execution failure, 503 missing dependency, 504 timeout.

## Boundaries

- Every path is resolved inside `AGENTSCAD_CORE_WORKSPACE`; a path that escapes it is
  `PATH_OUTSIDE_WORKSPACE`.
- Operations whose contract declares `http: false` (watch mode) are refused.
- Model- and database-backed operations are refused unless `AGENTSCAD_CORE_ALLOW_MANAGED=1`.
- No streaming, no per-user scoping, no rate limiting: this is a single-token local
  surface, not a multi-tenant API.
