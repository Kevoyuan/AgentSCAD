/**
 * Run an async mapper with a bounded number of in-flight tasks, preserving the
 * input order in the result. Used by the benchmark runners so a family can use
 * more than one core without changing what any single case measures.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (!Number.isFinite(concurrency) || concurrency < 1) {
    throw new Error("concurrency must be a positive number");
  }
  const limit = Math.min(Math.floor(concurrency), items.length);
  const results: R[] = new Array(items.length);
  if (limit === 0) return results;

  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

/**
 * Case-level concurrency for a benchmark run. Off by default: a gate run must
 * keep the scheduling it was measured under unless someone opts in explicitly.
 */
export function resolveCaseConcurrency(env: Record<string, string | undefined> = process.env): number {
  const raw = env.AGENTSCAD_BENCH_CONCURRENCY;
  if (raw === undefined || raw.trim() === "") return 1;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error("AGENTSCAD_BENCH_CONCURRENCY must be a positive number");
  }
  return Math.floor(parsed);
}

/**
 * Run the independent cases of a benchmark family with the configured bounded
 * concurrency. Off by default, same contract as `resolveCaseConcurrency`; the
 * warning exists because case concurrency multiplies the per-case render limit
 * unless the caller also sets `AGENTSCAD_RENDER_CONCURRENCY`.
 */
export async function mapCasesWithConcurrency<T, R>(
  items: readonly T[],
  mapper: (item: T, index: number) => Promise<R>,
  env: Record<string, string | undefined> = process.env,
): Promise<R[]> {
  const concurrency = resolveCaseConcurrency(env);
  if (concurrency > 1 && !env.AGENTSCAD_RENDER_CONCURRENCY) {
    console.warn(
      `AGENTSCAD_BENCH_CONCURRENCY=${concurrency} without AGENTSCAD_RENDER_CONCURRENCY: ` +
        "each case can still start several renders, so total render concurrency is not bounded by core count."
    );
  }
  return mapWithConcurrency(items, concurrency, mapper);
}
