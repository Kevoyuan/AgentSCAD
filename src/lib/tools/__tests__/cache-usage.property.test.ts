import { describe, test } from "bun:test";
import { unpackProviderChatCompletionDetailed } from "../model-router";
import { expectProperty, integer, runProperty } from "@/lib/testing/property";

describe("DeepSeek cache usage parsing properties", () => {
  test("cache hit, miss and cached-prompt fields survive round-trip parsing", () => {
    runProperty("cache usage", 400, (rng) => {
      const prompt = integer(rng, 0, 200_000);
      const hit = integer(rng, 0, prompt);
      const miss = prompt - hit;
      const cached = integer(rng, 0, prompt);
      const completion = integer(rng, 0, 50_000);
      return { prompt, hit, miss, cached, completion };
    }, ({ prompt, hit, miss, cached, completion }) => {
      const parsed = unpackProviderChatCompletionDetailed({
        model: "deepseek-flash",
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: prompt,
          completion_tokens: completion,
          total_tokens: prompt + completion,
          prompt_cache_hit_tokens: hit,
          prompt_cache_miss_tokens: miss,
          prompt_tokens_details: { cached_tokens: cached },
        },
      }, "DeepSeek", "deepseek-flash");
      expectProperty(parsed.usage?.promptTokens === prompt, "prompt tokens must round-trip");
      expectProperty(parsed.usage?.completionTokens === completion, "completion tokens must round-trip");
      expectProperty(parsed.usage?.promptCacheHitTokens === hit, "cache hit tokens must round-trip");
      expectProperty(parsed.usage?.promptCacheMissTokens === miss, "cache miss tokens must round-trip");
      expectProperty(parsed.usage?.cachedPromptTokens === cached, "cached prompt tokens must round-trip");
      expectProperty((parsed.usage?.promptCacheHitTokens ?? 0) >= 0, "cache hit tokens cannot be negative");
      expectProperty((parsed.usage?.promptCacheMissTokens ?? 0) >= 0, "cache miss tokens cannot be negative");
    });
  });

  test("inconsistent provider cache accounting is preserved, not clamped", () => {
    runProperty("cache inconsistency", 200, (rng) => {
      const prompt = integer(rng, 0, 100);
      const hit = integer(rng, prompt + 1, prompt + 100);
      const miss = integer(rng, 0, 100);
      return { prompt, hit, miss };
    }, ({ prompt, hit, miss }) => {
      const parsed = unpackProviderChatCompletionDetailed({
        model: "deepseek-flash",
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: prompt,
          completion_tokens: 1,
          total_tokens: prompt + 1,
          prompt_cache_hit_tokens: hit,
          prompt_cache_miss_tokens: miss,
        },
      }, "DeepSeek", "deepseek-flash");
      expectProperty(parsed.usage?.promptCacheHitTokens === hit, "provider hit value must be preserved");
      expectProperty(parsed.usage?.promptCacheMissTokens === miss, "provider miss value must be preserved");
      expectProperty((hit + miss) > prompt, "the parser must not invent a clamp the provider did not send");
    });
  });

  test("missing cache fields remain absent rather than becoming fabricated numbers", () => {
    runProperty("cache absence", 200, (rng) => {
      const prompt = integer(rng, 0, 10_000);
      return { prompt };
    }, ({ prompt }) => {
      const parsed = unpackProviderChatCompletionDetailed({
        model: "deepseek-flash",
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: prompt, completion_tokens: 1, total_tokens: prompt + 1 },
      }, "DeepSeek", "deepseek-flash");
      expectProperty(parsed.usage?.promptCacheHitTokens === undefined, "missing hit field must stay undefined");
      expectProperty(parsed.usage?.promptCacheMissTokens === undefined, "missing miss field must stay undefined");
      expectProperty(parsed.usage?.cachedPromptTokens === undefined, "missing cached field must stay undefined");
    });
  });
});
