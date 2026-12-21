import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentScadError, type AgentScadErrorCode } from "@/lib/core/contracts/errors";

export const skillInstallHelp =
  "agentscad skills install <codex|claude> [--workspace DIR] [--dry-run] [--json]\n" +
  "Install the bundled skill in this project only. Never replaces existing differences. MCP registration is separate.\n";

const hosts = { codex: ".agents", claude: ".claude" } as const;
const stat = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });
const entries = (p: string) => fs.readdirSync(p).sort();
function fail(code: AgentScadErrorCode, message: string): never {
  throw new AgentScadError({ code, message, stage: "input", recoverable: true });
}
function directory(p: string, code: AgentScadErrorCode = "INVALID_ARGUMENTS") {
  if (!stat(p)?.isDirectory()) fail(code, "Expected an ordinary directory (not a link): " + p);
}
function sameNames(dir: string, expected: string[]) {
  const names = entries(dir);
  return names.length === expected.length && names.every((n, i) => n === expected[i]);
}

// Resolve trusted assets relative to this installation, not the caller's workspace or environment.
function readBundledSkill() {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const pkg = path.resolve(moduleDir, path.basename(moduleDir) === "dist" ? ".." : "../..");
  const source = path.join(pkg, "agent-skills", "agentscad");
  for (const dir of [path.dirname(source), source, path.join(source, "references")]) {
    directory(dir, "MISSING_DEPENDENCY");
  }
  const refs = entries(path.join(source, "references"));
  if (!refs.length || !refs.every(n => n.endsWith(".md"))) {
    fail("MISSING_DEPENDENCY", "Invalid packaged skill references.");
  }
  const files = [...refs.map(n => path.join("references", n)), "SKILL.md"];
  const payload = files.map(f => {
    const file = path.join(source, f);
    if (!stat(file)?.isFile()) fail("MISSING_DEPENDENCY", "Missing or nonregular skill asset: " + f);
    return fs.readFileSync(file);
  });
  const doc = payload[payload.length - 1].toString();
  for (const m of doc.matchAll(/\]\(references\/([^#)]+)(?:#[^)]*)?\)/g)) {
    if (!refs.includes(m[1])) fail("MISSING_DEPENDENCY", "Packaged SKILL.md names a missing reference: " + m[1]);
  }
  return { refs, files, payload };
}

export function installSkill(host: string, workspace: string, dryRun: boolean) {
  if (host !== "codex" && host !== "claude") fail("INVALID_ARGUMENTS", "Choose one host: codex or claude.");
  const root = path.resolve(workspace);
  directory(root);
  if (fs.realpathSync(root) !== root) fail("INVALID_ARGUMENTS", "Choose the real project path rather than a linked directory.");
  const home = os.homedir();
  if (root === path.parse(root).root || root === path.resolve(home) || (fs.existsSync(home) && root === fs.realpathSync(home))) {
    fail("INVALID_ARGUMENTS", "Choose a project directory, not your home or filesystem root.");
  }
  const { refs, files, payload } = readBundledSkill();
  const hostDir = path.join(root, hosts[host]);
  const skills = path.join(hostDir, "skills");
  const dest = path.join(skills, "agentscad");
  const receipt = { host, path: dest, files: files.length, mcpRegisteredByInstaller: false };
  for (const d of [hostDir, skills]) if (stat(d)) directory(d);
  if (stat(dest)) {
    directory(dest);
    const refDir = path.join(dest, "references");
    const identical = sameNames(dest, ["SKILL.md", "references"]) && stat(refDir)?.isDirectory() &&
      sameNames(refDir, refs) && files.every((f, i) => {
        const local = path.join(dest, f);
        const meta = stat(local);
        return meta?.isFile() && meta.size === payload[i].length && fs.readFileSync(local).equals(payload[i]);
      });
    if (!identical) fail("CONFLICT", "Existing skill differs; nothing changed. Review or move it yourself: " + dest);
    return { ...receipt, state: "unchanged" };
  }
  if (dryRun) return { ...receipt, state: "would-install" };

  for (const d of [hostDir, skills]) {
    if (!stat(d)) fs.mkdirSync(d);
    directory(d);
  }
  // Acquire a new destination; never merge. Write references before publishing the entry file.
  fs.mkdirSync(dest);
  fs.mkdirSync(path.join(dest, "references"));
  for (const [i, f] of files.entries()) fs.writeFileSync(path.join(dest, f), payload[i], { flag: "wx" });
  return { ...receipt, state: "installed" };
}

