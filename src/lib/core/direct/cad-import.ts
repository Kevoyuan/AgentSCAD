import { hostSource, invalidHost, readHostJson } from "./host-input";
import { drawingSpec, hostConstraints, stepEditPlan } from "../contracts/operations";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  AgentScadError,
  throwIfAborted,
  type OperationContext,
  type OperationInput,
} from "../contracts";
import { resolveWorkspacePath, workspaceRelative } from "../workspace/paths";
import { artifactRefFor, sha256Of } from "../workspace/files";

type ImportName = "drawing.build" | "step.edit" | "step.inspect";
const execute = promisify(execFile);

export async function localImport(
  name: ImportName,
  input: OperationInput<ImportName>,
  ctx: OperationContext,
) {
  const source = await resolveWorkspacePath(ctx, input.path, {
    mustExist: true,
  });
  const ext = path.extname(source).toLowerCase();
  const drawing = name === "drawing.build";
  const inspect = name === "step.inspect";
  const valid = drawing
    ? [".png", ".jpg", ".jpeg", ".webp"]
    : [".step", ".stp"];
  const stat = await fs.stat(source);
  if (
    !valid.includes(ext) ||
    !stat.isFile() ||
    !stat.size ||
    stat.size > 32 * 1024 * 1024
  ) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "input",
      message: "Expected " + valid.join(" or ") + " up to 32 MB.",
      recoverable: true,
    });
  }
  const opts: Partial<
    OperationInput<"drawing.build"> & OperationInput<"step.edit">
  > = input;
  const scad = drawing ? await hostSource(opts, ctx) : undefined;
  const supplied = opts.spec || opts.specPath || opts.constraints || opts.constraintsPath;
  if (supplied && !scad) invalidHost("Provide source or sourcePath with host observations and constraints.");
  if ((opts.spec && opts.specPath) || (opts.constraints && opts.constraintsPath)) invalidHost("Choose inline data or a workspace file.");
  const spec = opts.specPath ? drawingSpec.safeParse(await readHostJson(opts.specPath, ctx)) : undefined;
  const constraints = opts.constraintsPath ? hostConstraints.safeParse(await readHostJson(opts.constraintsPath, ctx)) : undefined;
  const parsedPlan = opts.planPath ? stepEditPlan.safeParse(await readHostJson(opts.planPath, ctx)) : undefined;
  if (spec && !spec.success) invalidHost("Invalid drawing spec: " + spec.error.message.slice(0, 300));
  if (constraints && !constraints.success) invalidHost("Invalid constraints: " + constraints.error.message.slice(0, 300));
  if (parsedPlan && !parsedPlan.success) invalidHost("Invalid STEP plan: " + parsedPlan.error.message.slice(0, 300));
  const stepPlan = opts.plan ?? parsedPlan?.data;
  const destination = inspect
    ? undefined
    : await resolveWorkspacePath(
        ctx,
        opts.outputDirectory ??
          path.parse(source).name + (drawing ? "-build" : "-edit"),
      );
  if (
    destination &&
    (await fs.lstat(destination).then(
      () => true,
      () => false,
    ))
  ) {
    throw new AgentScadError({
      code: "CONFLICT",
      stage: "export",
      message:
        "Choose a new --out directory. Existing directories are preserved.",
      recoverable: true,
    });
  }
  const project = path.resolve(import.meta.dir, "../../../..");
  const python =
    process.env.AGENTSCAD_CAD_PYTHON ||
    path.join(os.homedir(), ".local/share/agentscad/.agentscad/python/bin/python");
  const script = path.join(project, "bench/cadgenbench/workspace.py");
  if (
    !(await fs.access(script).then(
      () => true,
      () => false,
    ))
  )
    throw new AgentScadError({
      code: "MISSING_DEPENDENCY",
      stage: "runtime",
      message: "Run this operation from an AgentSCAD source installation.",
      recoverable: true,
    });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-cli-"));
  const calls = path.join(root, "calls");
  let stage: string | undefined;
  try {
    let model = opts.model || "provider:env-deepseek:deepseek-flash";
    if (opts.provider && (drawing ? !scad : opts.vision === true)) {
      const { resolveModelSelection } = await import("../jobs/model-selection");
      model = (
        await resolveModelSelection({
          provider: opts.provider,
          model:
            opts.model ??
            (["deepseek", "env-deepseek"].includes(opts.provider.toLowerCase())
              ? "deepseek-flash"
              : undefined),
        })
      ).modelId;
    }
    const text = opts.instruction ?? opts.hint ?? "";
    const key = sha256Of(JSON.stringify([ctx.workspace, model, text]));
    const cache = path.join(project, ".agentscad", "cli-cache", key);
    await fs.mkdir(path.join(root, "input"));
    await fs.copyFile(source, path.join(root, "input", "source" + ext));
    await fs.writeFile(
      path.join(root, "settings.json"),
      JSON.stringify({
        inspect,
        editing: !drawing,
        model,
        text,
        cache,
        vision: opts.vision === true,
        featureIds: opts.featureIds,
        stepPlan,
        host: scad ? { scad, spec: opts.spec ?? spec?.data, constraints: opts.constraints ?? constraints?.data } : undefined,
        repair: opts.repair !== false,
      }),
    );
    throwIfAborted(ctx);
    const callCount = async () =>
      (await fs.readFile(calls, "utf8").catch(() => "")).length;
    try {
      await execute(python, [script, root], {
        cwd: project,
        signal: ctx.signal,
        env: { ...process.env, AGENTSCAD_IMPORT_CALL_LOG: calls },
      });
    } catch (error) {
      throwIfAborted(ctx);
      const missing =
        (error as NodeJS.ErrnoException).code === "ENOENT" ||
        String(error).includes("ModuleNotFoundError");
      const conflict = await fs
        .readFile(path.join(root, "error.json"), "utf8")
        .catch(() => null);
      const ambiguity = conflict ? JSON.parse(conflict) : undefined;
      const verificationRaw = await fs.readFile(path.join(root, "verification-error.json"), "utf8")
        .then((text) => JSON.parse(text)).catch(() => null);
      const verification = verificationRaw &&
        ["INCONCLUSIVE", "MISMATCH"].includes(verificationRaw.status) &&
        typeof verificationRaw.reason === "string" ? verificationRaw : null;
      const message = missing
        ? "Install the Python dependencies in README or set AGENTSCAD_CAD_PYTHON."
        : conflict
          ? ambiguity.conflicts.join(" · ") ||
            "No visual target selected."
          : verification
            ? `${verification.status}: ${verification.reason}`
            : String(error).trim().split("\n").at(-1)?.slice(0, 500) ||
            "CAD import failed.";
      return {
        result: null,
        llmCalls: await callCount(),
        status: conflict
          ? ("CLARIFICATION_REQUIRED" as const)
          : ("FAILED" as const),
        errors: [
          {
            code: missing
              ? ("MISSING_DEPENDENCY" as const)
              : conflict
                ? ("CLARIFICATION_REQUIRED" as const)
                : ("VERIFICATION_FAILED" as const),
            stage: "drawing" as const,
            ...(ambiguity?.candidates
              ? { details: { candidates: ambiguity.candidates } }
              : verification ? { details: { verificationStatus: verification.status } } : {}),
            message,
            ...(drawing && !scad ? { suggestions: ["Supply source or sourcePath (--source part.scad) to build locally without a provider."] } : {}),
            recoverable: true,
          },
        ],
      };
    }
    const result = JSON.parse(
      await fs.readFile(path.join(root, "summary.json"), "utf8"),
    );
    const llmCalls = await callCount();
    if (!destination) return { result, llmCalls };
    const names = [
      "model.step",
      "model.stl",
      "summary.json",
      ...(drawing ? ["model.scad"] : []),
    ];
    await fs.mkdir(path.dirname(destination), { recursive: true });
    stage = await fs.mkdtemp(destination + ".tmp-");
    for (const file of names)
      await fs.copyFile(path.join(root, file), path.join(stage, file));
    throwIfAborted(ctx);
    await fs.rename(stage, destination);
    stage = undefined;
    const artifacts = await Promise.all(
      names.map((file) =>
        artifactRefFor(
          ctx,
          path.extname(file).slice(1),
          path.join(destination, file),
        ),
      ),
    );
    return {
      result: {
        ...result,
        outputDirectory: await workspaceRelative(ctx, destination),
      },
      artifacts,
      llmCalls,
      warnings: result.reviewRequired
        ? ["Review the detected constraints and conflicts in summary.json."]
        : [],
    };
  } finally {
    if (stage) await fs.rm(stage, { recursive: true, force: true });
    await fs.rm(root, { recursive: true, force: true });
  }
}
