import { createServer } from "node:http";
import assert from "node:assert/strict";
import test from "node:test";
process.env.OPENCREWBOT_MOCK = "0";
process.env.OPENCREWBOT_MODEL_RETRIES = "1";
const { classifyTask, explicitlyToolFree, modelPlan, modelSettings } = await import("../src/lib/server/model-routing.ts");
const { concurrencyLimit, routedModel } = await import("../src/lib/server/inference.ts");

const local = { provider: "ollama", model: "qwen3:4b" };
const cloud = { provider: "compatible", model: "custom" };

test("legacy models remain Nebius and task routes precede deduplicated live fallbacks", () => {
  assert.deepEqual(modelPlan({ model: "legacy" }), [{ provider: "nebius", model: "legacy" }]);
  assert.equal(classifyTask("Return JSON with a summary of this code"), "structured");
  assert.equal(classifyTask("Please verify the claim"), "research");
  assert.equal(classifyTask("Debug this TypeScript"), "coding");
  assert.equal(classifyTask("Hello there"), undefined);
  assert.equal(explicitlyToolFree("Draft a reply. Do not use tools."), true);
  assert.equal(explicitlyToolFree('Explain the phrase "do not use tools".'), false);
  assert.deepEqual(modelPlan({ ...local, taskModels: { coding: cloud }, fallbackModels: [cloud, local] }, "coding"), [cloud, local]);
  assert.deepEqual(modelPlan({ ...local, provider: "mock", fallbackModels: [cloud] }), []);
  assert.equal(modelSettings.safeParse({ fallbackModels: [{ provider: "mock", model: "mock" }] }).success, false);
});

test("local concurrency is bounded and cancelled waiters leave the queue", async () => {
  const acquire = concurrencyLimit(1);
  const slot = await acquire(new AbortController().signal);
  const abort = new AbortController();
  const cancelled = acquire(abort.signal);
  let admitted = false;
  const next = acquire(new AbortController().signal).then((release) => {
    admitted = true;
    return release;
  });
  abort.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(admitted, false);
  slot();
  (await next)();
  assert.equal(admitted, true);
});

const finish = { type: "finish", finishReason: "stop", usage: { inputTokens: 11, outputTokens: 8, totalTokens: 19 } };
async function collect(model) {
  const { stream } = await model.doStream({ prompt: [] });
  const parts = [];
  for await (const part of stream) parts.push(part);
  return parts;
}

test("structured replies validate before streaming and invalid JSON uses a bounded live fallback", async () => {
  const attempts = [];
  const model = routedModel([local, cloud], true, (item) => attempts.push(item), async function* (target, options) {
    assert.deepEqual(options.responseFormat, { type: "json" });
    assert.equal(options.tools, undefined);
    yield { type: "text-delta", id: "text", delta: target === local ? '["not an object"]' : '{"ok":true}' };
    yield finish;
  });
  const parts = await collect(model);
  assert.equal(parts.filter((part) => part.type === "text-delta").length, 1);
  assert.deepEqual(JSON.parse(parts.find((part) => part.type === "text-delta").delta), { ok: true });
  assert.deepEqual(attempts.map(({ model, status, input }) => [model, status, input]), [
    [local.model, "error", 11], [local.model, "error", 11], [cloud.model, "ok", 11],
  ]);
});

test("a provider error after visible output does not retry or start another model", async () => {
  const attempts = [];
  const model = routedModel([local, cloud], false, (item) => attempts.push(item), async function* () {
    yield { type: "text-delta", id: "text", delta: "partial" };
    throw new Error("connection lost");
  });
  await assert.rejects(collect(model), /failed after streaming began/);
  assert.equal(attempts.length, 1);
});

test("a tool-free Ollama answer is unwrapped without modifying requested whitespace", async () => {
  const answer = "  indented\nsecond line\n";
  const attempts = [];
  const model = routedModel([local], false, (item) => attempts.push(item), async function* (_target, options) {
    assert.deepEqual(options.responseFormat.schema.required, ["answer"]);
    assert.equal(options.tools, undefined);
    yield { type: "text-delta", id: "text", delta: JSON.stringify({ answer }) };
    yield finish;
  });
  const { stream } = await model.doStream({
    prompt: [], providerOptions: { opencrewbot: { answerEnvelope: true, requireComplete: true } },
  });
  const parts = [];
  for await (const part of stream) parts.push(part);
  assert.equal(parts.find((part) => part.type === "text-delta").delta, answer);
  assert.equal(attempts[0].status, "ok");
});

test("compatible provider streams Chat Completions with usage after a live fallback", async () => {
  let request;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    request = { url: req.url, authorization: req.headers.authorization, body: JSON.parse(body) };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = { id: "test", created: 1, model: cloud.model, object: "chat.completion.chunk" };
    for (const payload of [
      { choices: [{ index: 0, delta: { role: "assistant", content: "compatible reply" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 8, total_tokens: 19 } },
    ]) {
      res.write(`data: ${JSON.stringify({ ...chunk, ...payload })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const previousUrl = process.env.OPENAI_COMPATIBLE_BASE_URL;
  const previousKey = process.env.OPENAI_COMPATIBLE_API_KEY;
  const previousNebius = process.env.NEBIUS_API_KEY;
  process.env.OPENAI_COMPATIBLE_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  process.env.OPENAI_COMPATIBLE_API_KEY = "test-key";
  delete process.env.NEBIUS_API_KEY;
  try {
    const attempts = [];
    const parts = await collect(routedModel([{ provider: "nebius", model: "unconfigured" }, cloud], false, (item) => attempts.push(item)));
    assert.equal(parts.find((part) => part.type === "text-delta").delta, "compatible reply");
    assert.equal(request.url, "/v1/chat/completions");
    assert.equal(request.authorization, "Bearer test-key");
    assert.equal(request.body.model, cloud.model);
    assert.equal(request.body.stream_options?.include_usage, true);
    const { firstOutputMs, queueMs, ...attempt } = attempts.at(-1);
    assert.ok(firstOutputMs >= 0 && firstOutputMs <= attempt.latencyMs);
    assert.equal(queueMs, undefined);
    assert.deepEqual(attempt, { ...cloud, status: "ok", input: 11, output: 8, latencyMs: attempt.latencyMs });
  } finally {
    for (const [key, value] of Object.entries({
      OPENAI_COMPATIBLE_BASE_URL: previousUrl, OPENAI_COMPATIBLE_API_KEY: previousKey, NEBIUS_API_KEY: previousNebius,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve) => server.close(resolve));
  }
});
