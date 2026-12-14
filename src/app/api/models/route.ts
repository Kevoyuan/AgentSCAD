import { NextResponse, type NextRequest } from "next/server";

import { authorizeApiRequest } from "@/lib/auth";
import { getEnvProviderConnections, readProviderSettings, toPublicProvider } from "@/lib/provider-settings";
import { connectionDirectory } from "@/lib/public-model-directory";
import { buildModelCatalog, mergeModelDiscovery } from "@/lib/workspace-models";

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
