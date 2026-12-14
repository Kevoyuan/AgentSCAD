#!/usr/bin/env bun
import path from "node:path";
import { readFileSync } from "node:fs";
import {
  AgentScadError,
  compactResponse,
  exitCodeForResponse,
  failureResponse,
  type AgentScadResponse,
} from "@/lib/core/contracts";
import { runOperation, type RunOperationOptions } from "@/lib/core/run-operation";

/**
 * agentscad - the unified headless CLI.
 *
 * Every command runs the shared core operation and prints the shared envelope.
 * stdout carries the result (one JSON document in --json mode); diagnostics and
 * progress go to stderr. Only implemented behaviour is exposed: managed job,
 * version, outcome, evidence and watch commands are absent until their handlers
 * exist.
 */

const USAGE = `agentscad - headless CAD engine

Usage:
  agentscad <command> [arguments] [options]

Discovery:
  agentscad --help | --version
  agentscad doctor
  agentscad capabilities
  agentscad tools list [--implemented-only] [--group <group>]
  agentscad schema <operation>
  agentscad help <operation> [--json]

Direct CAD (no model call, no database, no network):
  agentscad compile <file|->
  agentscad render <file|-> [--out <dir>] [--name <base>] [--define k=v]... [--no-preview] [--overwrite]
  agentscad inspect <stl> [--include bounds,topology,components,triangles]
  agentscad validate <stl> [--bbox x,y,z] [--holes <n>] [--components <n>] [--allow-multiple]
                           [--profile standard|cadam-visual]
  agentscad preview <stl> [--out <png>] [--width <n>] [--height <n>] [--overwrite]
  agentscad parameters <file|->
  agentscad edit <file|-> --set k=v... [--out <file>] [--strict] [--overwrite]
  agentscad rebuild <file|-> [--set k=v]... [--out <dir>] [--name <base>] [--no-preview] [--overwrite]
  agentscad export <file|-> --format stl,step[,png,off,3mf,wrl] [--out <dir>] [--name <base>]
                        [--step-schema AP214|AP203] [--product-name <name>] [--overwrite]

Drawing and STEP input (local Python setup required for build and step):
  agentscad drawing build <image> [--hint <text>] [--no-repair] [--out <new-dir>]
  agentscad step inspect <file.step|file.stp>
  agentscad step edit <file.step|file.stp> "<instruction>" [--no-vision] [--out <new-dir>]
    Build and edit support --provider <id> and --model <id>. Edit can send views on ambiguous matches.
  agentscad drawing inspect <file>
  agentscad drawing interpret <image> [--draft] [--provider <id>] [--model <id>] [--hint <text>]
  agentscad drawing extrude <file.dxf|file.svg> --height <mm> [--out <dir>] [--name <base>]
                                     [--center] [--scale <n>] [--no-preview] [--overwrite]

Assembly (deterministic checkers over supplied STL meshes; nothing is rendered):
  agentscad verify --spec <bundle.json> [--parts-dir <dir>] [--part id=path]... [--source <file>]
                   [--assembly-mesh <stl>] [--out <report.json>] [--overwrite] [--detail summary|full]
  agentscad verify-bundle <archive.zip> [--remeasure-gear]
  agentscad assembly inspect <spec.json> [--parts-dir <dir>] [--part id=path]...
  agentscad assembly collision <spec.json> [--epsilon <mm>] [--max-pair-tests <n>]
  agentscad assembly clearance <spec.json> [--connection <id>] [--bore-instance <id>] [--min <mm>]
                                        [--max <mm>] [--stations <mm,...>] [--detail summary|full]
  agentscad assembly motion <spec.json> --connection <id> [--motion-steps <n>] [--slider-crank]
  agentscad assembly removal <spec.json> [--connection <id>] [--path-steps <n>] [--detail summary|full]
  agentscad assembly tool-access <spec.json>
  Every assembly command also takes [--parts-dir <dir>] [--part id=path]...

Managed jobs (database required; process and edit also need a model provider):
  agentscad create "<request>" [--model <id>] [--provider <id>] [--reasoning-effort <level>]
                          [--max-repairs <n>] [--no-web]
  agentscad job list [--state <state>] [--limit <n>]
  agentscad job status <id>
  agentscad job run <id>
  agentscad job logs <id> [--limit <n>]
  agentscad job cancel <id>
  agentscad job artifacts <id> [--type scad|stl|png]
  agentscad job events <id>
  agentscad job edit <id> --set k=v... [--recheck]

Versions:
  agentscad history <id> [--limit <n>]
  agentscad version show <id> <version-id>
  agentscad diff <id> <version-a> <version-b>
  agentscad restore <id> <version-id>

Outcome and evidence:
  agentscad accept <id> [--detail <text>]      (records an explicit user decision)
  agentscad reject <id> [--detail <text>]
  agentscad evidence <id>
  agentscad evidence export <id> [--out <file>] [--overwrite]

Watch (local only; rebuilds and republishes geometry, serves a read-only browser bridge):
  agentscad watch <file> [--job <id>] [--debounce <ms>] [--once] [--open] [--port <n>]
                        [--no-bridge] [--no-preview] [--max-builds <n>] [--verbose --json]
  agentscad watch sync <file> --base <sha256> (--from <file> | --set k=v...)
                        [--resolve abort|keep-file|apply-incoming]
  Events stream to stderr as JSON Lines with --verbose --json. Ctrl-C closes the session cleanly.

Knowledge (read-only, read from the engine corpus):
  agentscad skills list
  agentscad skills show <name>
  agentscad cases search <query> [--limit <n>]
  agentscad cases show <id>

Global options:
  --json                    one JSON document on stdout
  --quiet                   no human summary
  --verbose                 stream progress events to stderr
  --workspace <dir>         workspace root (default: current directory)
  --timeout <ms>            operation budget
  --strict                  exit 6 when an evidence row is NOT_RUN
  --dry-run                 validate input and report the plan without executing
  --backend <native|wasm>   OpenSCAD backend for this process
  --overwrite               replace artifacts that already exist (render, rebuild,
                            drawing extrude, preview, export, verify report)

Exit codes: 0 ok, 1 execution failure, 2 invalid input, 3 missing dependency,
4 compile or render failure, 5 validation failure, 6 missing evidence in strict
mode, 7 timeout, 8 authentication, 9 cancelled, 10 clarification required.
`;

const BOOLEAN_FLAGS = new Set([
  "json",
  "quiet",
  "verbose",
  "strict",
  "dry-run",
  "overwrite",
  "draft",
  "no-vision",
  "no-repair",
  "no-preview",
  "no-web",
  "recheck",
  "allow-multiple",
  "implemented-only",
  "center",
  "slider-crank",
  "remeasure-gear",
  "help",
  "version",
  "once",
  "open",
  "no-bridge",
]);

class UsageError extends Error {}

interface Args {
  positionals: string[];
  flags: Record<string, string[]>;
}

function parseArgs(argv: string[]): Args {
  const positionals: string[] = [];
  const flags: Record<string, string[]> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = ["true"];
      continue;
    }
    const value = equals === -1 ? argv[index + 1] : token.slice(equals + 1);
    if (value === undefined) throw new UsageError("Option --" + name + " needs a value.");
    index += equals === -1 ? 1 : 0;
    (flags[name] ??= []).push(value);
  }
  return { positionals, flags };
}

function flag(args: Args, name: string): string | undefined {
  return args.flags[name]?.[0];
}

function flagList(args: Args, name: string): string[] {
  return args.flags[name] ?? [];
}

function has(args: Args, name: string): boolean {
  return args.flags[name] !== undefined;
}

function numberFlag(args: Args, name: string): number | undefined {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new UsageError("Option --" + name + " must be a number.");
  return value;
}

/** OpenSCAD values: numbers and booleans stay typed, everything else is a string. */
function typedValue(raw: string): number | boolean | string {
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  if (raw === "true") return true;
  if (raw === "false") return false;
  return raw;
}

function keyValues(entries: string[], option: string): Record<string, number | boolean | string> {
  const record: Record<string, number | boolean | string> = {};
  for (const entry of entries) {
    const equals = entry.indexOf("=");
    if (equals <= 0) throw new UsageError(option + " expects name=value, got " + entry + ".");
    record[entry.slice(0, equals)] = typedValue(entry.slice(equals + 1));
  }
  return record;
}

/** Path maps keep every value a string; a numeric-looking path stays a path. */
function stringKeyValues(entries: string[], option: string): Record<string, string> {
  const record: Record<string, string> = {};
  for (const entry of entries) {
    const equals = entry.indexOf("=");
    if (equals <= 0) throw new UsageError(option + " expects name=value, got " + entry + ".");
    record[entry.slice(0, equals)] = entry.slice(equals + 1);
  }
  return record;
}

/** Where the specification and the part meshes are; shared by every assembly command. */
function assemblyInput(args: Args, specPath: string): Record<string, unknown> {
  return {
    specPath,
    ...(flag(args, "parts-dir") ? { partsDir: flag(args, "parts-dir") } : {}),
    ...(flagList(args, "part").length > 0
      ? { parts: stringKeyValues(flagList(args, "part"), "--part") }
      : {}),
  };
}

function numberList(raw: string | undefined, option: string): number[] | undefined {
  if (raw === undefined) return undefined;
  const values = raw.split(",").map((item) => Number(item.trim()));
  if (values.some((value) => !Number.isFinite(value))) {
    throw new UsageError(option + " expects a comma-separated list of numbers.");
  }
  return values;
}

function requirePositional(args: Args, index: number, what: string): string {
  const value = args.positionals[index];
  if (value === undefined) throw new UsageError("Missing " + what + ".");
  return value;
}

/** A positional of "-" reads the OpenSCAD source from stdin. */
function sourceInput(args: Args, index: number): { source?: string; sourcePath?: string } {
  const value = requirePositional(args, index, "a .scad file or - for stdin");
  if (value === "-") return { source: readFileSync(0, "utf8") };
  return { sourcePath: value };
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value) && value.every((item) => typeof item !== "object" || item === null)) {
    return value.join(", ");
  }
  return JSON.stringify(value);
}

function printHuman(response: AgentScadResponse<unknown>): void {
  const lines: string[] = [];
  const execution = response.execution;
  lines.push(
    response.operation +
      ": " +
      response.status.toLowerCase() +
      " in " +
      execution.durationMs +
      " ms" +
      (execution.backend !== "none" ? " (backend " + execution.backend + ")" : "") +
      (execution.dryRun ? " (dry run)" : ""),
  );
  for (const error of response.errors) {
    lines.push("  error " + error.code + " [" + error.stage + "]: " + error.message);
    for (const suggestion of error.suggestions ?? []) lines.push("    hint: " + suggestion);
  }
  for (const artifact of response.artifacts) {
    lines.push(
      "  artifact " + artifact.type + ": " + (artifact.path ?? artifact.url ?? "?") +
        (artifact.bytes === undefined ? "" : " (" + artifact.bytes + " bytes)"),
    );
  }
  for (const entry of response.evidence) {
    lines.push("  evidence " + entry.id + ": " + entry.status + (entry.reason ? " - " + entry.reason : ""));
  }
  for (const warning of response.warnings) lines.push("  warning: " + warning);
  const result = response.result;
  if (result !== null && typeof result === "object") {
    for (const [key, value] of Object.entries(result as Record<string, unknown>)) {
      lines.push("  " + key + ": " + formatValue(value));
    }
  } else if (result !== null) {
    lines.push("  result: " + String(result));
  }
  process.stdout.write(lines.join("\n") + "\n");
}

/** stdout belongs to the response; library logging must not corrupt it. */
function redirectConsoleToStderr(): void {
  const write = (...parts: unknown[]): void => {
    process.stderr.write(parts.map((part) => String(part)).join(" ") + "\n");
  };
  console.log = write;
  console.info = write;
  console.debug = write;
  console.warn = write;
  console.error = write;
}

function emit(response: AgentScadResponse<unknown>, json: boolean, quiet: boolean): number {
  if (json) {
    process.stdout.write(JSON.stringify(compactResponse(response)) + "\n");
  } else if (!quiet) {
    printHuman(response);
  }
  return exitCodeForResponse(response, { strict: false });
}

async function buildInput(command: string, args: Args): Promise<{ operation: string; input: unknown }> {
  switch (command) {
    case "doctor":
      return { operation: "doctor", input: {} };
    case "capabilities":
      return { operation: "capabilities", input: {} };
    case "version":
      return { operation: "version", input: {} };
    case "tools": {
      const sub = requirePositional(args, 1, "a subcommand (list)");
      if (sub !== "list") throw new UsageError("Unknown subcommand: tools " + sub + ".");
      return {
        operation: "tools.list",
        input: {
          ...(has(args, "implemented-only") ? { implementedOnly: true } : {}),
          ...(flag(args, "group") ? { group: flag(args, "group") } : {}),
        },
      };
    }
    case "schema": {
      const operation = requirePositional(args, 1, "an operation name");
      return { operation: "tools.schema", input: { operation } };
    }
    case "compile":
      return {
        operation: "compile",
        input: {
          ...sourceInput(args, 1),
          ...(flagList(args, "define").length > 0
            ? { definitions: keyValues(flagList(args, "define"), "--define") }
            : {}),
          ...(numberFlag(args, "timeout") === undefined ? {} : { timeoutMs: numberFlag(args, "timeout") }),
        },
      };
    case "render":
      return {
        operation: "render",
        input: {
          ...sourceInput(args, 1),
          ...(flag(args, "out") ? { outputDirectory: flag(args, "out") } : {}),
          ...(flag(args, "name") ? { basename: flag(args, "name") } : {}),
          ...(flagList(args, "define").length > 0
            ? { definitions: keyValues(flagList(args, "define"), "--define") }
            : {}),
          ...(has(args, "no-preview") ? { preview: false } : {}),
          ...(has(args, "overwrite") ? { overwrite: true } : {}),
        },
      };
    case "inspect":
      return {
        operation: "inspect",
        input: {
          stlPath: requirePositional(args, 1, "an .stl file"),
          ...(flag(args, "include")
            ? { include: (flag(args, "include") as string).split(",").map((item) => item.trim()) }
            : {}),
          ...(numberFlag(args, "max-components") === undefined
            ? {}
            : { maxComponents: numberFlag(args, "max-components") }),
        },
      };
    case "validate":
      return {
        operation: "validate",
        input: {
          stlPath: requirePositional(args, 1, "an .stl file"),
          ...(numberList(flag(args, "bbox"), "--bbox") ? { expectedBbox: numberList(flag(args, "bbox"), "--bbox") } : {}),
          ...(numberFlag(args, "holes") === undefined ? {} : { expectedThroughHoles: numberFlag(args, "holes") }),
          ...(numberFlag(args, "components") === undefined
            ? {}
            : { expectedComponentCount: numberFlag(args, "components") }),
          ...(has(args, "allow-multiple") ? { allowMultipleComponents: true } : {}),
          ...(flag(args, "profile") ? { profile: flag(args, "profile") } : {}),
        },
      };
    case "preview":
      return {
        operation: "preview",
        input: {
          stlPath: requirePositional(args, 1, "an .stl file"),
          ...(flag(args, "out") ? { outputPath: flag(args, "out") } : {}),
          ...(numberFlag(args, "width") === undefined ? {} : { width: numberFlag(args, "width") }),
          ...(numberFlag(args, "height") === undefined ? {} : { height: numberFlag(args, "height") }),
          ...(has(args, "overwrite") ? { overwrite: true } : {}),
        },
      };
    case "parameters":
      return { operation: "parameters.extract", input: sourceInput(args, 1) };
    case "edit":
      return {
        operation: "parameters.update",
        input: {
          ...sourceInput(args, 1),
          values: keyValues(flagList(args, "set"), "--set"),
          ...(flag(args, "out") ? { outputPath: flag(args, "out") } : {}),
          ...(has(args, "strict") ? { strict: true } : {}),
          ...(has(args, "overwrite") ? { overwrite: true } : {}),
        },
      };
    case "rebuild":
      return {
        operation: "rebuild",
        input: {
          ...sourceInput(args, 1),
          ...(flagList(args, "set").length > 0 ? { values: keyValues(flagList(args, "set"), "--set") } : {}),
          ...(flag(args, "out") ? { outputDirectory: flag(args, "out") } : {}),
          ...(flag(args, "name") ? { basename: flag(args, "name") } : {}),
          ...(has(args, "no-preview") ? { preview: false } : {}),
          ...(has(args, "overwrite") ? { overwrite: true } : {}),
        },
      };
    case "step": {
      const file = requirePositional(args, 2, "a STEP file");
      if (args.positionals[1] === "inspect") return {operation:"step.inspect",input:{path:file}};
      if (args.positionals[1] !== "edit") throw new UsageError("Use step inspect or step edit.");
      return {operation:"step.edit",input:{
        path:file, instruction:requirePositional(args,3,"an edit instruction"),
        outputDirectory:flag(args,"out"), model:flag(args,"model"), provider:flag(args,"provider"),
        vision:!has(args,"no-vision"),
      }};
    }
    case "drawing": {
      if (args.positionals[1] === "build") {
        return {operation:"drawing.build",input:{
          path:requirePositional(args,2,"a drawing image"),hint:flag(args,"hint"),
          outputDirectory:flag(args,"out"),model:flag(args,"model"),provider:flag(args,"provider"),
          repair:!has(args,"no-repair"),
        }};
      }
      const sub = requirePositional(args, 1, "a subcommand (inspect | interpret | build | extrude)");
      if (sub === "inspect") {
        return {
          operation: "drawing.inspect",
          input: { path: requirePositional(args, 2, "a drawing file") },
        };
      }
      if (sub === "interpret") {
        return {
          operation: "drawing.interpret",
          input: {
            path: requirePositional(args, 2, "a drawing image"),
            provider: flag(args, "provider"),
            model: flag(args, "model"),
            hint: flag(args, "hint"),
            draft: has(args, "draft"),
          },
        };
      }
      if (sub === "extrude") {
        const height = numberFlag(args, "height");
        if (height === undefined) throw new UsageError("drawing extrude needs --height <mm>.");
        return {
          operation: "drawing.extrude",
          input: {
            path: requirePositional(args, 2, "a DXF or SVG file"),
            heightMm: height,
            ...(flag(args, "out") ? { outputDirectory: flag(args, "out") } : {}),
            ...(flag(args, "name") ? { basename: flag(args, "name") } : {}),
            ...(has(args, "center") ? { center: true } : {}),
            ...(numberFlag(args, "scale") === undefined ? {} : { scale: numberFlag(args, "scale") }),
            ...(has(args, "no-preview") ? { preview: false } : {}),
            ...(has(args, "overwrite") ? { overwrite: true } : {}),
          },
        };
      }
      throw new UsageError("Unknown subcommand: drawing " + sub + ".");
    }
    case "export": {
      const formats = flagList(args, "format").flatMap((entry) => entry.split(",")).map((item) => item.trim()).filter(Boolean);
      if (formats.length === 0) throw new UsageError("export needs --format stl,step,...");
      return {
        operation: "export",
        input: {
          ...sourceInput(args, 1),
          formats,
          outputDirectory: flag(args, "out") ?? ".",
          ...(flag(args, "name") ? { basename: flag(args, "name") } : {}),
          ...(flag(args, "step-schema") ? { stepSchema: flag(args, "step-schema") } : {}),
          ...(flag(args, "product-name") ? { productName: flag(args, "product-name") } : {}),
          ...(has(args, "overwrite") ? { overwrite: true } : {}),
        },
      };
    }
    case "verify": {
      const specPath = flag(args, "spec") ?? requirePositional(args, 1, "a specification file (or --spec <file>)");
      return {
        operation: "assembly.verify",
        input: {
          ...assemblyInput(args, specPath),
          ...(flag(args, "source") ? { sourceFile: flag(args, "source") } : {}),
          ...(flag(args, "assembly-mesh") ? { assemblyMeshPath: flag(args, "assembly-mesh") } : {}),
          ...(flag(args, "out") ? { reportPath: flag(args, "out") } : {}),
          ...(has(args, "overwrite") ? { overwrite: true } : {}),
          ...(has(args, "strict") ? { strict: true } : {}),
          ...(flag(args, "detail") ? { detail: flag(args, "detail") } : {}),
        },
      };
    }
    case "verify-bundle":
      return {
        operation: "assembly.verifyBundle",
        input: {
          archivePath: requirePositional(args, 1, "an assembly .zip"),
          ...(has(args, "remeasure-gear") ? { remeasureGear: true } : {}),
        },
      };
    case "assembly": {
      const sub = requirePositional(
        args,
        1,
        "a subcommand (inspect | collision | clearance | motion | removal | tool-access)",
      );
      const base = assemblyInput(args, requirePositional(args, 2, "a specification file"));
      const connectionId = flag(args, "connection");
      const detail = flag(args, "detail") ? { detail: flag(args, "detail") } : {};
      switch (sub) {
        case "inspect":
          return { operation: "assembly.inspect", input: base };
        case "collision":
          return {
            operation: "assembly.collision",
            input: {
              ...base,
              ...(numberFlag(args, "epsilon") === undefined ? {} : { epsilonMm: numberFlag(args, "epsilon") }),
              ...(numberFlag(args, "max-pair-tests") === undefined
                ? {}
                : { maxPairTests: numberFlag(args, "max-pair-tests") }),
            },
          };
        case "clearance": {
          const stations = numberList(flag(args, "stations"), "--stations");
          return {
            operation: "assembly.clearance",
            input: {
              ...base,
              ...(connectionId ? { connectionId } : {}),
              ...(flag(args, "bore-instance") ? { boreInstanceId: flag(args, "bore-instance") } : {}),
              ...(numberFlag(args, "min") === undefined ? {} : { minMm: numberFlag(args, "min") }),
              ...(numberFlag(args, "max") === undefined ? {} : { maxMm: numberFlag(args, "max") }),
              ...(stations ? { stationsMm: stations } : {}),
              ...detail,
            },
          };
        }
        case "motion":
          if (!connectionId) throw new UsageError("assembly motion needs --connection <id>.");
          return {
            operation: "assembly.motion",
            input: {
              ...base,
              connectionId,
              ...(numberFlag(args, "motion-steps") === undefined
                ? {}
                : { motionSteps: numberFlag(args, "motion-steps") }),
              ...(has(args, "slider-crank") ? { sliderCrank: true } : {}),
            },
          };
        case "removal":
          return {
            operation: "assembly.removal",
            input: {
              ...base,
              ...(connectionId ? { connectionId } : {}),
              ...(numberFlag(args, "path-steps") === undefined
                ? {}
                : { pathSteps: numberFlag(args, "path-steps") }),
              ...detail,
            },
          };
        case "tool-access":
          return { operation: "assembly.toolAccess", input: base };
        default:
          throw new UsageError("Unknown subcommand: assembly " + sub + ".");
      }
    }
    case "create":
      return {
        operation: "job.create",
        input: {
          request: requirePositional(args, 1, "a design request"),
          ...(flag(args, "model") ? { model: flag(args, "model") } : {}),
          ...(flag(args, "provider") ? { provider: flag(args, "provider") } : {}),
          ...(flag(args, "reasoning-effort") ? { reasoningEffort: flag(args, "reasoning-effort") } : {}),
          ...(numberFlag(args, "max-repairs") === undefined ? {} : { maxRepairs: numberFlag(args, "max-repairs") }),
          ...(has(args, "no-web") ? { noWeb: true } : {}),
        },
      };
    case "job": {
      const sub = requirePositional(
        args,
        1,
        "a subcommand (list | status | run | logs | cancel | artifacts | events | edit | clarify | repair | visual-repair)",
      );
      if (sub === "list") {
        return {
          operation: "job.list",
          input: {
            ...(flag(args, "state") ? { state: flag(args, "state") } : {}),
            ...(numberFlag(args, "limit") === undefined ? {} : { limit: numberFlag(args, "limit") }),
          },
        };
      }
      const jobId = requirePositional(args, 2, "a job id");
      switch (sub) {
        case "status":
          return { operation: "job.get", input: { jobId } };
        case "run":
          return { operation: "job.process", input: { jobId } };
        case "logs":
          return {
            operation: "job.logs",
            input: { jobId, ...(numberFlag(args, "limit") === undefined ? {} : { limit: numberFlag(args, "limit") }) },
          };
        case "cancel":
          return { operation: "job.cancel", input: { jobId } };
        case "artifacts":
          return {
            operation: "job.artifacts",
            input: { jobId, ...(flag(args, "type") ? { type: flag(args, "type") } : {}) },
          };
        case "events":
          return { operation: "job.events", input: { jobId } };
        case "clarify":
          return {
            operation: "job.clarify",
            input: { jobId, answer: requirePositional(args, 3, "the interpretation id or label") },
          };
        case "repair":
          return {
            operation: "job.repair",
            input: {
              jobId,
              ...(numberFlag(args, "max-repairs") === undefined ? {} : { maxRepairs: numberFlag(args, "max-repairs") }),
            },
          };
        case "visual-repair":
          return { operation: "job.visualRepair", input: { jobId } };
        case "edit":
          return {
            operation: "job.edit",
            input: {
              jobId,
              parameters: keyValues(flagList(args, "set"), "--set"),
              ...(has(args, "recheck") ? { recheck: true } : {}),
            },
          };
        default:
          throw new UsageError("Unknown subcommand: job " + sub + ".");
      }
    }
    case "history":
      return {
        operation: "version.list",
        input: {
          jobId: requirePositional(args, 1, "a job id"),
          ...(numberFlag(args, "limit") === undefined ? {} : { limit: numberFlag(args, "limit") }),
        },
      };
    case "version": {
      const sub = requirePositional(args, 1, "a subcommand (show)");
      if (sub !== "show") throw new UsageError("Unknown subcommand: version " + sub + ".");
      return {
        operation: "version.get",
        input: { jobId: requirePositional(args, 2, "a job id"), versionId: requirePositional(args, 3, "a version id") },
      };
    }
    case "diff":
      return {
        operation: "version.compare",
        input: {
          jobId: requirePositional(args, 1, "a job id"),
          a: requirePositional(args, 2, "the first version id"),
          b: requirePositional(args, 3, "the second version id"),
        },
      };
    case "restore":
      return {
        operation: "version.restore",
        input: { jobId: requirePositional(args, 1, "a job id"), versionId: requirePositional(args, 2, "a version id") },
      };
    case "accept":
    case "reject":
      return {
        operation: command === "accept" ? "outcome.accept" : "outcome.reject",
        input: {
          jobId: requirePositional(args, 1, "a job id"),
          confirm: true,
          ...(flag(args, "detail") ? { detail: flag(args, "detail") } : {}),
        },
      };
    case "evidence": {
      const first = args.positionals[1];
      if (first === "export") {
        return {
          operation: "evidence.export",
          input: {
            jobId: requirePositional(args, 2, "a job id"),
            ...(flag(args, "out") ? { outputPath: flag(args, "out") } : {}),
            ...(has(args, "overwrite") ? { overwrite: true } : {}),
          },
        };
      }
      if (first === undefined) throw new UsageError("Missing a job id, or use: evidence export <id>.");
      return { operation: "evidence.get", input: { jobId: first } };
    }
    case "watch": {
      const sub = args.positionals[1];
      if (sub === "sync") {
        const base = flag(args, "base");
        if (!base) throw new UsageError("watch sync needs --base <sha256> of the source you edited.");
        const from = flag(args, "from");
        const values = flagList(args, "set");
        if (!from && values.length === 0) throw new UsageError("watch sync needs --from <file> or --set k=v.");
        if (from && values.length > 0) throw new UsageError("watch sync takes --from or --set, not both.");
        return {
          operation: "watch.sync",
          input: {
            sourcePath: requirePositional(args, 2, "the watched .scad file"),
            baseSha256: base,
            ...(from ? { source: readFileSync(from, "utf8") } : { values: keyValues(values, "--set") }),
            ...(flag(args, "resolve") ? { resolve: flag(args, "resolve") } : {}),
          },
        };
      }
      return {
        operation: "watch.start",
        input: {
          sourcePath: requirePositional(args, 1, "a .scad file"),
          ...(flag(args, "job") ? { jobId: flag(args, "job") } : {}),
          ...(numberFlag(args, "debounce") === undefined ? {} : { debounceMs: numberFlag(args, "debounce") }),
          ...(has(args, "once") ? { once: true } : {}),
          ...(has(args, "open") ? { open: true } : {}),
          ...(has(args, "no-bridge") ? { bridge: false } : {}),
          ...(has(args, "no-preview") ? { preview: false } : {}),
          ...(numberFlag(args, "port") === undefined ? {} : { port: numberFlag(args, "port") }),
          ...(numberFlag(args, "max-builds") === undefined ? {} : { maxBuilds: numberFlag(args, "max-builds") }),
          ...(flag(args, "out") ? { outputDirectory: flag(args, "out") } : {}),
        },
      };
    }
    case "skills": {
      const sub = requirePositional(args, 1, "a subcommand (list | show)");
      if (sub === "list") return { operation: "skill.list", input: {} };
      if (sub === "show") {
        return { operation: "skill.get", input: { name: requirePositional(args, 2, "a skill name") } };
      }
      throw new UsageError("Unknown subcommand: skills " + sub + ".");
    }
    case "memory": {
      const sub = requirePositional(args, 1, "a subcommand (list | export | import)");
      if (sub === "list") return { operation: "memory.list", input: {} };
      if (sub === "export") {
        return {
          operation: "memory.export",
          input: {
            ...(flag(args, "out") ? { outputPath: flag(args, "out") } : {}),
            ...(has(args, "overwrite") ? { overwrite: true } : {}),
          },
        };
      }
      if (sub === "import") {
        return {
          operation: "memory.import",
          input: {
            path: requirePositional(args, 2, "a bundle or browser snapshot"),
            ...(flag(args, "mode") ? { mode: flag(args, "mode") } : {}),
            ...(has(args, "overwrite") ? { overwrite: true } : {}),
          },
        };
      }
      throw new UsageError("Unknown subcommand: memory " + sub + ".");
    }
    case "cases": {
      const sub = requirePositional(args, 1, "a subcommand (search | show | apply | to-skill)");
      if (sub === "search") {
        return {
          operation: "case.search",
          input: {
            query: requirePositional(args, 2, "a search query"),
            ...(numberFlag(args, "limit") === undefined ? {} : { limit: numberFlag(args, "limit") }),
          },
        };
      }
      if (sub === "show") {
        return { operation: "case.get", input: { id: requirePositional(args, 2, "a case id") } };
      }
      if (sub === "apply") {
        return {
          operation: "case.apply",
          input: {
            id: requirePositional(args, 2, "a case id"),
            ...(flag(args, "request") ? { request: flag(args, "request") } : {}),
            ...(flag(args, "out") ? { outputPath: flag(args, "out") } : {}),
            ...(has(args, "overwrite") ? { overwrite: true } : {}),
            ...(has(args, "record") ? { record: true } : {}),
          },
        };
      }
      if (sub === "to-skill") {
        return {
          operation: "case.toSkill",
          input: {
            id: requirePositional(args, 2, "a case id"),
            ...(flag(args, "name") ? { name: flag(args, "name") } : {}),
            ...(flag(args, "out") ? { outputPath: flag(args, "out") } : {}),
            ...(has(args, "overwrite") ? { overwrite: true } : {}),
            ...(has(args, "no-record") ? { record: false } : {}),
          },
        };
      }
      throw new UsageError("Unknown subcommand: cases " + sub + ".");
    }
    default:
      throw new UsageError("Unknown command: " + command + ".");
  }
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help" && argv.length === 1) {
    process.stdout.write(USAGE);
    return 0;
  }

  const args = parseArgs(argv);
  // The installed launcher starts Bun in its own runtime directory.
  const caller = process.env.AGENTSCAD_CALLER_DIRECTORY;
  if (caller) {
    args.flags.workspace = [path.resolve(caller, flag(args, "workspace") ?? ".")];
    const from = flag(args, "from");
    if (from) args.flags.from = [path.resolve(caller, from)];
    delete process.env.AGENTSCAD_CALLER_DIRECTORY;
  }
  const json = has(args, "json");
  const quiet = has(args, "quiet");
  const strict = has(args, "strict");
  const verbose = has(args, "verbose");

  const backend = flag(args, "backend");
  if (backend !== undefined) {
    if (backend !== "native" && backend !== "wasm") {
      throw new UsageError("--backend must be native or wasm.");
    }
    process.env.AGENTSCAD_OPENSCAD_BACKEND = backend;
  }

  if (has(args, "version")) {
    const response = await runOperation("version", {}, { workspace: flag(args, "workspace") });
    if (!json) {
      const result = response.result as { engine?: string; schemaVersion?: string; stepWriter?: string } | null;
      process.stdout.write(
        "agentscad " + (result?.engine ?? "unknown") +
          " (schema " + (result?.schemaVersion ?? "?") +
          ", step writer " + (result?.stepWriter ?? "?") + ")\n",
      );
      return exitCodeForResponse(response);
    }
    return emit(response, json, quiet);
  }

  const command = args.positionals[0];
  if (command === undefined) throw new UsageError("Missing command.");

  if (command === "help") {
    const operation = args.positionals[1];
    if (operation === undefined) {
      process.stdout.write(USAGE);
      return 0;
    }
    const response = await runOperation("tools.schema", { operation }, { workspace: flag(args, "workspace") });
    if (json) return emit(response, json, quiet);
    const result = response.result as { summary?: string; inputSchema?: unknown } | null;
    if (response.success) {
      process.stdout.write(operation + ": " + (result?.summary ?? "") + "\n");
      process.stdout.write(JSON.stringify(result?.inputSchema, null, 2) + "\n");
    } else {
      printHuman(response);
    }
    return exitCodeForResponse(response);
  }

  const { operation, input } = await buildInput(command, args);

  const controller = new AbortController();
  const onInterrupt = (): void => controller.abort();
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onInterrupt);

  const options: RunOperationOptions = {
    ...(flag(args, "workspace") ? { workspace: flag(args, "workspace") } : {}),
    ...(numberFlag(args, "timeout") === undefined ? {} : { timeoutMs: numberFlag(args, "timeout") }),
    ...(has(args, "dry-run") ? { dryRun: true } : {}),
    signal: controller.signal,
    ...(verbose
      ? {
          onProgress: (event) => {
            process.stderr.write(
              json
                ? JSON.stringify(event) + "\n"
                : "[" + event.stage + "] " + event.message + "\n",
            );
          },
        }
      : {}),
  };

  const response = await runOperation(operation, input, options);
  process.off("SIGINT", onInterrupt);
  process.off("SIGTERM", onInterrupt);
  emit(response, json, quiet);
  return exitCodeForResponse(response, { strict });
}

redirectConsoleToStderr();

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    const json = process.argv.includes("--json");
    if (error instanceof UsageError) {
      if (json) {
        const response = failureResponse(
          "cli",
          new AgentScadError({
            code: "INVALID_ARGUMENTS",
            stage: "input",
            message: error.message,
            recoverable: true,
            suggestions: ["Run agentscad --help."],
          }),
          "input",
        );
        process.stdout.write(JSON.stringify(compactResponse(response)) + "\n");
      } else {
        process.stderr.write(error.message + "\n\n" + USAGE);
      }
      process.exitCode = 2;
      return;
    }
    const response = failureResponse("cli", error, "runtime");
    if (json) {
      process.stdout.write(JSON.stringify(compactResponse(response)) + "\n");
    } else {
      process.stderr.write("agentscad failed: " + (error instanceof Error ? error.message : String(error)) + "\n");
    }
    process.exitCode = 1;
  });
