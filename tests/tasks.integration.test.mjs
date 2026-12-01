import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import test from "node:test";

async function until(read, ready) {
  for (let index = 0; index < 400; index++) {
    const value = await read();
    if (ready(value)) return value;
    await delay(25);
  }
  assert.fail("Timed out waiting for task state.");
}

test("task checkpoints persist across process exit, protect prior actions, and support cancellation and retries", {
  timeout: 45_000,
}, async (t) => {
  process.env.OPENCREWBOT_DATA_DIR = await mkdtemp(join(tmpdir(), "opencrewbot-tasks-test-"));
  process.env.OPENCREWBOT_MOCK = "0";
  process.env.OLLAMA_BASE_URL = "http://ollama.test";

  const child = await promisify(execFile)(process.execPath, [
    "--import", "./tests/source-loader.mjs", "--input-type=module", "-e", `
      import { setTimeout as delay } from "node:timers/promises";
      import { boot, updateBot } from "./src/lib/server/service.ts";
      import { listBots } from "./src/lib/server/db.ts";
      import { createTask, getTask } from "./src/lib/server/tasks.ts";
      await boot();
      const scout = (await listBots()).find((bot) => bot.name === "Scout");
      const bot = await updateBot(scout.id, { provider: "mock" });
      const safe = await createTask({ botId: bot.id, prompt: "ask me a question" });
      while ((await getTask(safe.id)).task.status !== "awaiting-approval") await delay(10);
      const action = await createTask({ botId: bot.id, prompt: "remember that Wednesdays are for writing" });
      let checkpoint;
      while (!(checkpoint = (await getTask(action.id)).task).actions[0]?.finishedAt) await delay(5);
      if (checkpoint.status !== "running") throw new Error("Expected to exit before the final reply.");
      console.log(JSON.stringify({ safe: safe.id, action: action.id, botId: bot.id }));
      process.exit(0);
    `,
  ], { timeout: 20_000 });
  const ids = JSON.parse(child.stdout.trim().split("\n").at(-1));

  const { boot, updateBot } = await import("../src/lib/server/service.ts");
  const { readMemory } = await import("../src/lib/server/memory-files.ts");
  const { answerQuestion } = await import("../src/lib/server/runtime.ts");
  const { listTasks, getTask, createTask, resumeTask, cancelTask } = await import("../src/lib/server/tasks.ts");
  const detail = (id) => () => getTask(id);
  const state = (status) => (value) => value.task.status === status;

  await boot();
  assert.deepEqual(new Set((await listTasks()).map((task) => task.id)), new Set([ids.safe, ids.action]));
  const { task: interrupted } = await getTask(ids.action);
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.attempts, 1);
  assert.equal(interrupted.actions[0].name, "memory_add");
  assert.equal(interrupted.actions[0].outcome, "returned");
  assert.equal((await resumeTask(ids.action)).toolsBlocked, true);
  const resumed = await until(detail(ids.action), state("completed"));
  assert.equal(resumed.task.progress, 100);
  assert.equal(resumed.task.attempts, 2);
  assert.equal(resumed.task.actions.length, 1);
  assert.equal(readMemory(ids.botId).match(/Wednesdays are for writing/g)?.length, 1);

  const waiting = await until(detail(ids.safe), (value) =>
    state("awaiting-approval")(value) && value.task.attempts === 2 && value.message?.parts.some((part) => part.kind === "question"));
  assert.ok(waiting.task.history.some((entry) => entry.status === "interrupted"));
  await cancelTask(ids.safe);
  const cancelled = await getTask(ids.safe);
  assert.equal(cancelled.task.status, "cancelled");
  assert.equal(cancelled.message.status, "stopped");
  await assert.rejects(answerQuestion(waiting.task.conversationId, ids.botId, waiting.message.parts[0].toolCallId, "Short"), /no longer waiting/);
  await assert.rejects(resumeTask(ids.safe), /cannot be resumed/);

  await updateBot(ids.botId, { provider: "ollama", model: "qwen3:4b", fallbackModels: [] });
  const requests = t.mock.method(globalThis, "fetch", async () => new Response("Unavailable", { status: 503 }));
  const retry = await createTask({ botId: ids.botId, prompt: "Write a summary", maxAttempts: 2 });
  assert.equal(retry.status, "queued");
  const failed = await until(detail(retry.id), state("failed"));
  assert.equal(failed.task.attempts, 2);
  // Each task attempt retains the Ollama adapter's own bounded retry.
  assert.equal(requests.mock.callCount(), 4);
  assert.deepEqual(failed.task.history.map((entry) => entry.status), ["queued", "running", "queued", "running", "failed"]);
  await assert.rejects(createTask({ botId: ids.botId, prompt: "Invalid", maxAttempts: 6 }), /between 1 and 5/);
});
