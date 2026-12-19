import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Changes } from "./Changes";
import { totalOf, type ChangesGroup } from "./changes-data";
import { Customize, type CustomizeTab } from "./Customize";
import { ModelChoiceProvider } from "./model-choice";
import { Palette, PaletteProvider, usePalette } from "./Palette";
import { GlobalShortcuts } from "./GlobalShortcuts";
import { ShortcutsSheet, ShortcutsSheetProvider } from "./ShortcutsSheet";
import { glyphs, matchKey, shortcut } from "./shortcuts";
import { Settings, type SettingsTab } from "./Settings";
import { SafetyProvider } from "./safety";
import { Icon, type IconName } from "../ui/icons";
import { useOnline } from "./online";
import { TipButton } from "../ui/Tooltip";

/** The four screens the rail reaches. `tasks` is the task view itself (no rail slot: the header tabs are its way in). */
export type Section = "home" | "tasks" | "changes" | "customize" | "settings";
/** Everything `show` can open: a screen, or one tab of Customize / Settings. */
export type Target = Section | CustomizeTab | "ai_services" | "safety_settings" | "display_settings" | "about_settings";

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
type ShellValue = {
  section: Section;
  customizeTab: CustomizeTab;
  settingsTab: SettingsTab;
  setCustomizeTab: (tab: CustomizeTab) => void;
  setSettingsTab: (tab: SettingsTab) => void;
  focusHeading: boolean;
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
};
const noop = () => {};
const SectionContext = createContext<ShellValue>({
  section: "tasks", customizeTab: "skills", settingsTab: "ai", setCustomizeTab: noop, setSettingsTab: noop, focusHeading: false,
  show: noop, headerSlot: null, changeGroups: [], setChangeGroups: noop, changesCount: 0, newTask: null, setNewTask: noop,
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

/** Ref for a screen's h1: focuses it on mount when the screen was opened by an in-page button. */
export function useHeadingFocus() {
  const { focusHeading } = useSection();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusHeading) heading.current?.focus();
    // Mount only: a later re-render must not pull focus back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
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
      {section === "customize" && <Customize />}
      {section === "settings" && <Settings />}
    </>
  );
}

type Slot = { key: "home" | Exclude<Section, "tasks">; icon: IconName };
const SLOTS: readonly Slot[] = [
  { key: "home", icon: "compose" },
  { key: "changes", icon: "diff" },
  { key: "customize", icon: "sliders" },
  { key: "settings", icon: "settings" },
];

function RailButton({ slot, index, focus, setFocus, refs, current, count, reason, onActivate }: {
  slot: Slot; index: number; focus: number; setFocus: (index: number) => void;
  refs: { current: (HTMLButtonElement | null)[] }; current: boolean; count: number; reason: string | null;
  onActivate: () => void;
}) {
  const { t } = useTranslation();
  const label = t(slot.key === "home" ? "rail.new_task" : `rail.${slot.key}`);
  const name = slot.key === "changes" && count > 0 ? t("rail.changes_count", { count }) : label;
  return (
    <TipButton
      ref={(el) => { refs.current[index] = el; }}
      tabIndex={index === focus ? 0 : -1}
      onFocus={() => setFocus(index)}
      onActivate={onActivate}
      label={name}
      reason={reason}
      aria-label={name}
      aria-current={current ? "page" : undefined}
      data-rail={slot.key}
      className={`grid h-11 w-11 place-items-center rounded-xl p-0 motion-safe:transition-colors hover:bg-ctl hover:text-fg ${current ? "bg-accent/[.12] text-accent-t before:absolute before:-left-2.5 before:bottom-2.5 before:top-2.5 before:w-[3px] before:rounded-r-[3px] before:bg-accent before:content-['']" : reason ? "text-dim" : "text-muted"}`}
    >
      <Icon name={slot.icon} size={20} />
      {slot.key === "changes" && count > 0 && (
        // The number is drawn by CSS, not DOM text: the button's name ("Changes, 14 files") already says it, and a
        // second visible text node would have to be inside that name (WCAG 2.5.3).
        <span aria-hidden="true" data-badge data-count={count}
          className="absolute right-0 top-px h-[18px] min-w-[18px] rounded-full bg-accent px-[5px] text-center text-10.5 font-extrabold leading-[18px] text-accent-fg after:content-[attr(data-count)]" />
      )}
    </TipButton>
  );
}

function Rail() {
  const { t } = useTranslation();
  const { section, show, changesCount, newTask } = useSection();
  const [focus, setFocus] = useState(0);
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const last = SLOTS.length - 1;
    const next = matchKey(event, shortcut.first_item) ? 0
      : matchKey(event, shortcut.last_item) ? last
        : { ArrowDown: focus === last ? 0 : focus + 1, ArrowUp: focus === 0 ? last : focus - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setFocus(next);
    refs.current[next]?.focus();
  };
  return (
    <nav aria-label={t("rail.label")} className="relative z-30 col-start-1 row-start-2 flex flex-col items-center border-e border-line py-2.5">
      <div role="toolbar" aria-orientation="vertical" onKeyDown={onKeyDown} className="flex flex-col items-center gap-1.5">
        {SLOTS.map((slot, index) => (
          <RailButton key={slot.key} slot={slot} index={index} focus={focus} setFocus={setFocus} refs={refs}
            current={slot.key === section} count={changesCount}
            reason={slot.key === "home" ? (newTask === null ? t("tabs.soon") : newTask.reason) : null}
            onActivate={() => {
              if (slot.key === "home") newTask?.open();
              else show(slot.key);
            }} />
        ))}
      </div>
    </nav>
  );
}

/** The offline notice under the header (v6 `banner warn`). The live region is always mounted, so the change is announced. */
function OfflineBanner() {
  const { t } = useTranslation();
  const online = useOnline();
  return (
    <div aria-live="polite" data-offline-banner={online ? undefined : ""}
      className={online ? undefined : "flex shrink-0 items-center gap-2.5 border-b border-line bg-warn/[.12] px-4 py-2 text-13 text-warn"}>
      {!online && <><Icon name="wifioff" size={16} /><span className="min-w-0 [overflow-wrap:anywhere]">{t("offline.banner")}</span></>}
    </div>
  );
}

function Header({ slot }: { slot: (el: HTMLElement | null) => void }) {
  const { t } = useTranslation();
  const { show } = useSection();
  const { openPalette } = usePalette();
  const online = useOnline();
  return (
    <header className="col-span-2 row-start-1 flex min-w-0 items-center gap-1.5 border-b border-line px-3">
      {/* The way back to the task view from any screen, even with no task open (so no tab to click). */}
      <button type="button" data-brand onClick={() => show("tasks")}
        className="flex min-h-[30px] items-center gap-2 rounded-lg pe-2.5 font-bold tracking-[-0.02em] hover:text-fg">
        <span aria-hidden="true" className="grid h-[22px] w-[22px] shrink-0 place-items-center rounded-[7px] bg-accent font-mono text-icon-13 font-extrabold text-accent-fg">❯</span>
        <span>{t("app.title")}</span>
        <span className="sr-only">{`, ${t("rail.tasks")}`}</span>
      </button>
      <div ref={slot} className="flex min-w-0 items-center gap-1.5 self-stretch" />
      <span className="flex-1" />
      <button type="button" data-header="search" aria-haspopup="dialog" aria-keyshortcuts={shortcut.palette.aria} onClick={(event) => openPalette(event.currentTarget)}
        className="inline-flex min-h-[30px] shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-[10px] border border-line2 bg-ctl px-3.5 text-13.5 font-medium text-muted hover:bg-ctl-h hover:text-fg">
        <Icon name="search" size={14} />
        {t("header.search")}
        <kbd className="rounded-[5px] border border-current px-[5px] py-px font-mono text-10.5 leading-[1.3]">{glyphs(shortcut.palette)[0]}</kbd>
      </button>
      {!online && (
        <span data-offline-chip className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-bad/[.14] px-[9px] py-0.5 text-xs font-semibold leading-normal text-bad">
          <Icon name="wifioff" size={13} />{t("offline.chip")}
        </span>
      )}
    </header>
  );
}

const SECTION_TARGET: Record<Target, { section: Section; customize?: CustomizeTab; settings?: SettingsTab }> = {
  home: { section: "home" },
  tasks: { section: "tasks" },
  changes: { section: "changes" },
  customize: { section: "customize" },
  settings: { section: "settings" },
  skills: { section: "customize", customize: "skills" },
  instructions: { section: "customize", customize: "instructions" },
  connectors: { section: "customize", customize: "connectors" },
  ai_services: { section: "settings", settings: "ai" },
  safety_settings: { section: "settings", settings: "safety" },
  display_settings: { section: "settings", settings: "display" },
  about_settings: { section: "settings", settings: "about" },
};

/**
 * App frame (mockup v6): a 52px header across the top (brand, the task tabs the deck puts in its slot, Search), the
 * 64px icon rail, and `main`. The frame is exactly the window (>= 960x640) and never scrolls: each screen scrolls
 * itself. Navigation is in-memory only: a reload starts on Tasks.
 */
export function AppShell({ children, palette = <Palette /> }: { children: ReactNode; palette?: ReactNode }) {
  const [shown, setShown] = useState<{ section: Section; focusHeading: boolean; customizeTab: CustomizeTab; settingsTab: SettingsTab }>(
    { section: "tasks", focusHeading: false, customizeTab: "skills", settingsTab: "ai" });
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  const [changeGroups, setChangeGroups] = useState<readonly ChangesGroup[]>([]);
  const changesCount = useMemo(() => totalOf(changeGroups), [changeGroups]);
  const [newTask, setNewTask] = useState<NewTask | null>(null);
  const show = useCallback((target: Target, options?: ShowOptions) => {
    const goal = SECTION_TARGET[target];
    setShown((now) => ({
      section: goal.section,
      focusHeading: options?.focusHeading === true,
      customizeTab: goal.customize ?? now.customizeTab,
      settingsTab: goal.settings ?? now.settingsTab,
    }));
  }, []);
  const value = useMemo<ShellValue>(() => ({
    ...shown, show, headerSlot, changeGroups, setChangeGroups, changesCount, newTask, setNewTask,
    setCustomizeTab: (customizeTab) => setShown((now) => ({ ...now, customizeTab, focusHeading: false })),
    setSettingsTab: (settingsTab) => setShown((now) => ({ ...now, settingsTab, focusHeading: false })),
  }), [shown, show, headerSlot, changeGroups, changesCount, newTask]);
  return (
    <SectionContext.Provider value={value}>
    <SafetyProvider>
    <ModelChoiceProvider>
    <PaletteProvider>
    <ShortcutsSheetProvider>
    <div className="grid h-screen min-h-[640px] min-w-[960px] grid-cols-[64px_minmax(0,1fr)] grid-rows-[52px_minmax(0,1fr)]">
      <Header slot={setHeaderSlot} />
      <Rail />
      <main className="col-start-2 row-start-2 flex min-h-0 min-w-0 flex-col"><OfflineBanner />{children}</main>
    </div>
    {palette}
    <GlobalShortcuts />
    <ShortcutsSheet />
    </ShortcutsSheetProvider>
    </PaletteProvider>
    </ModelChoiceProvider>
    </SafetyProvider>
    </SectionContext.Provider>
  );
}
