# AgentSCAD TypeScript SDK

```ts
import { createAgentSCAD, unwrap, exitCode } from "@/sdk";

const cad = createAgentSCAD({ workspace: "./workspace" });

const rendered = await cad.render({
  sourcePath: "model.scad",
  outputDirectory: "out",
});

const validation = await cad.validate({
  stlPath: unwrap(rendered).stlPath,
  expectedBbox: [40, 20, 8],
});

if (exitCode(validation) !== 0) {
  console.error(validation.evidence.filter((entry) => entry.status === "FAIL"));
}
```

The SDK is a thin, typed surface over the shared core. It has no dependency on React,
Next.js request objects, a database or a model provider, and it never loads browser-only
code.

## Client

```ts
createAgentSCAD({
  workspace?: string;        // default: process.cwd()
  signal?: AbortSignal;      // cancellation for every call
  timeoutMs?: number;        // default budget for every call
  dryRun?: boolean;          // validate input, execute nothing
  onProgress?: (event) => void;
  env?: Record<string, string | undefined>;
});
```

Every method takes optional per-call `{ signal, timeoutMs, dryRun }`.

`env` does not reach the OpenSCAD child process; the renderer reads the process
environment. Use it only for values the core reads itself, such as
`AGENTSCAD_KNOWLEDGE_ROOT` (an operation's environment wins over the process
environment for the knowledge corpus).

## Methods

| Method | Operation |
|---|---|
| `run(operation, input?, options?)` | any operation by name |
| `capabilities()` | `capabilities` |
| `doctor()` | `doctor` |
| `version()` | `version` |
| `listTools(input?)` | `tools.list` |
| `getToolSchema(operation)` | `tools.schema` |
| `compile(input)` | `compile` |
| `render(input)` | `render` |
| `inspect(input)` | `inspect` |
| `validate(input)` | `validate` |
| `preview(input)` | `preview` |
| `extractParameters(input)` | `parameters.extract` |
| `updateParameters(input)` | `parameters.update` |
| `rebuild(input)` | `rebuild` |
| `exportArtifacts(input)` | `export` |
| `buildDrawing(input)` | `drawing.build` |
| `inspectStep(input)` | `step.inspect` |
| `editStep(input)` | `step.edit` |
| `interpretDrawing(input)` | `drawing.interpret` |
| `inspectDrawing(input)` | `drawing.inspect` |
| `extrudeDrawing(input)` | `drawing.extrude` |
| `inspectAssembly(input)` | `assembly.inspect` |
| `verifyAssembly(input)` | `assembly.verify` |
| `verifyAssemblyBundle(input)` | `assembly.verifyBundle` |
| `checkCollision(input)` | `assembly.collision` |
| `checkClearance(input)` | `assembly.clearance` |
| `checkMotion(input)` | `assembly.motion` |
| `checkRemoval(input)` | `assembly.removal` |
| `checkToolAccess(input)` | `assembly.toolAccess` |
| `listSkills()` | `skill.list` |
| `getSkill(input)` | `skill.get` |
| `searchCases(input)` | `case.search` |
| `getCase(input)` | `case.get` |

### Reuse a drawing interpretation

```ts
const cad = createAgentSCAD({ workspace: process.cwd() });
const build = await cad.buildDrawing({
  path: "plate.png", sourcePath: "plate.scad",
  constraints: { size: [50, 30, 5] }, outputDirectory: "build"
});
if (build.success) await cad.inspectStep({ path: "build/model.step" });
```

Use `source` for inline OpenSCAD or `sourcePath` for a workspace file. The same fields select local execution in `processJob`, `repairJob` and `visualRepairJob`. STEP edits run offline unless `vision: true` is requested. Pass `featureIds` to resolve ambiguity.

With `spec` or `specPath`, `interpretDrawing` validates supplied observations locally. Otherwise `interpretDrawing` sends a PNG, JPEG or WebP to the selected vision provider once.
The longest image side is limited to 2048 pixels and the output budget is 3000 tokens.
Save the JSON response to avoid another call. Review `result.spec` for conflicting
dimensions and unreadable details. Pass `result.request` to `job.create` after review.
The source SHA-256 identifies the original file. Confidence comes from the model.

## Typed results

Each method returns the typed result of its operation. Result types are imported as
types only, so the SDK does not pull the assembly checkers, the knowledge corpus or the
renderer into its import graph.

Assembly results carry the five-state evidence rows (`PASS`, `FAIL`, `SKIP`,
`ERROR`, `NOT_RUN`). `verifyAssembly` returns a summary by default and the full rows
only when the input asks for `detail: "full"`; `verifyAssemblyBundle` checks archive
internal consistency and does not authenticate the producer. Knowledge results state
`knowledgeSource: "engine" | "env"` and paths relative to the engine corpus, not the
workspace.

## Helpers

- `unwrap(response)` returns `response.result` or throws when the operation failed
  (structured errors or `status: "FAILED"`). A completed validation that measured
  `FAIL` is not a failure and returns normally.
- `exitCode(response, { strict? })` returns the documented 0-10 code.

## Cancellation and timeouts

```ts
const controller = new AbortController();
const pending = cad.render({ source: "cube(10);" }, { signal: controller.signal });
controller.abort();               // response: CANCELLED, exit code 9

await cad.render({ source: heavy }, { timeoutMs: 30_000 });   // TIMEOUT, exit code 7
```

## Local and remote

Only the local adapter exists. A remote adapter (HTTP to a server) is planned and is
not exposed: `run` always executes in this process.

From the local distributable (see [PACKAGING.md](./PACKAGING.md)) the import is
`agentscad/sdk` after `npm install ./agentscad-<version>.tgz`, under Node.js. The package
ships its types as TypeScript sources that use the `@/` path alias; map `@/*` to
`<package>/src/*` in a consumer `tsconfig.json` for editor type-checking.
