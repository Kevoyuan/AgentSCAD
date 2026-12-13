import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { toAgentScadError, type AgentScadErrorShape, type EvidenceEntry } from "@/lib/core/contracts";
import { sha256Of } from "@/lib/core/workspace/files";
import { ensureDirectory } from "@/lib/core/workspace/paths";
import { scanIncludes } from "./includes";
import type {
  WatchArtifactSet,
  WatchBuildRequest,
  WatchEvent,
  WatchEventType,
  WatchRenderer,
  WatchState,
  WatchStatus,
} from "./types";

/**
 * The watch session: change detection, debounce, supersede, publish.
 *
 * Design rules:
 * - A rebuild only starts when the content fingerprint of the watched source
 *   and its resolved includes differs from the last built fingerprint, so an
 *   editor that rewrites a file without changing it, or a write this session
 *   performs itself, cannot start an infinite rebuild loop.
 * - Every rebuild gets a monotonic generation. Starting a build aborts the
 *   previous one, and a result whose generation is no longer current is
 *   discarded instead of published, so a slow render can never overwrite a
 *   newer one.
 * - A failed build never removes the last valid geometry: `lastValid` and the
 *   published artifacts stay in place and the diagnostics are reported.
 * - The published artifacts are written through a temporary file and renamed,
 *   so a browser that reads during a rebuild sees a complete file or the
 *   previous one, never a partial write.
 */

export interface WatchSessionOptions {
  workspace: string;
  realRoot: string;
  sourcePath: string;
  outputDirectory: string;
  basename: string;
  debounceMs?: number;
  pollIntervalMs?: number;
  preview?: boolean;
  jobId?: string | null;
  maxBuilds?: number;
  historyLimit?: number;
  renderer: WatchRenderer;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
}

interface StatFingerprint {
  size: number;
  mtimeMs: number;
  ino: number;
}

const DEFAULT_DEBOUNCE_MS = 200;
const DEFAULT_POLL_MS = 1_000;
const DEFAULT_HISTORY = 5;

export class WatchSession {
  readonly sessionId = randomUUID();
  private readonly options: Required<
    Pick<WatchSessionOptions, "workspace" | "realRoot" | "sourcePath" | "outputDirectory" | "basename" | "renderer">
  > &
    WatchSessionOptions;
  private readonly listeners = new Set<(event: WatchEvent) => void>();
  private readonly watchers = new Set<FSWatcher>();
  private readonly statSeen = new Map<string, StatFingerprint>();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private inFlight: { generation: number; controller: AbortController } | null = null;
  private planned: Map<string, string> | null = null;
  private resolveRun: (() => void) | null = null;
  private closed = false;
  private state: WatchState;

  constructor(options: WatchSessionOptions) {
    this.options = options;
    const now = new Date().toISOString();
    this.state = {
      sessionId: this.sessionId,
      jobId: options.jobId ?? null,
      sourcePath: options.sourcePath,
      outputDirectory: options.outputDirectory,
      status: "idle",
      generation: 0,
      sourceSha256: null,
      dependencies: [],
      parameters: [],
      evidence: [],
      warnings: [],
      diagnostics: [],
      lastValid: null,
      lastError: null,
      builds: 0,
      superseded: 0,
      startedAt: now,
      updatedAt: now,
    };
  }

  getState(): WatchState {
    return this.state;
  }

  on(listener: (event: WatchEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Resolves when the session ends: maxBuilds reached, close() or the signal. */
  async run(): Promise<void> {
    const done = new Promise<void>((resolve) => {
      this.resolveRun = resolve;
    });
    const onAbort = (): void => {
      void this.close();
    };
    this.options.signal?.addEventListener("abort", onAbort, { once: true });

    await ensureDirectory(this.options.outputDirectory);
    await this.check();
    if (this.closed) return done;

    this.watchDirectories();
    this.pollTimer = setInterval(() => {
      void this.poll();
    }, this.options.pollIntervalMs ?? DEFAULT_POLL_MS);
    this.emit("ready", "Watching " + path.relative(this.options.realRoot, this.options.sourcePath) + ".");
    return done;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    for (const watcher of this.watchers) {
      try {
        watcher.close();
      } catch {
        // A watcher that is already closed is not an error.
      }
    }
    this.watchers.clear();
    this.inFlight?.controller.abort();
    this.inFlight = null;
    this.setStatus("closed");
    this.emit("closed", "Watch session closed.");
    this.resolveRun?.();
    this.resolveRun = null;
  }

  /**
   * Recompute the dependency fingerprint and rebuild when it changed.
   * Public so a caller (and a test) can force a check without waiting for an
   * event.
   */
  async check(): Promise<void> {
    if (this.closed) return;
    const plan = await this.plan();
    if (plan) await this.build(plan);
  }

  /**
   * Decide whether a rebuild is needed. A fingerprint that was already planned
   * never plans again, so an unchanged file cannot start a loop, while a source
   * that changes during a running build plans a new generation that supersedes
   * the running one instead of being dropped.
   */
  private async plan(): Promise<{
    sourceText: string;
    sourceSha256: string;
    fingerprint: Map<string, string>;
    changedFiles: string[];
  } | null> {
    const root = this.options.sourcePath;
    let sourceText: string;
    try {
      sourceText = await fs.readFile(root, "utf8");
    } catch {
      this.state.diagnostics = ["Source file not found: " + path.relative(this.options.realRoot, root)];
      this.setStatus("error");
      this.emit("source-missing", "The watched source disappeared; the last valid geometry is kept.");
      return null;
    }

    const scan = await scanIncludes(root, this.options.realRoot, [
      path.dirname(root),
      path.join(this.options.realRoot, "openscad_lib"),
    ]);
    const files = [root, ...scan.files];
    const fingerprint = new Map<string, string>();
    for (const file of files) {
      try {
        fingerprint.set(file, sha256Of(await fs.readFile(file)));
      } catch {
        fingerprint.set(file, "missing");
      }
    }
    this.state.dependencies = scan.files.map((file) => path.relative(this.options.realRoot, file));

    const previous = this.planned;
    const changed = previous
      ? files.filter((file) => previous.get(file) !== fingerprint.get(file))
      : files;
    if (previous && changed.length === 0) return null;

    await this.recordStats(files);
    this.planned = fingerprint;
    return { sourceText, sourceSha256: sha256Of(sourceText), fingerprint, changedFiles: changed };
  }

  private async build(plan: {
    sourceText: string;
    sourceSha256: string;
    fingerprint: Map<string, string>;
    changedFiles: string[];
  }): Promise<void> {
    const { sourceText, sourceSha256, fingerprint, changedFiles } = plan;
    // A newer build supersedes the one in flight: it is cancelled, and its
    // result is discarded even if the renderer already finished.
    if (this.inFlight) {
      this.inFlight.controller.abort();
      this.state.superseded += 1;
      this.emit("superseded", "Cancelled generation " + this.inFlight.generation + ".");
    }

    const generation = this.state.generation + 1;
    const controller = new AbortController();
    this.inFlight = { generation, controller };
    this.state.generation = generation;
    this.state.sourceSha256 = sourceSha256;
    this.state.builds += 1;
    this.setStatus("building");
    this.emit("build-start", "Building generation " + generation + ".", { changedFiles });

    const generationDirectory = path.join(this.options.outputDirectory, "generations", String(generation));
    await ensureDirectory(generationDirectory);

    const request: WatchBuildRequest = {
      generation,
      sourcePath: this.options.sourcePath,
      sourceSha256,
      outputDirectory: generationDirectory,
      basename: this.options.basename,
      preview: this.options.preview ?? true,
      signal: controller.signal,
      ...(this.options.env ? { env: this.options.env } : {}),
    };

    try {
      const built = await this.options.renderer(request);
      if (this.closed || this.inFlight?.generation !== generation) {
        this.state.superseded += 1;
        this.emit("superseded", "Discarded stale result for generation " + generation + ".");
        return;
      }
      await this.publish(generation, sourceSha256, sourceText, built, fingerprint);
      this.state.lastError = null;
      this.state.diagnostics = built.diagnostics;
      this.state.warnings = built.warnings;
      this.state.parameters = built.parameters;
      this.state.evidence = built.evidence;
      this.setStatus("ready");
      this.emit("build-success", "Published generation " + generation + ".");
    } catch (error) {
      if (this.closed) return;
      const structured = toAgentScadError(error, "watch");
      this.state.lastError = structured.toShape();
      this.state.diagnostics = diagnosticsOf(structured.toShape());
      this.state.warnings = [];
      this.setStatus("error");
      this.emit("build-error", structured.message, { error: structured.toShape() });
    } finally {
      if (this.inFlight?.generation === generation) this.inFlight = null;
      if (!this.closed && this.options.maxBuilds && this.state.builds >= this.options.maxBuilds) {
        await this.close();
      }
    }
  }

  private async publish(
    generation: number,
    sourceSha256: string,
    sourceText: string,
    built: Awaited<ReturnType<WatchRenderer>>,
    _fingerprint: Map<string, string>,
  ): Promise<void> {
    const stlTarget = path.join(this.options.outputDirectory, "current.stl");
    await atomicCopy(built.stlPath, stlTarget);
    let pngTarget: string | null = null;
    if (built.pngPath) {
      pngTarget = path.join(this.options.outputDirectory, "current.png");
      await atomicCopy(built.pngPath, pngTarget);
    }
    // The source that produced this generation is kept with it, so a later
    // conflict can show both versions instead of only a hash.
    const historyDirectory = path.join(this.options.outputDirectory, "history");
    await ensureDirectory(historyDirectory);
    const historyFile = path.join(historyDirectory, generation + "-" + sourceSha256.slice(0, 8) + ".scad");
    await fs.writeFile(historyFile, sourceText, "utf8");

    const artifact: WatchArtifactSet = {
      generation,
      sourceSha256,
      stlPath: stlTarget,
      pngPath: pngTarget,
      triangles: built.triangles,
      ...(built.previewRenderer ? { previewRenderer: built.previewRenderer } : {}),
    };
    this.state.lastValid = artifact;
    await this.writeState();
    await this.pruneHistory(historyDirectory);
  }

  private async writeState(): Promise<void> {
    const target = path.join(this.options.outputDirectory, "state.json");
    const temporary = target + ".tmp";
    await fs.writeFile(temporary, JSON.stringify(this.state, null, 2) + "\n", "utf8");
    await fs.rename(temporary, target);
  }

  private async pruneHistory(historyDirectory: string): Promise<void> {
    const limit = this.options.historyLimit ?? DEFAULT_HISTORY;
    const entries = (await fs.readdir(historyDirectory)).filter((name) => name.endsWith(".scad")).sort();
    for (const name of entries.slice(0, Math.max(0, entries.length - limit))) {
      await fs.rm(path.join(historyDirectory, name), { force: true });
    }
    const generationsDirectory = path.join(this.options.outputDirectory, "generations");
    const generations = (await fs.readdir(generationsDirectory))
      .filter((name) => /^\d+$/.test(name))
      .sort((a, b) => Number(a) - Number(b));
    for (const name of generations.slice(0, Math.max(0, generations.length - limit))) {
      await fs.rm(path.join(generationsDirectory, name), { recursive: true, force: true });
    }
  }

  private watchDirectories(): void {
    const directories = new Set<string>([path.dirname(this.options.sourcePath)]);
    for (const dependency of this.state.dependencies) {
      directories.add(path.dirname(path.join(this.options.realRoot, dependency)));
    }
    for (const directory of directories) {
      try {
        const watcher = watch(directory, { persistent: false }, () => {
          this.scheduleCheck();
        });
        watcher.on("error", () => {
          // A directory that disappears is handled by the poll and the check.
        });
        this.watchers.add(watcher);
      } catch {
        // Polling still covers a directory that cannot be watched.
      }
    }
  }

  private scheduleCheck(): void {
    if (this.closed) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.check();
    }, this.options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  }

  /** Stat poll: catches an atomic replacement and events a watcher dropped. */
  private async poll(): Promise<void> {
    if (this.closed) return;
    const files = [
      this.options.sourcePath,
      ...this.state.dependencies.map((file) => path.join(this.options.realRoot, file)),
    ];
    let changed = false;
    for (const file of files) {
      const stat = await statOf(file);
      const previous = this.statSeen.get(file);
      if (
        stat === null
          ? previous !== undefined
          : !previous || previous.size !== stat.size || previous.mtimeMs !== stat.mtimeMs || previous.ino !== stat.ino
      ) {
        changed = true;
      }
      if (stat === null) this.statSeen.delete(file);
      else this.statSeen.set(file, stat);
    }
    if (changed) this.scheduleCheck();
  }

  private async recordStats(files: string[]): Promise<void> {
    for (const file of files) {
      const stat = await statOf(file);
      if (stat) this.statSeen.set(file, stat);
      else this.statSeen.delete(file);
    }
  }

  private setStatus(status: WatchStatus): void {
    this.state.status = status;
    this.state.updatedAt = new Date().toISOString();
  }

  private emit(type: WatchEventType, message: string, extra: { changedFiles?: string[]; error?: AgentScadErrorShape } = {}): void {
    const event: WatchEvent = {
      type,
      sessionId: this.sessionId,
      generation: this.state.generation,
      timestamp: new Date().toISOString(),
      message,
      state: JSON.parse(JSON.stringify(this.state)) as WatchState,
      ...(extra.changedFiles ? { changedFiles: extra.changedFiles } : {}),
      ...(extra.error ? { error: extra.error } : {}),
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A listener that throws must not break the watch loop.
      }
    }
  }
}

async function statOf(file: string): Promise<StatFingerprint | null> {
  try {
    const stat = await fs.stat(file);
    return { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };
  } catch {
    return null;
  }
}

async function atomicCopy(from: string, to: string): Promise<void> {
  const temporary = to + ".tmp";
  await fs.copyFile(from, temporary);
  await fs.rename(temporary, to);
}

function diagnosticsOf(error: AgentScadErrorShape): string[] {
  const details = error.details as { diagnostics?: unknown } | undefined;
  if (Array.isArray(details?.diagnostics)) {
    return details.diagnostics.filter((line): line is string => typeof line === "string");
  }
  return [error.message];
}

export type { EvidenceEntry };
