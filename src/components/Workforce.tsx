"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Activity, ArrowUpRight, Bot, CalendarClock, CheckCircle2, CircleAlert, Clock3, Cpu, ListTodo, Plug, Plus } from "lucide-react";
import { api } from "@/lib/client/api";
import { timeLabel } from "@/lib/client/format";
import { useConnections } from "@/lib/client/use-connections";
import type { ScheduleSummary } from "@/lib/shared/schedules";
import type { Task } from "@/lib/shared/tasks";
import type { ChatMessage, ModelProvider } from "@/lib/shared/types";
import { useApp } from "./OpenCrewBotApp";
import { BotAvatar, Button, Status, Workspace, surfaceClass } from "./ui";

export const providerNames: Record<ModelProvider, string> = {
  ollama: "Ollama", nebius: "Nebius Token Factory", compatible: "OpenAI-compatible", mock: "Mock",
};
const permissions = { readonly: "Read only", ask: "Ask before acting", full: "Full access" };
const activeTask = (task: Task) => ["queued", "running", "awaiting-approval"].includes(task.status);

function useOperations(runningConversations: string) {
  const [tasks, setTasks] = useState<Task[]>();
  const [schedules, setSchedules] = useState<ScheduleSummary[]>();
  const [plans, setPlans] = useState<Awaited<ReturnType<typeof api.chiefPlans>>["plans"]>();
  const [error, setError] = useState(false);
  const [pending, setPending] = useState<number>();
  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const [taskData, scheduleData, planData] = await Promise.allSettled([api.tasks(), api.schedules(), api.chiefPlans()]);
      if (closed) return;
      if (taskData.status === "fulfilled") setTasks(taskData.value.tasks);
      if (scheduleData.status === "fulfilled") setSchedules(scheduleData.value.schedules);
      if (planData.status === "fulfilled") setPlans(planData.value.plans);
      setError([taskData, scheduleData, planData].some((result) => result.status === "rejected"));
      const chatIds = JSON.parse(runningConversations) as string[];
      const waitingTasks = taskData.status === "fulfilled" ? taskData.value.tasks.filter((task) => task.status === "awaiting-approval") : [];
      try {
        const [chats, details] = await Promise.all([
          Promise.all(chatIds.map((id) => api.messages(id))),
          Promise.all(waitingTasks.map((task) => api.task(task.id))),
        ]);
        if (closed) return;
        const messages = [...chats.flatMap((chat) => chat.messages), ...details.flatMap(({ message }) => message ? [message] : [])];
        const approvals = messages.reduce((sum, message: ChatMessage) => sum + (message.status === "streaming"
          ? message.parts.filter((part) => part.kind === "tool" && part.status === "awaiting-approval").length : 0), 0);
        setPending(taskData.status === "fulfilled" && planData.status === "fulfilled"
          ? approvals + planData.value.plans.filter((plan) => plan.status === "awaiting-agent-approval").length : undefined);
      } catch {
        if (closed) return;
        setPending(undefined);
        setError(true);
      }
      timer = setTimeout(refresh, 5000);
    }
    void refresh();
    return () => { closed = true; clearTimeout(timer); };
  }, [runningConversations]);
  return { tasks, schedules, plans, pending, error };
}

function Section({ title, icon, action, children }: { title: string; icon: ReactNode; action?: ReactNode; children: ReactNode }) {
  return <section className={surfaceClass}>
    <header className="mb-4 flex items-center justify-between gap-2">
      <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold"><span className="text-mute">{icon}</span>{title}</h2>
      {action}
    </header>
    {children}
  </section>;
}

export function Overview() {
  const { state, setPanel, open } = useApp();
  const summaries = Object.values(state.summaries);
  const runningChats = JSON.stringify(summaries.filter((summary) => summary.running.length).map(({ id }) => id).sort());
  const { tasks, schedules, plans, pending, error } = useOperations(runningChats);
  const { data, options, error: connectionError } = useConnections(state.connectionsVersion);
  const completed = tasks?.filter((task) => task.status === "completed");
  const durations = completed?.flatMap((task) => task.startedAt && task.finishedAt
    ? [Date.parse(task.finishedAt) - Date.parse(task.startedAt)] : []);
  const attempts = tasks?.reduce((sum, task) => sum + task.attempts, 0);
  const running = new Set(summaries.flatMap((summary) => summary.running));
  const activeAgents = new Map<string, Task["status"]>();
  for (const status of ["queued", "running", "awaiting-approval"] as const) {
    tasks?.forEach((task) => { if (task.status === status) activeAgents.set(task.botId, status); });
  }
  const providers = state.bots.reduce<Partial<Record<ModelProvider, number>>>((counts, bot) => {
    const provider = state.status?.mock ? "mock" : (bot.provider ?? "nebius");
    counts[provider] = (counts[provider] ?? 0) + 1;
    return counts;
  }, {});
  const metrics = [
    { label: "Total agents", value: state.loaded ? state.bots.length : undefined, icon: Bot, kind: "agents" },
    { label: "Active tasks", value: tasks?.filter(activeTask).length, icon: ListTodo, kind: "tasks" },
    { label: "Completed tasks", value: completed?.length, icon: CheckCircle2, kind: "tasks" },
    { label: "Pending approvals", value: state.loaded ? pending : undefined, icon: CircleAlert },
    { label: "Active schedules", value: schedules?.filter((schedule) => !schedule.paused && schedule.nextRunAt).length, icon: CalendarClock, kind: "schedules" },
  ] as const;
  const activity = [
    ...(tasks ?? []).map((task) => ({ id: task.id, title: task.prompt, detail: task.status, at: task.updatedAt,
      action: () => setPanel({ kind: "tasks", taskId: task.id }) })),
    ...(plans ?? []).map((plan) => ({ id: plan.id, title: plan.objective, detail: plan.status, at: plan.updatedAt,
      action: () => setPanel({ kind: "chief", planId: plan.id }) })),
    ...summaries.flatMap(({ id, lastMessage }) => lastMessage ? [{
      id, title: lastMessage.text, detail: lastMessage.author, at: lastMessage.createdAt, action: () => open(id),
    }] : []),
  ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 7);

  return <Workspace title="Overview" actions={<div className="flex flex-wrap gap-2">
    <Button size="sm" onClick={() => setPanel({ kind: "tasks" })}>New task</Button>
    <Button size="sm" onClick={() => setPanel({ kind: "schedules" })}>New schedule</Button>
    <Button size="sm" variant="primary" onClick={() => setPanel({ kind: "new-bot" })}><Plus size={15} /> New agent</Button>
  </div>}>
    {error && <p role="alert" className="mb-4 rounded-lg bg-danger-soft p-3 text-sm text-danger">Some metrics could not refresh. The last available snapshot is shown.</p>}
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 2xl:grid-cols-5">
      {metrics.map(({ label, value, icon: Icon, ...metric }) => <button key={label} type="button"
        disabled={!("kind" in metric)} onClick={() => { if ("kind" in metric) setPanel({ kind: metric.kind }); }}
        className="min-w-0 rounded-xl border border-line bg-side p-4 text-left enabled:hover:border-line-strong enabled:hover:bg-hover">
        <div className="flex items-center gap-2 text-xs font-medium text-mute"><Icon size={16} className="shrink-0 text-accent" />{label}</div>
        <div className="mt-3 text-2xl font-semibold tabular-nums">{value ?? "—"}</div>
      </button>)}
    </div>
    <div className="mt-5 grid items-start gap-4 xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
      <Section title="Recent activity" icon={<Activity size={16} />}>
        {activity.length ? <ul className="divide-y divide-line">
          {activity.map((item) => <li key={item.id}>
            <button onClick={item.action} className="flex w-full items-center gap-3 rounded-md py-3 text-left hover:bg-hover">
              <span className="min-w-0 flex-1"><span className="block truncate text-sm">{item.title}</span>
                <span className="text-xs text-mute">{item.detail.replaceAll("-", " ")}</span></span>
              <span className="shrink-0 text-xs text-mute">{timeLabel(item.at)}</span>
              <ArrowUpRight className="shrink-0 text-faint" size={14} />
            </button>
          </li>)}
        </ul> : <p className="text-sm text-mute">{state.loaded && tasks && plans ? "No activity yet." : "Loading activity…"}</p>}
      </Section>
      <Section title="Agent status" icon={<Bot size={16} />} action={<Button size="sm" variant="ghost" onClick={() => setPanel({ kind: "agents" })}>View agents</Button>}>
        {state.bots.length ? <ul className="divide-y divide-line">{[...state.bots].sort((a, b) =>
          Number(running.has(b.id) || activeAgents.has(b.id)) - Number(running.has(a.id) || activeAgents.has(a.id))
        ).slice(0, 6).map((bot) => {
          const assigned = activeAgents.get(bot.id);
          const status = assigned === "awaiting-approval" ? "Awaiting input"
            : running.has(bot.id) || assigned === "running" ? "Working"
            : assigned === "queued" ? "Queued" : tasks ? "Idle" : "Unknown";
          return <li key={bot.id}><button onClick={() => open(`dm:${bot.id}`)} className="flex w-full items-center gap-2.5 rounded-md py-2.5 text-left hover:bg-hover">
            <BotAvatar bot={bot} size={28} /><span className="min-w-0 flex-1 truncate text-sm">{bot.name}</span><Status label={status} />
          </button></li>;
        })}</ul> : <p className="text-sm text-mute">{state.loaded ? "No agents yet." : "Loading agents…"}</p>}
      </Section>
      <Section title="Models & execution" icon={<Cpu size={16} />}>
        <ul className="space-y-2 text-sm">
          {(Object.keys(providers) as ModelProvider[]).map((provider) => <li className="flex justify-between gap-2" key={provider}>
            <span className="text-mute">{providerNames[provider]} {provider === "mock" && state.status?.mock ? "(global override)" : ""}</span>
            <span>{providers[provider]} {providers[provider] === 1 ? "agent" : "agents"}</span>
          </li>)}
          {!Object.keys(providers).length && <li className="text-mute">No assigned model providers.</li>}
        </ul>
        <dl className="mt-4 space-y-2 border-t border-line pt-3 text-sm">
          <div className="flex justify-between"><dt className="text-mute">Task attempts</dt><dd>{attempts ?? "—"}</dd></div>
          <div className="flex justify-between gap-2"><dt className="flex items-center gap-1.5 text-mute"><Clock3 size={14} /> Mean completed task time</dt>
            <dd>{durations?.length ? `${(durations.reduce((a, b) => a + b, 0) / durations.length / 1000).toFixed(1)} s` : "—"}</dd></div>
        </dl>
      </Section>
      <Section title="Integrations" icon={<Plug size={16} />} action={<Button size="sm" variant="ghost" onClick={() => setPanel({ kind: "connections" })}>Manage</Button>}>
        {(connectionError || data?.composio.error) && <p role="alert" className="mb-2 text-sm text-danger">Some integration information is unavailable.</p>}
        {options.length ? <ul className="divide-y divide-line">{options.map((item) => <li key={item.id} className="flex items-center justify-between gap-2 py-2 text-sm">
          <span className="break-words">{item.name}</span><span className="shrink-0 text-xs text-mute">{item.kind === "mcp" ? "MCP configured" : "Connected"}</span>
        </li>)}</ul> : <p className="text-sm text-mute">{data ? "No connected apps or configured MCP servers." : connectionError ? "Integrations unavailable." : "Loading integrations…"}</p>}
      </Section>
    </div>
  </Workspace>;
}

export function AgentsView() {
  const { state, setPanel, open, setInspector } = useApp();
  const { options } = useConnections(state.connectionsVersion);
  return <Workspace title="Agents" actions={<Button size="sm" variant="primary" onClick={() => setPanel({ kind: "new-bot" })}><Plus size={16} /> New agent</Button>}>
    {!state.bots.length && <p className={surfaceClass}>{state.loaded ? "No agents yet. Create an agent to get started." : "Loading agents…"}</p>}
    <div className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
      {state.bots.map((bot) => <article key={bot.id} className={surfaceClass}>
        <header className="flex items-center gap-3">
          <BotAvatar bot={bot} size={40} />
          <div className="min-w-0"><h2 className="break-words text-base font-semibold">{bot.name}</h2><p className="text-sm text-mute">{bot.title || `@${bot.handle}`}</p></div>
        </header>
        {bot.description && <p className="mt-3 break-words text-sm text-mute">{bot.description}</p>}
        <dl className="mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 border-t border-line pt-3 text-sm">
          <dt className="text-mute">Provider</dt><dd>{providerNames[state.status?.mock ? "mock" : bot.provider ?? "nebius"]}</dd>
          <dt className="text-mute">Model</dt><dd className="break-all font-mono text-xs">{state.status?.mock ? "mock" : bot.model}</dd>
          <dt className="text-mute">Permissions</dt><dd>{permissions[bot.approval]}</dd>
          <dt className="text-mute">Connections</dt><dd className="break-words">{bot.connections.map((id) =>
            options.find((option) => option.id === id)?.name ?? (id.startsWith("mcp:") ? "MCP server" : id.split(":")[1])
          ).join(", ") || "None"}</dd>
        </dl>
        <footer className="mt-4 flex flex-wrap gap-2">
          <Button size="sm" onClick={() => open(`dm:${bot.id}`)}>Open chat</Button>
          <Button size="sm" variant="ghost" onClick={() => { open(`dm:${bot.id}`); setInspector({ open: true, tab: "details" }); }}>Configure</Button>
        </footer>
      </article>)}
    </div>
  </Workspace>;
}
