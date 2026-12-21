# Packaging and distribution (local)

Status: a local distributable exists and is verified by a real clean-installation
test. **Nothing is published.** The `agentscad` npm name is not registered, so
`npm install -g agentscad`, `npx agentscad` and `npx @agentscad/mcp` are future
targets, not current capabilities.

## Strategy

One package, three entry points. The repository already has one implementation
per capability and one runner; a single tarball with two bins and one SDK export
adds no packaging machinery and no second pipeline.

| Surface | Entry | Distribution form |
|---|---|---|
| CLI | `agentscad` | `bin/agentscad.js` launcher, `#!/usr/bin/env bun`, imports `dist/agentscad.js` |
| MCP server | `agentscad-mcp` | `bin/agentscad-mcp.js` launcher, imports `dist/server.js` |
| SDK | `agentscad/sdk` | `dist/index.js` (Bun bundle); types are the shipped TypeScript sources |
| Agent skill | `agent-skills/agentscad/` | shipped inside the package; project-only `agentscad skills install codex` or `agentscad skills install claude` |

## Build

```bash
bun scripts/package/build-distribution.ts            # writes dist/agentscad-<version>.tgz
bun scripts/package/build-distribution.ts --out /tmp/x
```

The build performs, before packing:

1. **Bundling** with `Bun.build` (`target: bun`, code splitting). Splitting is
   required: without it the external `@prisma/client` import of the lazily
   loaded job modules is hoisted to the top of the entry file and the package
   fails at startup. With splitting, the job chunk loads only when a managed
   operation is called, and `runOperation` turns the failed load into a
   `CAPABILITY_UNAVAILABLE` envelope.
2. **Dependency completeness**: every import of every shipped source file must
   resolve inside the package, be a runtime builtin, be a declared external, or
   be a package found inside the bundles. Anything else fails the build.
3. **Content audit**: no `.env`, database, `node_modules`, `prisma/`, `bench/`,
   `docs/`, credential file, workspace state or user document may appear in the
   stage or the tarball.
4. **Notices**: `THIRD_PARTY_NOTICES.md` is generated from the packages actually
   present in the bundles, read from `node_modules` at build time.

The generated manifest keeps `private: true`, declares no runtime
`dependencies`, and lists `sharp` as an optional peer dependency.

## Contents (verified 2026-12-13, version 0.6.1.0)

- 351 tarball entries, about 1.5 MB.
- 197 TypeScript source files: the import closure of the three entry points,
  shipped for types.
- Bundled packages: `@modelcontextprotocol/sdk`, `ajv-formats`,
  `fast-deep-equal`, `fast-uri`, `fflate`, `zod`, `zod-to-json-schema`.
- Host-resolved, never bundled: `sharp` (optional, PNG previews),
  `@prisma/client`, `next/headers`, `next/server`, `@vercel/blob`,
  `z-ai-web-dev-sdk`. `next` is referenced by type sources only.

## Install and use

```bash
npm install ./agentscad-0.6.1.0.tgz        # no registry access is needed
npx agentscad doctor
npx agentscad render model.scad --no-preview
```

```ts
import { createAgentSCAD } from "agentscad/sdk";
```

MCP client configuration (stdio):

```json
{ "command": "bun", "args": ["<install-dir>/node_modules/agentscad/bin/agentscad-mcp.js"] }
```

## What the clean-installation test verifies

`src/lib/core/__tests__/acceptance/clean-install.openscad.test.ts` (part of
`bun run test:openscad`) builds the tarball, installs it with `npm install`
into a fresh temporary directory outside the repository, and runs the installed
CLI, MCP server and SDK from there with no provider credential, no
`DATABASE_URL` and no `AGENTSCAD_*` override:

- CLI startup, `--version`, `doctor`, `capabilities`;
- `render` (STL), `inspect`, `validate` (bbox evidence `PASS`), `export`,
  `parameters`;
- `preview` and `job list` return `CAPABILITY_UNAVAILABLE` envelopes (exit 3)
  instead of crashing;
- the MCP server starts through a real client and `cad_inspect` answers;
- the SDK imports from `node_modules/agentscad` and renders and inspects a
  model;
- the knowledge corpus resolves inside the installed package, not the
  repository.

## Limitations

- **Bun only.** The bins require Bun (tested with 1.3.13). Node and `npx`
  execution of the bins are untested and not claimed.
- **Not published.** No registry name is claimed.
- **Managed jobs are unavailable in the package.** `job.*`, `version.*`,
  `outcome.*` and `evidence.*` need a generated Prisma client and a model
  provider; in the package they return `CAPABILITY_UNAVAILABLE` (exit 3).
  `capabilities` still lists them as implemented because the handler table is
  static; read the exit code, not the listing.
- **PNG previews need `sharp`** installed next to the package
  (`npm install sharp` in the install directory). Without it, `doctor` reports
  `image-preview: FAIL` and `render` must be called with `--no-preview`.
- **Mesh rules R001-R003 stay `NOT_RUN`** in a clean install: the Python
  validator belongs to the application runtime.
- **SDK types** are TypeScript sources that use the `@/` path alias. Editor
  type-checking in a consumer project needs a `paths` mapping of `@/*` to
  `<package>/src/*`. There is no generated `.d.ts` bundle.
