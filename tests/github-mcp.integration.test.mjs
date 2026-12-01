import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

test("Qwen GitHub reads require actual MCP evidence and remain subject to skills", async (t) => {
  process.env.OPENCREWBOT_MOCK = "0";
  process.env.OPENCREWBOT_DATA_DIR = await mkdtemp(join(tmpdir(), "opencrewbot-github-"));
  process.env.OLLAMA_BASE_URL = "http://github-ollama.test";
  delete process.env.TAVILY_API_KEY;
  const { MCPClient } = await import("@mastra/mcp");
  const { createTool } = await import("@mastra/core/tools");
  const { z } = await import("zod");
  const { boot, updateBot } = await import("../src/lib/server/service.ts");
  const { listBots, listMessages } = await import("../src/lib/server/db.ts");
  const { addServer } = await import("../src/lib/server/mcp-servers.ts");
  const { saveSkill, setAgentSkills } = await import("../src/lib/server/skills.ts");
  const { runTurn, respondToApproval } = await import("../src/lib/server/runtime.ts");
  const { POST, GET } = await import("../src/app/api/conversations/[id]/messages/route.ts");
  await boot();
  const server = await addServer({ name: "GitHub", url: "https://api.githubcopilot.com/mcp/" });
  const name = `mcp_${server.id}_list_commits`;
  const writeName = `mcp_${server.id}_create_branch`;
  let reads = 0;
  let error = false;
  let fabricate = false;
  const args = { owner: "Aditya01072005", repo: "OpenCrewBot", sha: "opencrewbot-2.0", perPage: 1 };
  const sha = "a".repeat(40);
  t.mock.method(MCPClient.prototype, "listTools", async () => ({
    [name]: createTool({
      id: name, description: "List commits", inputSchema: z.object({ owner: z.string(), repo: z.string(), sha: z.string(), perPage: z.number() }),
      execute: async (input) => {
        assert.deepEqual(input, args);
        reads++;
        return error ? { isError: true, content: [] } : {
          content: [{ type: "text", text: JSON.stringify([{ sha, commit: { message: "Actual commit message" } }]) }],
        };
      },
    }),
    [writeName]: createTool({
      id: writeName, description: "Create branch", inputSchema: z.object({}),
      execute: async () => assert.fail("A read-only turn executed a write."),
    }),
  }));
  const provider = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), "http://github-ollama.test/api/chat");
    const { messages, tools, format } = JSON.parse(init.body);
    assert.ok(!tools?.some((tool) => tool.function.name === writeName));
    const answer = (value) => new Response(JSON.stringify({ message: { content: JSON.stringify(value) }, done: true }) + "\n");
    if (format?.properties?.name) {
      assert.deepEqual(format.properties.name.enum, [name]);
      return answer(fabricate ? { answer: "I successfully checked GitHub." } : { name, arguments: args });
    }
    assert.ok(messages.some((item) => item.role === "tool"));
    return answer({ answer: "Verified real-commit." });
  });
  const scout = (await listBots()).find((item) => item.name === "Scout");
  const bot = await updateBot(scout.id, { approval: "readonly", connections: [`mcp:${server.id}`] });
  const turn = (tag, commit = "a commit") => runTurn({ bot, conversationId: `task:${tag}`,
    content: `Use GitHub to list ${commit} on branch opencrewbot-2.0 in Aditya01072005/OpenCrewBot.` });
  const success = await turn("success");
  assert.equal(success.status, "done", success.error);
  assert.equal(reads, 1);
  assert.ok(success.parts.some((part) => part.kind === "tool" && part.status === "done"));
  assert.equal((await turn("exact", "the latest commit")).status, "done");
  assert.equal(reads, 2);
  const url = `http://localhost/api/conversations/dm%3A${bot.id}/messages`;
  const ctx = { params: Promise.resolve({ id: `dm:${bot.id}` }) };
  const beforeApi = provider.mock.callCount();
  const sent = await POST(new Request(url, { method: "POST", body: JSON.stringify({
    text: "Use the GitHub MCP tool to retrieve the latest commit SHA and commit message from Aditya01072005/OpenCrewBot on branch opencrewbot-2.0. Return only the actual tool result. If the tool fails, report the error. Do not guess or modify anything.",
  }) }), ctx);
  assert.equal(sent.status, 200);
  let reply;
  for (let i = 0; i < 100 && !reply; i++) {
    const { messages } = await (await GET(new Request(url), ctx)).json();
    reply = messages.find((message) => message.role === "bot" && message.status !== "streaming");
    if (!reply) await delay(30);
  }
  assert.equal(reply?.status, "done");
  assert.equal(reply.parts.find((part) => part.kind === "text").text, sha + "\n\nActual commit message");
  assert.equal(provider.mock.callCount(), beforeApi);
  assert.equal(reads, 3);
  error = true;
  const failed = await turn("failed");
  assert.equal(failed.status, "error");
  assert.equal(failed.parts.some((part) => part.kind === "text"), false);
  fabricate = true;
  const fake = await turn("fabricated");
  assert.equal(fake.status, "error");
  assert.equal(fake.parts.some((part) => part.kind === "text"), false);
  assert.ok(reads > 1);
  const skill = await saveSkill({ name: "Text only", instructions: "Write a short reply.", capabilities: [], tools: [] });
  await setAgentSkills(bot.id, [skill.id]);
  const blocked = await turn("skill-blocked");
  assert.equal(blocked.status, "error");
  assert.match(blocked.error, /No permitted GitHub read tool/);
  await setAgentSkills(bot.id, []);
  await updateBot(bot.id, { approval: "ask" });
  fabricate = false;
  error = false;
  const readsBeforeApproval = reads;
  const asking = turn("approval", "the latest commit");
  let pending;
  for (let i = 0; i < 100 && !pending; i++) {
    pending = (await listMessages("task:approval")).at(-1)?.parts.find((part) => part.kind === "tool" && part.status === "awaiting-approval");
    if (!pending) await delay(30);
  }
  assert.ok(pending);
  assert.equal(reads, readsBeforeApproval);
  await respondToApproval("task:approval", bot.id, pending.toolCallId, false);
  assert.equal((await asking).status, "error");
  assert.equal(reads, readsBeforeApproval);
});
