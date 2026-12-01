import type { ChatMessage } from "./types";

export type TaskStatus = "queued" | "running" | "awaiting-approval" | "completed" | "failed" | "cancelled" | "interrupted";
export type TaskPhase = "preparing" | "waiting-for-model" | "generating" | "receiving-output" | "running-tool";

export interface Task {
  id: string;
  botId: string;
  planId?: string;
  scheduleId?: string;
  handoffs?: { taskId: string; botId: string; botName: string; title: string; result?: string }[];
  routingText?: string;
  toolFree?: boolean;
  prompt: string;
  status: TaskStatus;
  progress: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  attemptStartedAt?: string;
  firstOutputAt?: string;
  phase?: TaskPhase;
  phaseStartedAt?: string;
  finishedAt?: string;
  attempts: number;
  attemptsSinceResume: number;
  maxAttempts: number;
  messageId?: string;
  conversationId?: string;
  toolsBlocked: boolean;
  error?: string;
  actions: {
    id: string;
    name: string;
    messageId: string;
    startedAt: string;
    finishedAt?: string;
    outcome?: "returned" | "error";
  }[];
  history: { at: string; status: TaskStatus; detail?: string }[];
}

export interface TaskDetail {
  task: Task;
  message: ChatMessage | null;
}
