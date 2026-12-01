import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import test from "node:test";

test("timed-out requests release the local slot and use the next live model", async () => {
  process.env.OPENCREWBOT_MODEL_TIMEOUT_MS = "100";
  process.env.OPENCREWBOT_MODEL_RETRIES = "0";
  const { routedModel } = await import("../src/lib/server/inference.ts");
  const attempts = [];
  const model = routedModel([
    { provider: "ollama", model: "slow" },
    { provider: "ollama", model: "fallback" },
  ], false, (attempt) => attempts.push(attempt), async function* (target, options) {
    if (target.model === "slow") await setTimeout(5000, undefined, { signal: options.abortSignal });
    yield { type: "finish", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  });
  const { stream } = await model.doStream({ prompt: [] });
  for await (const part of stream) {
    if (part.type === "finish") assert.equal(part.usage.totalTokens, 2);
  }
  assert.deepEqual(attempts.map(({ model, status }) => [model, status]), [["slow", "error"], ["fallback", "ok"]]);
  assert.ok(attempts[0].latencyMs >= 80);
  assert.match(attempts[0].error, /Model request timed out/);
  assert.ok(attempts[1].queueMs >= 0);
});
