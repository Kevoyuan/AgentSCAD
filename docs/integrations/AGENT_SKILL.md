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

From your **project directory**, choose one host. With the local AgentSCAD tarball already
installed and Bun on PATH, use the local executable without contacting a registry:

```bash
./node_modules/.bin/agentscad skills install codex
# Or, for Claude Code:
./node_modules/.bin/agentscad skills install claude
```

With a fresh source-installed CLI on PATH use `agentscad skills install codex` (or
`claude`). From a checkout, use `bun src/cli/agentscad.ts skills install codex --workspace /absolute/project`.
The bundled external skill, including references, is copied to:

| Host | Project directory |
| --- | --- |
| [Codex](https://developers.openai.com/codex/skills/) | `.agents/skills/agentscad/` |
| [Claude Code](https://code.claude.com/docs/en/skills) | `.claude/skills/agentscad/` |

Preview with `--dry-run`; add `--json` for `would-install`, `installed` or `unchanged`.
The project must already exist and must not be your home, a filesystem root or a linked path.
There is no global install or force mode. A different, incomplete or linked destination
is refused; compare or back up your copy before moving it aside. Re-running on identical
files does nothing. Installing a skill is not evidence that the model invoked it.

### MCP: a separate, optional setup

The installer **does not register or start a server**, edit host settings, or log in.
The CLI alone works without MCP. To expose the STEP tools, configure one local stdio
server named `agentscad` with these values (replace all three absolute paths):

```text
command   /absolute/path/to/bun
args      ["/absolute/path/to/project/node_modules/agentscad/bin/agentscad-mcp.js",
           "--workspace", "/absolute/path/to/project", "--profile", "cad-import"]
env       AGENTSCAD_CAD_PYTHON=/absolute/path/to/cad-python
```

Use [Codex project configuration](https://developers.openai.com/codex/mcp/) in a trusted
project (`.codex/config.toml`, table `mcp_servers.agentscad`) or
[Claude Code project scope](https://code.claude.com/docs/en/mcp) (`.mcp.json`, key
`mcpServers.agentscad`). Merge the entry into existing configuration; do not overwrite it.
Open a new host session in the project and check that the skill and the MCP tools
`cad_step_inspect` and `cad_step_edit` are listed separately. Start with a read-only
inspection of a disposable part. See [runtime prerequisites](./PACKAGING.md).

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

In clean non-repository projects, Codex CLI 0.172.0-alpha.2 reported the installed
skill as enabled at project scope after a refresh, and listed the configured MCP
tools. The official MCP SDK independently edited and inspected a household drawer
part. These checks do **not** show that a model automatically chooses the skill.
Claude's project files and references were checked against its documented layout;
live Claude Code discovery has not been tested.
