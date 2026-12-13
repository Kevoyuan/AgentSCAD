import type { OperationHandler } from "@/lib/core/handler";
import { caseGetHandler, caseSearchHandler } from "./cases";
import { caseApplyHandler, caseToSkillHandler } from "./case-apply";
import { memoryExportHandler, memoryImportHandler, memoryListHandler } from "./memory";
import { skillGetHandler, skillListHandler } from "./skills";

/**
 * Read-only knowledge operations.
 *
 * All four handlers are headless: they read the engine's corpus files with
 * `node:fs/promises` through the knowledge-root boundary and return data. They
 * emit no evidence, set no status and make no model call, because listing and
 * reading are not measurements.
 */
export { skillListHandler, skillGetHandler } from "./skills";
export type { SkillGetResult, SkillListEntry, SkillListResult } from "./skills";
export {
  CASE_CORPUS_RELATIVE,
  KNOWLEDGE_ROOT_ENV,
  SKILL_MANIFEST_RELATIVE,
  engineInstallRoot,
  probeKnowledgeRoot,
  requireKnowledgeAsset,
  resolveKnowledgeRoot,
  type KnowledgeAsset,
  type KnowledgeAvailability,
  type KnowledgeRoot,
  type KnowledgeRootSource,
} from "./root";
export { caseSearchHandler, caseGetHandler, loadCase } from "./cases";
export type { LoadedCase } from "./cases";
export { caseApplyHandler, caseToSkillHandler, skillMarkdown } from "./case-apply";
export type { CaseApplyResult, CaseToSkillResult } from "./case-apply";
export {
  BROWSER_CASE_SKILLS_KEY,
  BROWSER_DESIGN_MEMORY_KEY,
  CASE_SKILL_DIRECTORY,
  CASE_SKILLS_FILE,
  DEFAULT_BUNDLE_PATH,
  DESIGN_MEMORY_FILE,
  MEMORY_DIRECTORY,
  MEMORY_SCHEMA_VERSION,
  buildMemoryBundle,
  memoryExportHandler,
  memoryImportHandler,
  memoryListHandler,
  normalizeMemoryImport,
  readMemorySnapshot,
  recordCaseSkill,
  recordDesignMemory,
  toBrowserCaseSkills,
  toBrowserDesignMemory,
} from "./memory";
export type {
  CaseSkillField,
  CaseSkillRecord,
  DesignMemoryEntry,
  MemoryBundle,
  MemoryExportResult,
  MemoryImportResult,
  MemoryImportSource,
  MemoryListResult,
  MemorySnapshot,
  NormalizedImport,
} from "./memory";
export type {
  CaseAliases,
  CaseGetResult,
  CaseKind,
  CaseSearchResult,
  CaseSearchRow,
} from "./cases";

/** Handler table for the knowledge group, typed against the shared contract. */
export const KNOWLEDGE_HANDLERS = {
  "skill.list": skillListHandler,
  "skill.get": skillGetHandler,
  "case.search": caseSearchHandler,
  "case.get": caseGetHandler,
  "case.apply": caseApplyHandler,
  "case.toSkill": caseToSkillHandler,
  "memory.list": memoryListHandler,
  "memory.export": memoryExportHandler,
  "memory.import": memoryImportHandler,
} satisfies Record<
  | "skill.list"
  | "skill.get"
  | "case.search"
  | "case.get"
  | "case.apply"
  | "case.toSkill"
  | "memory.list"
  | "memory.export"
  | "memory.import",
  OperationHandler
>;
