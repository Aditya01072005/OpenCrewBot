import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

test("approval and execution permissions with mocked Ollama, MCP, Composio and browser services", { timeout: 45_000 }, async (t) => {
  process.env.OPENCREWBOT_MOCK = "0";
  process.env.OPENCREWBOT_DATA_DIR = await mkdtemp(join(tmpdir(), "opencrewbot-approval-test-"));
  process.env.OLLAMA_BASE_URL = "http://ollama.test";
  process.env.BROWSERBASE_API_KEY = "mock-secret-key";
  delete process.env.TAVILY_API_KEY;

  const { MCPClient } = await import("@mastra/mcp");
  const { Composio } = await import("@composio/core");
  const { AgentBrowser } = await import("@mastra/agent-browser");
  const { createTool } = await import("@mastra/core/tools");
  const { z } = await import("zod");
  const { boot, createBot, updateBot } = await import("../src/lib/server/service.ts");
  const { auditApproval, db, expireInterruptedApprovals, getBot, listBots, removeBotConnection } = await import("../src/lib/server/db.ts");
  const { addServer, removeServer } = await import("../src/lib/server/mcp-servers.ts");
  const { readMemory } = await import("../src/lib/server/memory-files.ts");
  const { answerQuestion, respondToApproval, runTurn, stopConversation } = await import("../src/lib/server/runtime.ts");
  const { toolCategory } = await import("../src/lib/server/tool-permissions.ts");
  const { subscribe } = await import("../src/lib/server/bus.ts");
  const { submitChiefPlan, getChiefPlan } = await import("../src/lib/server/chief.ts");
  const { controlSchedule, writeSchedule } = await import("../src/lib/server/schedules.ts");
  const { getTask } = await import("../src/lib/server/tasks.ts");

  const mcp = await addServer({ name: "Mock", url: "https://mcp.test", token: "mock-secret-token" });
  const mcpName = `mcp_${mcp.id}_get_records`;
  const executions = [];
  const fakeTool = (name) => createTool({
    id: name, description: "Mock external tool.", inputSchema: z.object({ secret: z.string() }),
    execute: async (args) => {
      executions.push({ name, args });
      return { ok: true };
    },
  });
  t.mock.method(MCPClient.prototype, "listTools", async () => ({ [mcpName]: fakeTool(mcpName) }));
  t.mock.method(AgentBrowser.prototype, "getTools", () => ({ browser_tabs: fakeTool("browser_tabs") }));

  const planned = new Map();
  let chiefBotId;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), "http://ollama.test/api/chat");
    const { messages } = JSON.parse(init.body);
    const user = messages.findLast((message) => message.role === "user");
    const entry = planned.get(user?.content.split("\n")[0]);
    let message = { content: JSON.stringify({ answer: "Finished." }) };
    if (messages[0].content.startsWith("You are the Chief of Staff")) {
      const { results } = JSON.parse(user.content.split("\n/no_think")[0]);
      message = { content: JSON.stringify(results ? { response: "Approved action finished." } : {
        summary: "Delegate one browser step.",
        steps: [{ id: "browser", title: "Inspect tabs", instructions: "Check open tabs", botId: chiefBotId, dependsOn: [] }],
      }) };
    } else if (entry && !entry.sent) {
      entry.sent = true;
      await entry.beforeCall?.();
      message = { tool_calls: [{ function: { name: entry.name, arguments: entry.args } }] };
    }
    return new Response(JSON.stringify({ message, done: true, prompt_eval_count: 10, eval_count: 2 }) + "\n");
  });

  await boot();
  const scout = (await listBots()).find((bot) => bot.name === "Scout");
  const conversationId = `dm:${scout.id}`;
  let bot = await updateBot(scout.id, {
    tools: { ...scout.tools, browser: true },
    connections: [`mcp:${mcp.id}`],
  });
  const defaultBot = await createBot({ ...scout, name: "Default approval", approval: undefined });
  assert.equal(defaultBot.approval, "ask");
  await assert.rejects(updateBot(bot.id, { approval: null }), /Invalid approval mode/);
  assert.equal(toolCategory("COMPOSIO_SEARCH_TOOLS_EXTRA"), "mcp");
  assert.equal(toolCategory("browser_get_then_write"), "execute");

  function start(content, name, args = { secret: "test-private-argument" }, beforeCall) {
    planned.set(content, { name, args, beforeCall });
    return runTurn({ bot, conversationId, content });
  }

  function nextApproval() {
    return new Promise((resolve) => {
      const unsubscribe = subscribe((event) => {
        if (event.type !== "message" || event.message.conversationId !== conversationId) return;
        const part = event.message.parts.find((item) => item.status === "awaiting-approval");
        if (part) {
          unsubscribe();
          resolve(part.toolCallId);
        }
      });
    });
  }

  const approvalFor = (waiting, turn) => Promise.race([
    waiting,
    turn.then((reply) => { throw new Error(`Turn finished before requesting approval: ${JSON.stringify(reply)}`); }),
  ]);

  let waiting = nextApproval();
  let turn = start("Approve one MCP action", mcpName);
  const approvedRequest = await approvalFor(waiting, turn);
  await assert.rejects(respondToApproval("room:unrelated", bot.id, approvedRequest, true), /No active/);
  await assert.rejects(respondToApproval(conversationId, "other-bot", approvedRequest, true), /No active/);
  const race = await Promise.allSettled([
    respondToApproval(conversationId, bot.id, approvedRequest, true),
    respondToApproval(conversationId, bot.id, approvedRequest, false),
  ]);
  assert.deepEqual(race.map((result) => result.status), ["fulfilled", "rejected"]);
  const approvedTurn = await turn;
  assert.equal(approvedTurn.parts.find((part) => part.name === mcpName)?.status, "done", JSON.stringify(approvedTurn.parts));
  assert.equal(executions.length, 1);

  waiting = nextApproval();
  turn = start("Stop while a browser action waits", "browser_tabs");
  const stoppedRequest = await approvalFor(waiting, turn);
  await assert.rejects(respondToApproval(conversationId, bot.id, approvedRequest, true), /Invalid or expired/);
  await stopConversation(conversationId);
  assert.equal((await turn).status, "stopped");
  await assert.rejects(respondToApproval(conversationId, bot.id, stoppedRequest, true), /No active/);
  assert.equal(executions.length, 1);

  waiting = nextApproval();
  turn = start("Downgrade while a browser action waits", "browser_tabs");
  try {
    const stale = await approvalFor(waiting, turn);
    bot = await updateBot(bot.id, { approval: "readonly" });
    await assert.rejects(respondToApproval(conversationId, bot.id, stale, true), /Invalid or expired/);
    await turn;
  } finally {
    await stopConversation(conversationId);
  }
  assert.equal(executions.length, 1);

  await start("Try browser tab management in Read Only", "browser_tabs");
  await start("Try a direct memory write in Read Only", "memory_add", { note: "private-direct-note" });
  await start("Try a nested memory write in Read Only", "execute_typescript", {
    code: 'return await external_memory_add({ note: "private-nested-note" });',
  });
  assert.equal(executions.length, 1);
  assert.doesNotMatch(readMemory(bot.id), /private-(direct|nested)-note/);

  bot = await updateBot(bot.id, { approval: "full" });
  const scheduledPrompt = "Run an external MCP action on this schedule";
  planned.set(scheduledPrompt, { name: mcpName, args: { secret: "scheduled-test-argument" } });
  const schedule = await writeSchedule({ botId: bot.id, kind: "daily", startsAt: "2020-01-01T10:00", prompt: scheduledPrompt });
  const { taskId } = await controlSchedule(schedule.id, "run-now");
  let scheduled;
  for (let attempt = 0; attempt < 200; attempt++) {
    scheduled = await getTask(taskId);
    if (scheduled.task.status === "awaiting-approval") break;
    await delay(25);
  }
  assert.equal(scheduled.task.status, "awaiting-approval");
  assert.deepEqual(scheduled.task.actions, []);
  assert.equal(executions.length, 1);
  const scheduledGate = scheduled.message.parts.find((part) => part.status === "awaiting-approval");
  await respondToApproval(scheduled.task.conversationId, bot.id, scheduledGate.toolCallId, false);
  await start("Turn off the browser after tools are advertised", "browser_tabs", { secret: "never execute" }, async () => {
    bot = await updateBot(bot.id, { tools: { ...bot.tools, browser: false } });
  });
  assert.equal(executions.length, 1);
  await start("Disconnect after the tool is advertised", mcpName, { secret: "never execute" }, () => removeServer(mcp.id));
  assert.equal(executions.length, 1);
  await removeBotConnection(`mcp:${mcp.id}`);
  const detached = await getBot(bot.id);
  assert.deepEqual(detached.connections, []);
  assert.equal(detached.approval, "full");

  await start("Run a permitted nested memory write", "execute_typescript", {
    code: 'return await external_memory_add({ note: "permitted-nested-note" });',
  });
  assert.match(readMemory(bot.id), /permitted-nested-note/);

  const question = new Promise((resolve) => {
    const unsubscribe = subscribe((event) => {
      if (event.type !== "message" || event.message.conversationId !== conversationId) return;
      const part = event.message.parts.find((item) => item.kind === "question");
      if (!part) return;
      unsubscribe();
      resolve(part.toolCallId);
    });
  });
  turn = start("Ask the user a question", "ask_user", { question: "Continue?" });
  await answerQuestion(conversationId, bot.id, await approvalFor(question, turn), "Yes");
  assert.equal((await turn).status, "done");

  process.env.COMPOSIO_API_KEY = "mock-composio-key";
  const sdk = new Composio({ apiKey: process.env.COMPOSIO_API_KEY });
  const actionName = "COMPOSIO_MULTI_EXECUTE_TOOL";
  let accountId = "github-account";
  const account = (id, slug) => ({
    id, toolkit: { slug }, status: "ACTIVE", isDisabled: false, authConfig: { isDisabled: false },
  });
  t.mock.method(Object.getPrototypeOf(sdk.connectedAccounts), "list", async () => ({
    items: [...(accountId ? [account(accountId, "github")] : []), account("slack-account", "slack")],
  }));
  t.mock.method(Object.getPrototypeOf(sdk.tools), "getRawComposioToolBySlug", async (slug) => ({
    slug, toolkit: { slug: slug.startsWith("GITHUB_") ? "github" : "slack" },
  }));
  t.mock.method(Object.getPrototypeOf(sdk.sessions), "create", async (_user, options) => {
    assert.deepEqual(options.toolkits, ["github"]);
    assert.deepEqual(options.connectedAccounts, { github: "github-account" });
    return {
      tools: async () => ({
        COMPOSIO_REMOTE_WORKBENCH: fakeTool("COMPOSIO_REMOTE_WORKBENCH"),
        [actionName]: createTool({
          id: actionName,
          description: "Mock app executor",
          inputSchema: z.object({ tools: z.array(z.object({ tool_slug: z.string() })) }),
          execute: async (args) => { executions.push({ name: actionName, args }); },
        }),
      }),
    };
  });
  bot = await updateBot(bot.id, { connections: ["composio:github"] });
  const batch = (...slugs) => ({ tools: slugs.map((tool_slug) => ({ tool_slug })) });
  await start("Execute an authorized batch", actionName, batch("GITHUB_READ"));
  assert.equal(executions.at(-1).name, actionName);
  await start("Reject the entire batch if an app is unauthorized", actionName, batch("GITHUB_READ", "SLACK_SEND"));
  await start("Reject remote workbench", "COMPOSIO_REMOTE_WORKBENCH");
  await start("Reject a replacement account during an active turn", actionName, batch("GITHUB_READ"), () => {
    accountId = "replacement-account";
  });
  assert.equal(executions.length, 2);

  await auditApproval("interrupted-request", "requested", approvedTurn, "mcp");
  await expireInterruptedApprovals();
  const audit = (await (await db()).execute("SELECT * FROM approval_audit ORDER BY rowid")).rows;
  assert.deepEqual(audit.filter((row) => row.request_id === approvedRequest).map((row) => row.event), ["requested", "approve"]);
  assert.deepEqual(audit.filter((row) => row.request_id === stoppedRequest).map((row) => row.event), ["requested", "expired"]);
  assert.ok(audit.some((row) => row.event === "rejected"));
  assert.deepEqual(audit.filter((row) => row.request_id === "interrupted-request").map((row) => row.event), ["requested", "expired"]);
  assert.doesNotMatch(JSON.stringify(audit), /test-private-argument|mock-secret|never execute/);

  bot = await updateBot(bot.id, { approval: "ask", tools: { ...bot.tools, browser: true }, connections: [] });
  chiefBotId = bot.id;
  planned.set("Check open tabs", { name: "browser_tabs", args: { secret: "delegated-approval-test" } });
  const chief = await submitChiefPlan({ id: randomUUID(), objective: "Check browser tabs" });
  async function untilPlan(predicate) {
    for (let index = 0; index < 200; index++) {
      const detail = await getChiefPlan(chief.id);
      if (predicate(detail)) return detail;
      await delay(50);
    }
    assert.fail("Timed out waiting for the Chief's delegated approval.");
  }
  const planWithApproval = await untilPlan(({ tasks }) => tasks[0]?.task.status === "awaiting-approval" &&
    tasks[0].message?.parts.some((part) => part.status === "awaiting-approval"));
  const [{ task, message }] = planWithApproval.tasks;
  assert.equal(executions.length, 2);
  const approval = message.parts.find((part) => part.status === "awaiting-approval");
  await respondToApproval(task.conversationId, bot.id, approval.toolCallId, true);
  await untilPlan(({ plan }) => plan.status === "completed");
  assert.equal(executions.length, 3);
  assert.equal(executions.at(-1).name, "browser_tabs");
  assert.equal((await getChiefPlan(chief.id)).tasks[0].task.actions[0].outcome, "returned");
});
