"use client";

import clsx from "clsx";
import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type Dispatch } from "react";
import { api } from "@/lib/client/api";
import { initialState, reducer, type Action, type AppState } from "@/lib/client/store";
import type { ConversationId, ServerEvent } from "@/lib/shared/types";
import { Sidebar } from "./Sidebar";
import { ChatView } from "./ChatView";
import { Inspector } from "./Inspector";
import { NewBotDrawer } from "./BotForms";
import { NewRoomDrawer } from "./RoomForms";
import { SettingsPanel } from "./SettingsPanel";
import { ConnectionsPanel } from "./ConnectionsPanel";
import { TasksPanel } from "./TasksPanel";
import { SchedulesPanel } from "./SchedulesPanel";
import { ChiefPanel } from "./ChiefPanel";
import { KnowledgePanel } from "./KnowledgePanel";
import { AgentsView, Overview } from "./Workforce";
import { PanelLeft } from "lucide-react";
import { IconButton } from "./ui";

/** Modal sheets. Editing an existing bot or room happens in the inspector instead. */
export type Panel = { kind: "overview" | "agents" | "new-bot" | "new-room" | "settings" | "connections" | "schedules" | "knowledge" } |
  { kind: "tasks"; taskId?: string } | { kind: "chief"; planId?: string } | null;

/** Bots use details/memory/browser; rooms use members/settings. */
export type InspectorTab = "details" | "memory" | "browser" | "members" | "settings";
export interface InspectorState {
  open: boolean;
  tab: InspectorTab;
}

interface AppContext {
  state: AppState;
  dispatch: Dispatch<Action>;
  open: (id: ConversationId | null) => void;
  refresh: () => Promise<void>;
  setPanel: (panel: Panel) => void;
  view: Panel;
  inspector: InspectorState;
  setInspector: (next: InspectorState) => void;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  toast: (message: string) => void;
}

const Ctx = createContext<AppContext | null>(null);

export function useApp(): AppContext {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useApp outside OpenCrewBotApp");
  return ctx;
}

function remember(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage may be unavailable
  }
}

function recall<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

const isWide = () => window.matchMedia("(min-width: 1280px)").matches;

export function OpenCrewBotApp() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [view, setView] = useState<Panel>({ kind: "overview" });
  const [modal, setModal] = useState<"new-bot" | "new-room" | null>(null);
  const [mobileNav, setMobileNav] = useState(false);
  const [inspector, setInspectorState] = useState<InspectorState>({ open: false, tab: "details" });
  const [sidebarOpen, setSidebarState] = useState(true);
  const [toastText, setToastText] = useState<string | null>(null);
  const activeRef = useRef<ConversationId | null>(null);
  const viewRef = useRef(view);
  useEffect(() => {
    activeRef.current = state.active;
    viewRef.current = view;
  }, [state.active, view]);

  // Layout preferences are read after mount so the server render stays stable.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time restore from localStorage
    setInspectorState({ open: isWide() && recall("opencrewbot:inspector", true), tab: "details" });
    setSidebarState(recall("opencrewbot:sidebar", true));
  }, []);

  const setInspector = useCallback((next: InspectorState) => {
    setInspectorState(next);
    if (isWide()) remember("opencrewbot:inspector", next.open);
  }, []);

  const setSidebarOpen = useCallback((open: boolean) => {
    if (!window.matchMedia("(min-width: 768px)").matches) {
      setMobileNav(open);
      return;
    }
    setSidebarState(open);
    remember("opencrewbot:sidebar", open);
  }, []);

  const setPanel = useCallback((panel: Panel) => {
    if (panel?.kind === "new-bot" || panel?.kind === "new-room") {
      setModal(panel.kind);
      setMobileNav(false);
      return;
    }
    setView(panel);
    setMobileNav(false);
    if (panel) window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }, []);

  const toast = useCallback((message: string) => {
    setToastText(message);
    window.setTimeout(() => setToastText((t) => (t === message ? null : t)), 4000);
  }, []);

  const refresh = useCallback(async () => {
    const data = await api.bootstrap();
    dispatch({ type: "bootstrap", ...data });
  }, []);

  const loadTranscript = useCallback(
    async (id: ConversationId) => {
      try {
        const { messages, running } = await api.messages(id);
        dispatch({ type: "transcript", id, messages, running });
      } catch (error) {
        toast(error instanceof Error ? error.message : "Couldn't load messages.");
      }
    },
    [toast],
  );

  const open = useCallback(
    (id: ConversationId | null) => {
      setView(null);
      if (id) setMobileNav(false);
      dispatch({ type: "open", id });
      if (id) {
        void loadTranscript(id);
        if (window.location.hash !== `#${id}`) window.history.replaceState(null, "", `#${id}`);
      } else {
        window.history.replaceState(null, "", window.location.pathname);
      }
    },
    [loadTranscript],
  );

  // First load: data, then the conversation from the URL (or the first pinned bot on wide screens).
  useEffect(() => {
    (async () => {
      // Back from a Composio sign-in: say so, let bots reload their app tools, tidy the URL.
      const params = new URLSearchParams(window.location.search);
      const connected = params.get("connected");
      if (connected) {
        const ok = params.get("status") !== "failed";
        toast(ok ? `${connected.charAt(0).toUpperCase()}${connected.slice(1)} connected. Switch it on for a bot in its Details.` : `Connecting ${connected} didn't finish.`);
        if (ok) void api.connectionsChanged().catch(() => {});
        window.history.replaceState(null, "", window.location.pathname + window.location.hash);
        setPanel({ kind: "connections" });
      }
      try {
        const data = await api.bootstrap();
        dispatch({ type: "bootstrap", ...data });
        const fromHash = decodeURIComponent(window.location.hash.slice(1));
        const ids = new Set(data.conversations.map((c) => c.id));
        if (!connected && fromHash && ids.has(fromHash)) open(fromHash);
      } catch (error) {
        toast(error instanceof Error ? error.message : "Couldn't reach the server.");
      }
    })();
  }, [open, toast, setPanel]);

  // One live stream for everything. After a drop, resync what we may have missed.
  useEffect(() => {
    let dropped = false;
    let refetch: number | undefined;
    const source = new EventSource("/api/events");
    source.onopen = () => {
      if (!dropped) return;
      dropped = false;
      void refresh();
      if (activeRef.current) void loadTranscript(activeRef.current);
    };
    source.onerror = () => {
      dropped = true;
    };
    source.onmessage = (e) => {
      const event = JSON.parse(e.data) as ServerEvent;
      if (event.type === "message" && event.message.conversationId.startsWith("task:")) return;
      if ((event.type === "delta" || event.type === "running") && event.conversationId.startsWith("task:")) return;
      dispatch({ type: "event", event, reading: !viewRef.current && document.visibilityState === "visible" });
      if (event.type === "bots-changed" || event.type === "rooms-changed") {
        window.clearTimeout(refetch);
        refetch = window.setTimeout(() => void refresh(), 150);
      }
    };
    return () => source.close();
  }, [refresh, loadTranscript]);

  // Reading a conversation that gets new replies keeps it read on the server too.
  const activeUnreadMarker = state.active ? state.transcripts[state.active]?.length : 0;
  useEffect(() => {
    if (!view && state.active && document.visibilityState === "visible") void api.read(state.active).catch(() => {});
  }, [view, state.active, activeUnreadMarker]);

  const value = useMemo(
    () => ({ state, dispatch, open, refresh, setPanel, view, inspector, setInspector, sidebarOpen, setSidebarOpen, toast }),
    [state, open, refresh, setPanel, view, inspector, setInspector, sidebarOpen, setSidebarOpen, toast],
  );
  const showInspector = !view && inspector.open && Boolean(state.active);
  const overview = () => setPanel({ kind: "overview" });

  return (
    <Ctx.Provider value={value}>
      <div className="flex h-full w-full bg-app">
        {mobileNav && <button aria-label="Close navigation" className="fixed inset-0 z-30 bg-black/55 md:hidden" onClick={() => setMobileNav(false)} />}
        <div
          className={clsx(
            "h-full w-[min(288px,86vw)] shrink-0 border-r border-line md:static md:w-[248px]",
            mobileNav ? "fixed inset-y-0 left-0 z-40 flex" : "hidden",
            sidebarOpen ? "md:flex" : "md:hidden",
          )}
        >
          <Sidebar />
        </div>
        <main className="relative flex h-full min-w-0 flex-1 flex-col">
          <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-side px-3 text-sm font-medium md:px-5">
            <IconButton label="Open navigation" onClick={() => setSidebarOpen(true)} className={sidebarOpen ? "md:hidden" : ""}>
              <PanelLeft size={17} />
            </IconButton>
            <button className="text-mute hover:text-ink" onClick={overview}>OpenCrewBot 2.0</button>
          </div>
          <div className="flex min-h-0 min-w-0 flex-1">
            <div hidden={Boolean(view)} className={clsx("min-w-0 flex-1", !view && "flex")}><ChatView /></div>
            {view?.kind === "overview" && <Overview />}
            {view?.kind === "agents" && <AgentsView />}
            {view?.kind === "settings" && <SettingsPanel />}
            {view?.kind === "tasks" && <TasksPanel key={view.taskId} taskId={view.taskId} />}
            {view?.kind === "schedules" && <SchedulesPanel />}
            {view?.kind === "chief" && <ChiefPanel key={view.planId} planId={view.planId} />}
            {view?.kind === "knowledge" && <KnowledgePanel />}
            {view?.kind === "connections" && <ConnectionsPanel />}
          </div>
        </main>
        {showInspector && (
          <>
            <button
              aria-label="Close details"
              className="fixed inset-0 z-30 bg-black/50 xl:hidden"
              onClick={() => setInspector({ ...inspector, open: false })}
            />
            <div className="fixed inset-y-0 right-0 z-30 w-full max-w-[400px] border-l border-line shadow-pop xl:static xl:z-auto xl:w-[380px] xl:max-w-none xl:shadow-none">
              <Inspector />
            </div>
          </>
        )}
      </div>
      {modal === "new-bot" && <NewBotDrawer onClose={() => setModal(null)} />}
      {modal === "new-room" && <NewRoomDrawer onClose={() => setModal(null)} />}
      {toastText && (
        <div
          role="status"
          className="fixed bottom-24 left-1/2 z-50 -translate-x-1/2 rounded-full bg-raised-2 px-4 py-2.5 text-[13.5px] text-ink shadow-pop ring-1 ring-line-strong"
        >
          {toastText}
        </div>
      )}
    </Ctx.Provider>
  );
}
