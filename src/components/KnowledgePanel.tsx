"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/client/api";
import { memoryKinds, skillTools, type MemoryEntry, type MemoryKind, type Skill, type SkillInput } from "@/lib/shared/knowledge";
import { useApp } from "./OpenCrewBotApp";
import { Button, Workspace, Field, inputClass, surfaceClass } from "./ui";

const kinds: Record<MemoryKind, string> = {
  preference: "Preference", project: "Project context", decision: "Decision", "task-summary": "Completed task",
};
const toolLabels = {
  webSearch: "Web search", memory: "Memory tools", codeMode: "Code mode", browser: "Browser",
  askUser: "Ask the user", connections: "Connected apps and MCP",
};

function Memories() {
  const { state, toast } = useApp();
  const [target, setTarget] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [reload, setReload] = useState(0);
  const [results, setResults] = useState<{ key: string; entries: MemoryEntry[]; more: boolean }>();
  const [kind, setKind] = useState<MemoryKind>("preference");
  const [content, setContent] = useState("");
  const [editing, setEditing] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const choices = [
    ...state.bots.map((bot) => ({ value: `agent:${bot.id}`, label: `Private · ${bot.name}` })),
    ...state.rooms.map((room) => ({ value: `room:${room.id}`, label: `Shared · ${room.name}` })),
  ];
  const current = choices.find((item) => item.value === target)?.value ?? choices[0]?.value ?? "";
  const scope = current.startsWith("room:") ? "room" : "agent";
  const ownerId = current.split(":")[1] ?? "";
  const key = JSON.stringify([current, query, page, reload]);
  const visible = results?.key === key ? results : undefined;

  useEffect(() => {
    if (!ownerId) return;
    let cancelled = false;
    void api.memoryEntries({ scope, ownerId }, query, page).then((data) => {
      if (!cancelled) {
        setResults({ ...data, key });
        setError("");
      }
    }).catch((cause) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : "Couldn't load memory.");
    });
    return () => { cancelled = true; };
  }, [key, ownerId, scope, query, page]);

  function reset() { setEditing(""); setContent(""); setKind("preference"); }
  async function change(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
      reset();
      setReload((value) => value + 1);
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : "Couldn't update memory.");
    } finally {
      setBusy(false);
    }
  }

  if (!choices.length) return <p className="text-sm text-mute">Add a bot or room to manage its memory.</p>;
  return <div className="space-y-4">
    <Field label="Memory scope">
      <select className={inputClass} value={current} disabled={busy} onChange={(event) => {
        setTarget(event.target.value); setPage(0); reset();
      }}>
        {choices.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
      </select>
    </Field>
    <p className="text-xs text-mute">Private notes are used in that agent’s direct chats and tasks. Shared notes are used only in that room.</p>
    <form className="space-y-2" onSubmit={(event) => {
      event.preventDefault();
      if (content.trim() && !busy) void change(() => api.putMemoryEntry({ scope, ownerId }, { kind, content }, editing || undefined));
    }}>
      <Field label={editing ? "Edit note type" : "New note type"}>
        <select className={inputClass} value={kind} onChange={(event) => setKind(event.target.value as MemoryKind)}>
          {memoryKinds.map((value) => <option key={value} value={value}>{kinds[value]}</option>)}
        </select>
      </Field>
      <Field label="Note"><textarea className={inputClass} rows={3} required maxLength={1500} value={content}
        onChange={(event) => setContent(event.target.value)} /></Field>
      <div className="flex gap-2">
        <Button type="submit" variant="primary" size="sm" disabled={busy || !content.trim()}>Save note</Button>
        {editing && <Button type="button" size="sm" disabled={busy} onClick={reset}>Cancel edit</Button>}
      </div>
    </form>
    <Field label="Search notes">
      <input className={inputClass} type="search" maxLength={160} value={query}
        onChange={(event) => { setQuery(event.target.value); setPage(0); }} />
    </Field>
    <Button size="sm" disabled={busy} onClick={() => setReload((value) => value + 1)}>Refresh notes</Button>
    {error ? <p role="alert" className="text-sm text-danger">{error}</p> :
      !visible ? <p className="text-sm text-mute">Loading notes…</p> :
      !visible.entries.length && <p className="text-sm text-mute">No notes found.</p>}
    <ul className="space-y-2">
      {visible?.entries.map((entry) => <li key={entry.id} className="space-y-2 rounded-xl bg-raised p-3">
        <p className="text-xs text-mute">{kinds[entry.kind]} · {new Date(entry.updatedAt).toLocaleDateString()}</p>
        <p className="whitespace-pre-wrap break-words text-sm">{entry.content}</p>
        <div className="flex gap-2">
          <Button size="sm" disabled={busy} onClick={() => { setEditing(entry.id); setKind(entry.kind); setContent(entry.content); }}>Edit</Button>
          <Button size="sm" disabled={busy} onClick={() => {
            if (window.confirm("Delete this memory note?")) void change(() => api.deleteMemoryEntry({ scope, ownerId }, entry.id));
          }}>Delete</Button>
        </div>
      </li>)}
    </ul>
    <div className="flex gap-2">
      {page > 0 && <Button size="sm" onClick={() => setPage(page - 1)}>Previous page</Button>}
      {visible?.more && <Button size="sm" onClick={() => setPage(page + 1)}>Next page</Button>}
    </div>
  </div>;
}

function SkillEditor({ skill, busy, onSave }: { skill?: Skill; busy: boolean; onSave: (input: SkillInput) => void }) {
  const [name, setName] = useState(skill?.name ?? "");
  const [instructions, setInstructions] = useState(skill?.instructions ?? "");
  const [capabilities, setCapabilities] = useState(skill?.capabilities.join("\n") ?? "");
  const [tools, setTools] = useState(skill?.tools ?? []);
  return <form className="space-y-3" onSubmit={(event) => {
    event.preventDefault();
    if (!busy) onSave({ name, instructions, capabilities: capabilities.split("\n").map((item) => item.trim()).filter(Boolean), tools });
  }}>
    <Field label="Skill name">
      <input className={inputClass} value={name} required maxLength={60} onChange={(event) => setName(event.target.value)} />
    </Field>
    <Field label="Instructions">
      <textarea className={inputClass} rows={4} value={instructions} required maxLength={1200} onChange={(event) => setInstructions(event.target.value)} />
    </Field>
    <Field label="Capabilities" hint="Enter up to six, one per line.">
      <textarea className={inputClass} rows={2} value={capabilities} maxLength={485} onChange={(event) => setCapabilities(event.target.value)} />
    </Field>
    <fieldset className="grid grid-cols-2 gap-2 text-sm">
      <legend className="mb-2 text-xs font-medium">Permitted tools</legend>
      {skillTools.map((tool) => <label key={tool} className="flex items-center gap-2">
        <input type="checkbox" checked={tools.includes(tool)} onChange={(event) =>
          setTools(event.target.checked ? [...tools, tool] : tools.filter((item) => item !== tool))} />
        {toolLabels[tool]}
      </label>)}
    </fieldset>
    <p className="text-xs text-mute">Assigned skills limit tools to their combined list. The agent’s own settings and approvals still apply.</p>
    <Button type="submit" size="sm" variant="primary" disabled={busy}>Save skill</Button>
  </form>;
}

function Skills() {
  const { state, toast } = useApp();
  const [data, setData] = useState<Awaited<ReturnType<typeof api.skills>>>();
  const [selected, setSelected] = useState("");
  const [botId, setBotId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const bot = state.bots.find((item) => item.id === botId) ?? state.bots[0];
  const skill = data?.skills.find((item) => item.id === selected);
  const selectedIds = data?.assignments.filter((item) => item.botId === bot?.id).map((item) => item.skillId) ?? [];

  useEffect(() => {
    let cancelled = false;
    void api.skills().then((result) => { if (!cancelled) setData(result); }).catch((cause) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : "Couldn't load skills.");
    });
    return () => { cancelled = true; };
  }, []);

  async function change(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
      setData(await api.skills());
      setError("");
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : "Couldn't update skills.");
    } finally {
      setBusy(false);
    }
  }

  if (!data) return <p role={error ? "alert" : undefined} className="text-sm text-mute">{error || "Loading skills…"}</p>;
  return <div className="space-y-4">
    <Field label="Skill">
      <select className={inputClass} value={selected} disabled={busy} onChange={(event) => setSelected(event.target.value)}>
        <option value="">Create a skill</option>
        {data.skills.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </Field>
    <SkillEditor key={skill ? `${skill.id}:${skill.updatedAt}` : "new"} skill={skill} busy={busy}
      onSave={(input) => void change(async () => setSelected((await api.saveSkill(input, skill?.id)).skill.id))} />
    {skill && <Button size="sm" disabled={busy} onClick={() => {
      if (window.confirm("Delete this skill and remove its assignments?")) void change(async () => {
        await api.deleteSkill(skill.id); setSelected("");
      });
    }}>Delete skill</Button>}
    {bot && <div className="space-y-2 border-t border-line pt-4">
      <Field label="Assign skills to agent">
        <select className={inputClass} value={bot.id} disabled={busy} onChange={(event) => setBotId(event.target.value)}>
          {state.bots.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </Field>
      {data.skills.map((item) => <label key={item.id} className="flex items-center gap-2 text-sm">
        <input type="checkbox" disabled={busy || (!selectedIds.includes(item.id) && selectedIds.length >= 4)}
          checked={selectedIds.includes(item.id)} onChange={(event) => {
            const ids = event.target.checked ? [...selectedIds, item.id] : selectedIds.filter((id) => id !== item.id);
            void change(() => api.setAgentSkills(bot.id, ids));
          }} />
        {item.name}
      </label>)}
    </div>}
  </div>;
}

export function KnowledgePanel() {
  const [tab, setTab] = useState<"memory" | "skills">("memory");
  return <Workspace title="Memory & Skills">
    <div className="mb-4 flex gap-2">
      <Button size="sm" aria-pressed={tab === "memory"} variant={tab === "memory" ? "primary" : "secondary"} onClick={() => setTab("memory")}>Memory</Button>
      <Button size="sm" aria-pressed={tab === "skills"} variant={tab === "skills" ? "primary" : "secondary"} onClick={() => setTab("skills")}>Skills</Button>
    </div>
    <section className={surfaceClass}>{tab === "memory" ? <Memories /> : <Skills />}</section>
  </Workspace>;
}
