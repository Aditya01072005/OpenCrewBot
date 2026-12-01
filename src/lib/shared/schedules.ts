import type { TaskStatus } from "./tasks";

export const scheduleKinds = ["once", "daily", "weekly", "interval"] as const;
export const minIntervalMinutes = 15;
export const maxIntervalMinutes = 43_200;
export type ScheduleKind = typeof scheduleKinds[number];

export interface ScheduleInput {
  botId: string;
  prompt: string;
  kind: ScheduleKind;
  /** YYYY-MM-DDTHH:mm in the configured timezone. */
  startsAt: string;
  intervalMinutes?: number;
}

export interface Schedule extends ScheduleInput {
  id: string;
  timezone: string;
  paused: boolean;
  nextRunAt: string | null;
}

export interface ScheduleRun {
  taskId: string;
  triggeredAt: string;
  scheduledFor: string | null;
  status: TaskStatus;
  error?: string;
}

export interface ScheduleSummary extends Schedule {
  lastRun: ScheduleRun | null;
}
