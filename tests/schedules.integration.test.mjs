import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import test from "node:test";

test("calendar recurrence uses local wall time and intervals use elapsed time", async () => {
  const { nextOccurrence, civilTime, scheduleTimezone } = await import("../src/lib/server/schedule-time.ts");
  const daily = { timezone: "America/New_York", kind: "daily", startsAt: "2026-03-06T02:30" };
  assert.equal(nextOccurrence(daily, Date.parse("2026-03-08T00:00Z")), "2026-03-08T07:30:00.000Z");
  assert.equal(nextOccurrence(daily, Date.parse("2026-03-08T07:30Z")), "2026-03-09T06:30:00.000Z");
  const fold = { ...daily, startsAt: "2026-10-30T01:30" };
  assert.equal(nextOccurrence(fold, Date.parse("2026-11-01T00:00Z")), "2026-11-01T05:30:00.000Z");
  assert.equal(nextOccurrence(fold, Date.parse("2026-11-01T06:00Z")), "2026-11-02T06:30:00.000Z");
  assert.equal(nextOccurrence({ ...daily, kind: "weekly" }, Date.parse("2026-03-07T00:00Z")), "2026-03-13T06:30:00.000Z");
  assert.equal(nextOccurrence({ ...daily, kind: "interval", intervalMinutes: 1440 }, Date.parse("2026-03-08T07:30Z")), "2026-03-09T07:30:00.000Z");
  assert.equal(nextOccurrence({ ...daily, kind: "once" }, Date.parse("2026-03-07T00:00Z")), null);
  assert.ok(Number.isNaN(civilTime("2026-02-30T12:00")));
  process.env.OPENCREWBOT_TIMEZONE = "Invalid/Zone";
  assert.equal(scheduleTimezone(), "UTC");
});

async function until(read, ready) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const value = await read();
    if (ready(value)) return value;
    await delay(25);
  }
  assert.fail("Timed out waiting for scheduled task.");
}

test("scheduled workflows persist, recover one missed run, prevent overlap, and require approval", {
  timeout: 45_000,
}, async () => {
  process.env.OPENCREWBOT_DATA_DIR = await mkdtemp(join(tmpdir(), "opencrewbot-schedules-test-"));
  process.env.OPENCREWBOT_MOCK = "1";
  process.env.OPENCREWBOT_TIMEZONE = "Asia/Kolkata";

  const child = await promisify(execFile)(process.execPath, [
    "--import", "./tests/source-loader.mjs", "--input-type=module", "-e", `
      import { boot, updateBot } from "./src/lib/server/service.ts";
      import { listBots } from "./src/lib/server/db.ts";
      import { writeSchedule } from "./src/lib/server/schedules.ts";
      await boot();
      const { id: botId } = (await listBots()).find((bot) => bot.name === "Scout");
      await updateBot(botId, { provider: "mock", approval: "full" });
      const schedule = await writeSchedule({
        botId, prompt: "remember that scheduled notes need approval", kind: "daily", startsAt: "2020-01-01T10:00",
      }, undefined, new Date("2020-01-01T00:00Z"));
      console.log(JSON.stringify({ botId, schedule }));
    `,
  ], { timeout: 20_000 });
  const { botId, schedule } = JSON.parse(child.stdout.trim().split("\n").at(-1));
  assert.equal(schedule.nextRunAt, "2020-01-01T04:30:00.000Z");

  const { boot } = await import("../src/lib/server/service.ts");
  const { controlSchedule, dispatchDueSchedules, listSchedules, scheduleHistory, writeSchedule } = await import("../src/lib/server/schedules.ts");
  const { cancelTask, getTask } = await import("../src/lib/server/tasks.ts");
  const { db } = await import("../src/lib/server/db.ts");
  const { readMemory } = await import("../src/lib/server/memory-files.ts");
  const { respondToApproval } = await import("../src/lib/server/runtime.ts");
  await boot();
  const [restored] = await listSchedules();
  assert.equal(restored.id, schedule.id);
  assert.ok(Date.parse(restored.nextRunAt) > Date.now());
  assert.equal(restored.lastRun.scheduledFor, schedule.nextRunAt);
  const taskId = restored.lastRun.taskId;
  const waiting = await until(() => getTask(taskId), ({ task, message }) =>
    task.status === "awaiting-approval" && message?.parts.some((part) => part.status === "awaiting-approval"));
  assert.equal(waiting.task.scheduleId, schedule.id);
  assert.deepEqual(waiting.task.actions, []);
  assert.doesNotMatch(readMemory(botId), /scheduled notes need approval/);
  const audit = async () => (await (await db()).execute("SELECT event FROM approval_audit ORDER BY rowid")).rows.map((row) => row.event);
  assert.deepEqual(await audit(), ["requested"]);
  await assert.rejects(controlSchedule(schedule.id, "run-now"), /run in progress/);

  const next = new Date(restored.nextRunAt);
  await Promise.all([dispatchDueSchedules(next), dispatchDueSchedules(next)]);
  assert.equal((await scheduleHistory(schedule.id)).length, 1);
  assert.ok(Date.parse((await listSchedules())[0].nextRunAt) > +next);

  const request = waiting.message.parts.find((part) => part.status === "awaiting-approval");
  await respondToApproval(waiting.task.conversationId, botId, request.toolCallId, true);
  const done = await until(() => getTask(taskId), ({ task }) => task.status === "completed");
  assert.equal(done.task.actions[0].name, "memory_add");
  assert.deepEqual(await audit(), ["requested", "approve"]);
  assert.match(readMemory(botId), /scheduled notes need approval/);

  await controlSchedule(schedule.id, "pause", next);
  await dispatchDueSchedules(new Date(+next + 3 * 86_400_000));
  assert.equal((await scheduleHistory(schedule.id)).length, 1);
  const resumed = await controlSchedule(schedule.id, "resume", new Date(+next + 3 * 86_400_000));
  assert.equal(Date.parse(resumed.schedule.nextRunAt), +next + 4 * 86_400_000);

  const edited = await writeSchedule({ ...schedule, prompt: "ask me something" }, schedule.id, next);
  assert.equal(edited.nextRunAt, resumed.schedule.nextRunAt);
  const due = new Date(edited.nextRunAt);
  await Promise.all([dispatchDueSchedules(due), dispatchDueSchedules(due)]);
  const runs = await scheduleHistory(schedule.id);
  assert.equal(runs.length, 2);
  assert.equal(runs[0].scheduledFor, due.toISOString());
  assert.deepEqual((await scheduleHistory(schedule.id, runs[0].taskId)).map((run) => run.taskId), [taskId]);
  await cancelTask(runs[0].taskId);
  await controlSchedule(schedule.id, "pause");
  const { taskId: manual } = await controlSchedule(schedule.id, "run-now");
  assert.equal((await scheduleHistory(schedule.id))[0].scheduledFor, null);
  await cancelTask(manual);

  const oneTime = await writeSchedule({ ...schedule, kind: "once", prompt: "ask me something" }, undefined,
    new Date("2020-01-01T00:00Z"));
  await dispatchDueSchedules(new Date("2020-01-01T04:30Z"));
  assert.equal((await listSchedules()).find(({ id }) => id === oneTime.id).nextRunAt, null);
  const [oneTimeRun] = await scheduleHistory(oneTime.id);
  await cancelTask(oneTimeRun.taskId);
  await dispatchDueSchedules(new Date("2020-01-01T04:31Z"));
  assert.equal((await scheduleHistory(oneTime.id)).length, 1);

  await assert.rejects(writeSchedule({ ...schedule, botId: "missing" }), /existing bot/);
  await assert.rejects(writeSchedule({ ...schedule, kind: "interval", intervalMinutes: 2 }), /15 to 43200/);
  await controlSchedule(schedule.id, "delete");
  assert.ok(!(await listSchedules()).some(({ id }) => id === schedule.id));
  assert.equal((await scheduleHistory(schedule.id)).length, 3);

  const { GET, POST } = await import("../src/app/api/schedules/route.ts");
  const { GET: GET_HISTORY } = await import("../src/app/api/schedules/[id]/route.ts");
  const url = "http://localhost/api/schedules";
  const invalid = await POST(new Request(url, { method: "POST", body: JSON.stringify({ ...schedule, botId: "missing" }) }));
  assert.equal(invalid.status, 400);
  assert.deepEqual((await (await GET()).json()).schedules.map(({ id }) => id), [oneTime.id]);
  const response = await GET_HISTORY(new Request(`${url}/${schedule.id}`), { params: Promise.resolve({ id: schedule.id }) });
  assert.equal((await response.json()).history.length, 3);
});
