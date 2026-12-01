"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/client/api";
import type { ChiefDetail, ChiefPlan, ChiefStatus } from "@/lib/shared/chief";
import { Markdown, MessageItem } from "./Message";
import { TaskTiming } from "./TaskTiming";
import { useApp } from "./OpenCrewBotApp";
import { Button, Drawer, Field, inputClass } from "./ui";

const labels: Record<ChiefStatus, string> = {
  planning: "Planning", executing: "Delegating", synthesizing: "Consolidating results",
  completed: "Completed", partial: "Partial result", failed: "Failed", cancelling: "Cancelling", cancelled: "Cancelled",
};

type PlanRow = Pick<ChiefPlan, "id" | "objective" | "status" | "updatedAt">;

export function ChiefPanel({ onClose }: { onClose: () => void }) {
  const { state, toast } = useApp();
  const [objective, setObjective] = useState("");
  const [plans, setPlans] = useState<PlanRow[]>([]);
  const [selected, setSelected] = useState("");
  const [detail, setDetail] = useState<ChiefDetail>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<{ id: string; objective: string } | undefined>(undefined);
  const plan = detail?.plan.id === selected ? detail.plan : undefined;

  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const [list, current] = await Promise.all([api.chiefPlans(), selected ? api.chiefPlan(selected) : undefined]);
        if (closed) return;
        setPlans(list.plans);
        setDetail(current);
        setError("");
      } catch (cause) {
        if (!closed) setError(cause instanceof Error ? cause.message : "Couldn't load plans.");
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
      toast(cause instanceof Error ? cause.message : "Couldn't update the plan.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Drawer title="Chief of Staff" onClose={onClose}>
      <form className="space-y-3" onSubmit={(event) => {
        event.preventDefault();
        const text = objective.trim();
        if (!text || busy) return;
        const input = request.current?.objective === text ? request.current : { objective: text, id: crypto.randomUUID() };
        request.current = input;
        void submit(async () => {
          const { plan } = await api.submitChiefPlan(input.id, input.objective);
          setPlans((rows) => rows.some((row) => row.id === plan.id) ? rows : [plan, ...rows]);
          setSelected(plan.id);
          setObjective("");
          request.current = undefined;
        });
      }}>
        <Field label="Objective">
          <textarea className={inputClass} rows={3} maxLength={4000} required disabled={busy}
            value={objective} onChange={(event) => setObjective(event.target.value)} />
        </Field>
        <Button type="submit" variant="primary" disabled={busy || !objective.trim()}>Plan and delegate</Button>
      </form>
      {error && <p role="alert" className="mt-4 text-sm text-danger">{error}</p>}
      {plans.length > 0 && <div className="mt-6">
        <Field label="Plans">
          <select className={inputClass} value={selected} onChange={(event) => setSelected(event.target.value)}>
            <option value="">Select a plan</option>
            {plans.map((row) => <option key={row.id} value={row.id}>{labels[row.status]} · {row.objective.slice(0, 100)}</option>)}
          </select>
        </Field>
      </div>}
      {selected && !plan && !error && <p className="mt-4 text-sm text-mute">Loading plan…</p>}
      {plan && <section className="mt-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">{labels[plan.status]}</h3>
          {["planning", "executing", "synthesizing"].includes(plan.status) &&
            <Button size="sm" disabled={busy} onClick={() => void submit(async () => {
              await api.cancelChiefPlan(plan.id);
            })}>Cancel plan</Button>}
        </div>
        <p className="whitespace-pre-wrap break-words text-sm">{plan.objective}</p>
        {plan.summary && <p className="text-sm text-mute">{plan.summary}</p>}
        {Boolean(plan.constraints?.length) && <ul className="list-disc space-y-1 pl-5 text-sm text-mute">
          {plan.constraints?.map((constraint) => <li key={constraint}>{constraint}</li>)}
        </ul>}
        {plan.error && <p className="text-sm text-danger">{plan.error}</p>}
        {plan.steps.length > 0 && <ol className="space-y-2">
          {plan.steps.map((step) => {
            const current = detail?.tasks.find(({ task }) => task.id === step.taskId);
            const live = current && ["queued", "running", "awaiting-approval", "interrupted"].includes(current.task.status);
            const status = live ? current.task.status : step.status;
            const bot = state.bots.find((bot) => bot.id === step.botId);
            return <li key={step.id} className="space-y-2 rounded-xl bg-raised p-3">
              <h4 className="text-sm font-medium">{step.title}</h4>
              <p className="text-xs text-mute">
                {bot?.name ?? step.botName} · {status.replaceAll("-", " ")}{live ? ` · ${current.task.progress}%` : ""}
              </p>
              {step.dependsOn.length > 0 && <p className="text-xs text-mute">
                Depends on {step.dependsOn.map((id) => plan.steps.find((item) => item.id === id)?.title).join(", ")}
              </p>}
              {step.error && <p className="text-sm text-mute">{step.error}</p>}
              {current && <TaskTiming {...current} />}
              {status === "interrupted" && current && plan.status === "executing" && <div className="flex gap-2">
                <Button size="sm" disabled={busy} onClick={() => void submit(async () => {
                  await api.controlTask(step.taskId, "resume");
                })}>{current.task.actions.length ? "Resume without tools" : "Resume"}</Button>
                <Button size="sm" disabled={busy} onClick={() => void submit(async () => {
                  await api.controlTask(step.taskId, "cancel");
                })}>Cancel step</Button>
              </div>}
              {current?.message && status === "awaiting-approval" && <MessageItem message={current.message} bot={bot} showAuthor={false} />}
              <details className="text-xs text-mute">
                <summary>Step details</summary>
                <p className="my-2 whitespace-pre-wrap break-words">{step.instructions}</p>
                {step.result && <Markdown text={step.result} offline />}
                {current && <ul className="mt-2 space-y-1">
                  {current.task.history.map((entry, index) => <li key={index}>
                    {new Date(entry.at).toLocaleString()} · {entry.status}{entry.detail && ` · ${entry.detail}`}
                  </li>)}
                </ul>}
              </details>
            </li>;
          })}
        </ol>}
        {plan.response && <div className="space-y-2">
          <h3 className="text-sm font-medium">Final response</h3>
          {plan.responseFormat === "lines"
            ? <p className="whitespace-pre-wrap break-words text-sm">{plan.response}</p>
            : <Markdown text={plan.response} offline />}
        </div>}
        <details className="text-xs text-mute">
          <summary>Plan history</summary>
          <ul className="mt-2 space-y-1">
            {plan.history.map((entry, index) => <li key={index}>{new Date(entry.at).toLocaleString()} · {entry.detail}</li>)}
          </ul>
        </details>
      </section>}
    </Drawer>
  );
}
