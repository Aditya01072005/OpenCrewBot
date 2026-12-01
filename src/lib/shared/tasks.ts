import type { ChatMessage } from "./types";

export type TaskStatus = "queued" | "running" | "awaiting-approval" | "completed" | "failed" | "cancelled" | "interrupted";

export interface Task {
  id: string;
  botId: string;
  prompt: string;
  status: TaskStatus;
  progress: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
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
