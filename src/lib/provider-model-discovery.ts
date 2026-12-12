import { effortMetadata, type ReasoningEffort } from './reasoning-effort'
import { createHash } from "node:crypto";

import { validateProviderBaseUrl, type ProviderConfig } from "@/lib/provider-settings";

const CACHE_TTL_MS = 15 * 60 * 1000;
const FAILURE_RETRY_MS = 5 * 60 * 1000;
const MANUAL_RETRY_MS = 30 * 1000;
const MAX_CONNECTIONS = 128;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_MODELS_PER_CONNECTION = 2000;

export interface DiscoveredModel {
  id: string;
  name: string;
  efforts?: ReasoningEffort[];
  deprecated: boolean;
}

export interface ModelDiscovery {
  models: DiscoveredModel[];
  syncedAt: string | null;
  failed: boolean;
}

interface CacheEntry {
  result?: ModelDiscovery;
  attemptedAt: number;
  pending?: Promise<ModelDiscovery>;
}

const cache = new Map<string, CacheEntry>();

function connectionKey(provider: ProviderConfig) {
  return createHash("sha256").update(JSON.stringify([
    provider.id, provider.type, provider.baseUrl, provider.apiKey,
  ])).digest("hex");
}

export function directoryAllowsText(baseUrl: string, model: Record<string, unknown>, id: string) {
  const shutdown = typeof model.shutdown_date === "string" ? Date.parse(model.shutdown_date) : NaN;
  if (model.lifecycle === "retired" || shutdown <= Date.now()) return false;
  const architecture = model.architecture as { input_modalities?: unknown; output_modalities?: unknown } | undefined;
  if (Array.isArray(architecture?.input_modalities) && !architecture.input_modalities.includes("text")) return false;
  if (Array.isArray(architecture?.output_modalities) && !architecture.output_modalities.includes("text")) return false;

  if (baseUrl === "https://api.openai.com/v1") {
    return /^(gpt-|o[134](?:-|$)|chatgpt-)/.test(id)
      && !/(?:^|[-_])(?:audio|image|realtime|transcribe|tts|codex|search|pro)(?:[-_]|$)/.test(id);
  }
  if (baseUrl === "https://generativelanguage.googleapis.com/v1beta/openai") {
    return /^(gemini-|gemma-)/.test(id) && !/(?:embedding|image|tts|audio|live|computer-use)/.test(id);
  }
  return !/(?:^|[\/_-])embed(?:ding|dings)?(?:[-_]|$)/i.test(id);
}

export async function fetchProviderModelDirectory(provider: ProviderConfig): Promise<DiscoveredModel[]> {
  const baseUrl = validateProviderBaseUrl(provider.baseUrl);
  const url = new URL(`${baseUrl}/models`);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
  if (baseUrl === "https://api.anthropic.com/v1") {
    delete headers.Authorization;
    if (provider.apiKey) headers["x-api-key"] = provider.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    url.searchParams.set("limit", "1000");
  }

  const response = await fetch(url, {
    headers,
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(4500),
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing model directory");
  const decoder = new TextDecoder();
  let bytes = 0;
  let json = "";
  try {
    if (!response.ok) throw new Error("Provider rejected model discovery");
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error("Model directory exceeds the response limit");
      json += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  const body: { data?: unknown } | null = JSON.parse(json + decoder.decode());
  if (!Array.isArray(body?.data)) throw new Error("Invalid model directory");
  const models = new Map<string, DiscoveredModel>();
  for (const entry of body.data) {
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id || id.length > 256 || !directoryAllowsText(baseUrl, entry, id)) continue;
    const name = entry.display_name ?? entry.name;
    models.set(id, {
      id,
      name: typeof name === "string" && name.trim() ? name.trim().slice(0, 160) : id,
      ...effortMetadata(baseUrl, entry),
      deprecated: entry.lifecycle === "deprecated" || typeof entry.shutdown_date === "string",
    });
    if (models.size > MAX_MODELS_PER_CONNECTION) throw new Error("Model directory exceeds the model limit");
  }
  return [...models.values()];
}

export async function discoverProviderModels(provider: ProviderConfig, refresh = false): Promise<ModelDiscovery> {
  const key = connectionKey(provider);
  let entry = cache.get(key);
  if (!entry) {
    if (cache.size >= MAX_CONNECTIONS) {
      const oldestIdle = [...cache].find(([, candidate]) => !candidate.pending);
      if (!oldestIdle) return { models: [], syncedAt: null, failed: true };
      cache.delete(oldestIdle[0]);
    }
    entry = { attemptedAt: 0 };
    cache.set(key, entry);
  }
  if (entry.pending) return entry.pending;
  const interval = refresh ? MANUAL_RETRY_MS : entry.result?.failed ? FAILURE_RETRY_MS : CACHE_TTL_MS;
  if (entry.result && Date.now() - entry.attemptedAt < interval) return entry.result;

  const current = entry;
  current.attemptedAt = Date.now();
  current.pending = fetchProviderModelDirectory(provider)
    .then(models => ({ models, syncedAt: new Date().toISOString(), failed: false }))
    .catch((): ModelDiscovery => ({
      models: current.result?.models ?? [],
      syncedAt: current.result?.syncedAt ?? null,
      failed: true,
    }))
    .then(result => {
      current.result = result;
      current.pending = undefined;
      return result;
    });
  return current.pending;
}
