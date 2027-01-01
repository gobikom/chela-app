import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Changes } from "./Changes";
import { totalOf, type ChangesGroup } from "./changes-data";
import { Connectors } from "./Connectors";
import { JobListsScreen } from "./jobs/JobListsScreen";
import { Page } from "./screen";
import { Sidebar } from "./Sidebar";
import { Skills } from "./Skills";
import { Agents } from "./Agents";
import { useVisibleTask } from "../bridge/visible-task";
import type { TabState } from "./TaskStatus";
import { ModelChoiceProvider } from "./model-choice";
import { Palette, PaletteProvider } from "./Palette";
import { GlobalShortcuts } from "./GlobalShortcuts";
import { ShortcutsSheet, ShortcutsSheetProvider } from "./ShortcutsSheet";
import { SignInProvider } from "./SignIn";
import { Settings, type SettingsTab } from "./Settings";
import { SafetyProvider } from "./safety";
import { Icon } from "../ui/icons";
import { useOnline } from "./online";
import { Badge } from "../ui/Badge";
import { PageTabs, type PageTab } from "../ui/PageTabs";
import { noticeClasses, NoticeIcon } from "../ui/Notice";

/** The screens the sidebar reaches. `tasks` is the task view itself (the header tabs and the sidebar both lead to it). */
export type Section = "home" | "tasks" | "jobs" | "bots" | "skills" | "connectors" | "changes" | "settings";
/** Everything `show` can open: a screen, or one tab of Settings. */
export type Target = Section | "instructions" | "ai_services" | "safety_settings" | "display_settings" | "history_settings" | "about_settings";

// Default (no AppShell, e.g. a bare ManagedDeck in tests): always on Tasks.
// `focusHeading`: the screen was opened by an in-page button (not the rail), so it should move focus to its h1.
// The rail keeps focus on its own button, so arrowing through it is never interrupted.
type ShowOptions = { focusHeading?: boolean };
/** `reason` is the translated words for why it cannot run now (null while it can). */
type NewTask = {
  reason: string | null;
  open: () => void;
  /** The same, with the model picker open (an error card's "Start a new task with another AI service"). */
  openWithModel: () => void;
  /** Why "another AI service" cannot start now (a create is in flight: it would race the picker request); null when it can. */
  startingReason: string | null;
};
/** One row of the sidebar's Recent list: an open task or a chat closed / imported this session (the only history the app has). */
export type RecentItem = { id: string; title: string; metadata?: string; time?: string; state?: TabState; closed: boolean; current: boolean; open: () => void; /** An open task started with "Allow all". */ allowAll?: boolean };
/** The Bots slot: present only while the host has a bot store; `unread` counts bots with a reply the person has not seen. */
export type BotsSlot = { unread: number };
/** The host's remembered sidebar state (`null` saved = none yet); `save` only exists where the host can store it. */
export type SidebarMemory = { saved: boolean | null; save: (collapsed: boolean) => void };
type ShellValue = {
  section: Section;
  settingsTab: SettingsTab;
  setSettingsTab: (tab: SettingsTab) => void;
  focusHeading: boolean;
  /** Counts every explicit request to focus the screen heading (a repeat is a new number), so asking twice in a row still moves focus. */
  focusRequest: number;
  show: (target: Target, options?: ShowOptions) => void;
  /** The header's slot: the deck draws the task tabs there (null until the header mounts, and with no shell). */
  headerSlot: HTMLElement | null;
  /** Each open task's changed files, registered by whoever owns the tasks; the Changes screen draws them. */
  changeGroups: readonly ChangesGroup[];
  setChangeGroups: (groups: readonly ChangesGroup[]) => void;
  /** Files changed across the open tasks (the sum over `changeGroups`): the rail badge. */
  changesCount: number;
  /** The "New task" action the rail's first slot runs; set by the deck (the single-task page has none). */
  newTask: NewTask | null;
  setNewTask: (action: NewTask | null) => void;
  collapsed: boolean;
  toggleSidebar: () => void;
  recent: readonly RecentItem[];
  setRecent: (items: readonly RecentItem[]) => void;
  /** What "Show all" does: the deck registers it (it clears a transcript being viewed); Home when none is registered. */
  showAllRecent: () => void;
  setShowAllRecent: (action: (() => void) | null) => void;
  botsSlot: BotsSlot | null;
  setBotsSlot: (slot: BotsSlot | null) => void;
  /** Job lists (desktop, managed mode): the sidebar slot is there only while the host can run them. */
  jobListsSlot: boolean;
  setJobListsSlot: (offered: boolean) => void;
  /** Whether this workspace can bring chats in (#492): the deck registers it, and the Settings tab, the sidebar link and the palette entry all follow it. */
  historyTab: boolean;
  setHistoryTab: (offered: boolean) => void;
  setSidebarMemory: (memory: SidebarMemory | null) => void;
};
const noop = () => {};
const SectionContext = createContext<ShellValue>({
  section: "tasks", settingsTab: "ai", setSettingsTab: noop, focusHeading: false, focusRequest: 0,
  show: noop, headerSlot: null, changeGroups: [], setChangeGroups: noop, changesCount: 0, newTask: null, setNewTask: noop,
  collapsed: false, toggleSidebar: noop, recent: [], setRecent: noop, showAllRecent: noop, setShowAllRecent: noop, botsSlot: null, setBotsSlot: noop, jobListsSlot: false, setJobListsSlot: noop, historyTab: false, setHistoryTab: noop, setSidebarMemory: noop,
});
export const useSection = () => useContext(SectionContext);

/**
 * Registers the open tasks' changed files with the shell: the rail badge sums them and the Changes screen lists them
 * (and clears them on unmount). `groups` must be memoised: a new array each render would register again every time.
 */
export function useChangesRegistry(groups: readonly ChangesGroup[]) {
  const { setChangeGroups } = useSection();
  useEffect(() => {
    setChangeGroups(groups);
    return () => setChangeGroups([]);
  }, [groups, setChangeGroups]);
}

/** Registers the action behind the rail's "New task" slot while it can run (`available`); null otherwise. */
export function useNewTaskAction(action: NewTask | null) {
  const { setNewTask } = useSection();
  const reason = action ? action.reason : null;
  const open = useRef(action?.open);
  open.current = action?.open;
  const startingReason = action ? action.startingReason : null;
  const openWithModel = useRef(action?.openWithModel);
  openWithModel.current = action?.openWithModel;
  useEffect(() => {
    setNewTask(action ? { reason, startingReason, open: () => open.current?.(), openWithModel: () => openWithModel.current?.() } : null);
    return () => setNewTask(null);
    // The stable wrapper above always calls the latest `open`.
  }, [action === null, reason, startingReason, setNewTask]); // eslint-disable-line react-hooks/exhaustive-deps
}

/**
 * Registers the Recent rows (open tasks first, then chats closed or imported this session). Rows are re-registered only when what
 * is drawn changes (a signature), so a caller may pass a new array every render; each row's `open` always runs the latest one.
 */
export function useRecentRegistry(items: readonly RecentItem[] | null, showAll?: () => void) {
  const { setRecent, setShowAllRecent } = useSection();
  const all = useRef(showAll);
  all.current = showAll;
  useEffect(() => {
    setShowAllRecent(() => all.current?.());
    return () => setShowAllRecent(null);
  }, [setShowAllRecent]);
  const latest = useRef(items);
  latest.current = items;
  const signature = JSON.stringify((items ?? []).map((item) => [item.id, item.title, item.metadata, item.time, item.state, item.closed, item.current, item.allowAll]));
  useEffect(() => {
    setRecent((latest.current ?? []).map((item) => ({ ...item, open: () => latest.current?.find((now) => now.id === item.id)?.open() })));
    return () => setRecent([]);
  }, [signature, setRecent]);
}

/** Registers the Bots slot while the host has a bot store (`slot` null otherwise, so the slot is absent). */
export function useBotsSlot(slot: BotsSlot | null) {
  const { setBotsSlot } = useSection();
  const unread = slot?.unread;
  useEffect(() => {
    setBotsSlot(unread === undefined ? null : { unread });
    return () => setBotsSlot(null);
  }, [unread, setBotsSlot]);
}

/** Registers the Job lists slot while the host can run them. */
export function useJobListsSlot(offered: boolean) {
  const { setJobListsSlot } = useSection();
  useEffect(() => {
    setJobListsSlot(offered);
    return () => setJobListsSlot(false);
  }, [offered, setJobListsSlot]);
}

/** Registers that this workspace offers Settings › Chat history (the page that imports a chat): one flag for the tab, the Recent link and the palette entry. */
export function useChatHistoryTab(offered: boolean) {
  const { setHistoryTab } = useSection();
  useEffect(() => {
    setHistoryTab(offered);
    return () => setHistoryTab(false);
  }, [offered, setHistoryTab]);
}

/** Registers where the host remembers the sidebar state; none where it cannot (the choice then lasts for the session only). */
export function useSidebarMemory(memory: SidebarMemory | null) {
  const { setSidebarMemory } = useSection();
  const save = useRef(memory?.save);
  save.current = memory?.save;
  const saved = memory?.saved ?? null;
  const present = memory !== null;
  useEffect(() => {
    setSidebarMemory(present ? { saved, save: (collapsed) => save.current?.(collapsed) } : null);
    return () => setSidebarMemory(null);
  }, [present, saved, setSidebarMemory]);
}

/** Ref for a screen's h1: focuses it on mount when the screen was opened by an in-page button. */
export function useHeadingFocus() {
  const { focusHeading, focusRequest } = useSection();
  const heading = useRef<HTMLHeadingElement>(null);
  // On mount, and on every new request while the screen is already up (Recent › Import chats, asked twice in a row, from any Settings tab);
  // a re-render with the same request number must not pull focus back.
  useEffect(() => {
    if (focusHeading) heading.current?.focus();
    // `focusHeading` is read when the request number changes (or on mount), never on its own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest]);
  return heading;
}

/** Task content below the header. Stays mounted (sockets, drafts) but hidden while another screen takes its place. */
export function TaskView({ className, panel, children }: {
  className?: string;
  /** Makes the task content the tabpanel of a tab (the CLI page); the managed deck draws its own panels. */
  panel?: { id: string; labelledBy: string };
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { section } = useSection();
  const away = section !== "tasks";
  return (
    <>
      {/* No display utility while hidden: Tailwind's preflight `[hidden]` rule would lose to it. */}
      <div hidden={away} className={away ? undefined : className}
        {...(panel && { id: panel.id, role: "tabpanel", "aria-labelledby": panel.labelledBy })}>
        <h1 className="sr-only">{t("rail.tasks")}</h1>
        {children}
      </div>
      {section === "changes" && <Changes />}
      {section === "jobs" && <JobListsScreen />}
      {section === "skills" && <SkillsScreen />}
      {section === "connectors" && <ConnectorsScreen />}
      {section === "settings" && <Settings />}
    </>
  );
}

function SkillsScreen() {
  const { t } = useTranslation();
  const heading = useHeadingFocus();
  // Agents sit beside Skills as a second tab of the same screen (the rail has one slot for both).
  const [tab, setTab] = useState<"skills" | "agents">("skills");
  const { info } = useVisibleTask();
  const tabs: PageTab<"skills" | "agents">[] = [{ id: "skills", label: t("skills.tab") }, { id: "agents", label: t("agents.tab") }];
  return (
    <Page title={t("skills.page_title")} heading={heading}>
      <PageTabs group="skills" label={t("agents.tabs_label")} tabs={tabs} active={tab} onChange={setTab} focusPanel={tab === "agents" && !info?.agentList}>
        {tab === "skills" ? <Skills /> : <Agents />}
      </PageTabs>
    </Page>
  );
}

function ConnectorsScreen() {
  const { t } = useTranslation();
  const heading = useHeadingFocus();
  return <Page title={t("connectors.title")} intro={t("connectors.intro")} heading={heading}><Connectors /></Page>;
}

/** The offline notice under the header (v6 `banner warn`). The live region is always mounted, so the change is announced. */
function OfflineBanner() {
  const { t } = useTranslation();
  const online = useOnline();
  return (
    <div aria-live="polite" data-offline-banner={online ? undefined : ""}
      className={online ? undefined : noticeClasses({ shape: "strip" })}>
      {!online && <><NoticeIcon name="wifioff" /><span className="min-w-0 [overflow-wrap:anywhere]">{t("offline.banner")}</span></>}
    </div>
  );
}

function Header({ slot }: { slot: (el: HTMLElement | null) => void }) {
  const { t } = useTranslation();
  const online = useOnline();
  return (
    <header className="col-start-2 row-start-1 flex min-w-0 items-center gap-1.5 border-b border-line px-3">
      <div ref={slot} className="flex min-w-0 items-center gap-1.5 self-stretch" />
      <span className="flex-1" />
      {!online && (
        <Badge tone="bad" data-offline-chip className="shrink-0">
          <Icon name="wifioff" size={13} />{t("offline.chip")}
        </Badge>
      )}
    </header>
  );
}

const SECTION_TARGET: Record<Target, { section: Section; settings?: SettingsTab }> = {
  home: { section: "home" },
  tasks: { section: "tasks" },
  jobs: { section: "jobs" },
  bots: { section: "bots" },
  changes: { section: "changes" },
  settings: { section: "settings" },
  skills: { section: "skills" },
  connectors: { section: "connectors" },
  instructions: { section: "settings", settings: "instructions" },
  ai_services: { section: "settings", settings: "ai" },
  safety_settings: { section: "settings", settings: "safety" },
  display_settings: { section: "settings", settings: "display" },
  history_settings: { section: "settings", settings: "history" },
  about_settings: { section: "settings", settings: "about" },
};

/**
 * App frame (mockup redesign v1): the sidebar down the left (232px, or the 56px icon rail when collapsed), a 52px header above
 * `main` (the task tabs the deck puts in its slot) and `main`. The frame is exactly the window (>= 960x640) and never scrolls: each screen scrolls
 * itself. Navigation is in-memory only: a reload starts on Tasks.
 */
export function AppShell({ children, palette = <Palette /> }: { children: ReactNode; palette?: ReactNode }) {
  const [shown, setShown] = useState<{ section: Section; focusHeading: boolean; focusRequest: number; settingsTab: SettingsTab }>(
    { section: "tasks", focusHeading: false, focusRequest: 0, settingsTab: "ai" });
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  const [changeGroups, setChangeGroups] = useState<readonly ChangesGroup[]>([]);
  const changesCount = useMemo(() => totalOf(changeGroups), [changeGroups]);
  const [newTask, setNewTask] = useState<NewTask | null>(null);
  const show = useCallback((target: Target, options?: ShowOptions) => {
    const goal = SECTION_TARGET[target];
    setShown((now) => ({
      section: goal.section,
      focusHeading: options?.focusHeading === true,
      focusRequest: options?.focusHeading === true ? now.focusRequest + 1 : now.focusRequest,
      settingsTab: goal.settings ?? now.settingsTab,
    }));
  }, []);
  const [recent, setRecent] = useState<readonly RecentItem[]>([]);
  const recentAll = useRef<(() => void) | null>(null);
  const setShowAllRecent = useCallback((action: (() => void) | null) => { recentAll.current = action; }, []);
  const showAllRecent = useCallback(() => { if (recentAll.current) recentAll.current(); else show("home"); }, [show]);
  const [botsSlot, setBotsSlot] = useState<BotsSlot | null>(null);
  const [jobListsSlot, setJobListsSlot] = useState(false);
  const [historyTab, setHistoryTab] = useState(false);
  // The sidebar starts expanded. The host's remembered choice is adopted once, and only while the person has not chosen yet.
  const [collapsed, setCollapsed] = useState(false);
  const collapsedNow = useRef(false);
  const chosen = useRef(false);
  const memory = useRef<SidebarMemory | null>(null);
  const [saved, setSaved] = useState<boolean | null>(null);
  // A toggle made before the host showed it can save one is held here and saved once it does (never if it never does: session only).
  const pending = useRef<boolean | null>(null);
  const setSidebarMemory = useCallback((next: SidebarMemory | null) => {
    memory.current = next;
    setSaved(next?.saved ?? null);
    if (next !== null && pending.current !== null) {
      const held = pending.current;
      pending.current = null;
      next.save(held);
    }
  }, []);
  useEffect(() => {
    if (saved === null || chosen.current) return;
    chosen.current = true;
    collapsedNow.current = saved;
    setCollapsed(saved);
  }, [saved]);
  const toggleSidebar = useCallback(() => {
    const next = !collapsedNow.current;
    collapsedNow.current = next;
    chosen.current = true;
    setCollapsed(next);
    if (memory.current === null) pending.current = next;
    else { pending.current = null; memory.current.save(next); }
  }, []);
  const value = useMemo<ShellValue>(() => ({
    ...shown, show, headerSlot, changeGroups, setChangeGroups, changesCount, newTask, setNewTask,
    collapsed, toggleSidebar, recent, setRecent, showAllRecent, setShowAllRecent, botsSlot, setBotsSlot, jobListsSlot, setJobListsSlot, historyTab, setHistoryTab, setSidebarMemory,
    setSettingsTab: (settingsTab) => setShown((now) => ({ ...now, settingsTab, focusHeading: false })),
  }), [shown, show, headerSlot, changeGroups, changesCount, newTask, collapsed, toggleSidebar, recent, showAllRecent, setShowAllRecent, botsSlot, jobListsSlot, historyTab, setSidebarMemory]);
  return (
    <SectionContext.Provider value={value}>
    <SafetyProvider>
    <ModelChoiceProvider>
    <PaletteProvider>
    <ShortcutsSheetProvider>
    <SignInProvider>
    <div data-sidebar-grid className={`grid h-screen min-h-[640px] min-w-[960px] grid-rows-[52px_minmax(0,1fr)] ${collapsed ? "grid-cols-[56px_minmax(0,1fr)]" : "grid-cols-[232px_minmax(0,1fr)]"}`}>
      <Header slot={setHeaderSlot} />
      <Sidebar />
      <main className="col-start-2 row-start-2 flex min-h-0 min-w-0 flex-col"><OfflineBanner />{children}</main>
    </div>
    {palette}
    <GlobalShortcuts />
    <ShortcutsSheet />
    </SignInProvider>
    </ShortcutsSheetProvider>
    </PaletteProvider>
    </ModelChoiceProvider>
    </SafetyProvider>
    </SectionContext.Provider>
  );
}
