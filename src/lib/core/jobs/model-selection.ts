/**
 * Headless model selection for job.create.
 *
 * A headless caller cannot use the web session's provider directory, so a
 * requested provider is resolved against the environment connections and the
 * on-disk provider file, and an unresolvable provider or reasoning effort is
 * rejected instead of being silently recorded and ignored.
 */
import { AgentScadError } from "@/lib/core/contracts";
import { isEffort, type ReasoningEffort } from "@/lib/reasoning-effort";

export interface ResolvedModelSelection {
  /** Stored in Job.modelId; provider-qualified when a provider was requested. */
  modelId: string;
  providerId: string | null;
  providerName: string | null;
  reasoningEffort: ReasoningEffort | null;
  notes: string[];
}

interface ProviderLike {
  id: string;
  name: string;
  defaultModel: string;
}

export function parseProviderQualified(model: string): { providerId: string; model: string } | null {
  if (!model.startsWith("provider:")) return null;
  const [, providerId, ...rest] = model.split(":");
  const inner = rest.join(":").trim();
  return providerId && inner ? { providerId, model: inner } : null;
}

/**
 * Every provider a headless process may legitimately use.
 *
 * readProviderSettings() is only called in file-backed mode: in
 * encrypted-cookie mode it reads next/headers, which throws outside a web
 * request. An unreadable directory is an empty directory, never a crash.
 */
export async function loadHeadlessProviders(): Promise<ProviderLike[]> {
  const settings = await import("@/lib/provider-settings");
  const providers: ProviderLike[] = [];
  try {
    providers.push(...settings.getEnvProviderConnections().map((p) => ({
      id: p.id, name: p.name, defaultModel: p.defaultModel,
    })));
  } catch {
    // No environment provider catalogue; fall through to the file directory.
  }
  try {
    if (settings.getProviderSettingsPersistence().mode === "file") {
      const stored = await settings.readProviderSettings(null);
      providers.push(...stored.map((p) => ({ id: p.id, name: p.name, defaultModel: p.defaultModel })));
    }
  } catch {
    // A missing or malformed provider file means no stored providers.
  }
  return providers;
}

export async function resolveModelSelection(input: {
  model?: string;
  provider?: string;
  reasoningEffort?: string;
}): Promise<ResolvedModelSelection> {
  const notes: string[] = [];

  if (input.reasoningEffort !== undefined && !isEffort(input.reasoningEffort)) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "input",
      message:
        "Unsupported reasoningEffort '" + input.reasoningEffort +
        "'. Supported values: none, minimal, low, medium, high, xhigh, max.",
      recoverable: true,
      details: { reasoningEffort: input.reasoningEffort },
    });
  }
  const reasoningEffort = (input.reasoningEffort as ReasoningEffort | undefined) ?? null;

  const qualified = input.model ? parseProviderQualified(input.model) : null;
  const wantedProvider = input.provider?.trim() || qualified?.providerId;
  if (!wantedProvider) {
    return {
      modelId: input.model ?? process.env.MIMO_MODEL ?? "mimo-v2.5-pro",
      providerId: null,
      providerName: null,
      reasoningEffort,
      notes,
    };
  }

  const providers = await loadHeadlessProviders();
  const match = providers.find(
    (provider) => provider.id === wantedProvider || provider.name.toLowerCase() === wantedProvider.toLowerCase(),
  );
  if (!match) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "input",
      message:
        "Provider '" + wantedProvider + "' is not configured for headless use. Configure it in " +
        ".agentscad/providers.json or through the environment, or omit provider.",
      recoverable: true,
      details: { requestedProvider: wantedProvider, availableProviders: providers.map((p) => p.id) },
    });
  }

  const model = input.model && !qualified ? input.model.trim() : qualified?.model ?? match.defaultModel;
  if (!model) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "input",
      message: "Provider '" + match.id + "' has no default model; pass model explicitly.",
      recoverable: true,
      details: { provider: match.id },
    });
  }

  notes.push(
    "Provider " + match.id + " was resolved headlessly; the model id is stored provider-qualified so the router selects that provider.",
  );
  if (reasoningEffort) {
    notes.push(
      "The reasoning effort is applied only when the provider advertises it; a provider that does not support " +
      reasoningEffort + " uses its own default.",
    );
  }
  return {
    modelId: "provider:" + match.id + ":" + model,
    providerId: match.id,
    providerName: match.name,
    reasoningEffort,
    notes,
  };
}
