"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/client/api";
import type { Task, TaskDetail, TaskStatus } from "@/lib/shared/tasks";
import { MessageItem } from "./Message";
import { TaskTiming } from "./TaskTiming";
import { useApp } from "./OpenCrewBotApp";
import { Button, Workspace, Field, inputClass, surfaceClass, Progress, Status } from "./ui";

const labels: Record<TaskStatus, string> = {
  queued: "Queued", running: "Running", "awaiting-approval": "Awaiting approval",
  completed: "Completed", failed: "Failed", cancelled: "Cancelled", interrupted: "Interrupted",
};

export function TasksPanel({ taskId }: { taskId?: string }) {
  const { state, toast } = useApp();
  const [botId, setBotId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [tasks, setTasks] = useState<Task[]>();
  const [selected, setSelected] = useState(taskId ?? "");
  const [detail, setDetail] = useState<TaskDetail>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const assigned = state.bots.find((bot) => bot.id === botId)?.id ?? state.bots[0]?.id ?? "";

  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const [list, current] = await Promise.all([api.tasks(), selected ? api.task(selected) : undefined]);
        if (closed) return;
        setTasks(list.tasks);
        setDetail(current);
        setError("");
      } catch (cause) {
        if (!closed) setError(cause instanceof Error ? cause.message : "Couldn't load tasks.");
      } finally {
        if (!closed) timer = setTimeout(refresh, 1500);
      }
    }
    void refresh();
    return () => { closed = true; clearTimeout(timer); };
  }, [selected]);

  async function submit(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : "Couldn't update the task.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Workspace title="Tasks">
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(260px,340px)_minmax(0,1fr)]">
        <form className={`${surfaceClass} space-y-3`} onSubmit={(event) => {
          event.preventDefault();
          void submit(async () => {
            const { task } = await api.createTask(assigned, prompt);
            setPrompt("");
            setSelected(task.id);
          });
        }}>
          <Field label="Assigned bot">
            <select className={inputClass} value={assigned} onChange={(event) => setBotId(event.target.value)} required>
              {!state.bots.length && <option value="">Add a bot first</option>}
              {state.bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </select>
          </Field>
          <Field label="Task instructions">
            <textarea className={inputClass} rows={3} maxLength={20_000} required value={prompt} onChange={(event) => setPrompt(event.target.value)} />
          </Field>
          <Button variant="primary" type="submit" disabled={busy || !assigned || !prompt.trim()}>Queue task</Button>
        </form>
        <div className="min-w-0">
          {error && <p role="alert" className="mb-3 rounded-lg bg-danger-soft p-3 text-sm text-danger">{error}</p>}
          <div className="space-y-2">
            {!tasks?.length && !error && <p className="text-sm text-mute">{tasks ? "No tasks yet." : "Loading tasks…"}</p>}
            {tasks?.map((task) => {
              const bot = state.bots.find((bot) => bot.id === task.botId);
              const open = task.id === selected;
              const current = open && detail?.task.id === task.id ? detail : undefined;
              const canResume = (task.status === "failed" && !task.planId) || task.status === "interrupted";
              const canCancel = ["queued", "running", "awaiting-approval", "interrupted"].includes(task.status);
              const control = (action: "cancel" | "resume") => submit(async () => {
                const { task: updated } = await api.controlTask(task.id, action);
                setTasks((list) => list?.map((row) => row.id === updated.id && row.updatedAt <= updated.updatedAt ? updated : row));
              });
              return (
                <section key={task.id} className="rounded-xl border border-line bg-side p-4">
                  <button type="button" aria-expanded={open} className="block w-full text-left"
                    onClick={() => setSelected(open ? "" : task.id)}>
                    <span className="block truncate text-sm font-medium">{task.prompt}</span>
                    <span className="mt-2 flex flex-wrap items-center gap-2 text-xs text-mute">
                      <Status label={labels[task.status]} /> {bot?.name ?? "Deleted agent"} ? {task.progress}% ? {task.attempts} attempts
                    </span>
                  </button>
                  <div className="mt-3"><Progress value={task.progress} /></div>
                  {open && <div className="mt-3 space-y-3">
                    <p className="whitespace-pre-wrap break-words text-sm">{task.prompt}</p>
                    {task.error && <p className="text-sm text-mute">{task.error}</p>}
                    <TaskTiming task={current?.task ?? task} message={current?.message ?? null} />
                    {task.toolsBlocked && <p className="text-sm text-mute">Resumed with tools disabled. Check earlier tool outcomes before relying on them.</p>}
                    {(canCancel || canResume) && <div className="flex flex-wrap gap-2">
                      {canCancel && <Button size="sm" disabled={busy} onClick={() => void control("cancel")}>Cancel</Button>}
                      {canResume && <Button size="sm" disabled={busy} onClick={() => void control("resume")}>
                        {task.actions.length ? "Resume without tools" : "Resume"}
                      </Button>}
                    </div>}
                    {current?.message && <MessageItem message={current.message} bot={bot} showAuthor={false} />}
                    <details className="text-xs text-mute">
                      <summary>History and checkpoints</summary>
                      <ul className="mt-2 space-y-1">
                        {task.history.map((entry, index) => <li key={index}>
                          {new Date(entry.at).toLocaleString()} · {labels[entry.status]}{entry.detail && ` · ${entry.detail}`}
                        </li>)}
                        {task.actions.map((action) => <li key={action.id}>
                          {new Date(action.startedAt).toLocaleString()} · {action.name} · {action.outcome ?? "Outcome pending or unknown"}
                        </li>)}
                      </ul>
                    </details>
                  </div>}
                </section>
              );
            })}
          </div>
        </div>
      </div>
    </Workspace>
  );
}
