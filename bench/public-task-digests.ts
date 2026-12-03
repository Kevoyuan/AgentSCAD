import { canonicalJson, sha256Hex } from "../src/lib/canonical-json";

export interface PublicTaskDigest {
  id: string;
  sha256: string;
}

export function digestPublicTasks(tasks: readonly { id: string }[]): PublicTaskDigest[] {
  return tasks
    .map((task) => ({ id: task.id, sha256: sha256Hex(canonicalJson(task)) }))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
