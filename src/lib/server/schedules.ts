import { randomUUID } from "node:crypto";
import type { InStatement, Row } from "@libsql/client";
import { z } from "zod";
import {
  maxIntervalMinutes, minIntervalMinutes, scheduleKinds,
  type Schedule, type ScheduleRun, type ScheduleSummary,
} from "../shared/schedules";
import { db, getBot } from "./db";
import { InputError } from "./errors";
import { civilTime, nextOccurrence, scheduleTimezone } from "./schedule-time";
import { queuedTask, scheduleActiveStatuses, startTask, taskInsert } from "./tasks";

const inputSchema = z.object({
  botId: z.string().min(1),
  prompt: z.string().trim().min(1).max(20_000),
  kind: z.enum(scheduleKinds),
  startsAt: z.string().refine((value) => Number.isFinite(civilTime(value)), "Enter a valid date and time."),
  intervalMinutes: z.number().int().min(minIntervalMinutes).max(maxIntervalMinutes).optional(),
}).refine((input) => input.kind !== "interval" || input.intervalMinutes !== undefined);

function scheduleFrom(row: Row): Schedule {
  return JSON.parse(String(row.data)) as Schedule;
}

function runFrom(row: Row): ScheduleRun {
  return {
    taskId: String(row.task_id), triggeredAt: String(row.triggered_at),
    scheduledFor: row.scheduled_for === null ? null : String(row.scheduled_for),
    status: row.status as ScheduleRun["status"], error: row.error == null ? undefined : String(row.error),
  };
}

const runColumns = "r.task_id, r.triggered_at, r.scheduled_for, t.status, json_extract(t.data, '$.error') AS error";

export async function listSchedules(): Promise<ScheduleSummary[]> {
  const { rows } = await (await db()).execute(`SELECT s.data, ${runColumns}
    FROM schedules AS s
    LEFT JOIN schedule_runs AS r ON r.task_id = (
      SELECT task_id FROM schedule_runs WHERE schedule_id = s.id ORDER BY triggered_at DESC, rowid DESC LIMIT 1
    )
    LEFT JOIN tasks AS t ON t.id = r.task_id WHERE s.deleted = 0 ORDER BY s.rowid DESC`);
  return rows.map((row) => ({ ...scheduleFrom(row), lastRun: row.task_id === null ? null : runFrom(row) }));
}

export async function scheduleHistory(id: string, before?: string): Promise<ScheduleRun[]> {
  const client = await db();
  const { rows } = await client.execute({
    sql: `SELECT ${runColumns} FROM schedule_runs AS r JOIN tasks AS t ON t.id = r.task_id
      WHERE r.schedule_id = ? AND r.rowid < COALESCE(
        (SELECT rowid FROM schedule_runs WHERE task_id = ? AND schedule_id = ?), 9223372036854775807
      ) ORDER BY r.rowid DESC LIMIT 30`,
    args: [id, before ?? null, id],
  });
  return rows.map(runFrom);
}

async function readSchedule(id: string) {
  const { rows: [row] } = await (await db()).execute({
    sql: "SELECT id, revision, data FROM schedules WHERE id = ? AND deleted = 0", args: [id],
  });
  if (!row) throw new InputError("Schedule not found.");
  return row;
}

function save(row: Row, schedule: Schedule, deleted = false): InStatement {
  return {
    sql: `UPDATE schedules SET next_run_at = ?, data = ?, deleted = ?, revision = revision + 1
      WHERE id = ? AND revision = ? AND deleted = 0`,
    args: [schedule.paused || deleted ? null : schedule.nextRunAt, JSON.stringify(schedule), Number(deleted), schedule.id, Number(row.revision)],
  };
}

export async function writeSchedule(value: unknown, id?: string, now = new Date()): Promise<Schedule> {
  const parsed = inputSchema.safeParse(value);
  if (!parsed.success) throw new InputError(
    `Choose a bot and frequency, enter a valid start time and a task of up to 20,000 characters. Intervals must be ${minIntervalMinutes} to ${maxIntervalMinutes} minutes.`,
  );
  const input = parsed.data;
  if (!await getBot(input.botId)) throw new InputError("Choose an existing bot.");
  const row = id ? await readSchedule(id) : undefined;
  const previous = row && scheduleFrom(row);
  const schedule: Schedule = {
    ...input, id: id ?? randomUUID(), timezone: previous?.timezone ?? scheduleTimezone(), paused: previous?.paused ?? false, nextRunAt: null,
    intervalMinutes: input.kind === "interval" ? input.intervalMinutes : undefined,
  };
  const sameTiming = previous && previous.kind === schedule.kind && previous.startsAt === schedule.startsAt &&
    previous.timezone === schedule.timezone && previous.intervalMinutes === schedule.intervalMinutes;
  schedule.nextRunAt = sameTiming ? previous.nextRunAt : nextOccurrence(schedule, now.getTime());
  if (!sameTiming && !schedule.nextRunAt) throw new InputError("A new one-time run must start in the future.");
  const client = await db();
  if (row) {
    if (!(await client.execute(save(row, schedule))).rowsAffected) throw new InputError("The schedule changed. Try again.");
  } else {
    await client.execute({
      sql: "INSERT INTO schedules (id, next_run_at, data) VALUES (?, ?, ?)",
      args: [schedule.id, schedule.nextRunAt, JSON.stringify(schedule)],
    });
  }
  return schedule;
}

export async function controlSchedule(id: string, action: unknown, now = new Date()) {
  const row = await readSchedule(id);
  const schedule = scheduleFrom(row);
  if (action === "run-now") {
    const taskId = await enqueue(row, now, true);
    if (!taskId) throw new InputError("The schedule changed or has a run in progress.");
    return { taskId };
  }
  if (action !== "pause" && action !== "resume" && action !== "delete") throw new InputError("Invalid schedule action.");
  if (action === "resume" && schedule.paused) {
    schedule.nextRunAt = schedule.nextRunAt ? nextOccurrence(schedule, now.getTime()) : null;
    schedule.paused = false;
  } else if (action === "pause") {
    schedule.paused = true;
  }
  if (!(await (await db()).execute(save(row, schedule, action === "delete"))).rowsAffected) {
    throw new InputError("The schedule changed. Try again.");
  }
  return { schedule };
}

async function enqueue(row: Row, now: Date, manual: boolean) {
  const schedule = scheduleFrom(row);
  const task = { ...queuedTask(schedule.botId, schedule.prompt), scheduleId: schedule.id };
  const at = now.toISOString();
  const occurrence = manual ? null : schedule.nextRunAt;
  if (!manual) schedule.nextRunAt = nextOccurrence(schedule, now.getTime());
  const update = save(row, schedule);
  const client = await db();
  // Claim, queue, and advance in one write transaction. For a blocked automatic
  // occurrence, advance without queueing so missed runs cannot accumulate.
  const [claim] = await client.batch([
    {
      sql: `INSERT INTO schedule_runs (schedule_id, task_id, triggered_at, scheduled_for)
        SELECT s.id, ?, ?, ? FROM schedules AS s WHERE s.id = ? AND s.revision = ? AND s.deleted = 0
        AND NOT EXISTS (
          SELECT 1 FROM schedule_runs AS r JOIN tasks AS t ON t.id = r.task_id
          WHERE r.schedule_id = s.id AND t.status IN (${scheduleActiveStatuses})
        ) ON CONFLICT(schedule_id, scheduled_for) DO NOTHING`,
      args: [task.id, at, occurrence, schedule.id, Number(row.revision)],
    },
    taskInsert(task, { sql: "WHERE EXISTS (SELECT 1 FROM schedule_runs WHERE task_id = ?)", args: [task.id] }),
    manual ? {
      sql: "UPDATE schedules SET revision = revision + 1 WHERE id = ? AND EXISTS (SELECT 1 FROM schedule_runs WHERE task_id = ?)",
      args: [schedule.id, task.id],
    } : update,
  ], "write");
  if (!claim.rowsAffected) return null;
  startTask(task.id);
  return task.id;
}

export async function dispatchDueSchedules(now = new Date()) {
  const { rows } = await (await db()).execute({
    sql: `SELECT id, revision, data FROM schedules WHERE deleted = 0 AND next_run_at <= ?
      ORDER BY next_run_at LIMIT 20`,
    args: [now.toISOString()],
  });
  for (const row of rows) await enqueue(row, now, false);
}

const globalScheduler = globalThis as typeof globalThis & { openCrewBotScheduleTimer?: NodeJS.Timeout };

export async function startScheduler() {
  if (globalScheduler.openCrewBotScheduleTimer) return;
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await dispatchDueSchedules();
    } catch (error) {
      console.error("[opencrewbot schedules]", error);
    } finally {
      ticking = false;
    }
  };
  globalScheduler.openCrewBotScheduleTimer = setInterval(() => void tick(), 15_000).unref();
  await tick();
}
