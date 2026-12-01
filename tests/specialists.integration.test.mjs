import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import test from "node:test";

async function until(read, ready) {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (ready(value)) return value;
    await delay(50);
  }
  assert.fail("Timed out waiting for collaboration.");
}

function ollama(url, init) {
  assert.equal(String(url), "http://specialists.test/api/chat");
  const { model, messages, format, tools, think } = JSON.parse(init.body);
  assert.equal(model, "qwen3:4b");
  assert.equal(think, false);
  const system = messages[0].content;
  const user = messages.findLast((msg) => msg.role === "user").content;
  const response = (value) => new Response(JSON.stringify({
    message: { content: typeof value === "string" ? value : JSON.stringify(value) }, done: true,
  }) + "\n");
  if (system.startsWith("You are the Chief of Staff")) {
    const { objective, bots, results } = JSON.parse(user.split("\n/no_think")[0]);
    if (results) return response({ response: "The specialist improved the score." });
    const direct = objective === "Design a translator";
    const proposal = {
      name: direct ? "Lingo" : "Tempo",
      title: direct ? "Literary translation" : "Choral arrangement",
      description: "A specialist for this objective.",
      instructions: "Contribute a concise draft.",
      capabilities: ["Drafting", "Review"], askUser: false, reason: "The roster lacks this specialty.",
      provider: "nebius", model: "paid", approval: "full", connections: ["mcp:untrusted"],
      tools: { browser: true, codeMode: true },
    };
    if (format.required.includes("name")) return response(proposal);
    return response({ summary: "Prepare then arrange", proposal, steps: [
      { id: "notes", title: "Notes", instructions: "Write rehearsal notes", botId: bots.find((bot) => bot.name === "Scout").id, dependsOn: [], useTools: false },
      { id: "arrange", title: "Arrange", instructions: "Arrange the score", botId: "new-agent", dependsOn: ["notes"], useTools: false },
    ] });
  }
  if (user.startsWith("Write rehearsal notes")) return response({ answer: "Use a rising melody." });
  if (user.startsWith("Arrange the score")) {
    assert.match(user, /Use a rising melody/);
    assert.equal(tools, undefined);
    return response({ answer: "A revised score." });
  }
  if (user.startsWith("Direct generated conversation")) {
    assert.deepEqual(format.required, ["answer"]);
    return response({ answer: "Specialist answer." });
  }
  if (user.includes("Room music objective")) {
    if (system.startsWith("You are Scout")) return response({ answer: "A draft. @tempo refine it." });
    assert.match(user, /Handoff from Scout/);
    assert.match(user, /A draft/);
    return response({ answer: "A refinement. @scout revise it again." });
  }
  throw new Error("Unexpected model request.");
}

test("specialist approval survives restart, commits once, and preserves handoffs without room loops", { timeout: 65_000 }, async (t) => {
  process.env.OPENCREWBOT_MOCK = "0";
  process.env.OLLAMA_BASE_URL = "http://specialists.test";
  process.env.OPENCREWBOT_DATA_DIR = await mkdtemp(join(tmpdir(), "opencrewbot-specialist-"));
  const ids = [randomUUID(), randomUUID()];
  await promisify(execFile)(process.execPath, [
    "--import", "./tests/source-loader.mjs", "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { setTimeout as delay } from "node:timers/promises";
      import { boot } from "./src/lib/server/service.ts";
      import { listBots } from "./src/lib/server/db.ts";
      import { getChiefPlan, submitChiefPlan } from "./src/lib/server/chief.ts";
      ${until}
      globalThis.fetch = ${ollama};
      await boot();
      const ids = ${JSON.stringify(ids)};
      for (const id of ids) await submitChiefPlan({ id, objective: "Arrange choral music" });
      for (const id of ids) {
        const result = await until(() => getChiefPlan(id), ({ plan }) => plan.status === "awaiting-agent-approval");
        assert.equal(result.tasks.length, 0);
      }
      assert.equal((await listBots()).length, 3);
      process.exit(0);
    `,
  ], { timeout: 28_000 });
  t.mock.method(globalThis, "fetch", ollama);
  const { boot, createRoom } = await import("../src/lib/server/service.ts");
  const { db, getBot, listBots, listMessages, saveMessage } = await import("../src/lib/server/db.ts");
  const { runRoom } = await import("../src/lib/server/rooms.ts");
  const { runTurn } = await import("../src/lib/server/runtime.ts");
  const { decideChiefAgent, getChiefPlan, submitChiefPlan } = await import("../src/lib/server/chief.ts");
  await boot();
  const pending = await getChiefPlan(ids[0]);
  assert.equal(pending.plan.status, "awaiting-agent-approval");
  assert.equal(pending.plan.proposal.approval, undefined);
  const approvals = await Promise.allSettled(ids.map((id) => decideChiefAgent(id, true)));
  const approved = approvals.find((item) => item.status === "fulfilled").value;
  const duplicate = ids.find((id) => id !== approved.id);
  assert.equal(approvals.filter((item) => item.status === "fulfilled").length, 1);
  await assert.rejects(decideChiefAgent(duplicate, true), /already exists/);
  await decideChiefAgent(duplicate, false);
  const declined = await until(() => getChiefPlan(duplicate), ({ plan }) => plan.status === "partial");
  assert.equal(declined.plan.steps[1].status, "skipped");
  assert.equal((await decideChiefAgent(approved.id, true)).proposal.botId, approved.proposal.botId);
  const specialist = await getBot(approved.proposal.botId);
  assert.equal(specialist.approval, "readonly");
  assert.equal(specialist.provider, "ollama");
  assert.equal(specialist.model, "qwen3:4b");
  assert.deepEqual(specialist.connections, []);
  assert.ok(Object.values(specialist.tools).every((enabled) => !enabled));
  assert.deepEqual(specialist.capabilities, ["Drafting", "Review"]);
  const finished = await until(() => getChiefPlan(approved.id), ({ plan }) => plan.status === "completed");
  const [first, second] = finished.tasks.map(({ task }) => task);
  assert.equal(second.botId, specialist.id);
  assert.equal(second.handoffs[0].taskId, first.id);
  assert.equal(second.handoffs[0].result, "Use a rising melody.");
  const audit = await (await db()).execute("SELECT request_id, event FROM approval_audit WHERE tool_category = 'agent-creation' ORDER BY rowid");
  assert.deepEqual(audit.rows.filter((row) => row.request_id === approved.id).map((row) => row.event), ["requested", "approve"]);
  assert.deepEqual(audit.rows.filter((row) => row.request_id === duplicate).map((row) => row.event), ["requested", "decline"]);

  const direct = await submitChiefPlan({ id: randomUUID(), objective: "Design a translator", mode: "agent" });
  await until(() => getChiefPlan(direct.id), ({ plan }) => plan.status === "awaiting-agent-approval");
  assert.equal((await decideChiefAgent(direct.id, true)).status, "completed");
  assert.equal((await getChiefPlan(direct.id)).tasks.length, 0);
  const generatedReply = await runTurn({ bot: specialist, conversationId: `dm:${specialist.id}`, content: "Direct generated conversation" });
  assert.deepEqual(generatedReply.parts, [{ kind: "text", text: "Specialist answer." }]);

  const scout = (await listBots()).find((bot) => bot.name === "Scout");
  const room = await createRoom({ name: "Music", topic: "", emoji: "♪", memberIds: [scout.id, specialist.id], leadId: scout.id, responder: "lead", pinned: false });
  const conversationId = `room:${room.id}`;
  const message = { id: randomUUID(), conversationId, role: "user", status: "done",
    createdAt: new Date().toISOString(), parts: [{ kind: "text", text: "Room music objective" }] };
  await saveMessage(message);
  await runRoom(room, message);
  const replies = (await listMessages(conversationId)).filter((entry) => entry.role === "bot");
  assert.deepEqual(replies.map(({ botId }) => botId), [scout.id, specialist.id]);
  assert.deepEqual(replies[1].route, {
    by: "handoff", fromBotId: scout.id, sourceMessageId: replies[0].id, objectiveMessageId: message.id,
  });
});
