import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { getMimoConfig, type MimoMessage } from "@/lib/mimo";
import { getDeepSeekConfig } from "@/lib/deepseek";
import { composeStlReviewSheet } from "@/lib/tools/stl-review-views";
import { loadVisualPacket } from "./visual-review-packet";
import { runVisualTrial, visualTrialPlan, TRIAL_OUTPUT_TOKENS, TRIAL_TIMEOUT_MS } from "./visual-review-trial";

const count = z.number().int().nonnegative().optional();
const envelopeSchema = z.object({
  model: z.string().trim().min(1).optional(),
  choices: z.array(z.object({
    message: z.object({ content: z.string().nullable() }),
    finish_reason: z.string().nullable().optional(),
  })).min(1),
  usage: z.object({ prompt_tokens: count, completion_tokens: count, total_tokens: count }).nullable().optional(),
});

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      live: { type: "boolean" }, model: { type: "string" }, "max-calls": { type: "string" },
      case: { type: "string", multiple: true }, provider: { type: "string" }, compare: { type: "string" },
    },
  });
  if (positionals.length !== 2 || (!values.live && (values.model !== undefined || values["max-calls"] !== undefined ||
      values.case !== undefined || values.provider !== undefined || values.compare !== undefined))) {
    throw new Error("Usage: bun scripts/eval/run-visual-review-trial.ts packet-directory new-run-directory [--live [--provider mimo|deepseek] --model NAME --max-calls EVEN_N [--compare multi|tiled] [--case CASE_ID]...]");
  }
  const [packetDirectory, output] = positionals;
  const packet = await loadVisualPacket(packetDirectory);
  const record = async (event: unknown) => appendFile(path.join(output, "attempts.jsonl"), JSON.stringify(event) + "\n");
  const options = values.live ? (() => {
    const providerId = values.provider ?? "mimo";
    if (providerId !== "mimo" && providerId !== "deepseek") throw new Error("Expected --provider mimo or deepseek.");
    const deepSeek = providerId === "deepseek";
    const provider = deepSeek ? "DeepSeek" as const : "MiMo" as const;
    const model = values.model?.trim() ?? "";
    if (deepSeek && model !== "deepseek-flash") {
      throw new Error("The DeepSeek vision trial requires --model deepseek-flash.");
    }
    const comparisonValue = values.compare ?? "multi";
    if (comparisonValue !== "multi" && comparisonValue !== "tiled") {
      throw new Error("Expected --compare multi or tiled.");
    }
    const comparison: "multi" | "tiled" = comparisonValue;
    const maxCalls = /^[0-9]+$/.test(values["max-calls"] ?? "") ? Number(values["max-calls"]) : NaN;
    const { baseUrl, apiKey } = deepSeek ? getDeepSeekConfig() : getMimoConfig();
    if (!apiKey) throw new Error(`The explicitly enabled ${provider} trial requires ${deepSeek ? "DEEPSEEK_API_KEY" : "MIMO_API_KEY"}.`);
    return {
      mode: "live" as const, provider, model, maxCalls, caseIds: values.case, comparison, packet, record,
      composeSheet: comparison === "tiled" ? async images => {
        const sheet = await composeStlReviewSheet(images);
        const directory = path.join(output, "sheets");
        await mkdir(directory, { recursive: true });
        await writeFile(path.join(directory, `${sheet.pngSha256}.png`), sheet.png, { flag: "wx" });
        return sheet;
      } : undefined,
      async request(messages: MimoMessage[]) {
        // One HTTP attempt per budget slot, with no redirects or provider fallback.
        const response = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model, stream: false, max_tokens: TRIAL_OUTPUT_TOKENS, messages,
            ...(deepSeek ? { thinking: { type: "disabled" }, response_format: { type: "json_object" } } : {}),
          }),
          redirect: "error",
          signal: AbortSignal.timeout(TRIAL_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`${provider} returned HTTP ${response.status}.`);
        const reply = envelopeSchema.parse(await response.json());
        const usage = reply.usage;
        return {
          text: reply.choices[0].message.content ?? "",
          model: reply.model ?? null,
          finishReason: reply.choices[0].finish_reason,
          usage: usage ? { input: usage.prompt_tokens ?? null, output: usage.completion_tokens ?? null, total: usage.total_tokens ?? null } : null,
        };
      },
    };
  })() : { mode: "preflight" as const, packet, record };
  const plan = visualTrialPlan(options);
  await mkdir(output);
  await writeFile(path.join(output, "plan.json"), JSON.stringify(plan, null, 2) + "\n", { flag: "wx" });
  const report = await runVisualTrial(options);
  await writeFile(path.join(output, "results.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  console.log(`Visual trial ${report.stopReason}: ${report.callsAttempted} attempted calls, ${report.comparedCases} comparable pairs.`);
  if (report.mode === "live" && report.comparedCases * 2 !== report.callsAttempted) {
    console.error("At least one attempted pair has no comparable result. See results.json.");
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Visual trial failed.");
  process.exitCode = 1;
}
