import { describe, expect, setSystemTime, test } from "bun:test";

import { discoverProviderModels } from "@/lib/provider-model-discovery";
import type { ProviderConfig } from "@/lib/provider-settings";

describe("provider directory discovery", () => {
  test("coalesces requests, isolates credentials and retains the last successful directory after expiry", async () => {
    let calls = 0;
    let available = true;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        expect(new URL(request.url).pathname).toBe("/v1/models");
        calls++;
        if (!available) return new Response(null, { status: 503 });
        const id = request.headers.get("authorization") === "Bearer test-one" ? "new-text" : "other-text";
        return Response.json({ data: [
          { id, display_name: "New model" },
          { id, display_name: "New model" },
          { id: "removed", lifecycle: "retired" },
          { id: "old-text", lifecycle: "deprecated" },
          { id: "image-generator", architecture: { output_modalities: ["image"] } },
        ] });
      },
    });
    const provider: ProviderConfig = {
      id: "test-directory",
      name: "Fixture",
      type: "openai-compatible",
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey: "test-one",
      defaultModel: "configured",
      enabled: true,
      isDefault: true,
      createdAt: "",
      updatedAt: "",
    };
    const now = Date.now();
    try {
      const [first, concurrent] = await Promise.all([
        discoverProviderModels(provider), discoverProviderModels(provider),
      ]);
      expect(first).toEqual(concurrent);
      expect(first.failed).toBe(false);
      expect(first.models).toEqual([
        { id: "new-text", name: "New model", deprecated: false },
        { id: "old-text", name: "old-text", deprecated: true },
      ]);
      expect(await discoverProviderModels(provider)).toEqual(first);
      expect(calls).toBe(1);

      expect((await discoverProviderModels({ ...provider, apiKey: "test-two" })).models[0].id).toBe("other-text");
      expect(calls).toBe(2);

      setSystemTime(new Date(now + 31_000));
      available = false;
      expect(await discoverProviderModels(provider, true)).toEqual({ ...first, failed: true });
      expect(await discoverProviderModels(provider)).toEqual({ ...first, failed: true });
      expect(calls).toBe(3);

      setSystemTime(new Date(now + 25 * 60 * 60 * 1000));
      available = true;
      const recovered = await discoverProviderModels(provider);
      expect(recovered.failed).toBe(false);
      expect(recovered.syncedAt).not.toBe(first.syncedAt);
      expect(calls).toBe(4);
    } finally {
      setSystemTime();
      await server.stop(true);
    }
  });
});
