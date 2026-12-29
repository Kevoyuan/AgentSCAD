#!/usr/bin/env bun
import path from "node:path";
import { installSkill } from "./install-skill";
import { USAGE, guide, commandFor } from "./guide";
import { readFileSync } from "node:fs";
import {
  AgentScadError,
  createResponse,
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

const BOOLEAN_FLAGS = new Set([
  "json",
  "quiet",
  "verbose",
  "strict",
  "dry-run",
  "overwrite",
  "draft",
  "no-vision",
  "vision",
  "no-repair",
  "no-preview",
  "preview-png",
  "auto",
  "auto-orientation",
  "auto-views",
  "auto-section",
  "overwrite-target",
  "no-compare",
  "no-branding",
  "no-hidden",
  "material-self-check",
  "circular-transitions",
  "keep-review",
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
  "no-commit",
  "no-cache",
  "no-strict",
  "include-source",
  "require-watertight",
  "allow-open",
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
    if (token === "-h") { flags.help = ["true"]; continue; }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
    if (name === "vision" && (equals !== -1 || /^(true|false|0|1)$/i.test(argv[index + 1] ?? ""))) {
      throw new UsageError("Use --vision to opt in or --no-vision for offline edits.");
    }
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

function drawingNumbers(raw: string, count: number, option: string): number[] {
  const values = raw.split(",").map(value => value.trim());
  if (values.length !== count || values.some(value =>
    !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(Number(value)))) {
    throw new UsageError(option + " expects " + count + " finite numeric components.");
  }
  return values.map(Number);
}

function drawingSection(raw: string) {
  const match = /^([xyz])=([^:]+)(?::([+-]1))?$/i.exec(raw);
  if (!match) throw new UsageError("--section expects axis=pos[:+1|-1].");
  return {
    axis: match[1].toUpperCase(),
    positionMm: drawingNumbers(match[2], 1, "--section")[0],
    ...(match[3] ? { keepSide: Number(match[3]) } : {}),
  };
}

function drawingOrientation(raw: string) {
  const vectors = raw.split(":");
  if (vectors.length !== 2) throw new UsageError("--orientation expects vx,vy,vz:ux,uy,uz.");
  return {
    viewDir: drawingNumbers(vectors[0], 3, "--orientation"),
    upDir: drawingNumbers(vectors[1], 3, "--orientation"),
  };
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
  if (has(args, "circular-transitions") && (command !== "step" || args.positionals[1] !== "inspect")) {
    throw new UsageError("--circular-transitions is only for step inspect.");
  }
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
    case "model": {
      const sub = requirePositional(args, 1, "a subcommand (eval | evidence | rollback)");
      if (sub === "evidence") {
        return {
          operation: "model.evidence",
          input: {
            ...(args.positionals[2] ? { revisionId: args.positionals[2] } : {}),
            ...(has(args, "include-source") ? { includeSource: true } : {}),
          },
        };
      }
      if (sub === "rollback") {
        const revisionId = requirePositional(args, 2, "a revision id");
        return {
          operation: "model.rollback",
          input: {
            revisionId,
            ...(flag(args, "expected-current") !== undefined
              ? { expectedCurrentRevision: flag(args, "expected-current") === "null" ? null : flag(args, "expected-current") }
              : {}),
          },
        };
      }
      if (sub === "eval") {
        const source = sourceInput(args, 2);
        const outputs = flagList(args, "out-format")
          .flatMap((entry) => entry.split(","))
          .map((item) => item.trim())
          .filter(Boolean);
        const constraints: Record<string, unknown> = {};
        const bbox = numberList(flag(args, "bbox"), "--bbox");
        if (bbox) constraints.expectedBbox = bbox;
        const bboxTol = numberFlag(args, "bbox-tol");
        if (bboxTol !== undefined) constraints.bboxToleranceMm = bboxTol;
        const holes = numberFlag(args, "holes");
        if (holes !== undefined) constraints.expectedThroughHoles = holes;
        const components = numberFlag(args, "components");
        if (components !== undefined) constraints.expectedComponentCount = components;
        if (has(args, "allow-multiple")) constraints.allowMultipleComponents = true;
        if (has(args, "allow-open")) constraints.requireWatertight = false;
        if (has(args, "require-watertight")) constraints.requireWatertight = true;
        const volume = numberFlag(args, "volume");
        const volumeTol = numberFlag(args, "volume-tol");
        if (volume !== undefined || volumeTol !== undefined) {
          if (volume === undefined || volumeTol === undefined) {
            throw new UsageError("--volume and --volume-tol must be provided together.");
          }
          constraints.expectedVolumeMm3 = { value: volume, toleranceMm3: volumeTol };
        }
        const minWall = numberFlag(args, "min-wall");
        if (minWall !== undefined) constraints.minWallThicknessMm = minWall;
        const maxDim = numberFlag(args, "max-dim");
        if (maxDim !== undefined) constraints.maxDimensionMm = maxDim;
        const expectedParent = flag(args, "expected-parent");
        const closed = flag(args, "step-closed-solids");
        const detail = flag(args, "detail");
        if (detail !== undefined && detail !== "compact" && detail !== "full") {
          throw new UsageError("--detail must be compact or full.");
        }
        const units = flag(args, "units") ?? "mm";
        const evalBackend = flag(args, "backend") ?? "auto";
        return {
          operation: "model.eval",
          input: {
            ...source,
            units,
            ...(flagList(args, "set").length > 0 ? { values: keyValues(flagList(args, "set"), "--set") } : {}),
            ...(Object.keys(constraints).length > 0 ? { constraints } : {}),
            ...(outputs.length > 0 ? { outputs } : {}),
            backend: evalBackend,
            strict: !has(args, "no-strict") || has(args, "strict"),
            ...(has(args, "no-commit") ? { commit: false } : {}),
            ...(has(args, "no-cache") ? { reuseCache: false } : {}),
            ...(expectedParent !== undefined
              ? { expectedParentRevision: expectedParent === "null" ? null : expectedParent }
              : {}),
            ...(detail ? { detail } : {}),
            ...(flag(args, "name") ? { basename: flag(args, "name") } : {}),
            ...(flag(args, "step-schema") ? { stepSchema: flag(args, "step-schema") } : {}),
            ...(closed === undefined ? {} : { stepClosedSolids: closed === "any" ? closed : numberFlag(args, "step-closed-solids") }),
            ...(flag(args, "product-name") ? { productName: flag(args, "product-name") } : {}),
            ...(numberFlag(args, "timeout") === undefined ? {} : { timeoutMs: numberFlag(args, "timeout") }),
          },
        };
      }
      throw new UsageError("Unknown subcommand: model " + sub + ". Choose eval, evidence or rollback.");
    }
    case "step": {
      const sub = args.positionals[1];
      if (sub === "compare") {
        const sourceFile = requirePositional(args, 2, "an input STEP file");
        const candidateFile = requirePositional(args, 3, "a candidate STEP file");
        if (args.positionals[4]) throw new UsageError("Use: step compare <input.step> <candidate.step>.");
        return {
          operation: "step.compare",
          input: { sourcePath: sourceFile, candidatePath: candidateFile },
        };
      }
      if (sub === "verify") {
        const sourceFile = requirePositional(args, 2, "an input STEP file");
        const candidateFile = requirePositional(args, 3, "a candidate STEP file");
        const specPath = flag(args, "spec");
        if (!specPath?.trim()) throw new UsageError("step verify needs --spec <requirements.json>.");
        if (args.positionals[4]) throw new UsageError("Use: step verify <input.step> <candidate.step> --spec <requirements.json>.");
        return {
          operation: "step.verify",
          input: { sourcePath: sourceFile, candidatePath: candidateFile, specPath },
        };
      }
      if (sub === "verify-accept") {
        const sourceFile = requirePositional(args, 2, "an accepted original STEP file");
        const specPath = flag(args, "spec");
        const promoteTo = flag(args, "promote-to");
        const candidates = flagList(args, "candidate");
        if (!specPath?.trim()) throw new UsageError("step verify-accept needs --spec <requirements.json>.");
        if (!promoteTo?.trim()) throw new UsageError("step verify-accept needs --promote-to <accepted.step>.");
        if (!candidates.length) throw new UsageError("step verify-accept needs at least one --candidate <file.step>.");
        return {
          operation: "step.verifyAccept",
          input: {
            sourcePath: sourceFile,
            specPath,
            candidatePaths: candidates,
            promoteTo,
            ...(flag(args, "backup") ? { backupTargetPath: flag(args, "backup") } : {}),
            ...(has(args, "overwrite-target") ? { overwriteTarget: true } : {}),
            ...(numberFlag(args, "max-attempts") === undefined ? {} : { maxAttempts: numberFlag(args, "max-attempts") }),
            ...(has(args, "no-compare") ? { includeCompare: false } : {}),
          },
        };
      }
      const file = requirePositional(args, 2, "a STEP file");
      if (has(args, "vision") && has(args, "no-vision")) throw new UsageError("Choose --vision or --no-vision.");
      if (has(args, "features") && !/^\d+(,\d+)?$/.test(flag(args, "features") ?? "")) throw new UsageError("Use one or two comma-separated feature IDs.");
      if (args.positionals[1] === "inspect") {
        const instruction = flag(args, "instruction");
        const planPath = flag(args, "plan");
        const selfCheck = has(args, "material-self-check");
        const transitions = has(args, "circular-transitions");
        if ((has(args, "instruction") && !instruction?.trim()) || (has(args, "plan") && !planPath?.trim())
            || Number(instruction !== undefined) + Number(planPath !== undefined) + Number(selfCheck) + Number(transitions) > 1
            || args.positionals[3]) {
          throw new UsageError("Use step inspect <file> with at most one --instruction <text>, --plan <file>, --material-self-check, or --circular-transitions.");
        }
        if (transitions && ["features", "out", "keep-review"].some((key) => has(args, key))) {
          throw new UsageError("Readonly circular-transition inspection does not accept edit flags.");
        }
        if (has(args, "vision") || has(args, "model") || has(args, "provider")) {
          throw new UsageError("STEP inspect preflight is offline and does not accept a model or provider.");
        }
        return { operation:"step.inspect", input:{ path:file,
          ...(instruction !== undefined ? { instruction } : {}), ...(planPath !== undefined ? { planPath } : {}),
          ...(selfCheck ? { materialSelfCheck:true } : {}),
          ...(transitions ? { circularTransitions:true } : {}),
        }};
      }
      if (args.positionals[1] !== "edit") throw new UsageError("Use step inspect or step edit.");
      if (has(args, "material-self-check")) throw new UsageError("--material-self-check is only for step inspect.");
      const planPath = flag(args, "plan");
      if (has(args, "plan") && !planPath) throw new UsageError("Pass a workspace JSON file to --plan.");
      if (planPath && args.positionals[3]) throw new UsageError("Choose --plan or an English edit instruction.");
      return {operation:"step.edit",input:{
        path:file, ...(planPath ? {planPath} : {instruction:requirePositional(args,3,"an edit instruction or --plan <file>")}),
        outputDirectory:flag(args,"out"), model:flag(args,"model"), provider:flag(args,"provider"),
        vision:has(args,"vision") && !has(args,"no-vision"),
        featureIds:flag(args,"features")?.split(",").map(Number),
        ...(has(args,"keep-review") ? { retainReviewCandidate:true } : {}),
        ...(has(args,"no-preview") ? { preview:false } : {}),
      }};
    }
    case "drawing": {
      if (args.positionals[1] === "build") {
        return {operation:"drawing.build",input:{
          sourcePath:flag(args,"source"),specPath:flag(args,"spec"),constraintsPath:flag(args,"constraints"),
          path:requirePositional(args,2,"a drawing image"),hint:flag(args,"hint"),
          outputDirectory:flag(args,"out"),model:flag(args,"model"),provider:flag(args,"provider"),
          repair:!has(args,"no-repair"),
        }};
      }
      const sub = requirePositional(args, 1, "a subcommand (inspect | interpret | build | extrude | diff | generate | compare-revisions)");
      if (sub === "compare-revisions") {
        const oldSheetPath = requirePositional(args, 2, "the previous sheet.json");
        const newSheetPath = requirePositional(args, 3, "the regenerated sheet.json");
        return {
          operation: "drawing.compareRevisions",
          input: {
            oldSheetPath,
            newSheetPath,
            ...(flag(args, "out") ? { outputPath: flag(args, "out") } : {}),
          },
        };
      }
      if (sub === "generate") {
        if (has(args, "overwrite")) throw new UsageError("drawing generate refuses --overwrite. Choose a new directory.");
        const specCount = flagList(args, "spec").length;
        const isAuto = has(args, "auto");
        if (args.positionals.length !== 3 || flagList(args, "out").length !== 1
          || Number(specCount === 1) + Number(isAuto) !== 1 || specCount > 1) {
          throw new UsageError("Use drawing generate <file.step> (--spec <drawing.json> | --auto) --out <new-dir>.");
        }
        const formatsRaw = flag(args, "formats");
        const standard = flag(args, "standard");
        if (has(args, "standard") && (!isAuto || !standard || !["din-iso", "third-angle", "custom"].includes(standard))) {
          throw new UsageError("--standard requires --auto and expects din-iso, third-angle or custom.");
        }
        const convention = flag(args, "convention");
        const sheet = flag(args, "sheet");
        const sheetOrientation = flag(args, "sheet-orientation");
        const noBranding = has(args, "no-branding");
        const autoLayoutFlags = has(args, "auto-orientation") || has(args, "auto-views") || has(args, "auto-section");
        if (!isAuto && (formatsRaw !== undefined || convention !== undefined || sheet !== undefined || sheetOrientation !== undefined || noBranding || autoLayoutFlags)) {
          throw new UsageError("Options --formats, --convention, --sheet, --sheet-orientation, --auto-orientation, --auto-views, --auto-section and --no-branding require --auto.");
        }
        const autoOptions: Record<string, unknown> = {};
        if (isAuto) {
          if (standard) autoOptions.standard = standard;
          if (formatsRaw !== undefined) {
            const formats = formatsRaw.split(",").map(f => f.trim()).filter(Boolean);
            if (!formats.length || formats.some(f => !["svg", "png", "pdf", "dxf"].includes(f))) {
              throw new UsageError("--formats expects a comma-separated list of svg, png, pdf, dxf.");
            }
            autoOptions.formats = formats;
          }
          if (convention !== undefined) {
            if (convention !== "first-angle" && convention !== "third-angle") {
              throw new UsageError("--convention expects first-angle or third-angle.");
            }
            autoOptions.projectionConvention = convention;
          }
          if (sheet !== undefined) {
            if (sheet !== "A4" && sheet !== "A3" && sheet !== "auto") {
              throw new UsageError("--sheet expects A4, A3 or auto.");
            }
            autoOptions.sheetSize = sheet;
          }
          if (sheetOrientation !== undefined) {
            if (sheetOrientation !== "landscape" && sheetOrientation !== "portrait" && sheetOrientation !== "auto") {
              throw new UsageError("--sheet-orientation expects landscape, portrait or auto.");
            }
            autoOptions.sheetOrientation = sheetOrientation;
          }
          if (has(args, "auto-orientation")) autoOptions.autoOrientation = true;
          if (has(args, "auto-views")) autoOptions.autoViews = true;
          if (has(args, "auto-section")) autoOptions.autoSection = true;
          if (noBranding) autoOptions.brandingEnabled = false;
        }
        return {
          operation: "drawing.generate",
          input: {
            path: args.positionals[2],
            ...(isAuto
              ? { auto: true, ...(Object.keys(autoOptions).length ? { autoOptions } : {}) }
              : { specPath: flag(args, "spec") }),
            outputDirectory: flag(args, "out"),
            ...(has(args, "preview-png") ? { previewPng: true } : {}),
          },
        };
      }
      if (sub === "diff") {
        const box = flag(args, "view-box");
        const region = flag(args, "region-box");
        const bounds = region === undefined ? undefined : drawingNumbers(region, 6, "--region-box");
        const section = flag(args, "section");
        const orientation = flag(args, "orientation");
        return {
          operation: "drawing.diff",
          input: {
            drawingPath: requirePositional(args, 2, "a drawing image"),
            modelPath: requirePositional(args, 3, "a STEP or STL model"),
            outputDirectory: flag(args, "out"),
            viewsPath: flag(args, "views"),
            regionBoxMm: bounds && [bounds.slice(0, 3), bounds.slice(3)],
            viewBox: box === undefined ? undefined : drawingNumbers(box, 4, "--view-box"),
            section: section === undefined ? undefined : drawingSection(section),
            orientation: orientation === undefined ? undefined : drawingOrientation(orientation),
            includeHidden: !has(args, "no-hidden"),
          },
        };
      }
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
            specPath: flag(args,"spec"),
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
      throw new UsageError("Unknown subcommand: drawing " + sub + ". Choose inspect, interpret, build, extrude, diff or generate.");
    }
    case "export": {
      const formats = flagList(args, "format").flatMap((entry) => entry.split(",")).map((item) => item.trim()).filter(Boolean);
      const closed = flag(args, "step-closed-solids");
      if (formats.length === 0) throw new UsageError("export needs --format stl,step,...");
      return {
        operation: "export",
        input: {
          ...sourceInput(args, 1),
          formats,
          outputDirectory: flag(args, "out") ?? ".",
          ...(flag(args, "name") ? { basename: flag(args, "name") } : {}),
          ...(closed === undefined ? {} : { stepClosedSolids: closed === "any" ? closed : numberFlag(args, "step-closed-solids") }),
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
          return { operation: "job.process", input: { jobId, sourcePath: flag(args, "source") } };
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
              jobId, sourcePath: flag(args, "source"),
              ...(numberFlag(args, "max-repairs") === undefined ? {} : { maxRepairs: numberFlag(args, "max-repairs") }),
            },
          };
        case "visual-repair":
          return { operation: "job.visualRepair", input: { jobId, sourcePath: flag(args, "source") } };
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
  if (!argv.length || (argv.length === 1 && argv[0] === "help")) {
    process.stdout.write(USAGE);
    return 0;
  }

  const args = parseArgs(argv);
  const words = args.positionals;
  const explicit = words[0] === "help";
  if (has(args, "help") || (explicit && (!has(args, "json") || (words[1] === "skills" && words[2] === "install")))) {
    const topic = explicit && !has(args, "help") ? words.slice(1) : words;
    const page = guide(topic);
    if (page) {
      process.stdout.write(has(args, "json") ? JSON.stringify({ help: page }) + "\n" : page);
      return 0;
    }
    if (has(args, "help")) throw new UsageError("Unknown command. Run agentscad --help.");
  }
  // The installed launcher starts Bun in its own runtime directory.
  if (words[0] === "skills" && words[1] === "install" && flagList(args, "workspace").length > 1)
    throw new UsageError("Specify a single project workspace.");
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

  if (command === "skills" && words[1] === "install") {
    if (words.length !== 3 || Object.keys(args.flags).some(k => !["workspace", "dry-run", "json", "quiet"].includes(k))) {
      throw new UsageError("Use: agentscad skills install <codex|claude> [--workspace DIR] [--dry-run] [--json].");
    }
    const operation = "cli.skills.install";
    try {
      const result = installSkill(words[2], flag(args, "workspace") ?? process.cwd(), has(args, "dry-run"));
      return emit(createResponse({ operation, result, execution: { dryRun: has(args, "dry-run") } }), json, quiet);
    } catch (error) {
      const reason = error instanceof AgentScadError ? error : new AgentScadError({
        code: "IO_ERROR", stage: "runtime", recoverable: true,
        message: error instanceof Error ? error.message : String(error),
      });
      return emit(failureResponse(operation, reason, reason.stage), json, quiet);
    }
  }

  if (command === "help") {
    const operation = commandFor(args.positionals.slice(1)) ?? args.positionals[1];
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
    env: {AGENTSCAD_DISABLE_WARM_STEP: "1"}, // A one-shot CLI cannot amortize startup.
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
        process.stderr.write(error.message + "\n\n" + (guide(process.argv.slice(2)) ?? USAGE));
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
