import { randomUUID } from "node:crypto";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { ModelRouterLanguageModel } from "@mastra/core/llm";
import { z } from "zod";
import type { ModelTarget } from "../shared/types";

type Options = Parameters<ModelRouterLanguageModel["doStream"]>[0];
type Result = Awaited<ReturnType<ModelRouterLanguageModel["doStream"]>>;
type Part = Result["stream"] extends ReadableStream<infer T> ? T : never;

function numberSetting(raw: string | undefined, fallback: number, min: number, max: number) {
  const value = Number(raw);
  return raw && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

const localLimit = numberSetting(process.env.OLLAMA_CONCURRENCY, 1, 1, 16);
const timeout = numberSetting(process.env.OPENCREWBOT_MODEL_TIMEOUT_MS, 180_000, 100, 600_000);
const retries = numberSetting(process.env.OPENCREWBOT_MODEL_RETRIES, 1, 0, 2);

export function concurrencyLimit(limit: number) {
  let active = 0;
  const queue = new Set<() => void>();
  return async function acquire(signal: AbortSignal) {
    signal.throwIfAborted();
    if (active >= limit) {
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          queue.delete(ready);
          reject(signal.reason);
        };
        const ready = () => {
          queue.delete(ready);
          signal.removeEventListener("abort", abort);
          active++;
          resolve();
        };
        queue.add(ready);
        signal.addEventListener("abort", abort, { once: true });
      });
    } else {
      active++;
    }
    return () => {
      active--;
      queue.values().next().value?.();
    };
  };
}

const shared = globalThis as typeof globalThis & { __opencrewbotOllamaSlot?: ReturnType<typeof concurrencyLimit> };
const localSlot = (shared.__opencrewbotOllamaSlot ??= concurrencyLimit(localLimit));

const ollamaChunk = z.object({
  message: z.object({
    content: z.string().optional(),
    tool_calls: z.array(z.object({
      function: z.object({ name: z.string().min(1), arguments: z.record(z.string(), z.unknown()) }),
    })).optional(),
  }).optional(),
  done: z.boolean().optional(),
  done_reason: z.string().optional(),
  prompt_eval_count: z.number().nonnegative().optional(),
  eval_count: z.number().nonnegative().optional(),
  error: z.string().optional(),
});

function ollamaMessages(prompt: Options["prompt"]) {
  return prompt.flatMap<Record<string, unknown>>((message) => {
    if (message.role === "system") return [{ role: "system", content: message.content }];
    if (message.role === "tool") {
      return message.content.map((part) => ({
        role: "tool", tool_name: part.toolName,
        content: typeof part.output.value === "string" ? part.output.value : JSON.stringify(part.output.value),
      }));
    }
    const content = message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
    const calls = message.content.flatMap((part) => part.type === "tool-call" ? [{
      function: { name: part.toolName, arguments: part.input },
    }] : []);
    return [{ role: message.role, content, ...(calls.length ? { tool_calls: calls } : {}) }];
  });
}

async function* lines(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        pending += decoder.decode();
        break;
      }
      pending += decoder.decode(value, { stream: true });
      const complete = pending.split("\n");
      pending = complete.pop() ?? "";
      for (const line of complete) if (line.trim()) yield line;
      if (pending.length > 4_000_000) throw new Error("Ollama response line exceeded its size limit.");
    }
    if (pending.trim()) yield pending;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function* ollama(model: string, options: Options): AsyncGenerator<Part> {
  const tools = options.tools?.flatMap((tool) => tool.type === "function" ? [{
    type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }] : []);
  const qwen = /^qwen3(?:[:_-]|$)/i.test(model);
  const messages = ollamaMessages(options.prompt);
  if (qwen) {
    const lastUser = messages.findLast((message) => message.role === "user");
    if (lastUser) lastUser.content = `${lastUser.content}\n/no_think`;
  }
  const base = (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/$/, "");
  const response = await fetch(`${base}/api/chat`, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    signal: options.abortSignal,
    body: JSON.stringify({
      model,
      stream: true,
      messages,
      ...(tools?.length && options.toolChoice?.type !== "none" ? { tools } : {}),
      ...(options.responseFormat?.type === "json" ? { format: options.responseFormat.schema ?? "json" } : {}),
      // Keep thinking in its own field on templates that generate it despite /no_think.
      ...(qwen ? { think: true } : {}),
      options: {
        num_predict: Math.min(options.maxOutputTokens ?? 2048, qwen ? 1536 : 2048),
        temperature: options.temperature ?? (qwen ? 0.1 : undefined),
      },
    }),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new RequestFailure(response.status);
  }
  let text = false;
  const calls: Part[] = [];
  for await (const line of lines(response.body)) {
    const chunk = ollamaChunk.parse(JSON.parse(line));
    if (chunk.error) throw new Error("Ollama reported an inference error.");
    if (chunk.message?.content) {
      if (!text) yield { type: "text-start", id: "answer" };
      text = true;
      yield { type: "text-delta", id: "answer", delta: chunk.message.content };
    }
    for (const call of chunk.message?.tool_calls ?? []) {
      calls.push({
        type: "tool-call", toolCallId: randomUUID(), toolName: call.function.name, input: JSON.stringify(call.function.arguments),
      });
    }
    if (chunk.done) {
      if (!text && calls.length === 0) throw new Error("Ollama returned no answer or tool call.");
      if (text) yield { type: "text-end", id: "answer" };
      yield* calls;
      yield {
        type: "finish", finishReason: calls.length ? "tool-calls" : chunk.done_reason === "length" ? "length" : "stop",
        usage: { inputTokens: chunk.prompt_eval_count, outputTokens: chunk.eval_count,
          totalTokens: chunk.prompt_eval_count === undefined || chunk.eval_count === undefined
            ? undefined : chunk.prompt_eval_count + chunk.eval_count },
      };
      return;
    }
  }
  throw new Error("Ollama stream ended before reporting completion.");
}

class RequestFailure extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

function upstream(target: ModelTarget) {
  if (target.provider === "nebius") {
    if (!process.env.NEBIUS_API_KEY) throw new RequestFailure(401);
    return new ModelRouterLanguageModel(`nebius/${target.model}`);
  }
  const url = process.env.OPENAI_COMPATIBLE_BASE_URL;
  if (!url) throw new RequestFailure(400);
  const endpoint = new URL(url);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new RequestFailure(400);
  }
  return createOpenAICompatible({
    name: "openai-compatible",
    baseURL: endpoint.href.replace(/\/$/, ""),
    apiKey: process.env.OPENAI_COMPATIBLE_API_KEY || undefined,
    includeUsage: true,
    supportsStructuredOutputs: true,
    fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
  }).chatModel(target.model);
}

async function* remote(target: ModelTarget, options: Options) {
  const model = upstream(target);
  const { stream } = model.specificationVersion === "v2"
    ? await model.doStream(options)
    // Mastra provides V2 options. Both adapters accept its function-tool and chat-message format.
    : await model.doStream(options as Parameters<typeof model.doStream>[0]);
  const reader = stream.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return;
      // The shared wrapper normalizes the newer SDK finish and token usage shapes.
      yield next.value as Part;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export type Attempt = ModelTarget & {
  input?: number;
  output?: number;
  latencyMs: number;
  status: "ok" | "error";
};

const jsonObject = z.record(z.string(), z.unknown());

function tokenCount(value: unknown) {
  const count = typeof value === "object" && value !== null && "total" in value ? value.total : value;
  return typeof count === "number" && Number.isFinite(count) && count >= 0 ? count : undefined;
}

function finishReason(value: unknown) {
  return typeof value === "object" && value !== null && "unified" in value ? value.unified : value;
}

export function routedModel(
  plan: ModelTarget[], structured: boolean, report: (attempt: Attempt) => void,
  invoke: (target: ModelTarget, options: Options) => AsyncGenerator<Part> =
    (target, options) => target.provider === "ollama" ? ollama(target.model, options) : remote(target, options),
) {
  async function* run(options: Options): AsyncGenerator<Part> {
    yield { type: "stream-start", warnings: [] };
    for (const target of plan) {
      for (let attempt = 0; attempt <= retries; attempt++) {
        const started = performance.now();
        const deadline = AbortSignal.timeout(timeout);
        const signal = options.abortSignal ? AbortSignal.any([options.abortSignal, deadline]) : deadline;
        let committed = false;
        let release: (() => void) | undefined;
        let usage: { input?: number; output?: number } = {};
        try {
          if (target.provider === "ollama") release = await localSlot(signal);
          let json = "";
          let complete = false;
          const request: Options = structured ? {
            ...options, abortSignal: signal, tools: undefined, toolChoice: undefined, responseFormat: { type: "json" },
          } : { ...options, abortSignal: signal };
          for await (const part of invoke(target, request)) {
            if (part.type === "error") throw part.error;
            if (part.type === "finish") {
              complete = true;
              usage = { input: tokenCount(part.usage.inputTokens), output: tokenCount(part.usage.outputTokens) };
              const reason = finishReason(part.finishReason) as Extract<Part, { type: "finish" }>["finishReason"];
              if (reason === "error" || reason === "content-filter") throw new Error("Provider could not complete this inference.");
              if (structured) {
                if (reason === "length") throw new Error("Structured reply exceeded its output limit.");
                const value = jsonObject.parse(JSON.parse(json));
                yield { type: "text-start", id: "json" };
                yield { type: "text-delta", id: "json", delta: JSON.stringify(value, null, 2) };
                yield { type: "text-end", id: "json" };
              }
              committed = true;
              report({ ...target, ...usage, latencyMs: Math.round(performance.now() - started), status: "ok" });
              yield {
                ...part,
                finishReason: reason,
                usage: {
                  inputTokens: usage.input, outputTokens: usage.output,
                  totalTokens: usage.input === undefined || usage.output === undefined ? undefined : usage.input + usage.output,
                },
              };
              break;
            }
            if (structured) {
              if (part.type === "text-delta") json += part.delta;
              if (json.length > 1_000_000) throw new Error("Structured reply exceeded its size limit.");
            } else if (part.type !== "stream-start" && part.type !== "response-metadata" && part.type !== "raw") {
              if (part.type === "text-delta" || part.type === "reasoning-delta" || part.type.startsWith("tool-")) committed = true;
              yield part;
            }
          }
          if (!complete) throw new Error("Provider returned an incomplete stream.");
          return;
        } catch (error) {
          report({ ...target, ...usage, latencyMs: Math.round(performance.now() - started), status: "error" });
          options.abortSignal?.throwIfAborted();
          if (committed) throw new Error(`${target.provider}/${target.model} failed after streaming began.`);
          const status = (error as { statusCode?: number } | null)?.statusCode ?? (error instanceof RequestFailure ? error.status : undefined);
          if (status && status < 500 && ![408, 429].includes(status)) break;
        } finally {
          release?.();
        }
      }
    }
    throw new Error(`Live inference failed for ${plan.map(({ provider, model }) => `${provider}/${model}`).join(", ")}. Check provider configuration and availability.`);
  }

  const stream = async (options: Options): Promise<Result> => {
    const cancel = new AbortController();
    const signal = options.abortSignal ? AbortSignal.any([options.abortSignal, cancel.signal]) : cancel.signal;
    const iterator = run({ ...options, abortSignal: signal });
    return {
      stream: new ReadableStream<Part>({
        async pull(controller) {
          try {
            const next = await iterator.next();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          } catch (error) {
            controller.error(error);
          }
        },
        async cancel() {
          cancel.abort();
          await iterator.return(undefined);
        },
      }),
    };
  };
  return {
    specificationVersion: "v2" as const,
    provider: plan[0].provider,
    modelId: plan[0].model,
    supportedUrls: {},
    doStream: stream,
    doGenerate: stream,
  };
}
