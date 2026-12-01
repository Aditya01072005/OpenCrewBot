import type {
  AppStatus,
  Bot,
  BotInput,
  ChatMessage,
  ComposioApp,
  ConnectionsState,
  ConversationId,
  ConversationSummary,
  McpServer,
  ModelOption,
  Room,
  RoomInput,
} from "@/lib/shared/types";
import type { Task, TaskDetail } from "@/lib/shared/tasks";
import type { Schedule, ScheduleInput, ScheduleRun, ScheduleSummary } from "@/lib/shared/schedules";
import type { ChiefDetail, ChiefPlan } from "@/lib/shared/chief";
import type { MemoryEntry, MemoryKind, MemoryScope, Skill, SkillInput } from "@/lib/shared/knowledge";

async function call<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: init?.json !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const conv = (id: ConversationId) => `/api/conversations/${encodeURIComponent(id)}`;

export interface Bootstrap {
  status: AppStatus;
  bots: Bot[];
  rooms: Room[];
  conversations: ConversationSummary[];
  models: ModelOption[];
  /** botId → Browserbase live view URL for bots with an open browser. */
  liveViews: Record<string, string>;
}

export const api = {
  schedules: () => call<{ schedules: ScheduleSummary[]; timezone: string }>("/api/schedules"),
  scheduleHistory: (id: string, before?: string) => call<{ history: ScheduleRun[] }>(
    `/api/schedules/${encodeURIComponent(id)}${before ? `?before=${encodeURIComponent(before)}` : ""}`),
  saveSchedule: (input: ScheduleInput, id?: string) => call<{ schedule: Schedule }>(
    id ? `/api/schedules/${encodeURIComponent(id)}` : "/api/schedules", { method: id ? "PUT" : "POST", json: input }),
  controlSchedule: (id: string, action: "pause" | "resume" | "run-now" | "delete") => call(
    `/api/schedules/${encodeURIComponent(id)}`, action === "delete" ? { method: "DELETE" } : { method: "PATCH", json: { action } }),
  memoryEntries: (scope: MemoryScope, q: string, page: number) =>
    call<{ entries: MemoryEntry[]; more: boolean }>(`/api/memory?${new URLSearchParams({ ...scope, q, page: String(page) })}`),
  putMemoryEntry: (scope: MemoryScope, note: { kind: MemoryKind; content: string }, id?: string) =>
    call(`/api/memory?${new URLSearchParams({ ...scope, ...(id ? { id } : {}) })}`, { method: id ? "PATCH" : "POST", json: note }),
  deleteMemoryEntry: (scope: MemoryScope, id: string) =>
    call(`/api/memory?${new URLSearchParams({ ...scope, id })}`, { method: "DELETE" }),
  skills: () => call<{ skills: Skill[]; assignments: { botId: string; skillId: string }[] }>("/api/skills"),
  saveSkill: (skill: SkillInput, id?: string) => call<{ skill: Skill }>(
    id ? `/api/skills?id=${encodeURIComponent(id)}` : "/api/skills", { method: id ? "PATCH" : "POST", json: skill }),
  deleteSkill: (id: string) => call(`/api/skills?id=${encodeURIComponent(id)}`, { method: "DELETE" }),
  setAgentSkills: (botId: string, skillIds: string[]) => call("/api/skills", { method: "PUT", json: { botId, skillIds } }),
  chiefPlans: () => call<{ plans: Pick<ChiefPlan, "id" | "objective" | "status" | "updatedAt">[] }>("/api/chief"),
  chiefPlan: (id: string) => call<ChiefDetail>(`/api/chief/${id}`),
  submitChiefPlan: (id: string, objective: string, mode?: "agent") =>
    call<{ plan: ChiefPlan }>("/api/chief", { method: "POST", json: { id, objective, mode } }),
  decideChiefAgent: (id: string, approve: boolean) =>
    call<{ plan: ChiefPlan }>(`/api/chief/${id}`, { method: "PATCH", json: { action: approve ? "approve-agent" : "decline-agent" } }),
  cancelChiefPlan: (id: string) =>
    call<{ plan: ChiefPlan }>(`/api/chief/${id}`, { method: "PATCH", json: { action: "cancel" } }),
  tasks: () => call<{ tasks: Task[] }>("/api/tasks"),
  task: (id: string) => call<TaskDetail>(`/api/tasks/${id}`),
  createTask: (botId: string, prompt: string) => call<{ task: Task }>("/api/tasks", { method: "POST", json: { botId, prompt } }),
  controlTask: (id: string, action: "cancel" | "resume") =>
    call<{ task: Task }>(`/api/tasks/${id}`, { method: "PATCH", json: { action } }),
  bootstrap: () => call<Bootstrap>("/api/bootstrap"),
  models: (refresh = false) => call<{ models: ModelOption[] }>(`/api/models${refresh ? "?refresh=1" : ""}`),
  createBot: (input: BotInput) => call<{ bot: Bot }>("/api/bots", { method: "POST", json: input }),
  updateBot: (id: string, patch: Partial<BotInput>) => call<{ bot: Bot }>(`/api/bots/${id}`, { method: "PATCH", json: patch }),
  deleteBot: (id: string) => call(`/api/bots/${id}`, { method: "DELETE" }),
  getMemory: (id: string) => call<{ content: string; path: string; limit: { lines: number; bytes: number } }>(`/api/bots/${id}/memory`),
  saveMemory: (id: string, content: string) => call<{ content: string }>(`/api/bots/${id}/memory`, { method: "PUT", json: { content } }),
  createRoom: (input: RoomInput) => call<{ room: Room }>("/api/rooms", { method: "POST", json: input }),
  updateRoom: (id: string, patch: Partial<RoomInput>) => call<{ room: Room }>(`/api/rooms/${id}`, { method: "PATCH", json: patch }),
  deleteRoom: (id: string) => call(`/api/rooms/${id}`, { method: "DELETE" }),
  messages: (id: ConversationId) => call<{ messages: ChatMessage[]; running: string[] }>(`${conv(id)}/messages`),
  send: (id: ConversationId, text: string) => call<{ message: ChatMessage }>(`${conv(id)}/messages`, { method: "POST", json: { text } }),
  approve: (id: ConversationId, botId: string, toolCallId: string, approve: boolean) =>
    call(`${conv(id)}/approval`, { method: "POST", json: { botId, toolCallId, approve } }),
  answer: (id: ConversationId, botId: string, toolCallId: string, answer: string) =>
    call(`${conv(id)}/answer`, { method: "POST", json: { botId, toolCallId, answer } }),
  stop: (id: ConversationId) => call(`${conv(id)}/stop`, { method: "POST" }),
  clear: (id: ConversationId) => call(`${conv(id)}/clear`, { method: "POST" }),
  read: (id: ConversationId) => call(`${conv(id)}/read`, { method: "POST" }),
  connections: () => call<ConnectionsState>("/api/connections"),
  searchApps: (q: string) => call<{ apps: ComposioApp[] }>(`/api/connections/composio/search?q=${encodeURIComponent(q)}`),
  connectApp: (slug: string) => call<{ redirectUrl: string }>("/api/connections/composio/connect", { method: "POST", json: { slug } }),
  disconnectApp: (slug: string) => call("/api/connections/composio/disconnect", { method: "POST", json: { slug } }),
  connectionsChanged: () => call("/api/connections/changed", { method: "POST" }),
  addMcpServer: (input: { name: string; url: string; token?: string; headers?: Record<string, string> }) =>
    call<{ server: McpServer }>("/api/connections/mcp", { method: "POST", json: input }),
  removeMcpServer: (id: string) => call(`/api/connections/mcp/${id}`, { method: "DELETE" }),
  testMcpServer: (id: string) => call<{ tools: number }>(`/api/connections/mcp/${id}/test`, { method: "POST" }),
};
