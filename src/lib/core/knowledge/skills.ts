import fs from "node:fs/promises";
import {
  AgentScadError,
  type OperationContext,
  type OperationInput,
} from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { assemblyContractGuidance, skillInstructions } from "@/lib/skill-resolver";
import { resolveWorkspacePath } from "@/lib/core/workspace/paths";
import {
  requireKnowledgeAsset,
  resolveKnowledgeRoot,
  SKILL_MANIFEST_RELATIVE,
  type KnowledgeRoot,
  type KnowledgeRootSource,
} from "./root";
import {
  boundLine,
  capTextBytes,
  compareStrings,
  isSafeIdentifier,
  MAX_DESCRIPTION_LENGTH,
  MAX_TEXT_BYTES,
} from "./text";

/**
 * `skill.list` and `skill.get`: read-only access to the internal prompt skills.
 *
 * The skills are data. A skill body is captured model guidance, not an
 * instruction to this engine, so it is returned as text and never interpreted.
 *
 * Containment: a skill name is never joined into a path. The name selects an
 * entry in `skills/manifest.json`, and the file path is the manifest's own
 * path, resolved inside the knowledge root through `resolveWorkspacePath`.
 *
 * The knowledge root is the engine installation (see ./root), never the
 * caller's workspace, so a `skills/` directory an agent creates cannot pose as
 * the official skill set.
 */

const MANIFEST_PATH = SKILL_MANIFEST_RELATIVE;

/** A manifest path must be exactly `<skill-dir>/SKILL.md`. */
const MANIFEST_SKILL_PATH = /^[a-z0-9][a-z0-9._-]*\/SKILL\.md$/;

export interface SkillListEntry {
  name: string;
  /** Path relative to the knowledge root, for example `skills/scad-generation/SKILL.md`. */
  path: string;
  description: string | null;
  bytes: number;
}

export interface SkillListResult {
  skills: SkillListEntry[];
  total: number;
  /** Where the corpus was read from: the engine installation or the env override. */
  knowledgeSource: KnowledgeRootSource;
}

export interface SkillGetResult {
  name: string;
  path: string;
  /** Size of the whole SKILL.md in bytes. */
  bytes: number;
  truncated: boolean;
  /** SKILL.md text, capped at 64 KiB. */
  text: string;
  /** `text` with the YAML frontmatter removed. */
  instructions: string;
  /** The shared assembly contract block, when the skill declares exactly one. */
  assemblyContractGuidance: string | null;
  /** Where the corpus was read from: the engine installation or the env override. */
  knowledgeSource: KnowledgeRootSource;
}

interface ManifestEntry {
  name: string;
  path: string;
}

function unusableManifest(message: string, details?: Record<string, unknown>): AgentScadError {
  return new AgentScadError({
    code: "IO_ERROR",
    stage: "knowledge",
    message,
    recoverable: false,
    ...(details ? { details } : {}),
  });
}

/** Read and validate the skill manifest. Nothing else decides what a skill is. */
async function loadManifest(
  ctx: OperationContext,
): Promise<{ root: KnowledgeRoot; entries: ManifestEntry[] }> {
  const root = resolveKnowledgeRoot(ctx.env);
  await requireKnowledgeAsset(root, "skill manifest");
  const manifestPath = await resolveWorkspacePath({ workspace: root.path }, MANIFEST_PATH, { mustExist: true });
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  } catch (error) {
    throw unusableManifest("skills/manifest.json is not valid JSON.", {
      cause: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    });
  }

  const declared = (parsed as { skills?: unknown } | null)?.skills;
  if (!Array.isArray(declared)) {
    throw unusableManifest("skills/manifest.json does not declare a skills array.");
  }

  const entries: ManifestEntry[] = [];
  const seen = new Set<string>();
  for (const candidate of declared) {
    const name = (candidate as { name?: unknown } | null)?.name;
    const declaredPath = (candidate as { path?: unknown } | null)?.path;
    if (typeof name !== "string" || !isSafeIdentifier(name)) {
      throw unusableManifest("skills/manifest.json declares a skill without a usable name.");
    }
    if (typeof declaredPath !== "string" || !MANIFEST_SKILL_PATH.test(declaredPath)) {
      throw unusableManifest(
        "skills/manifest.json declares an unusable path for \"" + name + "\"; expected <dir>/SKILL.md.",
        { name },
      );
    }
    if (seen.has(name)) {
      throw unusableManifest("skills/manifest.json declares \"" + name + "\" twice.", { name });
    }
    seen.add(name);
    entries.push({ name, path: declaredPath });
  }

  return { root, entries: entries.sort((a, b) => compareStrings(a.name, b.name)) };
}

/** Extract one frontmatter field, including a folded or literal block value. */
function frontmatterField(content: string, key: string): string | null {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!block) return null;

  const lines = block[1].split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const field = /^([A-Za-z_][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(lines[index]);
    if (!field || field[1] !== key) continue;

    const inline = field[2].trim();
    if (inline.length > 0 && !/^[>|][-+]?$/.test(inline)) return inline;

    const collected: string[] = [];
    for (let next = index + 1; next < lines.length; next += 1) {
      const line = lines[next];
      if (line.trim().length === 0) {
        if (collected.length > 0) collected.push("");
        continue;
      }
      if (!/^[ \t]/.test(line)) break;
      collected.push(line.trim());
    }
    const folded = collected.join(" ").replace(/\s+/g, " ").trim();
    return folded.length > 0 ? folded : null;
  }

  return null;
}

function firstHeading(content: string): string | null {
  const heading = /^#[ \t]+(.+)$/m.exec(content);
  return heading ? heading[1].trim() : null;
}

function describeSkill(content: string, fallback: string): string | null {
  const source = frontmatterField(content, "description") ?? firstHeading(content) ?? fallback;
  const bounded = boundLine(source, MAX_DESCRIPTION_LENGTH);
  return bounded.length > 0 ? bounded : null;
}

function skillRelativePath(entry: ManifestEntry): string {
  return "skills/" + entry.path;
}

async function readSkillFile(root: KnowledgeRoot, entry: ManifestEntry): Promise<string> {
  const absolute = await resolveWorkspacePath(
    { workspace: root.path },
    skillRelativePath(entry),
    { mustExist: true },
  );
  return fs.readFile(absolute, "utf8");
}

function unknownSkill(name: string, known: string[]): AgentScadError {
  const bounded = name.slice(0, 128);
  return new AgentScadError({
    code: "INVALID_INPUT",
    stage: "knowledge",
    message: "Unknown skill \"" + bounded + "\".",
    recoverable: true,
    details: { name: bounded, available: known },
    suggestions: [
      "Call skill.list to list the available skills.",
      "Skill names are declared in skills/manifest.json, not derived from a file path.",
    ],
  });
}

export async function skillListHandler(
  _input: OperationInput<"skill.list">,
  ctx: OperationContext,
): Promise<OperationOutcome<SkillListResult>> {
  const { root, entries: manifest } = await loadManifest(ctx);
  const warnings: string[] = [];
  const skills: SkillListEntry[] = [];

  for (const entry of manifest) {
    let content: string;
    try {
      content = await readSkillFile(root, entry);
    } catch (error) {
      if (error instanceof AgentScadError) throw error;
      warnings.push("Could not read " + skillRelativePath(entry) + ".");
      skills.push({ name: entry.name, path: skillRelativePath(entry), description: null, bytes: 0 });
      continue;
    }
    skills.push({
      name: entry.name,
      path: skillRelativePath(entry),
      description: describeSkill(content, entry.name),
      bytes: Buffer.byteLength(content, "utf8"),
    });
  }

  return {
    result: { skills, total: skills.length, knowledgeSource: root.source },
    backend: "none",
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function skillGetHandler(
  input: OperationInput<"skill.get">,
  ctx: OperationContext,
): Promise<OperationOutcome<SkillGetResult>> {
  const { root, entries: manifest } = await loadManifest(ctx);
  const entry = manifest.find((candidate) => candidate.name === input.name);
  if (!entry) {
    throw unknownSkill(input.name, manifest.map((candidate) => candidate.name));
  }

  const content = await readSkillFile(root, entry);
  const capped = capTextBytes(content, MAX_TEXT_BYTES);

  // Both helpers are pure string transforms over the existing skill module.
  const guidance = assemblyContractGuidance(capped.text);

  return {
    result: {
      name: entry.name,
      path: skillRelativePath(entry),
      bytes: capped.bytes,
      truncated: capped.truncated,
      text: capped.text,
      instructions: skillInstructions(capped.text),
      assemblyContractGuidance: guidance,
      knowledgeSource: root.source,
    },
    backend: "none",
  };
}
