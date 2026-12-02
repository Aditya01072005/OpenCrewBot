"use client";

import clsx from "clsx";
import { BookOpen, Bot as BotIcon, ChevronDown, LayoutDashboard, MessagesSquare, CalendarClock, ClipboardList, ListTodo, MoreHorizontal, PanelLeft, Pin, Plug, Plus, Search, Settings } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/client/api";
import { timeLabel } from "@/lib/client/format";
import type { Bot, ConversationSummary, Room } from "@/lib/shared/types";
import { useApp } from "./OpenCrewBotApp";
import { BotAvatar, IconButton, Mascot, RoomAvatar } from "./ui";

type Row =
  | { kind: "room"; id: string; room: Room; summary?: ConversationSummary }
  | { kind: "bot"; id: string; bot: Bot; summary?: ConversationSummary };

function useClickOutside(ref: React.RefObject<HTMLElement | null>, onOutside: () => void) {
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onOutside();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [ref, onOutside]);
}

export function Menu({
  items,
  onClose,
  className,
}: {
  items: { label: string; onClick: () => void; danger?: boolean; icon?: React.ReactNode }[];
  onClose: () => void;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useClickOutside(ref, onClose);
  return (
    <div ref={ref} role="menu" className={clsx("absolute z-40 min-w-48 rounded-2xl bg-raised p-1.5 shadow-pop ring-1 ring-line-strong", className)}>
      {items.map((item) => (
        <button
          key={item.label}
          role="menuitem"
          onClick={(e) => {
            e.stopPropagation();
            onClose();
            item.onClick();
          }}
          className={clsx(
            "flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[14px] hover:bg-raised-2",
            item.danger ? "text-danger" : "text-ink",
          )}
        >
          {item.icon}
          {item.label}
        </button>
      ))}
    </div>
  );
}

function RowItem({ row }: { row: Row }) {
  const { state, view, open, setInspector, toast } = useApp();
  const [menu, setMenu] = useState(false);
  const conversationId = `${row.kind === "room" ? "room" : "dm"}:${row.id}`;
  const active = !view && state.active === conversationId;
  const summary = row.summary;
  const running = summary?.running ?? [];
  const name = row.kind === "room" ? row.room.name : row.bot.name;
  const pinned = row.kind === "room" ? row.room.pinned : row.bot.pinned;
  const memberColors =
    row.kind === "room" ? row.room.memberIds.map((id) => state.bots.find((b) => b.id === id)?.color).filter((c): c is string => Boolean(c)) : [];

  const runningNames = running.map((id) => state.bots.find((b) => b.id === id)?.name).filter(Boolean);
  const preview = running.length
    ? row.kind === "room"
      ? `${runningNames.join(", ")} typing…`
      : "typing…"
    : summary?.lastMessage
      ? `${summary.lastMessage.author === "You" ? "You: " : row.kind === "room" ? `${summary.lastMessage.author}: ` : ""}${summary.lastMessage.text}`
      : row.kind === "room"
        ? `${row.room.memberIds.length} bots`
        : row.bot.title || row.bot.description;

  const togglePin = async () => {
    try {
      if (row.kind === "room") await api.updateRoom(row.id, { pinned: !pinned });
      else await api.updateBot(row.id, { pinned: !pinned });
    } catch (error) {
      toast(error instanceof Error ? error.message : "Couldn't update.");
    }
  };

  const remove = async () => {
    if (!window.confirm(`Delete ${name}? ${row.kind === "bot" ? "Its chat and MEMORY.md are deleted too." : "The room's chat is deleted too."}`)) return;
    try {
      if (row.kind === "room") await api.deleteRoom(row.id);
      else await api.deleteBot(row.id);
      if (active) open(null);
    } catch (error) {
      toast(error instanceof Error ? error.message : "Couldn't delete.");
    }
  };

  const openWith = (tab: "details" | "memory" | "settings") => {
    open(conversationId);
    setInspector({ open: true, tab });
  };

  const items =
    row.kind === "room"
      ? [
          { label: pinned ? "Unpin" : "Pin to top", onClick: togglePin },
          { label: "Room settings", onClick: () => openWith("settings") },
          { label: "Delete room", onClick: remove, danger: true },
        ]
      : [
          { label: pinned ? "Unpin" : "Pin to top", onClick: togglePin },
          { label: "Edit profile", onClick: () => openWith("details") },
          { label: "Memory", onClick: () => openWith("memory") },
          { label: "Delete bot", onClick: remove, danger: true },
        ];

  return (
    <li className="group relative">
      <button
        onClick={() => open(conversationId)}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu(true);
        }}
        aria-current={active ? "page" : undefined}
        className={clsx(
          "flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left transition-colors",
          active ? "bg-active" : "hover:bg-hover",
        )}
      >
        {row.kind === "room" ? (
          <RoomAvatar colors={memberColors} size={30} busy={running.length > 0} />
        ) : (
          <BotAvatar bot={row.bot} size={30} busy={running.length > 0} />
        )}
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5 truncate text-[13px] font-medium text-ink">
              {name}
              {pinned && <Pin size={11} className="shrink-0 rotate-45 text-faint" aria-label="Pinned" />}
            </span>
            {summary?.lastMessage && !running.length && (
              <span className="shrink-0 text-[11.5px] text-faint transition-opacity group-hover:opacity-0">{timeLabel(summary.lastMessage.createdAt)}</span>
            )}
          </span>
          <span className="mt-0.5 flex items-center justify-between gap-2">
            <span className={clsx("truncate text-xs", running.length ? "text-ok" : "text-mute")}>{preview}</span>
            {!!summary?.unread && !active && (
              <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-accent px-1.5 text-[11px] font-semibold text-accent-ink">
                {summary.unread}
              </span>
            )}
          </span>
        </span>
      </button>
      <IconButton
        label={`More for ${name}`}
        onClick={() => setMenu((m) => !m)}
        className="absolute top-2 right-2 h-7 w-7 bg-raised-2 md:opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
      >
        <MoreHorizontal size={15} />
      </IconButton>
      {menu && <Menu items={items} onClose={() => setMenu(false)} className="top-10 right-2" />}
    </li>
  );
}

/** Bottom bar: who powers the models, and the way to settings and keys. */
export function Sidebar() {
  const { state, view, open, setPanel, setSidebarOpen } = useApp();
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [newMenu, setNewMenu] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (searching) searchRef.current?.focus();
  }, [searching]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all: Row[] = [
      ...state.bots.map((bot) => ({ kind: "bot" as const, id: bot.id, bot, summary: state.summaries[`dm:${bot.id}`] })),
      ...state.rooms.map((room) => ({ kind: "room" as const, id: room.id, room, summary: state.summaries[`room:${room.id}`] })),
    ];
    const matches = all.filter((r) => {
      if (!q) return true;
      const text = r.kind === "room" ? `${r.room.name} ${r.room.topic}` : `${r.bot.name} ${r.bot.title} ${r.bot.handle}`;
      return text.toLowerCase().includes(q);
    });
    const recency = (r: Row) => r.summary?.lastMessage?.createdAt ?? (r.kind === "room" ? r.room.createdAt : r.bot.createdAt);
    const isPinned = (r: Row) => (r.kind === "room" ? r.room.pinned : r.bot.pinned);
    return matches.sort((a, b) => Number(isPinned(b)) - Number(isPinned(a)) || recency(b).localeCompare(recency(a)));
  }, [state.rooms, state.bots, state.summaries, query]);

  const links = [
    { kind: "overview", label: "Overview", icon: LayoutDashboard },
    { kind: "agents", label: "Agents", icon: BotIcon },
    { kind: "chat", label: "Conversations", icon: MessagesSquare },
    { kind: "chief", label: "Chief of Staff", icon: ClipboardList },
    { kind: "tasks", label: "Tasks", icon: ListTodo },
    { kind: "schedules", label: "Schedules", icon: CalendarClock },
    { kind: "knowledge", label: "Memory & Skills", icon: BookOpen },
    { kind: "connections", label: "Integrations", icon: Plug },
    { kind: "settings", label: "Settings", icon: Settings },
  ] as const;

  return (
    <nav aria-label="Workspace" className="flex h-full w-full flex-col bg-side">
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-3">
        <Mascot color="#a5a3fc" size={25} />
        <span className="mr-auto text-sm font-semibold tracking-tight">OpenCrewBot 2.0</span>
        <IconButton label="Hide sidebar" onClick={() => setSidebarOpen(false)} className="h-7 w-7">
          <PanelLeft size={16} />
        </IconButton>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
        <details open className="group/nav mt-3">
          <summary className="flex cursor-pointer list-none items-center justify-between px-2 py-2 text-xs font-medium text-mute">
            Workspace <ChevronDown size={13} className="-rotate-90 group-open/nav:rotate-0" aria-hidden />
          </summary>
          <ul className="space-y-0.5">
            {links.map(({ kind, label, icon: Icon }) => {
              const active = kind === "chat" ? !view : view?.kind === kind;
              return <li key={kind}>
                <button type="button" aria-current={active ? "page" : undefined}
                  onClick={() => kind === "chat" ? open(null) : setPanel({ kind })}
                  className={clsx("flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium",
                    active ? "bg-accent-soft text-accent" : "text-mute hover:bg-hover hover:text-ink")}>
                  <Icon size={16} aria-hidden /> {label}
                </button>
              </li>;
            })}
          </ul>
        </details>
        <details open className="group/threads mt-4 border-t border-line pt-2">
          <summary className="flex cursor-pointer list-none items-center justify-between px-2 py-2 text-xs font-medium text-mute">
            Chats &amp; rooms <ChevronDown size={13} className="-rotate-90 group-open/threads:rotate-0" aria-hidden />
          </summary>
          <div className="mb-1 flex items-center gap-1 px-1">
            <IconButton label="Search chats and rooms" aria-expanded={searching}
              onClick={() => { setSearching((value) => !value); setQuery(""); }} className="h-7 w-7">
              <Search size={15} />
            </IconButton>
            <div className="relative">
              <IconButton label="New agent or room" onClick={() => setNewMenu((value) => !value)} className="h-7 w-7">
                <Plus size={17} />
              </IconButton>
              {newMenu && <Menu className="top-8 left-0" onClose={() => setNewMenu(false)} items={[
                { label: "New agent", onClick: () => setPanel({ kind: "new-bot" }) },
                { label: "New room", onClick: () => setPanel({ kind: "new-room" }) },
              ]} />}
            </div>
            {searching && <input ref={searchRef} value={query} onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Escape") { setSearching(false); setQuery(""); } }}
              placeholder="Search" aria-label="Search chats and rooms"
              className="min-w-0 flex-1 rounded-md border border-line-strong bg-app px-2 py-1 text-xs" />}
          </div>
          <ul className="space-y-0.5">
            {rows.map((row) => <RowItem key={row.id} row={row} />)}
          </ul>
          {!rows.length && <p className="px-2 py-3 text-xs text-mute">
            {!state.loaded ? "Loading…" : query ? "No matching conversations." : "No agents or rooms yet."}
          </p>}
        </details>
      </div>
      <footer className="border-t border-line px-4 py-3 text-xs text-faint">
        Built with <a href="https://mastra.ai" target="_blank" rel="noopener noreferrer" className="text-mute hover:text-ink">Mastra</a>
        <span className="mx-1.5">·</span>
        <a href="https://github.com/Studio1-OSS/OpenCrewBot" target="_blank" rel="noopener noreferrer" className="text-mute hover:text-ink">Studio1HQ</a>
      </footer>
    </nav>
  );
}
