import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BuildResult } from "../../../../../scripts/package/build-distribution";

// The MCP client and the build script are imported dynamically: a top-level
// import of the client pulled the whole zod graph into the test process and
// made this file fail to load when it ran after other OpenSCAD suites.

/**
 * Test I - clean installation.
 *
 * Builds the packed distribution, installs it from the archive into a fresh
 * temporary directory outside the repository, and drives the installed CLI,
 * MCP server and SDK from there. The test environment carries no provider
 * credential, no database URL and no AGENTSCAD_* override.
 */

const SOURCE = "width = 10;\ndepth = 20;\nheight = 30;\n\ncube([width, depth, height]);\n";

let root: string;
let build: BuildResult;
let installDir: string;
let workDir: string;
let packageDir: string;

interface Envelope {
  success: boolean;
  status: string;
  operation: string;
  result: Record<string, unknown> | null;
  errors: Array<{ code: string; message: string }>;
  evidence?: Array<{ id: string; status: string }>;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The caller environment minus credentials, database URL and engine overrides. */
function cleanEnv(): NodeJS.ProcessEnv & Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key === "DATABASE_URL" || key.startsWith("AGENTSCAD_")) continue;
    if (/(API_KEY|_TOKEN|_SECRET)$/.test(key)) continue;
    env[key] = value;
  }
  return env as NodeJS.ProcessEnv & Record<string, string>;
}

function runInstalled(args: string[]): RunResult {
  const result = spawnSync(path.join(installDir, "node_modules", ".bin", "agentscad"), args, {
    cwd: workDir,
    encoding: "utf8",
    env: cleanEnv(),
    timeout: 120_000,
  });
  return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function jsonOf(result: RunResult): Envelope {
  return JSON.parse(result.stdout) as Envelope;
}

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-clean-install-"));
  // The build runs in a child process on purpose: in-process Bun.build could
  // not read node_modules reliably once other suites had loaded the graph.
  const built = spawnSync(
    process.execPath,
    [path.resolve(import.meta.dir, "../../../../../scripts/package/build-distribution.ts"), "--out", path.join(root, "build")],
    { encoding: "utf8", env: cleanEnv(), timeout: 240_000 },
  );
  if (built.status !== 0) {
    throw new Error("build-distribution failed: " + (built.stderr || "") + (built.stdout || ""));
  }
  build = JSON.parse(built.stdout) as BuildResult;
  installDir = path.join(root, "install");
  workDir = path.join(installDir, "work");
  packageDir = path.join(installDir, "node_modules", "agentscad");
  await fs.mkdir(workDir, { recursive: true });
  await fs.writeFile(
    path.join(installDir, "package.json"),
    JSON.stringify({ name: "clean-install", private: true }) + "\n",
  );
  const args = ["install", "--no-audit", "--no-fund", "--ignore-scripts", build.tarball];
  let install = spawnSync("npm", [...args, "--offline"], {
    cwd: installDir,
    encoding: "utf8",
    env: cleanEnv(),
    timeout: 240_000,
  });
  if (install.status !== 0) {
    install = spawnSync("npm", args, {
      cwd: installDir,
      encoding: "utf8",
      env: cleanEnv(),
      timeout: 240_000,
    });
  }
  if (install.status !== 0) {
    throw new Error("npm install failed: " + (install.stderr || "") + (install.stdout || ""));
  }
  await fs.writeFile(path.join(workDir, "model.scad"), SOURCE);
}, 300_000);

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("clean installation of the packed distribution", () => {
  test("npx runs the standalone Node CLI offline without Web dependencies", async () => {
    const manifest = JSON.parse(await fs.readFile(path.join(packageDir, "package.json"), "utf8"));
    expect(manifest.dependencies).toEqual({});
    expect(manifest.engines.node).toBeDefined();
    const result = spawnSync("npx", ["--offline", "--yes", "--package=" + build.tarball, "agentscad", "--version"], {
      cwd: root,
      env: { ...cleanEnv(), npm_config_cache: path.join(root, "npx-cache") },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(build.version);
  }, 35_000);

  test("the archive contains the distribution and no repository material", () => {
    expect(build.files).toContain("package/package.json");
    expect(build.files).toContain("package/bin/agentscad.js");
    expect(build.files).toContain("package/bin/agentscad-mcp.js");
    expect(build.files).toContain("package/dist/agentscad.js");
    expect(build.files).toContain("package/dist/server.js");
    expect(build.files).toContain("package/dist/index.js");
    expect(build.files).toContain("package/skills/manifest.json");
    expect(build.files).toContain("package/agent-skills/agentscad/SKILL.md");
    for (const asset of ["runtime/step/workspace.py", "runtime/step/warm_workspace.py", "runtime/step/edit.py",
      "scripts/step_pipeline.py", "scripts/step_compound_review.py", "scripts/step_intent.py"]) {
      expect(build.files).toContain("package/" + asset);
    }
    expect(build.files.some((f) => /^package\/runtime\/step\/(run|test_.*)\.py$/.test(f))).toBe(false);
    expect(build.files).toContain("package/LICENSE");
    expect(build.files).toContain("package/README.md");
    expect(build.files).toContain("package/THIRD_PARTY_NOTICES.md");
    expect(build.files.some((file) => file.startsWith("package/cad_knowledge/"))).toBe(true);
    for (const file of build.files) {
      expect(file).not.toMatch(/node_modules|\.env|\.db$|^package\/prisma\/|^package\/bench\/|^package\/docs\//);
    }
    expect(build.bundledPackages).toContain("zod");
    expect(build.bundledPackages).toContain("@modelcontextprotocol/sdk");
    expect(build.bundledPackages).toContain("fflate");
  });

  test.skipIf(!process.env.AGENTSCAD_CAD_PYTHON)("packed STEP CLI inspects an ordinary drawer spacer without a benchmark checkout", async () => {
    const python = process.env.AGENTSCAD_CAD_PYTHON!;
    const env = { ...cleanEnv(), AGENTSCAD_CAD_PYTHON: python };
    const generated = spawnSync(python, ["-c", 'from build123d import Box,export_step; export_step(Box(38,17,5),"drawer-spacer.step")'],
      { cwd: workDir, encoding: "utf8", env, timeout: 60_000 });
    expect(generated.status).toBe(0);
    const result = spawnSync(path.join(installDir, "node_modules", ".bin", "agentscad"),
      ["step", "inspect", "drawer-spacer.step", "--workspace", workDir, "--json"],
      { cwd: workDir, encoding: "utf8", env, timeout: 90_000 });
    expect(result.status).toBe(0);
    const reply = JSON.parse(result.stdout);
    expect(reply.success).toBe(true);
    expect(reply.execution.llmCalls).toBe(0);
    expect(existsSync(path.join(packageDir, "bench"))).toBe(false);
  }, 180_000);

  test("the archive carries licence and third-party notices", async () => {
    const license = await fs.readFile(path.join(build.stageDir, "LICENSE"), "utf8");
    expect(license).toContain("MIT License");
    const notices = await fs.readFile(path.join(build.stageDir, "THIRD_PARTY_NOTICES.md"), "utf8");
    expect(notices).toContain("| `zod` |");
    expect(notices).toContain("MIT");
  });

  test("installation needs no registry and declares no runtime dependency", async () => {
    const manifest = JSON.parse(await fs.readFile(path.join(packageDir, "package.json"), "utf8")) as {
      name: string;
      private: boolean;
      dependencies: Record<string, string>;
      peerDependenciesMeta: { sharp: { optional: boolean } };
    };
    expect(manifest.name).toBe("agentscad");
    expect(manifest.private).toBe(true);
    expect(manifest.dependencies).toEqual({});
    expect(manifest.peerDependenciesMeta.sharp.optional).toBe(true);
    expect(existsSync(path.join(installDir, "node_modules", ".bin", "agentscad"))).toBe(true);
    expect(existsSync(path.join(installDir, "node_modules", ".bin", "agentscad-mcp"))).toBe(true);
    expect(existsSync(path.join(packageDir, "node_modules"))).toBe(false);
  });

  test("CLI startup, version and runtime discovery outside the repository", () => {
    const version = runInstalled(["--version", "--json"]);
    expect(version.code).toBe(0);
    expect(jsonOf(version).result?.engine).toBe(build.version);

    const doctor = runInstalled(["doctor", "--json"]);
    expect(doctor.code).toBe(0);
    const checks = jsonOf(doctor).result?.checks as Array<{ id: string; status: string; message: string }>;
    const byId = Object.fromEntries(checks.map((check) => [check.id, check]));
    expect(byId["openscad-backend"].status).toBe("PASS");
    expect(byId["knowledge-corpus"].status).toBe("PASS");
    expect(byId["knowledge-corpus"].message).toContain(packageDir);
    expect(byId["image-preview"].status).toBe("FAIL");
    expect(byId["python-mesh-validator"].status).toBe("FAIL");
    expect(byId["database"].status).toBe("FAIL");

    const capabilities = runInstalled(["capabilities", "--json"]);
    expect(capabilities.code).toBe(0);
    const tools = jsonOf(capabilities).result?.tools as Array<Record<string, unknown>>;
    expect(tools.length).toBeGreaterThan(30);
    expect(tools.some((tool) => JSON.stringify(tool).includes('"render"'))).toBe(true);
  }, 60_000);

  test("real CAD operations from a clean working directory", async () => {
    const render = runInstalled(["render", "model.scad", "--no-preview", "--out", "out", "--json"]);
    expect(render.code).toBe(0);
    const rendered = jsonOf(render);
    expect(rendered.status).toBe("COMPLETED");
    expect(rendered.result?.pngPath).toBeNull();
    const stl = path.join(workDir, String(rendered.result?.stlPath));
    expect((await fs.stat(stl)).size).toBeGreaterThan(84);

    const inspect = runInstalled(["inspect", "out/model.stl", "--json"]);
    expect(inspect.code).toBe(0);
    const bounds = jsonOf(inspect).result?.bounds as { size: number[] };
    expect(bounds.size[0]).toBeCloseTo(10, 1);
    expect(bounds.size[1]).toBeCloseTo(20, 1);
    expect(bounds.size[2]).toBeCloseTo(30, 1);

    const validate = runInstalled(["validate", "out/model.stl", "--bbox", "10,20,30", "--json"]);
    expect(validate.code).toBe(0);
    const validated = jsonOf(validate);
    expect(validated.status).toBe("COMPLETED");
    expect(validated.evidence?.find((entry) => entry.id === "B001")?.status).toBe("PASS");
    expect((validated.result?.pythonValidator as { ran: boolean }).ran).toBe(false);

    const exported = runInstalled(["export", "model.scad", "--format", "stl", "--out", "export-out", "--json"]);
    expect(exported.code).toBe(0);
    expect(existsSync(path.join(workDir, "export-out", "model.stl"))).toBe(true);

    const parameters = runInstalled(["parameters", "model.scad", "--json"]);
    expect(parameters.code).toBe(0);
    expect(JSON.stringify(jsonOf(parameters).result)).toContain("width");
  }, 120_000);

  test("dependency diagnostics: missing optional and managed dependencies are envelopes", () => {
    const preview = runInstalled(["preview", "out/model.stl", "--json"]);
    expect(preview.code).toBe(3);
    expect(jsonOf(preview).errors[0].code).toBe("CAPABILITY_UNAVAILABLE");

    const jobs = runInstalled(["job", "list", "--json"]);
    expect(jobs.code).toBe(3);
    expect(jsonOf(jobs).errors[0].code).toBe("CAPABILITY_UNAVAILABLE");
  }, 60_000);

  test("MCP server starts from the installed package and serves real tools", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const client = new Client({ name: "agentscad-clean-install", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: "node",
      args: [
        path.join(packageDir, "bin", "agentscad-mcp.js"),
        "--workspace",
        workDir,
        "--profile",
        "full",
      ],
      env: cleanEnv(),
      stderr: "pipe",
    });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      expect(names).toContain("cad_render");
      expect(names).toContain("agentscad_doctor");
      const result = await client.callTool({
        name: "cad_inspect",
        arguments: { stlPath: "out/model.stl" },
      });
      const content = result.content as Array<{ type: string; text: string }>;
      const envelope = JSON.parse(content[0].text) as Envelope;
      expect(envelope.status).toBe("COMPLETED");
    } finally {
      await client.close();
    }
  }, 60_000);

  test("SDK imports from the installed package and runs real operations", async () => {
    const consumer = [
      'import { createAgentSCAD, unwrap, exitCode } from "agentscad/sdk";',
      'const resolved = import.meta.resolve("agentscad/sdk");',
      'const cad = createAgentSCAD({ workspace: process.cwd() + "/work" });',
      "const version = unwrap(await cad.version());",
      'const rendered = await cad.render({ sourcePath: "model.scad", outputDirectory: "sdk-out", preview: false });',
      "const inspected = await cad.inspect({ stlPath: unwrap(rendered).stlPath });",
      "console.log(JSON.stringify({",
      "  resolved,",
      "  engine: version.engine,",
      "  renderStatus: rendered.status,",
      "  renderExit: exitCode(rendered),",
      "  bounds: inspected.result?.bounds,",
      "  inspectStatus: inspected.status,",
      "}));",
      "",
    ].join("\n");
    await fs.writeFile(path.join(installDir, "consumer.mjs"), consumer);
    const result = spawnSync("node", ["consumer.mjs"], {
      cwd: installDir,
      encoding: "utf8",
      env: cleanEnv(),
      timeout: 120_000,
    });
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      resolved: string;
      engine: string;
      renderStatus: string;
      renderExit: number;
      bounds: { size: number[] };
      inspectStatus: string;
    };
    expect(parsed.resolved).toContain(path.join("node_modules", "agentscad"));
    expect(parsed.engine).toBe(build.version);
    expect(parsed.renderStatus).toBe("COMPLETED");
    expect(parsed.renderExit).toBe(0);
    expect(parsed.inspectStatus).toBe("COMPLETED");
    expect(parsed.bounds.size[0]).toBeCloseTo(10, 1);
    expect(parsed.bounds.size[2]).toBeCloseTo(30, 1);
  }, 120_000);
});
