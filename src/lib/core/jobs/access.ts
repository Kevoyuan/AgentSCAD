import { AgentScadError, type AgentScadStage, type OperationContext } from "@/lib/core/contracts";

/**
 * Headless access to the job database.
 *
 * Two rules:
 *
 * 1. Prisma is loaded with a dynamic import, so an operation that does not
 *    declare `requiresDatabase` can never construct a client.
 * 2. A headless caller only ever sees the jobs it owns. Browser jobs carry a
 *    hashed session id; a headless job carries `headless:<owner>`. The two
 *    spaces never overlap, so an external agent cannot read or cancel a job
 *    that belongs to a browser session, and the browser cannot see headless
 *    jobs. `AGENTSCAD_HEADLESS_OWNER` separates agents from each other.
 */

export const HEADLESS_OWNER_PREFIX = "headless:";
const OWNER_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export function headlessOwner(ctx: Pick<OperationContext, "env">): string {
  const env = ctx.env ?? process.env;
  const requested = env.AGENTSCAD_HEADLESS_OWNER?.trim();
  const owner = requested && OWNER_PATTERN.test(requested) ? requested : "default";
  return HEADLESS_OWNER_PREFIX + owner;
}

export type DatabaseClient = Awaited<ReturnType<typeof loadDb>>;

export async function loadDb() {
  try {
    const loaded = await import("@/lib/db");
    return loaded.db;
  } catch (error) {
    throw new AgentScadError({
      code: "CAPABILITY_UNAVAILABLE",
      stage: "job",
      message:
        "The database client could not be loaded: " +
        (error instanceof Error ? error.message : String(error)),
      recoverable: true,
      suggestions: ["Run bun run db:generate, then set DATABASE_URL or create prisma/dev.db."],
      cause: error,
    });
  }
}

/** One job inside the caller's own headless scope. */
export async function requireJob(
  db: DatabaseClient,
  ctx: OperationContext,
  jobId: string,
  stage: AgentScadStage,
) {
  const job = await db.job.findFirst({ where: { id: jobId, browserSessionId: headlessOwner(ctx) } });
  if (!job) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage,
      message: "No headless job with id " + jobId + ".",
      recoverable: true,
      details: { jobId, owner: headlessOwner(ctx) },
      suggestions: [
        "List the jobs this caller owns with job.list.",
        "A job created by a browser session is never visible to a headless caller.",
      ],
    });
  }
  return job;
}

export function parseJsonColumn<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
}
