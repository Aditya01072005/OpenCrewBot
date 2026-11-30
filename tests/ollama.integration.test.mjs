import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("Mastra streams qwen3:4b replies and executes memory tools through Ollama", {
  skip: process.env.OPENCREWBOT_TEST_OLLAMA !== "1",
  timeout: 540_000,
}, async () => {
  process.env.OPENCREWBOT_MOCK = "0";
  process.env.OPENCREWBOT_DATA_DIR = await mkdtemp(join(tmpdir(), "opencrewbot-ollama-test-"));
  const { boot, updateBot } = await import("../src/lib/server/service.ts");
  const { listBots } = await import("../src/lib/server/db.ts");
  const { runTurn } = await import("../src/lib/server/runtime.ts");
  const { readMemory } = await import("../src/lib/server/memory-files.ts");
  await boot();
  const quill = (await listBots()).find((bot) => bot.name === "Quill");
  const bot = await updateBot(quill.id, {
    instructions: "When asked to save a note, call memory_add exactly once. After the tool returns, confirm it to the user.",
    tools: { ...quill.tools, askUser: false, codeMode: false, webSearch: false },
  });
  const conversationId = `dm:${bot.id}`;
  const { subscribe } = await import("../src/lib/server/bus.ts");
  const events = [];
  const unsubscribe = subscribe((event) => {
    if (event.type === "delta") events.push(event);
  });
  try {
    const reply = await runTurn({ bot, conversationId, content: 'Call memory_add now with note "My preferred meeting day is Thursday".' });
    assert.equal(reply.status, "done", reply.error);
    assert.equal(reply.provider, "ollama");
    assert.equal(reply.model, "qwen3:4b");
    assert.ok(reply.usage.input > 0 && reply.usage.output > 0, JSON.stringify(reply.usage));
    assert.ok(events.length > 1);
    assert.ok(reply.parts.some((part) => part.kind === "tool" && part.name === "memory_add" && part.status === "done"), JSON.stringify(reply.parts));
    assert.match(readMemory(bot.id), /Thursday/i);
    assert.ok(reply.inference.filter((attempt) => attempt.status === "ok").length >= 2);
    const jsonReply = await runTurn({ bot, conversationId, content: '/json Return JSON with a key "day" whose value is "Thursday".' });
    assert.equal(jsonReply.status, "done", jsonReply.error);
    assert.equal(JSON.parse(jsonReply.parts.find((part) => part.kind === "text").text).day, "Thursday");
  } finally {
    unsubscribe();
  }
});
