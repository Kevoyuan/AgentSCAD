import {
  createMimoChatCompletion,
  getMimoConfig,
  MIMO_DEFAULT_MODEL,
  type MimoMessage,
} from "@/lib/mimo";
import { createDeepSeekChatCompletion } from "@/lib/deepseek";
import {
  createOpenRouterChatCompletion,
  isOpenRouterModel,
} from "@/lib/openrouter";
import { parseJsonObject } from "@/lib/harness/structured-output";
import {
  createProviderChatCompletion,
  findProviderForModel,
  type ProviderConfig,
} from "@/lib/provider-settings";
import {
  readOpenAiCompatibleStream,
  type StreamedCompletion,
} from "@/lib/tools/model-stream";
import {
  createModelRequestSignal,
  getModelRequestTimeoutMs,
  ModelRequestError,
  normalizeModelRequestError,
  createControlledSnippet,
  jobEffort,
  countLlmCall,
  type ModelErrorEvidence,
} from "@/lib/model-runtime";

export interface ModelRouterRequest {
  messages: MimoMessage[];
  model?: string;
  stream?: boolean;
  preferMimo?: boolean;
  signal?: AbortSignal;
  /** Explicit ephemeral provider for bounded local trials, never persisted. */
  providerOverride?: ProviderConfig;
  maxOutputTokens?: number;
  reasoningEffort?: import("@/lib/reasoning-effort").ReasoningEffort;
}

export interface ModelCompletionResponse {
  content: string;
  model: string;
  provider: string;
  finishReason?: string;
  responseLength: number;
  rawSnippet: string;
  reasoningContent?: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    reasoningTokens?: number;
    /** DeepSeek disk-cache hit tokens. */
    promptCacheHitTokens?: number;
    /** DeepSeek disk-cache miss tokens. */
    promptCacheMissTokens?: number;
    /** OpenAI-compatible prompt_tokens_details.cached_tokens. */
    cachedPromptTokens?: number;
  };
}

export function unpackProviderChatCompletionDetailed(
  result: unknown,
  providerLabel = "Model provider",
  fallbackModel?: string,
): ModelCompletionResponse {
  if (typeof result === "string" && result.trim()) {
    const raw = result.trim();
    return {
      content: raw,
      model: fallbackModel || "unknown",
      provider: providerLabel,
      finishReason: "stop",
      responseLength: raw.length,
      rawSnippet: createControlledSnippet(raw),
    };
  }

  if (!result || typeof result !== "object") {
    throw new ModelRequestError(
      "LLM_UNAVAILABLE",
      `${providerLabel} returned an empty or invalid response.`,
      true,
      {
        evidence: {
          provider: providerLabel,
          model: fallbackModel,
          responseLength: 0,
        },
      },
    );
  }

  const res = result as Record<string, unknown>;
  const resolvedModel = typeof res.model === "string" && res.model.trim()
    ? res.model.trim()
    : (fallbackModel || "unknown");

  let usage: ModelErrorEvidence["usage"] = undefined;
  if (res.usage && typeof res.usage === "object") {
    const u = res.usage as Record<string, unknown>;
    const promptDetails = u.prompt_tokens_details as Record<string, unknown> | undefined;
    const completionDetails = u.completion_tokens_details as Record<string, unknown> | undefined;
    usage = {
      promptTokens: typeof u.prompt_tokens === "number" ? u.prompt_tokens : undefined,
      completionTokens: typeof u.completion_tokens === "number" ? u.completion_tokens : undefined,
      totalTokens: typeof u.total_tokens === "number" ? u.total_tokens : undefined,
      reasoningTokens: typeof completionDetails?.reasoning_tokens === "number"
        ? completionDetails.reasoning_tokens
        : undefined,
      promptCacheHitTokens: typeof u.prompt_cache_hit_tokens === "number"
        ? u.prompt_cache_hit_tokens
        : undefined,
      promptCacheMissTokens: typeof u.prompt_cache_miss_tokens === "number"
        ? u.prompt_cache_miss_tokens
        : undefined,
      cachedPromptTokens: typeof promptDetails?.cached_tokens === "number"
        ? promptDetails.cached_tokens
        : undefined,
    };
  }

  if (res.error && typeof res.error === "object") {
    const errObj = res.error as Record<string, unknown>;
    const errMsg = typeof errObj.message === "string" ? errObj.message : JSON.stringify(res.error);
    const code = String(errObj.code || "");
    const status = (errObj as { status?: number }).status;
    const evidence: ModelErrorEvidence = {
      model: resolvedModel,
      provider: providerLabel,
      rawSnippet: createControlledSnippet(errMsg),
      usage,
    };

    if (code === "invalid_api_key" || status === 401 || status === 403) {
      throw new ModelRequestError(
        "LLM_AUTH_ERROR",
        `${providerLabel} authentication failed: ${errMsg}`,
        false,
        { evidence },
      );
    }
    if (code === "rate_limit_exceeded" || status === 429) {
      throw new ModelRequestError(
        "LLM_RATE_LIMITED",
        `${providerLabel} rate limited: ${errMsg}`,
        true,
        { evidence },
      );
    }
    throw new ModelRequestError(
      "LLM_UNAVAILABLE",
      `${providerLabel} request failed: ${errMsg}`,
      true,
      { evidence },
    );
  }

  if (Array.isArray(res.choices) && res.choices.length > 0) {
    const choice = res.choices[0] as Record<string, unknown>;
    const finishReason = typeof choice.finish_reason === "string" ? choice.finish_reason : undefined;
    const message = choice.message as Record<string, unknown> | undefined;

    let contentStr: string | null = null;

    if (typeof message?.content === "string") {
      contentStr = message.content;
    } else if (Array.isArray(message?.content)) {
      const textParts = (message.content as Record<string, unknown>[])
        .filter((part) => part?.type === "text" && typeof part?.text === "string")
        .map((part) => part.text as string);
      contentStr = textParts.join("\n");
    } else if (typeof choice.text === "string") {
      contentStr = choice.text;
    } else if (typeof (choice.delta as Record<string, unknown> | undefined)?.content === "string") {
      contentStr = (choice.delta as Record<string, unknown>).content as string;
    }

    const reasoningContent = typeof message?.reasoning_content === "string" && message.reasoning_content.trim()
      ? message.reasoning_content.trim()
      : undefined;

    const trimmedContent = contentStr?.trim() || "";

    if (trimmedContent) {
      return {
        content: contentStr!,
        model: resolvedModel,
        provider: providerLabel,
        finishReason,
        responseLength: contentStr!.length,
        rawSnippet: createControlledSnippet(contentStr!),
        reasoningContent,
        usage,
      };
    }

    // If content is empty but reasoning_content exists, use reasoningContent as content
    if (reasoningContent) {
      return {
        content: reasoningContent,
        model: resolvedModel,
        provider: providerLabel,
        finishReason,
        responseLength: reasoningContent.length,
        rawSnippet: createControlledSnippet(reasoningContent),
        reasoningContent,
        usage,
      };
    }

    const evidence: ModelErrorEvidence = {
      model: resolvedModel,
      provider: providerLabel,
      finishReason,
      responseLength: 0,
      usage,
    };

    if (finishReason === "length") {
      throw new ModelRequestError(
        "LLM_OUTPUT_TRUNCATED",
        `${providerLabel} output was truncated before completion (finish_reason: length).`,
        true,
        { evidence },
      );
    }

    if (finishReason === "content_filter" || finishReason === "refusal") {
      throw new ModelRequestError(
        "LLM_UNAVAILABLE",
        `${providerLabel} request was filtered or refused by safety rules (finish_reason: ${finishReason}).`,
        false,
        { evidence },
      );
    }

    throw new ModelRequestError(
      "LLM_EMPTY_RESPONSE",
      `${providerLabel} returned an empty message (finish_reason: ${finishReason || "unknown"}).`,
      true,
      { evidence },
    );
  }

  if (typeof res.output === "string" && res.output.trim()) {
    const raw = res.output.trim();
    return {
      content: raw,
      model: resolvedModel,
      provider: providerLabel,
      finishReason: "stop",
      responseLength: raw.length,
      rawSnippet: createControlledSnippet(raw),
      usage,
    };
  }
  if (typeof res.text === "string" && res.text.trim()) {
    const raw = res.text.trim();
    return {
      content: raw,
      model: resolvedModel,
      provider: providerLabel,
      finishReason: "stop",
      responseLength: raw.length,
      rawSnippet: createControlledSnippet(raw),
      usage,
    };
  }

  throw new ModelRequestError(
    "LLM_EMPTY_RESPONSE",
    `${providerLabel} returned no output content or choices.`,
    true,
    {
      evidence: {
        model: resolvedModel,
        provider: providerLabel,
        responseLength: 0,
        usage,
      },
    },
  );
}

export function unpackProviderChatCompletionResponse(
  result: unknown,
  providerLabel = "Model provider",
  fallbackModel?: string,
): string {
  return unpackProviderChatCompletionDetailed(result, providerLabel, fallbackModel).content;
}

/** Convert an accumulated SSE stream into the same shape as a JSON completion. */
export function toModelCompletionResponseFromStream(
  streamed: StreamedCompletion,
  providerLabel = "Model provider",
  fallbackModel?: string,
): ModelCompletionResponse {
  const resolvedModel = streamed.model || fallbackModel || "unknown";
  const reasoningContent = streamed.reasoningContent?.trim() || undefined;
  const content = streamed.content;
  const trimmedContent = content.trim();

  if (!trimmedContent) {
    const evidence: ModelErrorEvidence = {
      model: resolvedModel,
      provider: providerLabel,
      finishReason: streamed.finishReason,
      responseLength: 0,
      usage: streamed.usage,
    };

    // Mirror the non-streaming path: a provider that returned only hidden
    // reasoning still gets a chance at the repair/format-correction flow.
    if (reasoningContent) {
      return {
        content: reasoningContent,
        model: resolvedModel,
        provider: providerLabel,
        finishReason: streamed.finishReason,
        responseLength: reasoningContent.length,
        rawSnippet: createControlledSnippet(reasoningContent),
        reasoningContent,
        usage: streamed.usage,
      };
    }

    if (streamed.finishReason === "length") {
      throw new ModelRequestError(
        "LLM_OUTPUT_TRUNCATED",
        `${providerLabel} output was truncated before completion (finish_reason: length).`,
        true,
        { evidence },
      );
    }
    if (streamed.finishReason === "content_filter" || streamed.finishReason === "refusal") {
      throw new ModelRequestError(
        "LLM_UNAVAILABLE",
        `${providerLabel} request was filtered or refused by safety rules (finish_reason: ${streamed.finishReason}).`,
        false,
        { evidence },
      );
    }
    throw new ModelRequestError(
      "LLM_EMPTY_RESPONSE",
      `${providerLabel} returned an empty message (finish_reason: ${streamed.finishReason || "unknown"}).`,
      true,
      { evidence },
    );
  }

  return {
    content,
    model: resolvedModel,
    provider: providerLabel,
    finishReason: streamed.finishReason,
    responseLength: content.length,
    rawSnippet: createControlledSnippet(content),
    ...(reasoningContent ? { reasoningContent } : {}),
    ...(streamed.usage ? { usage: streamed.usage } : {}),
  };
}

/**
 * Read one provider response, accepting either a live SSE stream or a plain JSON
 * body (a provider may ignore `stream: true`). Streaming keeps the connection
 * active during multi-minute CAD generations; see model-stream.ts.
 */
export async function readModelCompletionResponse(
  response: Response,
  options: {
    stream: boolean;
    providerLabel: string;
    fallbackModel?: string;
    signal?: AbortSignal;
  },
): Promise<ModelCompletionResponse> {
  const contentType = response.headers.get("content-type") ?? "";
  const isEventStream = /text\/event-stream/i.test(contentType);

  if (!options.stream || !isEventStream) {
    const result = await response.json();
    return unpackProviderChatCompletionDetailed(
      result,
      options.providerLabel,
      options.fallbackModel,
    );
  }

  const streamed = await readOpenAiCompatibleStream(response, {
    provider: options.providerLabel,
    model: options.fallbackModel,
    signal: options.signal,
  });
  return toModelCompletionResponseFromStream(
    streamed,
    options.providerLabel,
    options.fallbackModel,
  );
}

export function hasImageInput(messages: MimoMessage[]): boolean {
  return messages.some((message) =>
    Array.isArray(message.content)
    && message.content.some((part) => part.type === "image_url"),
  );
}

function waitForModel<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new DOMException("Model request timed out", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new DOMException("Model request timed out", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

export async function createChatCompletionDetailed({
  messages,
  model,
  stream = false,
  preferMimo = true,
  signal,
  providerOverride,
  maxOutputTokens,
  reasoningEffort,
}: ModelRouterRequest): Promise<ModelCompletionResponse> {
  if (maxOutputTokens !== undefined && (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 393216)) {
    throw new Error("maxOutputTokens must be an integer between 1 and 393216");
  }
  // Single accounting point for `Job.llmCallCount`. Every model call in the
  // product reaches this function, so counting here keeps the metric complete
  // without threading counters through five different return types.
  countLlmCall();
  const timeoutMs = getModelRequestTimeoutMs();
  const requestSignal = createModelRequestSignal(signal, timeoutMs);
  const startedAt = Date.now();
  let requestedModel = model;
  let requestedProvider: string | undefined;

  try {
    const configuredProvider = providerOverride
      ? { provider: providerOverride, model: model || providerOverride.defaultModel }
      : await findProviderForModel(model);
    if (configuredProvider) {
      requestedProvider = configuredProvider.provider.name;
      requestedModel = configuredProvider.model;
      const providerResponse = await createProviderChatCompletion({
        provider: configuredProvider.provider,
        model: configuredProvider.model,
        messages,
        stream,
        signal: requestSignal,
        maxOutputTokens,
        reasoningEffort: reasoningEffort ?? (providerOverride ? undefined : jobEffort(model)),
      });
      const completion = await readModelCompletionResponse(providerResponse, {
        stream,
        providerLabel: configuredProvider.provider.name,
        fallbackModel: configuredProvider.model,
        signal: requestSignal,
      });
      if (maxOutputTokens !== undefined && completion.finishReason === "length") {
        throw new ModelRequestError("LLM_OUTPUT_TRUNCATED", "Bounded model response exhausted its output limit; partial reasoning or code is not a complete artifact.", false, {
          evidence: { model: completion.model, provider: completion.provider, finishReason: completion.finishReason, usage: completion.usage, responseLength: completion.responseLength },
        });
      }
      return completion;
    }

    if (maxOutputTokens !== undefined || reasoningEffort !== undefined) throw new Error("A bounded or effort-controlled completion requires a configured or explicit provider");

    if (isOpenRouterModel(model)) {
      const openRouterResponse = await createOpenRouterChatCompletion({
        model,
        messages,
        stream,
        signal: requestSignal,
      });
      return readModelCompletionResponse(openRouterResponse, {
        stream,
        providerLabel: "OpenRouter",
        fallbackModel: model,
        signal: requestSignal,
      });
    }

    if (model?.startsWith("deepseek-")) {
      const deepSeekResponse = await createDeepSeekChatCompletion({
        model,
        messages,
        stream,
        signal: requestSignal,
      });
      return readModelCompletionResponse(deepSeekResponse, {
        stream,
        providerLabel: "DeepSeek",
        fallbackModel: model,
        signal: requestSignal,
      });
    }

    if (preferMimo && getMimoConfig().enabled) {
      const selectedModel = model || process.env.MIMO_MODEL || MIMO_DEFAULT_MODEL;
      const mimoResponse = await createMimoChatCompletion({
        model: selectedModel,
        messages,
        stream,
        signal: requestSignal,
      });
      return readModelCompletionResponse(mimoResponse, {
        stream,
        providerLabel: "MiMo",
        fallbackModel: selectedModel,
        signal: requestSignal,
      });
    }

    if (hasImageInput(messages)) {
      throw new Error(
        "Visual requests require a configured multimodal provider; text-only fallback is disabled",
      );
    }

    const ZAIModule = await import("z-ai-web-dev-sdk");
    const ZAI = ZAIModule.default;
    const zai = await waitForModel(ZAI.create(), requestSignal);

    const result = await waitForModel(zai.chat.completions.create({
      messages: messages.map((message) => ({
        role:
          message.role === "system" || message.role === "assistant"
            ? message.role
            : "user",
        content:
          typeof message.content === "string"
            ? message.content
            : message.content
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n"),
      })),
      // The fallback SDK does not expose an OpenAI-compatible SSE body here;
      // keep its response shape non-streaming.
      stream: false,
    }), requestSignal);

    return unpackProviderChatCompletionDetailed(result, "Fallback provider", "zai-default");
  } catch (error) {
    const normalized = normalizeModelRequestError(error, timeoutMs);
    throw new ModelRequestError(normalized.code, normalized.message, normalized.retryable, {
      cause: normalized,
      evidence: {
        model: requestedModel, provider: requestedProvider,
        ...normalized.evidence, elapsedMs: Date.now() - startedAt,
      },
    });
  }
}

export async function createChatCompletionWithFallback(
  request: ModelRouterRequest
): Promise<string> {
  const detailed = await createChatCompletionDetailed(request);
  return detailed.content;
}

export async function callModelText(request: ModelRouterRequest): Promise<string> {
  return createChatCompletionWithFallback(request);
}

export async function callModelJson<T>(
  request: ModelRouterRequest,
  fallback: T
): Promise<T> {
  const text = await callModelText(request);
  return parseJsonObject<T>(text, fallback);
}
