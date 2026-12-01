import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import test from "node:test";

async function until(read, predicate) {
  for (let index = 0; index < 300; index++) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(50);
  }
  assert.fail("Timed out waiting for the plan.");
}

// Run the same Ollama fixture in the process that exits and its replacement.
function fakeOllama(url, init) {
  assert.equal(String(url), "http://chief.test/api/chat");
  const { model, messages, format, tools, think, options } = JSON.parse(init.body);
  assert.equal(think, false);
  const system = messages[0].content;
  const last = messages.findLast((message) => message.role === "user").content;
  const reply = (content) => new Response(JSON.stringify({ message: { content }, done: true }) + "\n");
  const json = (value) => {
    assert.equal(format.type, "object");
    assert.ok(format.required.every((field) => Object.hasOwn(value, field)));
    assert.equal(tools, undefined);
    return reply(JSON.stringify(value));
  };
  if (system.startsWith("You are the Chief of Staff")) {
    assert.equal(model, "qwen3:4b");
    const { objective, bots, results } = JSON.parse(last.split("\n/no_think")[0]);
    assert.equal(options.num_predict, results ? 768 : 1152);
    if (results) {
      if (objective === "Make a brief") assert.deepEqual(results.map(({ result }) => result), ["Key findings", "Approved draft"]);
      if (objective.includes("exactly two lines")) {
        assert.equal(format.properties.lines.minItems, 2);
        assert.equal(format.properties.lines.maxItems, 2);
        return json({ lines: ["ACME-7 first line", "Second line"] });
      }
      return json({ response: results.map(({ title, status, result }) => `${title}: ${status} ${result ?? ""}`).join("\n") });
    }
    const scout = bots.find((bot) => bot.title === "Research");
    const quill = bots.find((bot) => bot.title === "Writing");
    const step = (id, title, instructions, botId, dependsOn = []) => ({ id, title, instructions, botId, dependsOn });
    const review = step("review", "Review", "Ask for a preference", quill.id, ["research"]);
    const research = step("research", "Research", "Research the topic", scout.id);
    research.useTools = false;
    const independent = step("notes", "Notes", "Write background notes", quill.id);
    if (objective === "Cyclic") research.dependsOn = ["review"];
    if (objective === "Duplicate") review.instructions = " research THE topic. ";
    if (objective === "Recursive") review.botId = "chief-of-staff";
    if (objective === "Invented constraint") return json({ summary: objective, steps: [research], constraints: ["Use French"] });
    if (objective.includes("exactly two lines")) {
      research.useTools = true;
      return json({ summary: objective, steps: [research], constraints: ["exactly two lines", "no title"] });
    }
    if (objective === "Fail one branch") {
      research.instructions = "Run a failing lookup";
      return json({ summary: objective, steps: [review, research, independent] });
    }
    return json({ summary: objective, steps: [review, research] });
  }
  if (last.startsWith("Research the topic")) {
    assert.equal(tools, undefined);
    assert.equal(options.num_predict, 512);
    assert.deepEqual(messages.map(({ role }) => role), ["system", "user"]);
    assert.match(system, /Use no tools/);
    assert.deepEqual(format.required, ["answer"]);
    if (last.includes("exactly two lines")) {
      assert.ok(last.includes("Use exactly two lines, no title, and preserve the name ACME-7."));
      assert.equal(model, "local-qwen-alias");
    }
    return reply(JSON.stringify({ answer: "Key findings" }));
  }
  if (last.startsWith("Run a failing lookup")) return new Response("Bad request", { status: 400 });
  if (last.startsWith("Write background notes")) return reply(JSON.stringify({ answer: "Independent notes" }));
  if (last.startsWith("Ask for a preference")) {
    assert.match(last, /Key findings/);
    if (messages.at(-1).role === "tool") return reply(JSON.stringify({ answer: "Approved draft" }));
    return new Response(JSON.stringify({
      message: { tool_calls: [{ function: { name: "ask_user", arguments: { question: "Use a short draft?" } } }] },
      done: true,
    }) + "\n");
  }
  throw new Error("Unexpected inference input");
}

test("Chief plans survive restart, gate dependencies and reuse durable approval and task history", { timeout: 45_000 }, async (t) => {
  process.env.OPENCREWBOT_MOCK = "0";
  process.env.OPENCREWBOT_DATA_DIR = await mkdtemp(join(tmpdir(), "opencrewbot-chief-test-"));
  process.env.OLLAMA_BASE_URL = "http://chief.test";
  delete process.env.TAVILY_API_KEY;
  const requestId = randomUUID();
  const child = await promisify(execFile)(process.execPath, [
    "--import", "./tests/source-loader.mjs", "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { setTimeout as delay } from "node:timers/promises";
      import { boot } from "./src/lib/server/service.ts";
      import { getChiefPlan, submitChiefPlan } from "./src/lib/server/chief.ts";
      ${until}
      globalThis.fetch = ${fakeOllama};
      await boot();
      const input = { id: ${JSON.stringify(requestId)}, objective: "Make a brief" };
      await Promise.all([submitChiefPlan(input), submitChiefPlan(input)]);
      const detail = await until(() => getChiefPlan(input.id), (current) => current.tasks.some(({ task }) => task.status === "awaiting-approval"));
      assert.deepEqual(detail.plan.steps.map(({ id }) => id), ["research", "review"]);
      assert.equal(detail.tasks.find(({ task }) => task.id.endsWith("-research")).task.status, "completed");
      process.exit(0);
    `,
  ], { timeout: 20_000 });
  assert.equal(child.stdout, "");

  const calls = t.mock.method(globalThis, "fetch", fakeOllama);
  const { boot, updateBot } = await import("../src/lib/server/service.ts");
  const { listBots } = await import("../src/lib/server/db.ts");
  const { cancelChiefPlan, getChiefPlan, listChiefPlans, submitChiefPlan } = await import("../src/lib/server/chief.ts");
  const { answerQuestion } = await import("../src/lib/server/runtime.ts");
  const { listTasks } = await import("../src/lib/server/tasks.ts");
  await boot();
  const read = (id) => () => getChiefPlan(id);
  const waiting = (detail) => detail.tasks.find(({ task, message }) =>
    task.status === "awaiting-approval" && message?.parts.some((part) => part.kind === "question"));
  const current = waiting(await until(read(requestId), waiting));
  assert.equal(current.task.attempts, 2);
  assert.ok(current.task.history.some(({ status }) => status === "interrupted"));
  const question = current.message.parts.find((part) => part.kind === "question");
  await answerQuestion(current.task.conversationId, current.task.botId, question.toolCallId, "Yes");
  const completed = await until(read(requestId), ({ plan }) => plan.status === "completed");
  assert.equal(completed.plan.planningAttempts, 1);
  assert.equal(completed.plan.synthesisAttempts, 1);
  assert.match(completed.plan.response, /Approved draft/);
  assert.equal((await submitChiefPlan({ id: requestId, objective: "Make a brief" })).status, "completed");
  assert.equal((await listChiefPlans()).length, 1);
  assert.equal((await listTasks()).filter(({ planId }) => planId === requestId).length, 2);
  assert.equal(calls.mock.calls.filter(({ arguments: args }) =>
    JSON.parse(args[1].body).messages.some(({ content }) => content.startsWith("Research the topic"))).length, 0);

  const invalid = await Promise.all(["Cyclic", "Duplicate", "Recursive"].map((objective) =>
    submitChiefPlan({ id: randomUUID(), objective })));
  const rejected = await Promise.all(invalid.map(({ id }) => until(read(id), ({ plan }) => plan.status === "failed")));
  assert.deepEqual(rejected.map(({ tasks }) => tasks.length), [0, 0, 0]);
  assert.deepEqual(rejected.map(({ plan }) => plan.planningAttempts), [2, 2, 2]);
  assert.match(rejected[0].plan.error, /cycle/);
  assert.match(rejected[1].plan.error, /duplicate/);
  assert.match(rejected[2].plan.error, /unavailable bot/);

  const branch = await submitChiefPlan({ id: randomUUID(), objective: "Fail one branch" });
  const partial = await until(read(branch.id), ({ plan }) => plan.status === "partial");
  assert.deepEqual(partial.plan.steps.map(({ status }) => status), ["failed", "skipped", "completed"]);
  assert.deepEqual(partial.tasks.map(({ task }) => task.attempts), [2, 1]);
  assert.match(partial.tasks[0].task.error, /HTTP 400/);
  assert.match(partial.plan.response, /Independent notes/);

  const cancellation = await submitChiefPlan({ id: randomUUID(), objective: "Cancel this plan" });
  await until(read(cancellation.id), waiting);
  await cancelChiefPlan(cancellation.id);
  const cancelled = await until(read(cancellation.id), ({ plan }) => plan.status === "cancelled");
  assert.deepEqual(cancelled.tasks.map(({ task }) => task.status), ["completed", "cancelled"]);

  const scout = (await listBots()).find((bot) => bot.name === "Scout");
  await updateBot(scout.id, { taskModels: { research: { provider: "ollama", model: "local-qwen-alias" } } });
  const constrained = await submitChiefPlan({
    id: randomUUID(), objective: "Use exactly two lines, no title, and preserve the name ACME-7. Do not use tools.",
  });
  const constrainedResult = await until(read(constrained.id), ({ plan }) => plan.status === "completed");
  assert.deepEqual(constrainedResult.plan.constraints, ["exactly two lines", "no title"]);
  assert.equal(constrainedResult.plan.response, "ACME-7 first line\nSecond line");
  assert.equal(constrainedResult.plan.responseFormat, "lines");
  assert.equal(constrainedResult.tasks[0].task.toolFree, true);
  assert.ok(constrainedResult.tasks[0].task.firstOutputAt);
  assert.equal(constrainedResult.tasks[0].message.inference[0].model, "local-qwen-alias");
  assert.ok(constrainedResult.tasks[0].message.inference[0].firstOutputMs >= 0);

  const invented = await submitChiefPlan({ id: randomUUID(), objective: "Invented constraint" });
  const filteredConstraint = await until(read(invented.id), ({ plan }) => plan.status === "completed");
  assert.deepEqual(filteredConstraint.plan.constraints, []);
  assert.equal(filteredConstraint.plan.planningAttempts, 1);
});
