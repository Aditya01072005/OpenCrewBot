"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/client/api";
import { maxIntervalMinutes, minIntervalMinutes, scheduleKinds, type ScheduleInput, type ScheduleRun } from "@/lib/shared/schedules";
import { useApp } from "./OpenCrewBotApp";
import { Button, Workspace, Field, inputClass, surfaceClass } from "./ui";

const frequencies = { once: "One time", daily: "Daily", weekly: "Weekly", interval: "Interval" };
const empty: ScheduleInput = { botId: "", prompt: "", kind: "once", startsAt: "", intervalMinutes: minIntervalMinutes };

function displayTime(instant: string, timezone: string) {
  return new Intl.DateTimeFormat(undefined, {
    timeZone: timezone, dateStyle: "medium", timeStyle: "short",
  }).format(new Date(instant));
}

export function SchedulesPanel() {
  const { state, toast, setPanel } = useApp();
  const [data, setData] = useState<Awaited<ReturnType<typeof api.schedules>>>();
  const [draft, setDraft] = useState(empty);
  const [editing, setEditing] = useState("");
  const [selected, setSelected] = useState("");
  const [history, setHistory] = useState<ScheduleRun[]>([]);
  const [past, setPast] = useState<ScheduleRun[]>([]);
  const [more, setMore] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);
  const assigned = draft.botId || state.bots[0]?.id || "";
  const timezone = data?.schedules.find((schedule) => schedule.id === editing)?.timezone ?? data?.timezone;

  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const [list, runs] = await Promise.all([api.schedules(), selected ? api.scheduleHistory(selected) : undefined]);
        if (closed) return;
        setData(list);
        setHistory(runs?.history ?? []);
        setError("");
      } catch (cause) {
        if (!closed) setError(cause instanceof Error ? cause.message : "Couldn't load schedules.");
      } finally {
        if (!closed) timer = setTimeout(refresh, 3000);
      }
    }
    void refresh();
    return () => { closed = true; clearTimeout(timer); };
  }, [selected, version]);

  async function submit(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : "Couldn't update schedules.");
    } finally {
      setBusy(false);
    }
  }

  function reset() {
    setEditing("");
    setDraft(empty);
  }

  return (
    <Workspace title="Schedules">
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(260px,340px)_minmax(0,1fr)]">
        <form className={`${surfaceClass} space-y-3`} onSubmit={(event) => {
          event.preventDefault();
          void submit(async () => {
            await api.saveSchedule({
              ...draft, botId: assigned, intervalMinutes: draft.kind === "interval" ? draft.intervalMinutes : undefined,
            }, editing || undefined);
            reset();
            setVersion((value) => value + 1);
          });
        }}>
          <Field label="Assigned bot">
            <select className={inputClass} required value={assigned} onChange={(event) => setDraft({ ...draft, botId: event.target.value })}>
              {!state.bots.length && <option value="">Add a bot first</option>}
              {!!draft.botId && !state.bots.some((bot) => bot.id === draft.botId) && <option value={draft.botId}>Deleted bot</option>}
              {state.bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </select>
          </Field>
          <Field label="Task instructions">
            <textarea className={inputClass} rows={3} required maxLength={20_000} value={draft.prompt}
              onChange={(event) => setDraft({ ...draft, prompt: event.target.value })} />
          </Field>
          <Field label="Frequency">
            <select className={inputClass} value={draft.kind}
              onChange={(event) => setDraft({ ...draft, kind: event.target.value as ScheduleInput["kind"] })}>
              {scheduleKinds.map((kind) => <option key={kind} value={kind}>{frequencies[kind]}</option>)}
            </select>
          </Field>
          <Field label={timezone ? `Start (${timezone})` : "Start"}>
            <input className={inputClass} type="datetime-local" min="2000-01-01T00:00" required value={draft.startsAt}
              onChange={(event) => setDraft({ ...draft, startsAt: event.target.value })} />
          </Field>
          {draft.kind === "interval" && <Field label="Interval in minutes">
            <input className={inputClass} type="number" required min={minIntervalMinutes} max={maxIntervalMinutes}
              value={draft.intervalMinutes ?? ""} onChange={(event) => setDraft({
                ...draft, intervalMinutes: event.target.value === "" ? undefined : event.target.valueAsNumber,
              })} />
          </Field>}
          <div className="flex gap-2">
            <Button variant="primary" type="submit" disabled={busy || !data || !assigned || !draft.prompt.trim()}>
              {editing ? "Save changes" : "Create schedule"}
            </Button>
            {editing && <Button type="button" onClick={reset}>Cancel edit</Button>}
          </div>
        </form>
        <div className="min-w-0">
          {error && <p role="alert" className="mt-4 text-sm text-danger">{error}</p>}
          <div className="space-y-3">
            {!data?.schedules.length && !error && <p className="text-sm text-mute">{data ? "No schedules yet." : "Loading schedules…"}</p>}
            {data?.schedules.map((schedule) => {
              const open = selected === schedule.id;
              const stamp = (instant: string) => displayTime(instant, schedule.timezone);
              const control = (action: "pause" | "resume" | "run-now" | "delete") => void submit(async () => {
                if (action === "delete" && !window.confirm("Delete this schedule? Tasks already queued remain in Tasks.")) return;
                await api.controlSchedule(schedule.id, action);
                if (action === "delete" && editing === schedule.id) reset();
                if (action === "run-now") toast("Task queued.");
                setVersion((value) => value + 1);
              });
              const older = past.filter((run) => !history.some((recent) => recent.taskId === run.taskId));
              return (
                <section key={schedule.id} className="space-y-2 rounded-xl border border-line bg-side p-4">
                  <p className="font-medium whitespace-pre-wrap break-words">{schedule.prompt}</p>
                  <p className="text-xs text-mute">
                    {state.bots.find((bot) => bot.id === schedule.botId)?.name ?? "Deleted bot"} · {frequencies[schedule.kind]} · {schedule.timezone}
                  </p>
                  <p className="text-xs text-mute">Next run · {schedule.paused ? "Paused" : schedule.nextRunAt ? stamp(schedule.nextRunAt) : "None"}</p>
                  <p className="text-xs text-mute">Last run · {schedule.lastRun ? `${stamp(schedule.lastRun.triggeredAt)} · ${schedule.lastRun.status}` : "None"}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" disabled={busy} onClick={() => { setDraft(schedule); setEditing(schedule.id); }}>Edit</Button>
                    <Button type="button" disabled={busy} onClick={() => control(schedule.paused ? "resume" : "pause")}>
                      {schedule.paused ? "Resume" : "Pause"}
                    </Button>
                    <Button type="button" disabled={busy} onClick={() => control("run-now")}>Run now</Button>
                    <Button type="button" disabled={busy} onClick={() => control("delete")}>Delete</Button>
                    <Button type="button" aria-expanded={open} disabled={busy} onClick={() => {
                      setHistory([]); setPast([]); setMore(true); setSelected(open ? "" : schedule.id);
                    }}>History</Button>
                  </div>
                  {open && <div className="space-y-2">
                    {history.length === 0 && <p className="text-xs text-mute">No recorded runs.</p>}
                    {[...history, ...older].map((run) => <div key={run.taskId} className="text-sm">
                      <button type="button" className="underline" onClick={() => setPanel({ kind: "tasks", taskId: run.taskId })}>
                        {stamp(run.triggeredAt)} · {run.status}
                      </button>
                      <p className="text-xs text-mute">{run.scheduledFor ? `Scheduled for ${stamp(run.scheduledFor)}` : "Run now"}</p>
                      {run.error && <p className="text-xs text-danger">{run.error}</p>}
                    </div>)}
                    {more && history.length === 30 && <Button type="button" disabled={busy} onClick={() => void submit(async () => {
                      const cursor = (older.at(-1) ?? history.at(-1))?.taskId;
                      const result = await api.scheduleHistory(schedule.id, cursor);
                      setPast((rows) => [...rows, ...result.history]);
                      setMore(result.history.length === 30);
                    })}>Older runs</Button>}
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
