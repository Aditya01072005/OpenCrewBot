import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("mock turns stay offline with external tools and live fallbacks configured", async (t) => {
  process.env.OPENCREWBOT_MOCK = "0";
  process.env.TAVILY_API_KEY = "offline-test";
  process.env.BROWSERBASE_API_KEY = "offline-test";
  process.env.COMPOSIO_API_KEY = "offline-test";
  process.env.TYPESAFE_API_KEY = "offline-test";
  process.env.OPENCREWBOT_DATA_DIR = await mkdtemp(join(tmpdir(), "opencrewbot-mock-test-"));
  const { boot, updateBot } = await import("../src/lib/server/service.ts");
  const { listBots } = await import("../src/lib/server/db.ts");
  const { runTurn } = await import("../src/lib/server/runtime.ts");
  const { readMemory } = await import("../src/lib/server/memory-files.ts");
  const { buildTools } = await import("../src/lib/server/tools.ts");
  await boot();
  const scout = (await listBots()).find((bot) => bot.name === "Scout");
  const bot = await updateBot(scout.id, {
    provider: "mock",
    tools: { ...scout.tools, browser: true },
    connections: ["composio:github", "mcp:example"],
    fallbackModels: [{ provider: "ollama", model: "qwen3:4b" }],
  });
  const network = t.mock.method(globalThis, "fetch", () => {
    throw new Error("Unexpected network call in mock mode");
  });
  assert.deepEqual(Object.keys(buildTools(bot, true).tools).sort(), ["execute_typescript", "memory_add", "memory_edit"]);
  const reply = await runTurn({
    bot, conversationId: `dm:${bot.id}`, content: "remember that I like short replies",
  });
  assert.equal(reply.status, "done", reply.error);
  assert.equal(reply.provider, "mock");
  assert.equal(reply.inference, undefined);
  assert.match(readMemory(bot.id), /I like short replies/);
  assert.equal(network.mock.callCount(), 0);
});
