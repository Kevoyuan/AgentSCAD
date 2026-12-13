# Remote MCP (Streamable HTTP) and scoped authorization

Phase 8. **Disabled by default.** Without `AGENTSCAD_REMOTE_MCP=1` the endpoint answers
`404`, nothing is authenticated and no metadata is published. Enabling it gives an MCP
client the same tools as the stdio server, behind a scoped bearer token.

The tool layer is shared: `src/mcp/tools.ts` registers the same tools, schemas,
annotations and `runOperation` handlers for stdio and for HTTP. No handler is duplicated.

## Start it

```bash
# 1. issue a token (the plaintext is printed once and is never stored)
bun scripts/auth/tokens.ts issue --store /var/lib/agentscad/tokens.json \
  --subject alice --workspace /srv/workspaces/alice \
  --scopes cad:read,cad:render --expires-in 86400000

# 2. list and revoke
bun scripts/auth/tokens.ts list   --store /var/lib/agentscad/tokens.json
bun scripts/auth/tokens.ts revoke --store /var/lib/agentscad/tokens.json --id <token-id>

# 3. run the server
AGENTSCAD_REMOTE_MCP=1 \
AGENTSCAD_AUTH_STORE=/var/lib/agentscad/tokens.json \
AGENTSCAD_AUDIT_LOG=/var/log/agentscad/audit.jsonl \
bun src/mcp/remote.ts
```

| Variable | Default | Meaning |
|---|---|---|
| `AGENTSCAD_REMOTE_MCP` | unset | `1` enables the endpoint. Anything else: `404`. |
| `AGENTSCAD_AUTH_STORE` | — | Token store file. Required to start. |
| `AGENTSCAD_AUDIT_LOG` | memory | JSON Lines audit file. |
| `AGENTSCAD_REMOTE_MCP_HOST` | `127.0.0.1` | Bind address. |
| `AGENTSCAD_REMOTE_MCP_PORT` | `3939` | Bind port. |
| `AGENTSCAD_REMOTE_ALLOWED_ORIGINS` | empty | Comma-separated browser origins. Empty means **no** request carrying an `Origin` header is accepted. |
| `AGENTSCAD_REMOTE_ALLOW_MANAGED` | unset | `1` exposes operations that need a model provider or the database. |
| `AGENTSCAD_REMOTE_MCP_PROFILE` | `full` | Profile the token's scopes are intersected with. |
| `AGENTSCAD_REMOTE_PUBLIC_URL` | `http://host:port/mcp` | Resource identifier in the metadata document. |

Client configuration:

```json
{
  "mcpServers": {
    "agentscad-remote": {
      "url": "http://127.0.0.1:3939/mcp",
      "headers": { "Authorization": "Bearer ascad_<id>_<secret>" }
    }
  }
}
```

## Scopes

A token names the operations it may call. An operation that needs two scopes needs both.

| Scope | Operations |
|---|---|
| (none, authenticated) | `capabilities`, `doctor`, `version`, `tools.list`, `tools.schema` |
| `cad:read` | `inspect`, `preview`, `parameters.extract`, `assembly.inspect`, `drawing.inspect`, workspace file resource |
| `cad:render` | `compile`, `render`, `drawing.extrude` |
| `cad:write` | `parameters.update`; also required by `rebuild` |
| `cad:validate` | `validate`, `assembly.verify`, `assembly.verifyBundle`, collision, clearance, motion, removal, tool access |
| `cad:export` | `export`; also required by `evidence.export` |
| `cad:repair` | `job.repair`, `job.visualRepair` (with `jobs:write`) |
| `jobs:read` | `job.get`, `job.list`, `job.logs`, `job.artifacts`, `job.events`, `version.list`, `version.get`, `version.compare`, `evidence.get` |
| `jobs:write` | `job.create`, `job.process`, `job.cancel`, `job.clarify`, `job.edit`, `version.restore`, `outcome.accept`, `outcome.reject` |
| `skills:read` | `skill.list`, `skill.get`, `case.search`, `case.get`, `case.apply`, `memory.list`, `memory.export` |
| `skills:write` | `case.toSkill`, `memory.import` |

The table is `OPERATION_SCOPES` in `src/lib/core/auth/scopes.ts` and a test asserts it is
total over the operation list. A tool the token cannot call is **not registered**, so it
never appears in `tools/list`; the scope check is repeated inside the call path as a
second line of defence.

## Isolation

- **One workspace per token.** The token record carries an absolute workspace root; every
  path is resolved against it by the shared workspace boundary, so `..`, an absolute path
  outside the root and a symlink that leaves the root are refused with
  `PATH_OUTSIDE_WORKSPACE`.
- **Artifacts follow the workspace.** The `agentscad://file/{+path}` resource is registered
  only with `cad:read` and reads only inside the token's workspace.
- **Stateless transport.** One server and one transport per request; no session id is
  issued and no MCP session state is shared between two tokens.
- **Managed operations are off by default.** Operations that need a model provider or the
  database are not registered unless `AGENTSCAD_REMOTE_ALLOW_MANAGED=1`.

## Authentication model

Bearer token in the `Authorization` header, an RFC 9728 protected-resource metadata
document at `/.well-known/oauth-protected-resource` and a `WWW-Authenticate` challenge on
`401`. Token format: `ascad_<id>_<secret>`; only the SHA-256 of the secret is stored and the
plaintext is returned once, at issue time. Comparison is constant-time. An unknown id, a
wrong secret, a revoked token and an expired token all produce the same client message;
the reason is written to the audit log only. `API_SECRET` is not accepted anywhere on this
surface.

This process is a **resource server only**: it runs no authorization server, has no
dynamic client registration and issues no token itself. Tokens are issued out of band by
`scripts/auth/tokens.ts`.

## Budgets, limits and audit

Per token, clamped into supported ranges at issue time:

| Limit | Default | Range |
|---|---|---|
| `requestsPerMinute` | 60 | 1 – 6000 |
| `maxConcurrent` | 2 | 1 – 16 |
| `timeoutMs` | 120000 | 1000 – 600000 |
| `maxBodyBytes` | 1048576 | 1024 – 16777216 |

The request order is: authenticate, then origin, then declared body size, then rate
limit, then concurrency. Nothing reads a body before authentication. An operation's own
`timeoutMs` input can only lower the token budget. Every request writes one audit entry
(token id, subject, method, path, operation, outcome, status, reason, duration); no secret
and no token string is ever written.

## Verified

```bash
bun test --timeout 30000 src/lib/core/auth/__tests__/auth.test.ts src/mcp/__tests__/remote.test.ts
```

36 pass / 0 fail, 176 assertions, on temporary workspaces and an in-memory token store.
The remote tests drive a real `StreamableHTTPClientTransport` against a real endpoint on
127.0.0.1 and cover: disabled by default (404 on `/mcp`, no metadata, server refuses to
start); no token, unknown token, revoked token and expired token (401, with the audit
reason); origin refused and origin allow-listed; a read-only token that never sees render,
export or job tools; managed tools off unless allowed; a token without `cad:read` that has
no workspace resource at all; execution in the token's own workspace; refusal of another
token's file by relative path, by absolute path and through the resource; two tokens with
different resource listings; rate limit (429 with `Retry-After`); body cap (413); and an
audit entry per tool call that never contains the token.

No test in this phase ran OpenSCAD, a database or a model provider through the remote
transport.

## Limitations

- **No authorization server, no OAuth flow.** Tokens are static and issued out of band.
- Managed jobs require explicit opt-in. The server derives a separate job owner from each token ID. Reissuing a token with the same subject does not transfer access to prior jobs. Use separate workspace roots to isolate files.
- **The token store is a single-node JSON file.** It is not safe for concurrent writers and
  does not work on an ephemeral serverless filesystem.
- **Rate limits and concurrency budgets are per process.** Two instances behind a load
  balancer enforce twice the configured limit.
- **Renderer isolation is unchanged.** Native OpenSCAD runs as a child process with the
  server's environment; it is not a sandbox for untrusted source. A remote caller is
  untrusted input: put the endpoint behind TLS and a reverse proxy.
- **Vercel serverless.** `createRemoteMcpApp().fetch` takes a web-standard `Request` and
  returns a `Response`, so it can be mounted in a Next route, but that is **not wired and
  not tested here**, and the file token store would need a persistent volume or a
  database-backed store first.
