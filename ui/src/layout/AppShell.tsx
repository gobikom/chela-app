import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Changes } from "./Changes";
import { Customize, type CustomizeTab } from "./Customize";
import { ModelChoiceProvider } from "./model-choice";
import { Settings, type SettingsTab } from "./Settings";
import { SafetyProvider } from "./safety";
import { Icon, type IconName } from "../ui/icons";
import { TipLabel, useDismissibleTip } from "../ui/Tooltip";

/** The four screens the rail reaches. `tasks` is the task view itself (no rail slot: the header tabs are its way in). */
export type Section = "tasks" | "changes" | "customize" | "settings";
/** Everything `show` can open: a screen, or one tab of Customize / Settings. */
export type Target = Section | CustomizeTab | "ai_services" | "safety_settings";

// Default (no AppShell, e.g. a bare ManagedDeck in tests): always on Tasks.
// `focusHeading`: the screen was opened by an in-page button (not the rail), so it should move focus to its h1.
// The rail keeps focus on its own button, so arrowing through it is never interrupted.
type ShowOptions = { focusHeading?: boolean };
type NewTask = { available: boolean; open: () => void };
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
  /** Files changed across the open tasks: the rail badge. Set by whoever owns the tasks. */
  changesCount: number;
  setChangesCount: (count: number) => void;
  /** The "New task" action the rail's first slot runs; set by the deck (the single-task page has none). */
  newTask: NewTask | null;
  setNewTask: (action: NewTask | null) => void;
};
const noop = () => {};
const SectionContext = createContext<ShellValue>({
  section: "tasks", customizeTab: "skills", settingsTab: "ai", setCustomizeTab: noop, setSettingsTab: noop, focusHeading: false,
  show: noop, headerSlot: null, changesCount: 0, setChangesCount: noop, newTask: null, setNewTask: noop,
});
export const useSection = () => useContext(SectionContext);

/** Reports the open tasks' changed-file count to the rail badge (and clears it on unmount). */
export function useChangesBadge(count: number) {
  const { setChangesCount } = useSection();
  useEffect(() => {
    setChangesCount(count);
    return () => setChangesCount(0);
  }, [count, setChangesCount]);
}

/** Registers the action behind the rail's "New task" slot while it can run (`available`); null otherwise. */
export function useNewTaskAction(action: NewTask | null) {
  const { setNewTask } = useSection();
  const { available } = action ?? { available: false };
  const open = useRef(action?.open);
  open.current = action?.open;
  useEffect(() => {
    setNewTask(action ? { available, open: () => open.current?.() } : null);
    return () => setNewTask(null);
    // The stable wrapper above always calls the latest `open`.
  }, [action === null, available, setNewTask]); // eslint-disable-line react-hooks/exhaustive-deps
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

function RailButton({ slot, index, focus, setFocus, refs, current, count, disabled, soon, onActivate }: {
  slot: Slot; index: number; focus: number; setFocus: (index: number) => void;
  refs: { current: (HTMLButtonElement | null)[] }; current: boolean; count: number; disabled: boolean; soon: string | null;
  onActivate: () => void;
}) {
  const { t } = useTranslation();
  const tip = useDismissibleTip();
  const label = t(slot.key === "home" ? "rail.new_task" : `rail.${slot.key}`);
  const name = slot.key === "changes" && count > 0 ? t("rail.changes_count", { count }) : label;
  return (
    <button
      ref={(el) => { refs.current[index] = el; }}
      type="button"
      tabIndex={index === focus ? 0 : -1}
      onFocus={() => { setFocus(index); tip.handlers.onFocus(); }}
      onKeyDown={tip.handlers.onKeyDown}
      onPointerEnter={tip.handlers.onPointerEnter}
      onClick={disabled ? undefined : onActivate}
      aria-label={name}
      aria-current={current ? "page" : undefined}
      aria-disabled={disabled ? "true" : undefined}
      aria-describedby={soon === null ? undefined : "rail-soon"}
      data-rail={slot.key}
      className={`group relative grid h-11 w-11 place-items-center rounded-xl p-0 motion-safe:transition-colors hover:bg-ctl hover:text-fg ${current ? "bg-accent/[.12] text-accent-t before:absolute before:-left-2.5 before:bottom-2.5 before:top-2.5 before:w-[3px] before:rounded-r-[3px] before:bg-accent before:content-['']" : disabled ? "text-muted opacity-60" : "text-muted"}`}
    >
      <Icon name={slot.icon} size={20} />
      <TipLabel dismissed={tip.dismissed}>{label}</TipLabel>
      {slot.key === "changes" && count > 0 && (
        <span aria-hidden="true" data-badge
          className="absolute right-0 top-px h-[18px] min-w-[18px] rounded-full bg-accent px-[5px] text-center text-[10.5px] font-extrabold leading-[18px] text-accent-fg">
          {count}
        </span>
      )}
      {soon !== null && <span id="rail-soon" hidden>{soon}</span>}
    </button>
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
    const next = { ArrowDown: focus === last ? 0 : focus + 1, ArrowUp: focus === 0 ? last : focus - 1, Home: 0, End: last }[event.key];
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
            disabled={slot.key === "home" && !newTask?.available}
            soon={slot.key === "home" && newTask === null ? t("tabs.soon") : null}
            onActivate={() => {
              if (slot.key === "home") newTask?.open();
              else show(slot.key);
            }} />
        ))}
      </div>
    </nav>
  );
}

function Header({ slot }: { slot: (el: HTMLElement | null) => void }) {
  const { t } = useTranslation();
  return (
    <header className="col-span-2 row-start-1 flex min-w-0 items-center gap-1.5 border-b border-line px-3">
      <div className="flex items-center gap-2 pe-2.5 font-bold tracking-[-0.02em]">
        <span aria-hidden="true" className="grid h-[22px] w-[22px] shrink-0 place-items-center rounded-[7px] bg-accent font-mono text-[13px] font-extrabold text-accent-fg">❯</span>
        <span>{t("app.title")}</span>
      </div>
      <div ref={slot} className="flex min-w-0 items-center gap-1.5" />
      <span className="flex-1" />
      {/* Search arrives with the command palette: shown as it will look, but it does nothing yet, and says so. */}
      <button type="button" disabled title={t("tabs.soon")}
        className="inline-flex min-h-[30px] shrink-0 cursor-not-allowed items-center justify-center gap-2 whitespace-nowrap rounded-[10px] border border-line2 bg-ctl px-3.5 text-[13.5px] font-medium text-muted opacity-60">
        <Icon name="search" size={14} />
        {t("header.search")}
        <kbd className="rounded-[5px] border border-current px-[5px] py-px font-mono text-[10.5px] leading-[1.3] opacity-75">⌘K</kbd>
      </button>
    </header>
  );
}

const SECTION_TARGET: Record<Target, { section: Section; customize?: CustomizeTab; settings?: SettingsTab }> = {
  tasks: { section: "tasks" },
  changes: { section: "changes" },
  customize: { section: "customize" },
  settings: { section: "settings" },
  skills: { section: "customize", customize: "skills" },
  instructions: { section: "customize", customize: "instructions" },
  connectors: { section: "customize", customize: "connectors" },
  ai_services: { section: "settings", settings: "ai" },
  safety_settings: { section: "settings", settings: "safety" },
};

/**
 * App frame (mockup v6): a 52px header across the top (brand, the task tabs the deck puts in its slot, Search), the
 * 64px icon rail, and `main`. The frame is exactly the window (>= 960x640) and never scrolls: each screen scrolls
 * itself. Navigation is in-memory only: a reload starts on Tasks.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const [shown, setShown] = useState<{ section: Section; focusHeading: boolean; customizeTab: CustomizeTab; settingsTab: SettingsTab }>(
    { section: "tasks", focusHeading: false, customizeTab: "skills", settingsTab: "ai" });
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  const [changesCount, setChangesCount] = useState(0);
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
    ...shown, show, headerSlot, changesCount, setChangesCount, newTask, setNewTask,
    setCustomizeTab: (customizeTab) => setShown((now) => ({ ...now, customizeTab, focusHeading: false })),
    setSettingsTab: (settingsTab) => setShown((now) => ({ ...now, settingsTab, focusHeading: false })),
  }), [shown, show, headerSlot, changesCount, newTask]);
  return (
    <SectionContext.Provider value={value}>
    <SafetyProvider>
    <ModelChoiceProvider>
    <div className="grid h-screen min-h-[640px] min-w-[960px] grid-cols-[64px_minmax(0,1fr)] grid-rows-[52px_minmax(0,1fr)]">
      <Header slot={setHeaderSlot} />
      <Rail />
      <main className="col-start-2 row-start-2 flex min-h-0 min-w-0 flex-col">{children}</main>
    </div>
    </ModelChoiceProvider>
    </SafetyProvider>
    </SectionContext.Provider>
  );
}
