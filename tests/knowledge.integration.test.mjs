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
  for (let index = 0; index < 250; index++) {
    const value = await read();
    if (ready(value)) return value;
    await delay(40);
  }
  assert.fail("Timed out waiting for knowledge workflow.");
}

test("scoped memory and skills survive restart, constrain tools, and inform Chief delegation", { timeout: 60_000 }, async (t) => {
  process.env.OPENCREWBOT_MOCK = "0";
  process.env.OLLAMA_BASE_URL = "http://knowledge.test";
  process.env.OPENCREWBOT_DATA_DIR = await mkdtemp(join(tmpdir(), "opencrewbot-knowledge-"));
  const child = await promisify(execFile)(process.execPath, [
    "--import", "./tests/source-loader.mjs", "--input-type=module", "-e", `
      import { boot } from "./src/lib/server/service.ts";
      import { listBots, listRooms } from "./src/lib/server/db.ts";
      import { saveMemoryEntry } from "./src/lib/server/knowledge.ts";
      import { appendMemory } from "./src/lib/server/memory-files.ts";
      import { saveSkill, setAgentSkills } from "./src/lib/server/skills.ts";
      await boot();
      const scout = (await listBots()).find((bot) => bot.name === "Scout");
      const studio = (await listRooms())[0];
      const agent = { scope: "agent", ownerId: scout.id };
      await saveMemoryEntry(agent, { kind: "preference", content: "Jupiter personal lime" });
      await saveMemoryEntry(agent, { kind: "project", content: "Unrelated Mercury budget" });
      await saveMemoryEntry({ scope: "room", ownerId: studio.id }, { kind: "decision", content: "Jupiter shared violet" });
      appendMemory(scout.id, "Jupiter legacy teal");
      appendMemory(scout.id, "jupiter  legacy teal");
      const skill = await saveSkill({
        name: "Space terminology", instructions: "Use the mission glossary.", capabilities: ["Orbital vocabulary"],
        tools: ["memory", "browser"],
      });
      await setAgentSkills(scout.id, [skill.id]);
      console.log(JSON.stringify({ scout: scout.id, room: studio.id, skill: skill.id }));
      process.exit(0);
    `,
  ], { timeout: 25_000 });
  const ids = JSON.parse(child.stdout.trim().split("\n").at(-1));
  const { boot, createRoom, updateBot } = await import("../src/lib/server/service.ts");
  const { getBot, listBots, listMessages } = await import("../src/lib/server/db.ts");
  const { relevantMemory, listMemory, saveMemoryEntry, deleteMemoryEntry } = await import("../src/lib/server/knowledge.ts");
  const { assignedSkills, deleteSkill, saveSkill, setAgentSkills } = await import("../src/lib/server/skills.ts");
  const { readMemory } = await import("../src/lib/server/memory-files.ts");
  const { runTurn, respondToApproval } = await import("../src/lib/server/runtime.ts");
  const { submitChiefPlan, getChiefPlan } = await import("../src/lib/server/chief.ts");
  const { recoverTasks } = await import("../src/lib/server/tasks.ts");
  await boot();
  const scout = await getBot(ids.scout);
  const quill = (await listBots()).find((bot) => bot.name === "Quill");
  const agent = { scope: "agent", ownerId: scout.id };
  const team = { scope: "room", ownerId: ids.room };
  const dm = `dm:${scout.id}`;
  const room = `room:${ids.room}`;
  assert.equal((await assignedSkills(scout.id))[0].name, "Space terminology");
  assert.equal(readMemory(scout.id).match(/jupiter legacy teal/gi).length, 1);
  await assert.rejects(saveMemoryEntry(agent, { kind: "decision", content: "JUPITER  personal lime" }), /already exists/);
  const [note] = await listMemory(agent, "mercury");
  const memoryApi = await import("../src/app/api/memory/route.ts");
  const routeResult = await memoryApi.GET(new Request(`http://localhost/api/memory?scope=agent&ownerId=${scout.id}&q=mercury`));
  assert.equal(routeResult.status, 200);
  assert.equal((await routeResult.json()).entries[0].id, note.id);
  assert.equal((await memoryApi.GET(new Request("http://localhost/api/memory?scope=room&ownerId=missing"))).status, 400);
  await assert.rejects(saveMemoryEntry(team, { kind: "project", content: "overwrite" }, note.id), /was removed/);
  await saveMemoryEntry(agent, { kind: "project", content: "Unrelated Saturn budget" }, note.id);
  assert.equal((await listMemory(agent, "saturn"))[0].id, note.id);
  await deleteMemoryEntry(agent, note.id);
  assert.equal((await listMemory(agent, "saturn")).length, 0);
  const otherRoom = await createRoom({
    name: "Private room", topic: "", emoji: "✦", memberIds: [quill.id], leadId: quill.id, responder: "lead", pinned: false,
  });
  assert.equal(await relevantMemory(scout, `room:${otherRoom.id}`, "Jupiter"), "");
  assert.equal(await relevantMemory(quill, `dm:${quill.id}`, "Jupiter"), "");
  assert.deepEqual(await saveMemoryEntry(team, { kind: "decision", content: "outsider" }, undefined, "wrong-bot"), { saved: false });
  for (let index = 0; index < 8; index++) {
    await saveMemoryEntry(team, { kind: "project", content: `Neptune note ${index}` });
  }
  const bounded = await relevantMemory(scout, room, "Neptune");
  assert.equal(bounded.match(/Neptune note/g).length, 3);

  const captured = new Map();
  const callSent = new Set();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), "http://knowledge.test/api/chat");
    const { model, think, messages, tools } = JSON.parse(init.body);
    assert.equal(model, "qwen3:4b");
    assert.equal(think, false);
    const system = messages[0].content;
    const user = messages.findLast((message) => message.role === "user").content.split("\n/no_think")[0];
    const response = (message) => new Response(JSON.stringify({ done: true, message }) + "\n");
    const json = (value) => response({ content: JSON.stringify(value) });
    if (system.startsWith("You are the Chief of Staff")) {
      const { bots, results } = JSON.parse(user);
      if (results) return json({ response: "Glossary draft finished." });
      const selected = bots.find((bot) => bot.skills.some((skill) => skill.capabilities.includes("Orbital vocabulary")));
      assert.equal(selected.id, scout.id);
      return json({ summary: "Draft a glossary", steps: [
        { id: "draft", title: "Glossary", botId: selected.id, dependsOn: [], instructions: "Draft the Jupiter glossary", useTools: false },
      ] });
    }
    captured.set(user, { system, tools: tools?.map((tool) => tool.function.name) ?? [] });
    if (user.startsWith("Save team") && !callSent.has(user)) {
      callSent.add(user);
      return response({ tool_calls: [{ function: { name: "team_memory_add", arguments: { kind: "decision", note: "Jupiter team choice" } } }] });
    }
    return json({ answer: user.startsWith("Draft the Jupiter glossary") ? "Jupiter glossary draft." : "Done." });
  });
  await runTurn({ bot: scout, conversationId: dm, content: "Jupiter private context" });
  const direct = captured.get("Jupiter private context");
  assert.match(direct.system, /Jupiter personal lime|Jupiter legacy teal/);
  assert.match(direct.system, /Use the mission glossary/);
  assert.doesNotMatch(direct.system, /shared violet|Mercury/);
  assert.deepEqual(direct.tools.sort(), ["memory_add", "memory_edit"]);
  await runTurn({ bot: scout, conversationId: room, content: "Jupiter room context" });
  const shared = captured.get("Jupiter room context");
  assert.match(shared.system, /Jupiter shared violet/);
  assert.doesNotMatch(shared.system, /personal lime|legacy teal/);
  assert.ok(shared.tools.includes("team_memory_add"));

  async function approvalFor() {
    return until(async () => (await listMessages(room)).at(-1)?.parts.find((part) =>
      part.kind === "tool" && part.status === "awaiting-approval"), Boolean);
  }
  const changedTurn = runTurn({ bot: scout, conversationId: room, content: "Save team blocked by skill change" });
  const stale = await approvalFor();
  const { id: skillId, name, instructions, capabilities, tools } = (await assignedSkills(scout.id))[0];
  const input = { name, instructions, capabilities, tools };
  await saveSkill({ ...input, tools: [] }, skillId);
  await assert.rejects(respondToApproval(room, scout.id, stale.toolCallId, true), /expired/);
  await changedTurn;
  assert.equal((await listMemory(team, "team choice")).length, 0);
  await saveSkill(input, skillId);
  const writing = runTurn({ bot: scout, conversationId: room, content: "Save team with approval" });
  const pending = await approvalFor();
  assert.equal((await listMemory(team, "team choice")).length, 0);
  await respondToApproval(room, scout.id, pending.toolCallId, true);
  assert.equal((await writing).status, "done");
  assert.equal((await listMemory(team, "team choice")).length, 1);

  const plan = await submitChiefPlan({ id: randomUUID(), objective: "Prepare orbital vocabulary" });
  const completed = await until(() => getChiefPlan(plan.id), (value) => value.plan.status === "completed");
  const taskId = completed.tasks[0].task.id;
  assert.equal(completed.plan.steps[0].botId, scout.id);
  const [entry] = (await listMemory(agent, "glossary draft")).filter(({ kind }) => kind === "task-summary");
  assert.equal(entry.id, `task-${taskId}`);
  await deleteMemoryEntry(agent, entry.id);
  await recoverTasks();
  assert.equal((await listMemory(agent, "glossary draft")).length, 0);
  const readOnly = await updateBot(scout.id, { approval: "readonly" });
  assert.deepEqual(await saveMemoryEntry(agent, { kind: "preference", content: "blocked" }, undefined, readOnly.id), { saved: false });
  await setAgentSkills(scout.id, []);
  assert.deepEqual(await assignedSkills(scout.id), []);
  await deleteSkill(ids.skill);
  await assert.rejects(setAgentSkills(scout.id, [ids.skill]), /no longer exists/);
});
