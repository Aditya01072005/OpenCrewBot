import { randomUUID } from "node:crypto";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { ModelRouterLanguageModel } from "@mastra/core/llm";
import { z } from "zod";
import type { ModelTarget } from "../shared/types";
import { isQwen3 } from "./model-routing";
import { cleanQwenValue, QwenAnswer, qwenAnswerSchema } from "./qwen-answer";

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
      function: { name: part.toolName, arguments: typeof part.input === "string" ? JSON.parse(part.input) : part.input },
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
  const forceFrame = options.providerOptions?.opencrewbot?.forceAnswerFrame === true;
  const tools = !forceFrame && options.toolChoice?.type !== "none" ? options.tools?.flatMap((tool) => tool.type === "function" ? [{
    type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }] : []) : undefined;
  const qwen = isQwen3(model);
  const think = options.providerOptions?.opencrewbot?.think === true;
  const selectGitHub = qwen && options.providerOptions?.opencrewbot?.requireGitHub === true;
  const commit = options.providerOptions?.opencrewbot?.githubCommit;
  const listCommits = selectGitHub && commit && tools?.find((tool) => tool.function.name.endsWith("_list_commits"));
  if (listCommits) {
    // The request supplied all arguments. Send the same tool-call event as
    // Ollama would; Mastra still validates, authorizes, and executes it.
    yield { type: "tool-call", toolCallId: randomUUID(), toolName: listCommits.function.name, input: JSON.stringify(commit) };
    yield { type: "finish", finishReason: "tool-calls", usage: { inputTokens: undefined, outputTokens: undefined, totalTokens: undefined } };
    return;
  }
  const framed = qwen && !selectGitHub && options.responseFormat?.type !== "json" ? new QwenAnswer() : undefined;
  const messages = ollamaMessages(options.prompt);
  const selection = selectGitHub ? {
    type: "object", required: ["name", "arguments"], additionalProperties: false,
    properties: {
      name: { type: "string", enum: tools?.map(({ function: tool }) => tool.name) ?? [] },
      arguments: { type: "object", additionalProperties: true },
    },
  } : undefined;
  if (selection) {
    if (!selection.properties.name.enum.length) throw new InferenceFailure("No permitted GitHub read tool is available.");
    const instruction = `Select exactly one GitHub tool to perform the requested read. Use exact owner, repository, branch and path from the request. For a request for the latest commit on a branch use list_commits with sha set to that branch and perPage 1. Return only a JSON object with name and arguments. Available tools:\n${JSON.stringify(tools)}`;
    if (messages[0]?.role === "system") messages[0].content = `${messages[0].content}\n${instruction}`;
    else messages.unshift({ role: "system", content: instruction });
  }
  if (framed) {
    const instruction = 'When a tool is needed, call it normally. Otherwise return only JSON with one "answer" string containing the final reply. Omit reasoning and thinking tags.';
    if (messages[0]?.role === "system") messages[0].content = `${messages[0].content}\n${instruction}`;
    else messages.unshift({ role: "system", content: instruction });
  }
  if (qwen) {
    const lastUser = messages.findLast((message) => message.role === "user");
    if (lastUser && think !== true) lastUser.content = `${lastUser.content}\n/no_think`;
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
      ...(tools?.length && !selection ? { tools } : {}),
      // Ollama's grammar can suppress native tool calls. Use it on answer-only
      // requests, including recovery from an unframed response with no tool call.
      ...(selection ? { format: selection } : framed && !tools?.length ? { format: qwenAnswerSchema }
        : options.responseFormat?.type === "json" ? { format: options.responseFormat.schema ?? "json" } : {}),
      // Keep thinking separate on Qwen unless the caller requests a direct response.
      ...(qwen || options.providerOptions?.opencrewbot?.think === false ? { think } : {}),
      options: {
        num_predict: Math.min(options.maxOutputTokens ?? 2048, selectGitHub ? 320 : qwen ? 1536 : 2048),
        temperature: options.temperature ?? (qwen ? 0.1 : undefined),
      },
    }),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new RequestFailure(response.status);
  }
  let text = false;
  let selected = "";
  const calls: Part[] = [];
  for await (const line of lines(response.body)) {
    const chunk = ollamaChunk.parse(JSON.parse(line));
    if (chunk.error) throw new InferenceFailure("Ollama reported an inference error. Check its server log.");
    // Ollama's separate message.thinking is intentionally excluded by the schema.
    const content = chunk.message?.content;
    if (selection && content) {
      selected += content;
      if (selected.length > 16_384) throw new InferenceFailure("GitHub tool selection exceeded its size limit.");
    }
    const answer = !selection && content && (framed ? framed.push(content) : content);
    if (answer) {
      if (!text) yield { type: "text-start", id: "answer" };
      text = true;
      yield { type: "text-delta", id: "answer", delta: answer };
    }
    for (const call of chunk.message?.tool_calls ?? []) {
      if (forceFrame || selection) throw new InferenceFailure("Unexpected native tool call in structured output.");
      calls.push({
        type: "tool-call", toolCallId: randomUUID(), toolName: call.function.name, input: JSON.stringify(call.function.arguments),
      });
    }
    if (chunk.done) {
      if (selection) {
        let call: { name: string; arguments: Record<string, unknown> };
        try {
          call = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()) }).strict().parse(JSON.parse(selected));
        } catch {
          throw new InferenceFailure("Ollama did not select a GitHub read tool.");
        }
        if (!tools?.some((tool) => tool.function.name === call.name)) throw new InferenceFailure("Ollama selected an unavailable GitHub tool.");
        calls.push({ type: "tool-call", toolCallId: randomUUID(), toolName: call.name, input: JSON.stringify(call.arguments) });
      }
      if (framed && (text || calls.length === 0) && !framed.complete()) {
        throw new UnframedAnswer("Qwen did not return a complete framed answer.");
      }
      if (!text && calls.length === 0) throw new InferenceFailure("Ollama returned no answer or tool call.");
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
  throw new InferenceFailure("Ollama stream ended before reporting completion.");
}

class InferenceFailure extends Error {}
class UnframedAnswer extends InferenceFailure {}

class RequestFailure extends InferenceFailure {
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
    supportsStructuredOutputs:
      process.env.OPENCREWBOT_CLOUD_MODE !== "1",
    fetch: (input, init) => {
      if (
        process.env.OPENCREWBOT_CLOUD_MODE === "1" &&
        typeof init?.body === "string"
      ) {
        const body = JSON.parse(init.body);
        if (Array.isArray(body.messages)) {
          for (const message of body.messages) {
            if (message.role === "assistant") {
              delete message.reasoning_content;
            }
          }

          init = {
            ...init,
            body:JSON.stringify(body),
          };
        }

        console.info("[Cloud inference]", {
          model: body.model,
          reasoning_effort: body.reasoning_effort,
          max_tokens: body.max_tokens,
          max_completion_tokens: body.max_completion_tokens,
        });
      }

      return fetch(input, { ...init, redirect: "error" })
       .then(async (response) => {
        if (
          process.env.OPENCREWBOT_CLOUD_MODE === "1" &&
          !response.ok
        ) {
          const errorBody = await response.clone().json().catch(() => null);
          console.error("[Cloud inference error]", {
            status: response.status,
            code: errorBody?.error?.code,
            type: errorBody?.error?.type,
            message: errorBody?.error?.message,
          });
        }

        return response;
      });
    },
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
  queueMs?: number;
  firstOutputMs?: number;
  error?: string;
  status: "ok" | "error";
};

const jsonObject = z.record(z.string(), z.unknown());
const answerEnvelope = z.object({ answer: z.string().refine((answer) => Boolean(answer.trim())) });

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
  onPhase?: (phase: "waiting-for-model" | "generating" | "receiving-output") => void,
) {
  async function* run(options: Options): AsyncGenerator<Part> {
    yield { type: "stream-start", warnings: [] };
    const verifiedAnswer = options.providerOptions?.opencrewbot?.verifiedAnswer;
    if (typeof verifiedAnswer === "string") {
      yield { type: "text-start", id: "verified" };
      yield { type: "text-delta", id: "verified", delta: verifiedAnswer };
      yield { type: "text-end", id: "verified" };
      yield { type: "finish", finishReason: "stop", usage: { inputTokens: undefined, outputTokens: undefined, totalTokens: undefined } };
      return;
    }
    const call = options.providerOptions?.opencrewbot?.directCall;
    if (call && typeof call === "object" && "name" in call && typeof call.name === "string" && "args" in call) {
      if (!options.tools?.some((tool) => tool.type === "function" && tool.name === call.name)) {
        throw new InferenceFailure("The selected connected read is unavailable.");
      }
      yield { type: "tool-call", toolCallId: randomUUID(), toolName: call.name, input: JSON.stringify(call.args) };
      yield { type: "finish", finishReason: "tool-calls", usage: { inputTokens: undefined, outputTokens: undefined, totalTokens: undefined } };
      return;
    }
    let lastError = "";
    for (const target of plan) {
      let forceAnswerFrame = false;
      for (let attempt = 0; attempt <= retries; attempt++) {
        const started = performance.now();
        const withTimeout = () => options.abortSignal
          ? AbortSignal.any([options.abortSignal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
        let signal = withTimeout();
        let queueMs: number | undefined;
        let requestStarted: number | undefined;
        let firstOutputMs: number | undefined;
        let committed = false;
        let release: (() => void) | undefined;
        let usage: { input?: number; output?: number } = {};
        try {
          if (target.provider === "ollama") {
            onPhase?.("waiting-for-model");
            release = await localSlot(signal);
            queueMs = Math.round(performance.now() - started);
            signal = withTimeout();
          }
          requestStarted = performance.now();
          onPhase?.("generating");
          let json = "";
          let complete = false;
          const envelope = !structured && target.provider === "ollama" && options.providerOptions?.opencrewbot?.answerEnvelope === true;
          const request: Options = { ...options, abortSignal: signal };
          if (process.env.OPENCREWBOT_CLOUD_MODE === "1") {
            request.maxOutputTokens = Math.min(
              Math.max(options.maxOutputTokens ?? 2048,3072),
              4096
            );

            request.providerOptions = {
              ...request.providerOptions,
              openaiCompatible: {
                ...request.providerOptions?.openaiCompatible,
                reasoningEffort: "low",
              },
            };
          }

          if (forceAnswerFrame) request.providerOptions = {
            ...request.providerOptions,
            opencrewbot: {
              ...request.providerOptions?.opencrewbot,
              forceAnswerFrame,
            },
          };
          if (structured || envelope) {
            request.tools = undefined;
            request.toolChoice = undefined;
            request.responseFormat = envelope
              ? { type: "json", schema: {
                type: "object", required: ["answer"], additionalProperties: false, properties: { answer: { type: "string" } },
              } }
              : options.responseFormat?.type === "json" ? options.responseFormat : { type: "json" };
          }
          if (envelope) {
            const instruction = "Put only the deliverable in the JSON answer field. Omit all reasoning and commentary.";
            const [first, ...rest] = options.prompt;
            request.prompt = first?.role === "system"
              ? [{ ...first, content: `${first.content}\n${instruction}` }, ...rest]
              : [{ role: "system", content: instruction }, ...options.prompt];
          }
          for await (const part of invoke(target, request)) {
            if (isQwen3(target.model) && part.type.startsWith("reasoning-")) continue;
            if (firstOutputMs === undefined && (part.type === "text-delta" || part.type === "tool-call")) {
              firstOutputMs = Math.round(performance.now() - requestStarted);
              if (part.type === "text-delta") onPhase?.("receiving-output");
            }
            if (part.type === "error") throw part.error;
            if (part.type === "finish") {
              complete = true;
              usage = { input: tokenCount(part.usage.inputTokens), output: tokenCount(part.usage.outputTokens) };
              const reason = finishReason(part.finishReason) as Extract<Part, { type: "finish" }>["finishReason"];
              if (reason === "error" || reason === "content-filter") throw new Error("Provider could not complete this inference.");
              if (reason === "length" && (structured || options.providerOptions?.opencrewbot?.requireComplete)) {
                throw new InferenceFailure("The response reached its output token limit.");
              }
              if (structured || envelope) {
                let text: string;
                try {
                  const parsed: unknown = JSON.parse(json);
                  const value = isQwen3(target.model) ? cleanQwenValue(parsed) : parsed;
                  text = envelope ? answerEnvelope.parse(value).answer : JSON.stringify(jsonObject.parse(value), null, 2);
                } catch { throw new InferenceFailure("The model returned invalid JSON."); }
                yield { type: "text-start", id: "json" };
                yield { type: "text-delta", id: "json", delta: text };
                yield { type: "text-end", id: "json" };
              }
              committed = true;
              report({ ...target, ...usage, queueMs, firstOutputMs, latencyMs: Math.round(performance.now() - started), status: "ok" });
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
            if (structured || envelope) {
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
          const status = (error as { statusCode?: number } | null)?.statusCode ?? (error instanceof RequestFailure ? error.status : undefined);
          lastError = options.abortSignal?.aborted ? "Inference cancelled."
            : signal.aborted ? requestStarted === undefined ? "Timed out waiting for a local Ollama slot." : "Model request timed out."
              : status ? `HTTP ${status}${status === 404 && target.provider === "ollama" ? " (check that the model is installed)" : ""}.`
                : error instanceof InferenceFailure ? error.message
                  : error instanceof TypeError ? "Could not connect to the model provider." : "The provider returned an incomplete or invalid response.";
          report({ ...target, ...usage, queueMs, firstOutputMs, latencyMs: Math.round(performance.now() - started), status: "error", error: lastError });
          options.abortSignal?.throwIfAborted();
          if (committed) throw new Error(`${target.provider}/${target.model} failed after streaming began. ${lastError}`);
          if (error instanceof UnframedAnswer) forceAnswerFrame = true;
          if (status && status < 500 && ![408, 429].includes(status)) break;
        } finally {
          release?.();
        }
      }
    }
    throw new Error(`Live inference failed for ${plan.map(({ provider, model }) => `${provider}/${model}`).join(", ")}. ${lastError}`);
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
