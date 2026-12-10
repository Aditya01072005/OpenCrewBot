import { defaultModelTarget } from "./model-defaults";
import { z } from "zod";
import { MODEL_PROVIDERS, MODEL_TASKS, type Bot, type ModelProvider, type ModelTask } from "../shared/types";

const modelId = z.string().trim().min(1).max(200);
const target = z.object({ provider: z.enum(["ollama", "nebius", "compatible"]), model: modelId }).strict();
export const modelSettings = z.object({
  provider: z.enum(MODEL_PROVIDERS).optional(),
  model: modelId.optional(),
  taskModels: z.partialRecord(z.enum(MODEL_TASKS), target).optional(),
  fallbackModels: z.array(target).max(3).optional(),
});

export const globalMock = () => process.env.OPENCREWBOT_MOCK === "1";

export function isQwen3(model: string): boolean {
  return /(?:^|[/:_-])qwen3(?:[:_.-]|$)/i.test(model);
}

export function reasoningOverride(text: string): boolean | undefined {
  const command = text.match(/^\s*\/(think|no_think)(?=\s|$)|(?:^|\n)\s*\/(think|no_think)\s*$/i);
  const value = command?.[1] ?? command?.[2];
  return value === undefined ? undefined : value.toLowerCase() === "think";
}

export function botProvider(
  bot: Pick<Bot, "provider" | "model">
): ModelProvider {
  if (globalMock()) return "mock";

  if (process.env.OPENCREWBOT_CLOUD_MODE === "1") {
    return "compatible";
  }

  return bot.provider ?? "nebius";
}

export function classifyTask(text: string): ModelTask | undefined {
  if (/^\s*\/json\b|\b(?:return|output|respond with)\s+(?:only\s+)?(?:a\s+)?(?:valid\s+)?JSON\b/i.test(text)) return "structured";
  if (/\b(?:code|coding|debug|refactor|typescript|python|unit tests?)\b/i.test(text)) return "coding";
  if (/\b(?:search|research|look up|find sources|verify|fact.check)\b/i.test(text)) return "research";
}

export function explicitlyToolFree(text: string): boolean {
  return /(?:^|[.!?]\s+|\n)\s*(?:please\s+)?(?:do not use (?:any )?tools|no tools)(?=\s*(?:[.!?]|$))/i.test(text);
}

export function modelPlan(bot: Pick<Bot, "provider" | "model" | "taskModels" | "fallbackModels">, task?: ModelTask) {
  const provider = botProvider(bot);
  if (provider === "mock") return [];
  if (process.env.OPENCREWBOT_CLOUD_MODE === "1") {
    return [defaultModelTarget()];
  }
  const primary = { provider, model: bot.model };
  const routed = task && bot.taskModels?.[task];
  const targets = [...(routed ? [routed, primary] : [primary]), ...(bot.fallbackModels ?? [])];
  return targets.filter((candidate, index) => targets.findIndex((item) =>
    item.provider === candidate.provider && item.model === candidate.model) === index);
}
