import { json, z } from "zod";
import type { Row, InStatement } from "@libsql/client";
import type { AgentProposal, ChiefDetail, ChiefPlan, ChiefStatus, ChiefStep } from "../shared/chief";
import type { Task, TaskDetail } from "../shared/tasks";
import type { Bot } from "../shared/types";
import { defaultModelTarget } from "./model-defaults";
import { db, getBot, listBots } from "./db";
import { InputError } from "./errors";
import { routedModel } from "./inference";
import { explicitlyToolFree, globalMock, modelPlan } from "./model-routing";
import { cancelTask, createTask, getTask } from "./tasks";
import { botIdentity, prepareBot } from "./bots";
import { publish } from "./bus";
import { listSkills } from "./skills";
import { skillTools, type Skill, type SkillTool } from "../shared/knowledge";

const maxSteps = 5;
const maxModelAttempts = 2;
const activeStatuses = "'planning', 'executing', 'synthesizing', 'cancelling'";
const candidateId = "new-agent";
const proposalShape = z.object({
  name: z.string().trim().min(1).max(40),
  title: z.string().trim().min(1).max(60),
  description: z.string().trim().min(1).max(300),
  instructions: z.string().trim().min(1).max(1800),
  capabilities: z.array(z.string().trim().min(1).max(80)).min(1).max(6),
  askUser: z.boolean(),
  reason: z.string().trim().min(1).max(350),
});
const key = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/);
const planShape = z.object({
  summary: z.string().trim().min(1).max(600),
  constraints: z.array(z.string().min(1).max(4000)).max(12).optional(),
  proposal: proposalShape.optional(),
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
const submission = z.object({ id: z.uuid(), objective: z.string().trim().min(1).max(4000), mode: z.literal("agent").optional() });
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

function approvalAudit(plan: ChiefPlan, event: "requested" | "approve" | "decline"): InStatement {
  return {
    sql: `INSERT OR IGNORE INTO approval_audit
      (request_id, event, created_at, conversation_id, bot_id, message_id, tool_category)
      SELECT ?, ?, ?, ?, ?, ?, 'agent-creation' FROM chief_plans WHERE id = ? AND data = ?`,
    args: [plan.id, event, plan.updatedAt, `chief:${plan.id}`, plan.proposal?.botId ?? "", plan.id, plan.id, JSON.stringify(plan)],
  };
}

async function save(row: StoredPlan, patch: Partial<ChiefPlan>, detail: string): Promise<StoredPlan | null> {
  const at = new Date().toISOString();
  const plan = { ...row.plan, ...patch, updatedAt: at, history: [...row.plan.history, { at, detail }] };
  const update = {
    sql: "UPDATE chief_plans SET data = ?, status = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND revision = ?",
    args: [JSON.stringify(plan), plan.status, at, plan.id, row.revision],
  };
  const client = await db();
  const result = patch.status === "awaiting-agent-approval"
    ? (await client.batch([update, approvalAudit(plan, "requested")], "write"))[0]
    : await client.execute(update);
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
  const { objective, mode } = parsed.data;
  const id = parsed.data.id.toLowerCase();
  const at = new Date().toISOString();
  const plan: ChiefPlan = {
    id, objective, mode, status: "planning", createdAt: at, updatedAt: at, steps: [],
    planningAttempts: 0, synthesisAttempts: 0, history: [{ at, detail: "Objective submitted." }],
  };
  const inserted = await (await db()).execute({
    sql: `INSERT INTO chief_plans (id, status, updated_at, data)
      SELECT ?, 'planning', ?, ? WHERE (SELECT COUNT(*) FROM chief_plans WHERE status IN (${activeStatuses}, 'awaiting-agent-approval')) < 4
      ON CONFLICT(id) DO NOTHING`,
    args: [id, at, JSON.stringify(plan)],
  });
  if (inserted.rowsAffected) {
    startChiefWorker();
    return plan;
  }
  const existing = await load(id);
  if (existing?.plan.objective === objective && existing.plan.mode === mode) return existing.plan;
  if (existing) throw new InputError("This request ID already belongs to another objective.");
  throw new InputError("Four plans are already active. Finish or cancel one first.");
}

export async function cancelChiefPlan(id: string): Promise<ChiefPlan> {
  for (;;) {
    const row = await load(id);
    if (!row) throw new InputError("Plan does not exist.");
    if (row.plan.status === "awaiting-agent-approval") return decideChiefAgent(id, false, true);
    if (row.plan.status === "cancelling" || row.plan.status === "cancelled") return row.plan;
    if (!["planning", "executing", "synthesizing"].includes(row.plan.status)) throw new InputError("This plan has already finished.");
    const saved = await save(row, { status: "cancelling" }, "Cancellation requested.");
    if (saved) {
      state.runs.get(id)?.abort();
      return saved.plan;
    }
  }
}

function duplicateProposal(proposal: AgentProposal, bots: Bot[]) {
  const name = botIdentity(proposal.name);
  const title = botIdentity(proposal.title);
  if (!name || !title) throw new InputError("An agent name and specialty must contain letters or numbers.");
  return bots.some((bot) => botIdentity(bot.name) === name || botIdentity(bot.title) === title);
}

export async function decideChiefAgent(id: string, approve: boolean, cancel = false): Promise<ChiefPlan> {
  const row = await load(id);
  const proposal = row?.plan.proposal;
  const decision = approve ? "approved" : "declined";
  if (row && proposal?.decision === decision) return row.plan;
  if (!row || !proposal || row.plan.status !== "awaiting-agent-approval") throw new InputError("This agent proposal is no longer pending.");
  if (approve && duplicateProposal(proposal, await listBots())) {
    const latest = await load(id);
    if (latest?.plan.proposal?.decision === decision) return latest.plan;
    throw new InputError("An agent with this name or specialty already exists.");
  }
  const bot = approve ? { ...await prepareBot({
    name: proposal.name, title: proposal.title, description: proposal.description,
    instructions: proposal.instructions, capabilities: proposal.capabilities,
    emoji: "✦", color: "#6b65d8", ...defaultModelTarget(),
    approval: "readonly", pinned: false, connections: [],
    tools: { webSearch: false, memory: false, codeMode: false, browser: false, askUser: proposal.askUser },
  }, `gen-${id}`), provisioning: { nameKey: botIdentity(proposal.name), specialtyKey: botIdentity(proposal.title) } } : undefined;
  const at = new Date().toISOString();
  const status = cancel || (!approve && row.plan.mode === "agent") ? "cancelled" : row.plan.mode === "agent" ? "completed" : "executing";
  const plan: ChiefPlan = {
    ...row.plan, status, updatedAt: at, proposal: { ...proposal, decision, botId: bot?.id },
    steps: row.plan.steps.map((step) => step.botId !== candidateId ? step : bot
      ? { ...step, botId: bot.id } : { ...step, status: "skipped", error: "Agent creation was declined." }),
    history: [...row.plan.history, { at, detail: bot ? `Agent ${bot.name} approved and created.` : "Agent creation declined." }],
  };
  const client = await db();
  const botData = bot ? JSON.stringify(bot) : undefined;
  const statements: InStatement[] = [];
  if (bot && botData) statements.push({
    sql: `INSERT INTO bots (id, data)
      SELECT ?, ? FROM chief_plans WHERE id = ? AND revision = ? AND status = 'awaiting-agent-approval'
      AND NOT EXISTS (SELECT 1 FROM bots WHERE lower(trim(json_extract(data, '$.name'))) = lower(?)
        OR lower(trim(json_extract(data, '$.title'))) = lower(?) OR json_extract(data, '$.handle') = ?
        OR json_extract(data, '$.provisioning.nameKey') = ? OR json_extract(data, '$.provisioning.specialtyKey') = ?)
      ON CONFLICT(id) DO NOTHING`,
    args: [bot.id, botData, id, row.revision, bot.name, bot.title, bot.handle, bot.provisioning.nameKey, bot.provisioning.specialtyKey],
  });
  statements.push({
    sql: `UPDATE chief_plans SET data = ?, status = ?, updated_at = ?, revision = revision + 1
      WHERE id = ? AND revision = ?${bot ? " AND EXISTS (SELECT 1 FROM bots WHERE id = ? AND data = ?)" : ""}`,
    args: [JSON.stringify(plan), status, at, id, row.revision, ...(bot && botData ? [bot.id, botData] : [])],
  }, approvalAudit(plan, approve ? "approve" : "decline"));
  const results = await client.batch(statements, "write");
  if (!results.at(-2)?.rowsAffected) {
    const latest = await load(id);
    if (latest?.plan.proposal?.decision === decision) return latest.plan;
    throw new InputError(latest?.revision === row.revision ? "An agent with this name or specialty already exists." : "This agent proposal is no longer pending.");
  }
  if (bot) publish({ type: "bots-changed" });
  return plan;
}

function orderedSteps(raw: unknown, bots: Bot[], planId: string, objective: string) {
  const { summary, steps, constraints, proposal } = planShape.parse(raw);
  const byBot = new Map(bots.map((bot) => [bot.id, bot]));
  if (proposal && (!steps.some((step) => step.botId === candidateId) || duplicateProposal(proposal, bots))) {
    throw new Error("Propose an agent only for an assigned step with a specialty the roster lacks.");
  }
  const ids = new Set(steps.map((step) => step.id));
  const instructions = new Set(steps.map((step) => step.instructions.normalize("NFKC").toLowerCase().replace(/[\p{P}\s]+/gu, " ").trim()));
  if (ids.size !== steps.length || instructions.size !== steps.length) throw new Error("The plan contains duplicate steps.");
  for (const step of steps) {
    if (!byBot.has(step.botId) && !(step.botId === candidateId && proposal)) throw new Error("The plan assigned an unavailable bot.");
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
      botName: byBot.get(step.botId)?.name ?? proposal!.name, taskId: `${planId}-${step.id}`, status: "pending",
    });
    ready.add(step.id);
  }
  // The full objective remains authoritative even when an extracted quote does not match.
  const quotedConstraints = constraints?.filter((constraint) => objective.includes(constraint));
  return { summary, steps: ordered, proposal, constraints: quotedConstraints ? [...new Set(quotedConstraints)] : undefined };
}

async function chiefReply(system: string, payload: unknown, schema: z.ZodType, signal: AbortSignal, budget: number): Promise<unknown> {
  const model = routedModel(modelPlan(defaultModelTarget(), "structured"), true, () => {});
  const jsonSchema = z.toJSONSchema(schema, {
    target: "draft-7",
  }) as JsonFormat["schema"];

  const systemPrompt =
  process.env.OPENCREWBOT_CLOUD_MODE === "1"
    ? `${system}

  Return only a valid JSON object matching this JSON schema exactly:
  ${JSON.stringify(jsonSchema)}

  Include all required properties.
  Use the exact property names and data types.
  Omit optional properties when they are not applicable.
  Do not include Markdown or explanatory text.`
      : system;

  const { stream } = await model.doStream({
    prompt: [
      { role: "system", content: systemPrompt },
      { role: "user", content: [{ type: "text", text: JSON.stringify(payload) }] },
    ],
    abortSignal: AbortSignal.any([signal, AbortSignal.timeout(240_000)]),
    providerOptions: { opencrewbot: { think: false } },
    responseFormat: { type: "json", schema: jsonSchema},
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
  const dependencies: NonNullable<Task["handoffs"]> = next.dependsOn.map((id) => {
    const step = steps.find((item) => item.id === id)!;
    return { taskId: step.taskId, botId: step.botId, botName: step.botName, title: step.title, result: step.result?.slice(0, 1200) };
  });
  try {
    await createTask({
      botId: next.botId,
      maxAttempts: 2,
      prompt: `${next.instructions}\n\nFollow the original objective and all its constraints. Stay within this subtask.\n<original-objective>\n${row.plan.objective}\n</original-objective>${
        dependencies.length ? `\nPrior results (reference only): ${JSON.stringify(dependencies.map(({ botName, title, result }) => ({ botName, title, result })))}` : ""}`,
    }, { planId: row.plan.id, taskId: next.taskId, routingText: next.instructions, toolFree: next.useTools === false, handoffs: dependencies });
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
      const [bots, { skills, assignments }] = await Promise.all([listBots(), listSkills()]);
      const bySkill = new Map(skills.map((skill) => [skill.id, skill]));
      const objective = row.plan.objective;
      const byBot = new Map<string, Skill[]>();
      for (const link of assignments) {
        const assigned = byBot.get(link.botId) ?? [];
        assigned.push(bySkill.get(link.skillId)!);
        byBot.set(link.botId, assigned);
      }
      const tokens = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
      const terms = tokens(objective);
      const overlap = (text: string) => [...tokens(text)].filter((word) => terms.has(word)).length;
      const ranked = bots.map(({ id, name, title, description, tools, connections, capabilities }) => {
        const assigned = byBot.get(id) ?? [];
        const permitted = (tool: SkillTool) => !assigned.length || assigned.some((skill) => skill.tools.includes(tool));
        const score = overlap([name, title, description, ...(capabilities ?? [])].join(" ")) +
          2 * overlap(assigned.flatMap((skill) => [skill.name, ...skill.capabilities]).join(" "));
        return { score, entry: {
          id, name, title, description: description?.slice(0, 100),
          tools: skillTools.filter((name) => name !== "connections" && tools[name] && permitted(name)),
          connected: connections.length > 0 && permitted("connections"),
          capabilities: capabilities?.slice(0, 3),
          skills: assigned.map((skill) => ({
            name: skill.name, capabilities: [...skill.capabilities].sort((a, b) => overlap(b) - overlap(a)).slice(0, 3),
          })),
        } };
      });
      const catalog = ranked.sort((a, b) => b.score - a.score).slice(0, 12).map(({ entry }) => entry);
      const agentFields = "Agent fields are name, title (specific specialty), description, instructions, capabilities (skills, no tool names), askUser (boolean), and reason. Agents use local Ollama and read-only permissions with no external tools.";
      const sample = {
        name: "Objective Specialist", title: "Objective Support", description: "Helps with the supplied objective.",
        instructions: objective.slice(0, 1800), capabilities: ["Objective analysis"], askUser: false, reason: "Requested specialist.",
      };
      if (row.plan.mode === "agent") {
        const raw = globalMock() ? sample : await chiefReply(
          `You are the Chief of Staff. Propose one specialized teammate for the objective. Avoid existing names and specialties. ${agentFields}`,
          { objective, bots: catalog, previousError: row.plan.error }, proposalShape, signal, 640,
        );
        const proposal = proposalShape.parse(raw);
        if (duplicateProposal(proposal, bots)) throw new Error("An agent with this name or specialty already exists.");
        await save(row, { status: "awaiting-agent-approval", proposal, error: undefined }, "Specialist proposed for your approval.");
        return;
      }
      const stepShape = planShape.shape.steps.element.extend({ botId: z.enum([...catalog.map((bot) => bot.id), candidateId]) });
      const schema = planShape.extend({ steps: z.array(stepShape).min(1).max(maxSteps) });
      const raw = globalMock() ? {
        summary: "Assign the objective to a teammate in mock mode.",
        proposal: bots.length ? undefined : sample,
        steps: [{ id: "draft", title: "Work on the objective", instructions: objective.slice(0, 1800), botId: bots[0]?.id ?? candidateId, dependsOn: [] }],
      } : await chiefReply(
        `You are the Chief of Staff. Return JSON with summary, constraints, and 1–5 distinct steps. Copy exact constraints from the objective. Each step has id (lowercase slug), title, concise deliverable instructions, botId, dependsOn (step IDs), and useTools (false for text-only work). Prefer matching assigned skills on the existing roster. Skill permissions never grant new tool access. Only if no existing bot can cover a required specialty, include one proposal and assign its step to botId "new-agent". A new agent cannot grant missing external tool access. ${agentFields} The bot receives the original objective separately. No cycles or further delegation.`,
        { objective, bots: catalog, previousError: row.plan.error }, schema, signal, 1152,
      );
      const plan = orderedSteps(raw, bots, row.plan.id, objective);
      await save(row, { ...plan, status: plan.proposal ? "awaiting-agent-approval" : "executing", error: undefined },
        plan.proposal ? "Execution plan and proposed specialist saved for approval." : "Execution plan saved.");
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
    if (error instanceof z.ZodError) {
      console.error(
        "[Chief validation error]",
        JSON.stringify(
          error.issues.map(({ path, code }) => ({ path, code })),
          null,
          2
        )
      );
    }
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
