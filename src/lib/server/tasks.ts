import { randomUUID } from "node:crypto";
import type { InStatement } from "@libsql/client";
import type { ChatMessage } from "../shared/types";
import type { Task, TaskDetail, TaskPhase, TaskStatus } from "../shared/tasks";
import { db, getBot, listMessages } from "./db";
import { InputError } from "./errors";
import { classifyTask, explicitlyToolFree } from "./model-routing";
import { forgetConversation, runTurn, stopConversation } from "./runtime";
import { taskMemory } from "./knowledge";

const globalTasks = globalThis as typeof globalThis & { openCrewBotTaskRuns?: Map<string, AbortController> };
const runs = globalTasks.openCrewBotTaskRuns ??= new Map();
const active = (task: Task) => task.status === "running" || task.status === "awaiting-approval";
const now = () => new Date().toISOString();

function transition(task: Task, status: TaskStatus, detail?: string): Task {
  const at = now();
  const progress = { queued: 0, running: 25, "awaiting-approval": 50, completed: 100,
    failed: task.progress, cancelled: task.progress, interrupted: task.progress };
  return {
    ...task, status, progress: status === "running" || status === "awaiting-approval"
      ? Math.max(progress[status], task.progress) : progress[status],
    updatedAt: at,
    finishedAt: ["completed", "failed", "cancelled", "interrupted"].includes(status) ? at : undefined,
    history: [...task.history, { at, status, detail }],
  };
}

async function change(id: string, update: (task: Task) => Task | undefined, executingPlanId?: string, message?: ChatMessage | null, resuming = false): Promise<Task | null> {
  const client = await db();
  const guard = resuming ? ` AND NOT EXISTS (
    SELECT 1 FROM schedule_runs AS own
    JOIN schedule_runs AS other ON other.schedule_id = own.schedule_id AND other.task_id <> own.task_id
    JOIN tasks AS running ON running.id = other.task_id
    WHERE own.task_id = tasks.id AND running.status IN (${scheduleActiveStatuses})
  )` : executingPlanId ? " AND EXISTS (SELECT 1 FROM chief_plans WHERE id = ? AND status = 'executing')" : "";
  const guardArgs = executingPlanId ? [executingPlanId] : [];
  // Compare and swap the task snapshot, checkpoints and history together.
  for (;;) {
    const { rows: [row] } = await client.execute({
      sql: `SELECT revision, data FROM tasks WHERE id = ?${guard}`, args: [id, ...guardArgs],
    });
    if (!row) return null;
    const next = update(JSON.parse(String(row.data)) as Task);
    if (!next) return null;
    const snapshot = JSON.stringify(next);
    const updateRow = {
      sql: `UPDATE tasks SET status = ?, updated_at = ?, data = ?, revision = revision + 1 WHERE id = ? AND revision = ?${guard}`,
      args: [next.status, next.updatedAt, snapshot, id, row.revision, ...guardArgs],
    };
    const answer = next.status === "completed" && !next.toolsBlocked
      ? message?.parts.flatMap((part) => part.kind === "text" ? [part.text] : []).join("\n").trim() : undefined;
    const saved = answer
      ? (await client.batch([updateRow, taskMemory(next, answer, snapshot)], "write"))[0]
      : await client.execute(updateRow);
    if (saved.rowsAffected) return next;
  }
}

export async function listTasks(): Promise<Task[]> {
  const result = await (await db()).execute("SELECT data FROM tasks ORDER BY updated_at DESC, id");
  return result.rows.map((row) => JSON.parse(String(row.data)) as Task);
}

async function latestMessage(task: Task): Promise<ChatMessage | null> {
  return task.conversationId ? (await listMessages(task.conversationId, 1))[0] ?? null : null;
}

export async function getTask(id: string): Promise<TaskDetail | null> {
  const { rows: [row] } = await (await db()).execute({ sql: "SELECT data FROM tasks WHERE id = ?", args: [id] });
  if (!row) return null;
  const task = JSON.parse(String(row.data)) as Task;
  return { task, message: await latestMessage(task) };
}

export async function createTask(
  input: { botId?: unknown; prompt?: unknown; maxAttempts?: unknown } | null,
  delegation?: { taskId: string; planId: string; routingText: string; toolFree?: boolean; handoffs?: Task["handoffs"] },
): Promise<Task | null> {
  const botId = input?.botId;
  const prompt = typeof input?.prompt === "string" ? input.prompt.trim() : "";
  const maxAttempts = input?.maxAttempts === undefined ? 3 : input.maxAttempts;
  if (delegation) {
    const existing = await getTask(delegation.taskId);
    if (existing) return existing.task;
  }
  if (typeof botId !== "string" || !await getBot(botId)) throw new InputError("Choose an existing bot.");
  if (!prompt || prompt.length > 20_000) throw new InputError("Enter a task between 1 and 20,000 characters.");
  if (typeof maxAttempts !== "number" || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) {
    throw new InputError("Maximum attempts must be between 1 and 5.");
  }
  const task = queuedTask(botId, prompt, maxAttempts, delegation);
  const inserted = await (await db()).execute(taskInsert(task, delegation ? {
    sql: "FROM chief_plans WHERE id = ? AND status = 'executing' ON CONFLICT(id) DO NOTHING",
    args: [delegation.planId],
  } : undefined));
  if (!inserted.rowsAffected) return (await getTask(task.id))?.task ?? null;
  startTask(task.id);
  return task;
}

export const scheduleActiveStatuses = "'queued', 'running', 'awaiting-approval', 'interrupted'";

export function queuedTask(botId: string, prompt: string, maxAttempts = 3,
  delegation?: { taskId: string; planId: string; routingText: string; toolFree?: boolean; handoffs?: Task["handoffs"] }): Task {
  const at = now();
  const routingText = delegation?.routingText ?? prompt;
  const task: Task = {
    id: delegation?.taskId ?? randomUUID(), planId: delegation?.planId, routingText: delegation?.routingText,
    handoffs: delegation?.handoffs,
    toolFree: delegation?.toolFree || explicitlyToolFree(routingText) || classifyTask(routingText) === "structured",
    botId, prompt, maxAttempts,
    status: "queued", progress: 0, createdAt: at, updatedAt: at,
    attempts: 0, attemptsSinceResume: 0, toolsBlocked: false, actions: [], history: [{ at, status: "queued" }],
  };
  return task;
}

export function taskInsert(task: Task, guard?: { sql: string; args: string[] }): InStatement {
  const args = [task.id, task.status, task.createdAt, JSON.stringify(task)];
  return {
    sql: `INSERT INTO tasks (id, status, updated_at, data) SELECT ?, ?, ?, ? ${guard?.sql ?? ""}`,
    args: [...args, ...(guard?.args ?? [])],
  };
}

export async function cancelTask(id: string): Promise<Task> {
  const task = await change(id, (task) => active(task) || task.status === "queued" || task.status === "interrupted"
    ? transition(task, "cancelled", "Cancelled by user.") : undefined);
  if (!task) throw new InputError("This task cannot be cancelled.");
  runs.get(id)?.abort();
  if (task.conversationId) await stopConversation(task.conversationId).catch(console.error);
  return task;
}

export async function resumeTask(id: string): Promise<Task> {
  const task = await change(id, (task) => {
    if (task.status !== "interrupted" && task.status !== "failed") return;
    if (task.planId && task.status === "failed") return;
    const toolsBlocked = task.actions.length > 0;
    return transition({ ...task, attemptsSinceResume: 0, toolsBlocked, error: undefined }, "queued",
      toolsBlocked ? "Resumed with tools disabled to avoid repeating earlier actions." : "Resumed by user.");
  }, undefined, undefined, true);
  if (!task) throw new InputError("This task cannot be resumed.");
  startTask(id);
  return task;
}

export function startTask(id: string) {
  if (runs.has(id)) return;
  const controller = new AbortController();
  runs.set(id, controller);
  void executeTask(id, controller.signal).catch(async (error) => {
    console.error("[opencrewbot task]", error);
    await change(id, (task) => active(task) ? transition(task, "interrupted", "The worker stopped unexpectedly.") : undefined);
  }).finally(() => {
    runs.delete(id);
    // A resume can queue the next activation while the previous turn tears down.
    void getTask(id).then((detail) => {
      if (detail?.task.status === "queued") startTask(id);
    }).catch(console.error);
  }).catch(console.error);
}

function settle(task: Task, message: ChatMessage | null, reason: string, recovery = false): Task {
  if (message?.status === "done") return transition({ ...task, error: undefined }, "completed");
  const hadActions = task.actions.some((action) => action.messageId === task.messageId);
  if (hadActions || (!recovery && message?.status === "stopped")) {
    return transition({ ...task, error: reason }, "interrupted", reason);
  }
  const status = task.attemptsSinceResume < task.maxAttempts ? "queued" : recovery ? "interrupted" : "failed";
  return transition({ ...task, error: reason }, status, reason);
}

async function executeTask(id: string, signal: AbortSignal) {
  while (!signal.aborted) {
    const messageId = randomUUID();
    const conversationId = `task:${messageId}`;
    const task = await change(id, (task) => task.status === "queued" ? transition({
      ...task, attempts: task.attempts + 1, attemptsSinceResume: task.attemptsSinceResume + 1,
      startedAt: task.startedAt ?? now(), error: undefined, messageId, conversationId,
      attemptStartedAt: now(), phaseStartedAt: now(), phase: "preparing", firstOutputAt: undefined,
    }, "running", `Attempt ${task.attempts + 1} started.`) : undefined);
    if (!task) return;

    const current = (update: (task: Task) => Task | undefined, executingPlanId?: string, message?: ChatMessage | null) => change(id, (task) =>
      active(task) && task.messageId === messageId ? update(task) : undefined, executingPlanId, message);
    const bot = await getBot(task.botId);
    if (!bot) {
      await current((task) => transition({ ...task, error: "Assigned bot was deleted." }, "failed", "Assigned bot was deleted."));
      return;
    }

    let waiting = false;
    let updates = Promise.resolve();
    let error: string | undefined;
    let toolCalls = 0;
    let inferences = 0;
    let lastPhase: TaskPhase = "preparing";
    try {
      const previousActions = task.actions.map((action) => `- ${action.name}: ${action.outcome ?? "outcome unknown"}`).join("\n");
      const content = task.toolsBlocked ? `${task.prompt}\n\nThis task was resumed with tools disabled. Use these earlier execution checkpoints to summarize progress and identify anything still requiring verification. A tool returning does not prove the requested change succeeded.\n${previousActions}` : task.prompt;
      await runTurn({
        bot, conversationId, content, taskText: task.routingText ?? task.prompt,
        taskRun: {
          messageId, signal, toolsBlocked: task.toolsBlocked || task.toolFree === true,
          requireApproval: Boolean(task.scheduleId),
          outputBudget:
             process.env.OPENCREWBOT_CLOUD_MODE === "1"
               ? 2048
               :task.planId
                ?(task.toolFree ? 512 : 768)
                :1024,
          phase: (phase) => {
            if (phase === lastPhase) return;
            lastPhase = phase;
            const at = now();
            updates = updates.then(async () => {
              await current((task) => ({
                ...task, phase, phaseStartedAt: at, updatedAt: at,
                firstOutputAt: task.firstOutputAt ?? (phase === "receiving-output" ? at : undefined),
                progress: phase === "receiving-output" ? Math.max(65, task.progress) : task.progress,
              }));
            }).catch(console.error);
          },
          beforeInference: task.planId ? () => {
            signal.throwIfAborted();
            if (++inferences > 16) throw new Error("This delegated attempt reached its inference limit.");
          } : undefined,
          waiting: (next) => {
            if (waiting === next) return;
            waiting = next;
            updates = updates.then(async () => {
              await current((task) => transition(task, next ? "awaiting-approval" : "running"));
            }).catch(console.error);
          },
          beforeTool: async (name) => {
            signal.throwIfAborted();
            if (task.planId && ++toolCalls > 12) throw new Error("This delegated attempt reached its tool-call limit.");
            if (name === "ask_user") return;
            const action = { id: randomUUID(), name, messageId, startedAt: now() };
            const checkpoint = await current((task) => ({
              ...task, actions: [...task.actions, action], updatedAt: action.startedAt, progress: Math.max(50, task.progress),
              phase: "running-tool", phaseStartedAt: action.startedAt,
            }), task.planId);
            if (!checkpoint) throw new Error("This task is no longer active.");
            signal.throwIfAborted();
            return async (outcome) => {
              const at = now();
              // A tool may settle after cancellation. Preserve its outcome without changing the task status.
              await change(id, (task) => ({
                ...task, updatedAt: at,
                actions: task.actions.map((saved) => saved.id === action.id ? { ...saved, finishedAt: at, outcome } : saved),
              }));
            };
          },
        },
      });
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      await updates;
      forgetConversation(conversationId);
    }
    const message = await latestMessage(task);
    const finished = await current((task) => settle(task, message, message?.error ?? error ?? "The turn ended before it completed."), undefined, message);
    if (finished?.status !== "queued") return;
  }
}

/** Recover terminal replies written just before shutdown, and requeue only safe attempts. */
export async function recoverTasks() {
  for (const task of (await listTasks()).filter(active)) {
    const message = await latestMessage(task);
    await change(task.id, (latest) => {
      if (!active(latest) || latest.messageId !== task.messageId) return;
      const reason = "Server restarted before the attempt completed.";
      const recovered = settle(latest, message, reason, true);
      return recovered.status === "queued" ? transition(transition(latest, "interrupted", reason), "queued", "Safe attempt requeued.") : recovered;
    }, undefined, message);
  }
}

export async function startQueuedTasks() {
  const { rows } = await (await db()).execute(`SELECT id FROM tasks WHERE status = 'queued'
    AND (json_extract(data, '$.planId') IS NULL OR EXISTS (
      SELECT 1 FROM chief_plans WHERE id = json_extract(tasks.data, '$.planId') AND status = 'executing'
    )) ORDER BY updated_at`);
  for (const row of rows) startTask(String(row.id));
}
