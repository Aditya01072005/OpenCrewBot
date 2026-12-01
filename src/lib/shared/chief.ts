import type { TaskDetail, TaskStatus } from "./tasks";

export type ChiefStatus = "planning" | "executing" | "synthesizing" | "completed" | "partial" | "failed" | "cancelling" | "cancelled";

export interface ChiefStep {
  id: string;
  title: string;
  instructions: string;
  useTools?: boolean;
  botId: string;
  botName: string;
  dependsOn: string[];
  taskId: string;
  delegatedAt?: string;
  status: TaskStatus | "pending" | "skipped";
  result?: string;
  error?: string;
}

export interface ChiefPlan {
  id: string;
  objective: string;
  status: ChiefStatus;
  createdAt: string;
  updatedAt: string;
  planningAttempts: number;
  synthesisAttempts: number;
  summary?: string;
  constraints?: string[];
  steps: ChiefStep[];
  response?: string;
  responseFormat?: "lines";
  error?: string;
  history: { at: string; detail: string }[];
}

export interface ChiefDetail {
  plan: ChiefPlan;
  tasks: TaskDetail[];
}
