import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import test from "node:test";

const live = process.env.OPENCREWBOT_LIVE_RECALL === "1";
const request = "What saved preferences do I have? Include the exact labels.";

test("generated readonly agent recalls both UI save formats in direct chat and tasks after restart", {
  timeout: live ? 200_000 : 45_000,
}, async (t) => {
  process.env.OPENCREWBOT_MOCK = "0";
  process.env.OPENCREWBOT_DATA_DIR = await mkdtemp(join(tmpdir(), "opencrewbot-recall-"));
  process.env.OLLAMA_BASE_URL = "http://recall.test";
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--import", "./tests/source-loader.mjs", "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { randomUUID } from "node:crypto";
      import { setTimeout as delay } from "node:timers/promises";
      import { boot, updateBot } from "./src/lib/server/service.ts";
      import { submitChiefPlan, getChiefPlan, decideChiefAgent } from "./src/lib/server/chief.ts";
      import { runTurn } from "./src/lib/server/runtime.ts";
      import { POST } from "./src/app/api/memory/route.ts";
      import { PUT } from "./src/app/api/bots/[id]/memory/route.ts";
      globalThis.fetch = async (_url, init) => {
        const { format } = JSON.parse(init.body);
        const reply = format.properties.name ? {
          name: "PythonCodeReviewer", title: "Python code review", description: "Reviews Python code.",
          instructions: "Analyze the provided Python code snippet. Identify potential bugs, code smells, and areas for improvement. Provide clear explanations and actionable recommendations for best practices. Focus on readability, performance, security, and maintainability.",
          capabilities: ["Python code review"], askUser: false, reason: "A dedicated reviewer.",
        } : { answer: "No saved preferences." };
        return new Response(JSON.stringify({ message: { content: JSON.stringify(reply) }, done: true }) + "\\n");
      };
      await boot();
      const { id } = await submitChiefPlan({ id: randomUUID(), mode: "agent", objective: "Design a Python code reviewer" });
      for (let i = 0; i < 200; i++) {
        if ((await getChiefPlan(id)).plan.status === "awaiting-agent-approval") break;
        await delay(25);
      }
      const { proposal } = await decideChiefAgent(id, true);
      const bot = await updateBot(proposal.botId, { tools: { memory: true } });
      assert.equal(bot.approval, "readonly");
      assert.equal((await runTurn({ bot, conversationId: "dm:" + bot.id, content: "Recall my preferences." })).status, "done");
      const sqlite = await POST(new Request("http://localhost/api/memory?scope=agent&ownerId=" + bot.id, {
        method: "POST", body: JSON.stringify({ kind: "preference", content: "I prefer the SQLite project label Cobalt Kite." }),
      }));
      assert.equal(sqlite.status, 200, await sqlite.text());
      const legacy = await PUT(new Request("http://localhost/api/bots/" + bot.id + "/memory", {
        method: "PUT", body: JSON.stringify({ content: "# Preferences\\n\\n- My Markdown review label is Amber Lantern.\\n" }),
      }), { params: Promise.resolve({ id: bot.id }) });
      assert.equal(legacy.status, 200, await legacy.text());
      console.log(bot.id);
      process.exit(0);
    `,
  ], { timeout: 20_000 });
  const id = stdout.trim().split("\n").at(-1);
  assert.match(id, /^gen-/);
  process.env.OLLAMA_BASE_URL = live ? "http://127.0.0.1:11434" : "http://recall.test";
  if (live) {
    process.env.OPENCREWBOT_MODEL_TIMEOUT_MS = "75000";
    process.env.OPENCREWBOT_MODEL_RETRIES = "0";
  }
  const { boot } = await import("../src/lib/server/service.ts");
  const { getBot } = await import("../src/lib/server/db.ts");
  const { listMemory } = await import("../src/lib/server/knowledge.ts");
  const { memoryPath, readMemory } = await import("../src/lib/server/memory-files.ts");
  const { runTurn } = await import("../src/lib/server/runtime.ts");
  const { createTask, getTask } = await import("../src/lib/server/tasks.ts");
  await boot();
  const bot = await getBot(id);
  assert.equal(bot.approval, "readonly");
  assert.equal((await listMemory({ scope: "agent", ownerId: id }))[0].ownerId, id);
  assert.equal((await listMemory({ scope: "agent", ownerId: id }))[0].kind, "preference");
  assert.match(memoryPath(id), new RegExp(id));
  assert.match(readMemory(id), /Amber Lantern/);
  const nativeFetch = globalThis.fetch;
  const provider = t.mock.method(globalThis, "fetch", (url, init) => {
    assert.equal(String(url), process.env.OLLAMA_BASE_URL + "/api/chat");
    const { messages, tools, think, model, format } = JSON.parse(init.body);
    const recall = messages.findLast((message) => message.role === "user").content;
    assert.match(recall, /Cobalt Kite/);
    assert.match(recall, /Amber Lantern/);
    assert.match(recall, /List each supplied preference as a separate item/);
    assert.equal(messages.some((message) => message.role === "assistant"), false);
    assert.equal(tools, undefined);
    assert.equal(think, false);
    assert.equal(model, "qwen3:4b");
    assert.deepEqual(format.required, ["answer"]);
    if (live) return nativeFetch(url, init);
    return Promise.resolve(new Response(JSON.stringify({
      message: { content: JSON.stringify({ answer: "Cobalt Kite and Amber Lantern." }) }, done: true,
    }) + "\n"));
  });
  const assertRecall = (message) => {
    assert.equal(message.status, "done", message.error);
    const answer = message.parts.filter((part) => part.kind === "text").map((part) => part.text).join("");
    assert.match(answer, /Cobalt Kite/i);
    assert.match(answer, /Amber Lantern/i);
  };
  assertRecall(await runTurn({ bot, conversationId: `dm:${id}`, content: request }));
  const task = await createTask({ botId: id, prompt: request + " Do not use tools.", maxAttempts: 1 });
  const deadline = Date.now() + (live ? 80_000 : 8_000);
  let record;
  do {
    record = await getTask(task.id);
    if (["completed", "failed", "interrupted"].includes(record.task.status)) break;
    await delay(100);
  } while (Date.now() < deadline);
  assert.equal(record.task.status, "completed", record.task.error);
  assertRecall(record.message);
  assert.equal(provider.mock.callCount(), 2);
});
