import { NextResponse, type NextRequest } from "next/server";

import { authorizeApiRequest } from "@/lib/auth";
import {
  getProviderPreset,
  getRecommendedProviderModel,
  PROVIDER_PRESETS,
  type ProviderModelCategory,
  type RecommendedProviderModel,
} from "@/lib/provider-catalog";
import {
  getEnvProviderConnections,
  parseProviderModelId,
  readProviderSettings,
  toPublicProvider,
  toProviderModelId,
  type ProviderConfig,
  type PublicProviderConfig,
} from "@/lib/provider-settings";
import { connectionDirectory } from "@/lib/public-model-directory";
import { type ModelDiscovery } from "@/lib/provider-model-discovery";

export interface ModelInfo {
  id: string;
  name: string;
  description: string;
  provider: string;
  providerName: string;
  multimodal: boolean;
  efforts?: import("@/lib/reasoning-effort").ReasoningEffort[]
  reasoning: boolean;
  category: ProviderModelCategory;
  availability?: "deprecated" | "not-listed";
}

function recommendedModelInfo(args: {
  id: string;
  providerId: string;
  providerName: string;
  model: RecommendedProviderModel;
}): ModelInfo {
  return {
    id: args.id,
    name: args.model.label,
    description: args.model.description,
    provider: args.providerId,
    providerName: args.providerName,
    multimodal: args.model.multimodal,
    reasoning: args.model.reasoning,
    category: args.model.category,
  };
}

function uniqueModels(models: ModelInfo[]) {
  const seen = new Set<string>();
  return models.filter((model) => {
    if (seen.has(model.id)) return false;
    seen.add(model.id);
    return true;
  });
}

export function buildModelCatalog(args: {
  providers: ProviderConfig[];
  envProviders: PublicProviderConfig[];
  includeBuiltIns: boolean;
}): ModelInfo[] {
  const configuredModels: ModelInfo[] = args.providers
    .filter((provider) => provider.enabled)
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
    .map((provider) => {
      const recommendation = getRecommendedProviderModel(provider.defaultModel);
      return {
        id: toProviderModelId(provider),
        name: recommendation?.model.label || provider.defaultModel,
        description:
          recommendation?.model.description ||
          `Configured in Settings > Providers via ${provider.name}.`,
        provider: provider.id,
        providerName: provider.name,
        multimodal: recommendation?.model.multimodal ?? false,
        reasoning: recommendation?.model.reasoning ?? true,
        category: recommendation?.model.category || (provider.isDefault ? "flagship" : "code"),
      };
    });

  const envModels: ModelInfo[] = args.envProviders
    .filter((provider) => provider.enabled)
    .flatMap((provider) => {
      const providerId = provider.id.replace(/^env-/, "");
      const preset = getProviderPreset(providerId);
      if (!preset) return [];

      return preset.recommendedModels.map((recommended) =>
        recommendedModelInfo({
          id: `provider:${provider.id}:${recommended.id}`,
          providerId,
          providerName: provider.name,
          model: recommended,
        }),
      );
    });

  const builtInModels: ModelInfo[] = PROVIDER_PRESETS.flatMap((preset) =>
    preset.recommendedModels.map((recommended) =>
      recommendedModelInfo({
        id: recommended.id,
        providerId: preset.id,
        providerName: preset.label,
        model: recommended,
      }),
    ),
  );

  return uniqueModels([
    ...configuredModels,
    ...envModels,
    ...(args.includeBuiltIns ? builtInModels : []),
  ]);
}

/**
 * Check whether a built-in or provider-qualified model accepts image input.
 * Unknown configured models remain conservative because silently forwarding
 * images to a text-only endpoint produces provider-specific failures.
 */
export function isModelMultimodal(modelId: string | null | undefined): boolean {
  if (!modelId) return false;
  const parsed = parseProviderModelId(modelId);
  const recommended = getRecommendedProviderModel(parsed?.model || modelId);
  return recommended?.model.multimodal ?? false;
}

export async function GET(request: NextRequest) {
  if (!authorizeApiRequest(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { searchParams } = new URL(request.url);
  const includeBuiltIns = searchParams.get("includeBuiltIns") === "true";
  const providers = await readProviderSettings(request.headers.get("cookie"));
  const envProviders = getEnvProviderConnections();
  const connections = [...providers, ...envProviders].filter(provider => provider.enabled);
  const refresh = searchParams.get("refresh") === "true";
  const discovery = await Promise.all(connections.map(async provider => ({
    provider,
    result: await connectionDirectory(provider, refresh),
  })));
  const models = mergeModelDiscovery(buildModelCatalog({
    providers,
    envProviders: envProviders.map(toPublicProvider),
    includeBuiltIns,
  }), discovery);

  return NextResponse.json({
    models,
    discovery: discovery.map(({ provider, result }) => ({
      providerId: provider.id,
      providerName: provider.name,
      syncedAt: result.syncedAt,
      failed: result.failed,
    })),
  }, { headers: { "Cache-Control": "private, no-store" } });
}

export function mergeModelDiscovery(
  initial: ModelInfo[],
  discovery: Array<{ provider: ProviderConfig; result: ModelDiscovery }>,
): ModelInfo[] {
  const models = new Map(initial.map(model => [model.id, model]));
  for (const { provider, result } of discovery) {
    if (!result.syncedAt) continue;
    const listed = new Set(result.models.map(model => model.id));
    if (!result.failed) {
      for (const [id, model] of models) {
        const parsed = parseProviderModelId(id);
        if (parsed?.providerId === provider.id && !listed.has(parsed.model)) {
          models.set(id, { ...model, availability: "not-listed" });
        }
      }
    }
    for (const model of result.models) {
      const id = toProviderModelId({ id: provider.id, defaultModel: model.id });
      const known = models.get(id);
      const discovered: ModelInfo = {
        id,
        name: model.name,
        description: "",
        provider: provider.id,
        providerName: provider.name,
        multimodal: isModelMultimodal(id),
        reasoning: false,
        category: "code",
      };
      models.set(id, { ...(known ?? discovered),
        name: known && model.name === model.id ? known.name : model.name,
        ...(model.efforts ? { efforts: model.efforts, reasoning: true } : {}),
        availability: model.deprecated ? "deprecated" : undefined });
    }
  }
  return [...models.values()];
}
