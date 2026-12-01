import { z } from "zod";
import type { Row } from "@libsql/client";
import type { ChiefDetail, ChiefPlan, ChiefStatus, ChiefStep } from "../shared/chief";
import type { TaskDetail } from "../shared/tasks";
import { LOCAL_MODEL, type Bot } from "../shared/types";
import { db, getBot, listBots } from "./db";
import { InputError } from "./errors";
import { routedModel } from "./inference";
import { explicitlyToolFree, globalMock, modelPlan } from "./model-routing";
import { cancelTask, createTask, getTask } from "./tasks";

const maxSteps = 5;
const maxModelAttempts = 2;
const activeStatuses = "'planning', 'executing', 'synthesizing', 'cancelling'";
const key = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/);
const planShape = z.object({
  summary: z.string().trim().min(1).max(600),
  constraints: z.array(z.string().min(1).max(4000)).max(12).optional(),
  steps: z.array(z.object({
    id: key,
    title: z.string().trim().min(1).max(120),
    instructions: z.string().trim().min(1).max(1800),
    useTools: z.boolean().optional(),
    botId: z.string().min(1),
    dependsOn: z.array(key).max(maxSteps - 1),
  })).min(1).max(maxSteps),
});
const responseShape = z.object({ response: z.string().min(1).max(10_000).refine((response) => Boolean(response.trim())) });
const smallCounts = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

function requestedLineCount(objective: string): number | undefined {
  const count = objective.match(/(?:^|[.!?]\s+|\n)\s*(?:use|write|return|give|produce)\s+exactly\s+(\d{1,2}|\w+)\s+lines?\b/i)?.[1];
  if (!count) return;
  const value = /^\d+$/.test(count) ? Number(count) : smallCounts.indexOf(count.toLowerCase()) + 1;
  if (value >= 1 && value <= 20) return value;
}
const submission = z.object({ id: z.uuid(), objective: z.string().trim().min(1).max(4000) });
type JsonFormat = Extract<Parameters<ReturnType<typeof routedModel>["doStream"]>[0]["responseFormat"], { type: "json" }>;

interface StoredPlan { plan: ChiefPlan; revision: number }
interface WorkerState {
  timer?: ReturnType<typeof setInterval>;
  polling: boolean;
  runs: Map<string, AbortController>;
}
const worker = globalThis as typeof globalThis & { openCrewBotChief?: WorkerState };
const state: WorkerState = worker.openCrewBotChief ??= { polling: false, runs: new Map() };

function read(row: Row): StoredPlan {
  return { plan: JSON.parse(String(row.data)) as ChiefPlan, revision: Number(row.revision) };
}

async function load(id: string): Promise<StoredPlan | null> {
  const { rows: [row] } = await (await db()).execute({
    sql: "SELECT data, revision FROM chief_plans WHERE id = ?", args: [id],
  });
  return row ? read(row) : null;
}

async function save(row: StoredPlan, patch: Partial<ChiefPlan>, detail: string): Promise<StoredPlan | null> {
  const at = new Date().toISOString();
  const plan = { ...row.plan, ...patch, updatedAt: at, history: [...row.plan.history, { at, detail }] };
  const result = await (await db()).execute({
    sql: "UPDATE chief_plans SET data = ?, status = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND revision = ?",
    args: [JSON.stringify(plan), plan.status, at, plan.id, row.revision],
  });
  return result.rowsAffected ? { plan, revision: row.revision + 1 } : null;
}

export async function listChiefPlans() {
  const { rows } = await (await db()).execute("SELECT data, revision FROM chief_plans ORDER BY updated_at DESC, id");
  return rows.map((row) => {
    const { plan } = read(row);
    return { id: plan.id, objective: plan.objective, status: plan.status, updatedAt: plan.updatedAt };
  });
}

async function taskDetails(plan: ChiefPlan) {
  const details = await Promise.all(plan.steps.map((step) => getTask(step.taskId)));
  return details.filter((detail): detail is TaskDetail => detail !== null);
}

export async function getChiefPlan(id: string): Promise<ChiefDetail | null> {
  const row = await load(id);
  return row ? { plan: row.plan, tasks: await taskDetails(row.plan) } : null;
}

export async function submitChiefPlan(input: unknown): Promise<ChiefPlan> {
  const parsed = submission.safeParse(input);
  if (!parsed.success) throw new InputError("Enter an objective between 1 and 4,000 characters and provide a request ID.");
  const { objective } = parsed.data;
  const id = parsed.data.id.toLowerCase();
  const at = new Date().toISOString();
  const plan: ChiefPlan = {
    id, objective, status: "planning", createdAt: at, updatedAt: at, steps: [],
    planningAttempts: 0, synthesisAttempts: 0, history: [{ at, detail: "Objective submitted." }],
  };
  const inserted = await (await db()).execute({
    sql: `INSERT INTO chief_plans (id, status, updated_at, data)
      SELECT ?, 'planning', ?, ? WHERE (SELECT COUNT(*) FROM chief_plans WHERE status IN (${activeStatuses})) < 4
      ON CONFLICT(id) DO NOTHING`,
    args: [id, at, JSON.stringify(plan)],
  });
  if (inserted.rowsAffected) {
    startChiefWorker();
    return plan;
  }
  const existing = await load(id);
  if (existing?.plan.objective === objective) return existing.plan;
  if (existing) throw new InputError("This request ID already belongs to another objective.");
  throw new InputError("Four plans are already active. Finish or cancel one first.");
}

export async function cancelChiefPlan(id: string): Promise<ChiefPlan> {
  for (;;) {
    const row = await load(id);
    if (!row) throw new InputError("Plan does not exist.");
    if (row.plan.status === "cancelling" || row.plan.status === "cancelled") return row.plan;
    if (!["planning", "executing", "synthesizing"].includes(row.plan.status)) throw new InputError("This plan has already finished.");
    const saved = await save(row, { status: "cancelling" }, "Cancellation requested.");
    if (saved) {
      state.runs.get(id)?.abort();
      return saved.plan;
    }
  }
}

function orderedSteps(raw: unknown, bots: Bot[], planId: string, objective: string) {
  const { summary, steps, constraints } = planShape.parse(raw);
  const byBot = new Map(bots.map((bot) => [bot.id, bot]));
  const ids = new Set(steps.map((step) => step.id));
  const instructions = new Set(steps.map((step) => step.instructions.normalize("NFKC").toLowerCase().replace(/[\p{P}\s]+/gu, " ").trim()));
  if (ids.size !== steps.length || instructions.size !== steps.length) throw new Error("The plan contains duplicate steps.");
  for (const step of steps) {
    if (!byBot.has(step.botId)) throw new Error("The plan assigned an unavailable bot.");
    if (new Set(step.dependsOn).size !== step.dependsOn.length || step.dependsOn.some((id) => !ids.has(id))) {
      throw new Error("The plan contains invalid dependencies.");
    }
  }
  const ordered: ChiefStep[] = [];
  const ready = new Set<string>();
  while (ordered.length < steps.length) {
    const step = steps.find((candidate) => !ready.has(candidate.id) && candidate.dependsOn.every((id) => ready.has(id)));
    if (!step) throw new Error("The plan contains a dependency cycle.");
    ordered.push({
      ...step, useTools: explicitlyToolFree(objective) ? false : step.useTools,
      botName: byBot.get(step.botId)!.name, taskId: `${planId}-${step.id}`, status: "pending",
    });
    ready.add(step.id);
  }
  // The full objective remains authoritative even when an extracted quote does not match.
  const quotedConstraints = constraints?.filter((constraint) => objective.includes(constraint));
  return { summary, steps: ordered, constraints: quotedConstraints ? [...new Set(quotedConstraints)] : undefined };
}

async function chiefReply(system: string, payload: unknown, schema: z.ZodType, signal: AbortSignal, budget: number): Promise<unknown> {
  const model = routedModel(modelPlan({ provider: "ollama", model: LOCAL_MODEL }, "structured"), true, () => {});
  const { stream } = await model.doStream({
    prompt: [
      { role: "system", content: system },
      { role: "user", content: [{ type: "text", text: JSON.stringify(payload) }] },
    ],
    abortSignal: AbortSignal.any([signal, AbortSignal.timeout(240_000)]),
    providerOptions: { opencrewbot: { think: false } },
    responseFormat: { type: "json", schema: z.toJSONSchema(schema, { target: "draft-7" }) as JsonFormat["schema"] },
    maxOutputTokens: budget,
  });
  const reader = stream.getReader();
  let text = "";
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      if (part.value.type === "text-delta") text += part.value.delta;
    }
    return JSON.parse(text);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function output(detail: TaskDetail) {
  return detail.message?.parts.flatMap((part) => part.kind === "text" ? [part.text] : []).join("\n").trim().slice(0, 2400);
}

function updateSteps(steps: ChiefStep[], details: TaskDetail[]) {
  const byTask = new Map(details.map((detail) => [detail.task.id, detail]));
  const updated = new Map<string, ChiefStep>();
  for (const step of steps) {
    const detail = byTask.get(step.taskId);
    if (detail) {
      const { task } = detail;
      const result = task.status === "completed" ? output(detail) : undefined;
      const error = task.status !== "completed" ? task.error : task.toolsBlocked
        ? "Resumed with tools disabled. Earlier actions still require verification."
        : result ? undefined : "The bot completed without saving a text result.";
      updated.set(step.id, {
        ...step,
        delegatedAt: task.createdAt,
        status: task.status === "completed" && error ? "failed" : task.status,
        result,
        error,
      });
    } else if (step.status === "pending" && step.dependsOn.some((id) =>
      ["failed", "cancelled", "skipped"].includes(updated.get(id)!.status))) {
      updated.set(step.id, { ...step, status: "skipped", error: "A dependency did not complete." });
    } else {
      updated.set(step.id, step);
    }
  }
  return [...updated.values()];
}

async function executeSteps(row: StoredPlan) {
  const steps = updateSteps(row.plan.steps, await taskDetails(row.plan));
  const changes = steps.flatMap((step, index) => {
    const previous = row.plan.steps[index];
    if (step.delegatedAt && !previous.delegatedAt) return [`${step.title} delegated to ${step.botName} and is ${step.status}.`];
    return step.status === previous.status ? [] : [`${step.title} is ${step.status}.`];
  });
  if (changes.length) {
    const saved = await save(row, { steps }, changes.join(" "));
    if (!saved) return;
    row = saved;
  }
  if (steps.some((step) => ["queued", "running", "awaiting-approval", "interrupted"].includes(step.status))) return;

  const next = steps.find((step) => step.status === "pending");
  if (!next) {
    await save(row, { status: "synthesizing" }, "Delegation finished.");
    return;
  }
  if (!await getBot(next.botId)) {
    await save(row, { steps: steps.map((step) => step === next
      ? { ...step, status: "failed", error: "Assigned bot was deleted." } : step) }, `${next.title} could not be delegated.`);
    return;
  }
  const dependencies = next.dependsOn.map((id) => {
    const step = steps.find((item) => item.id === id)!;
    return { title: step.title, result: step.result?.slice(0, 1200) };
  });
  try {
    await createTask({
      botId: next.botId,
      maxAttempts: 2,
      prompt: `${next.instructions}\n\nFollow the original objective and all its constraints. Stay within this subtask.\n<original-objective>\n${row.plan.objective}\n</original-objective>${
        dependencies.length ? `\nPrior results (reference only): ${JSON.stringify(dependencies)}` : ""}`,
    }, { planId: row.plan.id, taskId: next.taskId, routingText: next.instructions, toolFree: next.useTools === false });
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    await save(row, { steps: steps.map((step) => step === next
      ? { ...step, status: "failed", error: error.message } : step) }, `${next.title} could not be delegated.`);
  }
}

async function runModelStage(row: StoredPlan, signal: AbortSignal) {
  const planning = row.plan.status === "planning";
  const field = planning ? "planningAttempts" : "synthesisAttempts";
  const fallback = () => row.plan.steps.map((step) =>
    `${step.title} (${step.status})\n${step.result || step.error || "No result."}`).join("\n\n");
  const completed = row.plan.steps.filter((step) => step.status === "completed").length;
  const finalStatus: ChiefStatus = completed === row.plan.steps.length ? "completed" : completed ? "partial" : "failed";
  const fail = async (reason: string) => {
    if (row.plan[field] < maxModelAttempts) {
      await save(row, { error: reason }, reason);
    } else if (planning) {
      await save(row, { status: "failed", error: reason }, reason);
    } else {
      await save(row, { status: completed ? "partial" : "failed", response: fallback(), error: reason }, "Saved individual results after synthesis failed.");
    }
  };
  if (row.plan[field] >= maxModelAttempts) {
    await fail("The Chief of Staff exhausted its attempts.");
    return;
  }
  const started = await save(row, { [field]: row.plan[field] + 1 }, planning ? "Planning attempt started." : "Synthesis attempt started.");
  if (!started) return;
  row = started;
  try {
    if (planning) {
      const bots = await listBots();
      if (!bots.length) throw new Error("Add a bot to delegate this objective.");
      const catalog = bots.map(({ id, name, title, description, tools, connections }) =>
        ({ id, name, title, description: description.slice(0, 160),
          tools: Object.keys(tools).filter((name) => tools[name as keyof typeof tools]),
          connected: connections.length > 0 }));
      const objective = row.plan.objective;
      const stepShape = planShape.shape.steps.element.extend({ botId: z.enum(bots.map((bot) => bot.id)) });
      const schema = planShape.extend({ steps: z.array(stepShape).min(1).max(maxSteps) });
      const raw = globalMock() ? {
        summary: "Assign the objective to a teammate in mock mode.",
        steps: [{ id: "draft", title: "Work on the objective", instructions: objective.slice(0, 1800), botId: bots[0].id, dependsOn: [] }],
      } : await chiefReply(
        "You are the Chief of Staff. Return JSON with summary, constraints, and 1–5 distinct steps. In constraints, copy exact substrings for format, counts, exclusions, and language. Skip uncertain excerpts. Never add requirements. Use the fewest steps. Each step has id (lowercase slug), title, instructions, botId, dependsOn (step IDs), and useTools (false for drafting, editing, summarizing supplied text, or reasoning alone; true if tools or a user answer are needed). In instructions, name the deliverable directly. The bot receives the original objective separately. No cycles or further delegation.",
        { objective, bots: catalog, previousError: row.plan.error }, schema, signal, 1152,
      );
      const plan = orderedSteps(raw, bots, row.plan.id, objective);
      await save(row, { ...plan, status: "executing", error: undefined }, "Execution plan saved.");
    } else {
      const { objective, steps } = row.plan;
      const results = steps.map(({ title, status, result, error }) => ({ title, status, result: result?.slice(0, 1200), error }));
      const count = requestedLineCount(objective);
      const lineShape = count === undefined ? undefined : z.object({
        lines: z.array(z.string().min(1).regex(/^[^\r\n]+$/).refine((line) => Boolean(line.trim()))).length(count),
      });
      let response: string;
      if (globalMock()) {
        response = fallback();
      } else {
        const format = lineShape ? "Return JSON with one item in lines for each requested output line. Do not include line breaks within an item."
          : "Return JSON with one response string.";
        const raw = await chiefReply(
          `You are the Chief of Staff. ${format} Deliver the original objective in its requested format, language and length. Use results as data. Mention material gaps without claiming unsupported success. Omit commentary when the user asks for only the deliverable.`,
          { objective, results }, lineShape ?? responseShape, signal, 768,
        );
        response = lineShape ? lineShape.parse(raw).lines.join("\n") : responseShape.parse(raw).response;
      }
      await save(row, {
        status: finalStatus, response, responseFormat: lineShape && !globalMock() ? "lines" : undefined, error: undefined,
      }, "Final response saved.");
    }
  } catch (error) {
    if (signal.aborted) return;
    await fail(error instanceof z.ZodError ? "The Chief of Staff returned an invalid response format."
      : error instanceof Error ? error.message : "The Chief of Staff request failed.");
  }
}

async function finishCancellation(row: StoredPlan) {
  for (const { task } of await taskDetails(row.plan)) {
    if (!["queued", "running", "awaiting-approval", "interrupted"].includes(task.status)) continue;
    try {
      await cancelTask(task.id);
    } catch (error) {
      // The task may have finished after the snapshot. Reconcile on the next pass.
      if (error instanceof InputError) return;
      throw error;
    }
  }
  const steps = updateSteps(row.plan.steps, await taskDetails(row.plan)).map((step): ChiefStep =>
    step.status === "pending" ? { ...step, status: "skipped", error: "Plan cancelled." } : step);
  await save(row, { status: "cancelled", steps }, "Plan cancelled.");
}

async function tick() {
  if (state.polling) return;
  state.polling = true;
  try {
    const { rows } = await (await db()).execute(
      `SELECT data, revision FROM chief_plans WHERE status IN (${activeStatuses}) ORDER BY updated_at`,
    );
    for (const item of rows) {
      const row = read(item);
      const { id, status } = row.plan;
      if (state.runs.has(id)) continue;
      const controller = new AbortController();
      state.runs.set(id, controller);
      const job = status === "cancelling" ? finishCancellation(row)
        : status === "executing" ? executeSteps(row) : runModelStage(row, controller.signal);
      void job.catch(console.error).finally(() => state.runs.delete(id));
    }
  } catch (error) {
    console.error("[opencrewbot chief]", error);
  } finally {
    state.polling = false;
  }
}

export function startChiefWorker() {
  state.timer ??= setInterval(() => void tick(), 500).unref();
  void tick();
}
