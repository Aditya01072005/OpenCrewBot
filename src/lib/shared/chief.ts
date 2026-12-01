import type { TaskDetail, TaskStatus } from "./tasks";

export type ChiefStatus = "planning" | "awaiting-agent-approval" | "executing" | "synthesizing" | "completed" | "partial" | "failed" | "cancelling" | "cancelled";

export interface AgentProposal {
  name: string;
  title: string;
  description: string;
  instructions: string;
  capabilities: string[];
  askUser: boolean;
  reason: string;
  decision?: "approved" | "declined";
  botId?: string;
}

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
  mode?: "agent";
  proposal?: AgentProposal;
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
