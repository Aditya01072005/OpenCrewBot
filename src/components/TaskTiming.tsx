import type { TaskDetail, TaskPhase } from "@/lib/shared/tasks";

const phases: Record<TaskPhase, string> = {
  preparing: "Preparing", "waiting-for-model": "Waiting for Ollama",
  generating: "Running inference", "receiving-output": "Receiving output", "running-tool": "Running tool",
};

function seconds(ms: number) {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

export function TaskTiming({ task, message }: TaskDetail) {
  const started = task.attemptStartedAt ?? task.startedAt;
  const duration = started && task.finishedAt ? seconds(Date.parse(task.finishedAt) - Date.parse(started)) : undefined;
  const first = started && task.firstOutputAt ? seconds(Date.parse(task.firstOutputAt) - Date.parse(started)) : undefined;
  const phase = task.status === "running" && task.phase ? phases[task.phase] : undefined;
  if (!phase && !duration && !first && !message?.inference?.length) return null;
  return <div className="space-y-1 text-xs text-mute">
    {phase && <p>{phase}{task.phaseStartedAt && ` since ${new Date(task.phaseStartedAt).toLocaleTimeString()}`}</p>}
    {first && <p>First reply output after {first}</p>}
    {duration && <p>Last attempt took {duration}</p>}
    {message?.inference?.map((attempt, index) => <p key={index}>
      {attempt.provider}/{attempt.model} · {seconds(attempt.latencyMs)}
      {attempt.queueMs !== undefined && ` · queued ${seconds(attempt.queueMs)}`}
      {attempt.firstOutputMs !== undefined && ` · model output after ${seconds(attempt.firstOutputMs)}`}
      {attempt.error && ` · ${attempt.error}`}
    </p>)}
  </div>;
}
