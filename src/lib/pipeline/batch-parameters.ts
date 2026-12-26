import { resolveMaxConcurrency } from "../tools/assembly-part-renderer";

/** Limit the entire update, including loading job source and validating its artifacts. */
export async function runParameterBatch(
  jobIds: string[],
  update: (id: string) => Promise<void>,
  concurrency?: number,
) {
  const ids = [...new Set(jobIds)];
  const limit = resolveMaxConcurrency(concurrency, ids.length, false);
  const success: string[] = [];
  const failed: string[] = [];
  const pending = ids.values();
  async function worker() {
    for (const id of pending) {
      try {
        await update(id);
        success.push(id);
      } catch {
        failed.push(id);
      }
    }
  }
  await Promise.all(Array.from({ length: limit }, worker));
  return { success, failed };
}
