# External agent skill

`agent-skills/agentscad/` is the skill an external coding agent installs to drive AgentSCAD
headlessly. It is deliberately **not** in `skills/`: that directory is the engine's own
prompt-skill registry, and the internal registry test requires every directory there to be
declared in `skills/manifest.json`.

## What is in it

| File | Purpose |
|---|---|
| `agent-skills/agentscad/SKILL.md` | The entry point: when to use the engine, the two execution modes, the operation names and the evidence rules. |
| `agent-skills/agentscad/references/quickstart.md` | The shortest working loop: render, inspect, edit a parameter, rebuild, export. |
| `agent-skills/agentscad/references/troubleshooting.md` | Exit codes, structured error codes and the failures that are expected rather than bugs. |

## Install

The repository is not published as a skill package, so install it from a checkout by
pointing the agent at the directory:

```bash
# Claude Code / Codex style: copy or symlink the directory into the agent's skills root
ln -s "$PWD/agent-skills/agentscad" ~/.claude/skills/agentscad
```

`npx skills add Kevoyuan/AgentSCAD` is a future target and has not been verified.

The skill expects the engine to be reachable in the same checkout: `bun run agentscad`
(CLI), `bun run agentscad:mcp` (MCP stdio) or `src/sdk/index.ts` (SDK). From the local
distributable the installed bins are `agentscad` and `agentscad-mcp` (Bun-only, unpublished;
see [PACKAGING.md](./PACKAGING.md)).

## What the skill may claim

- Direct operations (compile, render, inspect, validate, preview, parameters, rebuild,
  export, drawing inspection and extrusion, assembly, knowledge) need no database, no network, no credential and no
  model call.
- Supply observations or source to keep interpretation or build local. Otherwise images can go to a model. STEP inspection is offline.
  Use `--no-vision` or MCP `vision: false` to keep STEP editing offline.
  These imports use the opt-in [local MCP profile](./MCP.md#local-drawing-and-step-tools).
- Managed operations (`job.*`, `version.*`, `outcome.*`, `evidence.*`) need a generated
  Prisma client and a workspace database; `job.process`, `job.repair` and
  `job.visualRepair` use a model provider when no source is supplied.
- Evidence states are `PASS`, `FAIL`, `ERROR`, `SKIP`, `NOT_RUN` plus validation `WARN`.
  Sampled motion evidence is never continuous or physical evidence, and `NOT_RUN` is never
  promoted.
- An external agent must not record user acceptance on behalf of the user.

## What the skill must not claim

- That `drawing.interpret` verifies dimensions. It returns model observations.
- That watch mode refreshes the browser viewport: the bridge exists, the React workspace
  does not subscribe to it yet.
- That `npx agentscad` or `npx @agentscad/mcp` exists: the package is unpublished.
- That a managed job was run: no authorised model call exists in this environment.

## Verification status

The skill text was checked against the operation registry, the CLI and the MCP tool names in
this session; the headless regressions (`src/lib/core`, `src/sdk`, `src/cli`, `src/mcp`)
pass. No agent client was driven end to end through the installed skill in this session, and
the symlink command above is the documented mechanism, not an executed test.
