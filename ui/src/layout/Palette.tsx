import { Card } from "../ui/Card";
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { THEMES } from "../appearance";
import { Icon, type IconName } from "../ui/icons";
import { useSection, type Target } from "./AppShell";
import { useThemeChange } from "./AppearanceSwitch";
import { useLanguageChange } from "./LanguageSwitch";
import { useModelChoice } from "./model-choice";
import { useShortcutsSheet } from "./ShortcutsSheet";
import { glyphs, shortcut } from "./shortcuts";

export { isApple } from "./shortcuts";

/** One open task as the palette lists it: only what the tab already shows (rule #21). */
export type PaletteTask = { id: string; title: string; titleDetail: string | null; searchContext?: string; state: string; select: () => void;
  /** Set only for the visible task, and only when its chat has messages: saves that chat as a Markdown file (#346). */
  save?: (() => void) | null;
};

type PaletteValue = {
  open: boolean;
  /** `from` is the control that was clicked (a click does not always focus a button, so it cannot be read from the page). */
  openPalette: (from?: HTMLElement | null) => void;
  closePalette: () => void;
  tasks: PaletteTask[];
  setTasks: (tasks: PaletteTask[]) => void;
  /** Where focus was when the palette opened. */
  opener: { current: HTMLElement | null };
};
const PaletteContext = createContext<PaletteValue>({
  open: false, openPalette: () => {}, closePalette: () => {}, tasks: [], setTasks: () => {}, opener: { current: null },
});
export const usePalette = () => useContext(PaletteContext);

/** Holds whether the palette is open and the open tasks. */
export function PaletteProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [tasks, setTasks] = useState<PaletteTask[]>([]);
  const opener = useRef<HTMLElement | null>(null);
  const openPalette = useCallback((from?: HTMLElement | null) => {
    const active = document.activeElement;
    opener.current = from ?? (active instanceof HTMLElement && active !== document.body ? active : null);
    setOpen(true);
  }, []);
  const closePalette = useCallback(() => setOpen(false), []);
  const value = useMemo(() => ({ open, openPalette, closePalette, tasks, setTasks, opener }), [open, openPalette, closePalette, tasks]);
  return <PaletteContext.Provider value={value}>{children}</PaletteContext.Provider>;
}

/** A dialog or menu owns the keyboard, excluding the palette itself. */
export function otherModalOpen(): boolean {
  return document.querySelector('[aria-modal="true"]:not([data-palette]), [role="dialog"]:not([data-palette]), dialog[open], [role="menu"]') !== null;
}

/** Registers the open tasks with the palette (and clears them on unmount). `select` may change every render. */
export function usePaletteTasks(list: PaletteTask[]) {
  const { setTasks } = usePalette();
  const latest = useRef(list);
  latest.current = list;
  const signature = JSON.stringify(list.map((task) => [task.id, task.title, task.titleDetail, task.searchContext, task.state, task.save != null]));
  useEffect(() => {
    setTasks(latest.current.map((task) => ({ ...task, select: () => latest.current.find((now) => now.id === task.id)?.select(), save: task.save ? () => latest.current.find((now) => now.id === task.id)?.save?.() : null })));
    return () => setTasks([]);
  }, [signature, setTasks]);
}

// Stroke icons from mockup v6 that the shared icon set does not carry.
const EXTRA = {
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  doc: "M6 3h9l4 4v14H6z M14 3v5h5 M9 13h7 M9 17h5",
  sparkle: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z",
  shield: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z",
  globe: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M3 12h18 M12 3c3 3 3 15 0 18 M12 3c-3 3-3 15 0 18",
} as const;
type Glyph = IconName | keyof typeof EXTRA;
function GlyphIcon({ name }: { name: Glyph }) {
  if (name in EXTRA) {
    return (
      <svg aria-hidden="true" focusable="false" width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
        <path d={EXTRA[name as keyof typeof EXTRA]} />
      </svg>
    );
  }
  return <Icon name={name as IconName} />;
}

type Item = {
  key: string;
  group: "tasks" | "goto" | "actions";
  label: string;
  /** The part of a task title after its generated prefix; used only for ranking. */
  titleDetail?: string | null;
  /** Second line: a task's state, or why an action cannot run now. */
  sub?: string;
  /** Set when the label is in the other language (so a screen reader switches voice). */
  lang?: string;
  icon: Glyph;
  /** Extra words a person might type (English constants; never shown). */
  words: string;
  /** Why it cannot run now. The option stays listed and focusable-by-arrow, and Enter does nothing. */
  reason?: string | null;
  run: () => void;
};

/** The screen's heading takes focus once it is drawn, also when that screen was already open (it only focuses itself on mount). */
export const focusScreen = () => { setTimeout(() => [...document.querySelectorAll<HTMLElement>("main h1")].find((h) => !h.closest("[hidden]"))?.focus(), 0); };

const norm = (s: string) => s.normalize("NFC").toLocaleLowerCase();
const searchLabel = (item: Item) => norm(item.group === "tasks" ? item.label.replace(/[\u2068\u2069]/g, "") : item.label);

/** Keep groups and ties in their original order; rank matching tasks by title start, then word start. */
function filterItems(query: string, items: Item[]): Item[] {
  const text = norm(query).trim();
  if (!text) return items;
  const words = text.split(/\s+/);
  const matches = items.flatMap((item) => {
    // Bidi isolates in displayed task titles are not part of the search text.
    const label = searchLabel(item);
    const hay = `${label} ${norm(`${item.sub ?? ""} ${item.words}`)}`;
    if (!words.every((word) => hay.includes(word))) return [];
    let rank = 0;
    if (item.group === "tasks") {
      const detail = norm(item.titleDetail ?? "");
      // Keep even unranked tasks before Go to. Within Tasks, name starts beat word starts.
      rank = words.some((word) => detail.startsWith(word)) ? 4
        : detail.split(/[^\p{L}\p{M}\p{N}]+/u).some((part) => words.some((word) => part.startsWith(word))) ? 3 : 2;
    } else if (item.key === "go-settings" && text === label) {
      // Prefer generic Settings over its tab commands, without moving it ahead of Tasks.
      rank = 1;
    }
    return [{ item, rank }];
  });
  return matches.sort((a, b) => b.rank - a.rank).map(({ item }) => item);
}

/** ⌘K command palette (v6 B5): a modal combobox over a grouped listbox. Search open tasks, go to a screen, run an action that works today. */
export function Palette() {
  const { open, closePalette, tasks, opener } = usePalette();
  if (!open) return null;
  return createPortal(<PaletteDialog close={closePalette} tasks={tasks} opener={opener} />, document.body);
}

function PaletteDialog({ close, tasks, opener }: { close: () => void; tasks: PaletteTask[]; opener: { current: HTMLElement | null } }) {
  const { t, i18n } = useTranslation();
  const { show, newTask, botsSlot, jobListsSlot, historyTab } = useSection();
  const changeLanguage = useLanguageChange();
  const modelChoice = useModelChoice();
  const { current: themeNow, change: changeTheme } = useThemeChange();
  const { openSheet } = useShortcutsSheet();
  const helpHint = glyphs(shortcut.help)[0];
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const uid = useId();
  const listId = `${uid}-list`;
  const optionId = (n: number) => `${uid}-opt-${n}`;
  const target = i18n.language === "en" ? "th" : "en";

  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    for (const task of tasks) {
      out.push({ key: `task-${task.id}`, group: "tasks", label: task.title, titleDetail: task.titleDetail, sub: task.state, icon: "compose", words: `task ${task.searchContext ?? ""}`, run: task.select });
    }
    const go = (key: string, label: string, icon: Glyph, words: string, target: Target) =>
      out.push({ key, group: "goto", label, icon, words, run: () => { show(target, { focusHeading: true }); focusScreen(); } });
    const sep = " › ";
    const reasonNew = newTask === null ? t("tabs.reason.single") : newTask.reason;
    out.push({
      key: "go-new", group: "goto", label: t("rail.new_task"), icon: "compose", words: "new task home", reason: reasonNew, sub: reasonNew ?? undefined,
      run: () => newTask?.open(),
    });
    go("go-changes", t("rail.changes"), "diff", "changes files", "changes");
    if (jobListsSlot) go("go-jobs", t("rail.jobs"), "jobs", "jobs batch lists", "jobs");
    if (botsSlot) go("go-bots", t("rail.bots"), "bot", "bots", "bots");
    go("go-skills", t("skills.page_title"), "sparkle", "skills", "skills");
    go("go-connectors", t("connectors.title"), "plug", "connectors", "connectors");
    go("go-ai", `${t("settings.title")}${sep}${t("settings.tab.ai")}`, "settings", "settings ai services models", "ai_services");
    go("go-instructions", `${t("settings.title")}${sep}${t("instructions.title")}`, "doc", "settings instructions", "instructions");
    go("go-settings", t("settings.title"), "settings", "settings preferences", "settings");
    go("go-safety", `${t("settings.title")}${sep}${t("settings.tab.safety")}`, "shield", "settings safety", "safety_settings");
    go("go-display", `${t("settings.title")}${sep}${t("settings.tab.display")}`, "globe", "settings language display", "display_settings");
    if (historyTab) go("go-history", `${t("settings.title")}${sep}${t("settings.tab.history")}`, "doc", "settings chat history import clear", "history_settings");
    go("go-about", `${t("settings.title")}${sep}${t("settings.tab.about")}`, "settings", "settings about version", "about_settings");
    out.push({
      key: "act-folder", group: "actions", label: t("palette.new_elsewhere"), sub: reasonNew ?? undefined, reason: reasonNew, icon: "folder",
      words: "change folder another new task", run: () => newTask?.open(),
    });
    // The model for NEW tasks is a real choice only where the bridge offers two or more (AI services).
    if (modelChoice.canChoose) {
      out.push({
        key: "act-model", group: "actions", label: t("palette.model"), icon: "sparkle", words: "switch model ai",
        run: () => { show("ai_services", { focusHeading: true }); focusScreen(); },
      });
    }
    const savable = tasks.find((task) => task.save);
    if (savable?.save) {
      out.push({ key: "act-save-chat", group: "actions", label: t("palette.save_chat"), icon: "doc", words: "save export chat markdown file download", run: savable.save });
    }
    out.push({
      key: "act-lang", group: "actions", label: t("palette.switch_lang", { lng: target === "th" ? "en" : "th" }), lang: target, icon: "globe",
      words: "language thai english ภาษา japanese chinese 日本語 中文", run: () => changeLanguage(target),
    });
    for (const theme of THEMES) {
      out.push({
        key: `act-theme-${theme}`, group: "actions", label: t("palette.theme", { name: t(`settings.theme_${theme}`) }),
        sub: theme === themeNow ? t("palette.theme_current") : undefined,
        icon: "sliders", words: `theme appearance ธีม ${theme}`, run: () => { if (theme !== themeNow) changeTheme(theme); },
      });
    }
    out.push({
      key: "act-shortcuts", group: "actions", label: t("palette.shortcuts"), sub: helpHint, icon: "key", words: "keyboard shortcuts help",
      run: () => openSheet(opener.current),
    });
    return out;
  }, [tasks, newTask, botsSlot, jobListsSlot, historyTab, modelChoice.canChoose, target, show, t, changeLanguage, themeNow, changeTheme, openSheet, opener, helpHint]);

  const shown = useMemo(() => filterItems(query, items), [items, query]);
  const active = Math.min(index, Math.max(0, shown.length - 1));
  const labels = { tasks: t("palette.tasks"), goto: t("palette.goto"), actions: t("palette.actions") } as const;

  // aria-modal is not honoured everywhere: make the rest of the app inert (no focus, no clicks, hidden from assistive tech) and undo it on close.
  // Layout effect: the cleanup must run before focus is handed back to the opener.
  useLayoutEffect(() => {
    const marked: Element[] = [];
    for (let node: Element | null = root.current; node && node !== document.body; node = node.parentElement) {
      for (const sibling of Array.from(node.parentElement?.children ?? [])) {
        if (sibling !== node && !sibling.hasAttribute("inert")) {
          sibling.setAttribute("inert", "");
          marked.push(sibling);
        }
      }
    }
    return () => marked.forEach((el) => el.removeAttribute("inert"));
  }, []);
  useEffect(() => { input.current?.focus(); }, []);
  // Keep the active option in view while arrowing.
  useEffect(() => {
    document.getElementById(optionId(active))?.scrollIntoView?.({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // Closing hands focus back to where it was; a command that moves focus itself (a dialog, a screen heading) keeps it.
  const finish = (ran: boolean) => {
    const back = opener.current;
    close();
    const restore = () => {
      if (ran && document.activeElement !== document.body) return;
      if (back?.isConnected) back.focus();
    };
    setTimeout(restore, 0);
  };
  const run = (item: Item | undefined) => {
    if (!item || item.reason) return;
    close();
    item.run();
    finish(true);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const last = shown.length - 1;
    switch (event.key) {
      case "ArrowDown": event.preventDefault(); if (last >= 0) setIndex(active >= last ? 0 : active + 1); break;
      case "ArrowUp": event.preventDefault(); if (last >= 0) setIndex(active <= 0 ? last : active - 1); break;
      case "Home": if (last >= 0 && !query) { event.preventDefault(); setIndex(0); } break;
      case "End": if (last >= 0 && !query) { event.preventDefault(); setIndex(last); } break;
      case "Enter": event.preventDefault(); run(shown[active]); break;
      case "Escape": event.preventDefault(); event.stopPropagation(); finish(false); break;
      // A modal: focus stays in the input (the options are reached with the arrows).
      case "Tab": event.preventDefault(); break;
      default: break;
    }
  };

  // Consecutive items of one group sit under one heading (the list order already keeps groups together).
  const groups: { group: Item["group"]; first: number; items: Item[] }[] = [];
  shown.forEach((item, n) => {
    const last = groups[groups.length - 1];
    if (last && last.group === item.group) last.items.push(item);
    else groups.push({ group: item.group, first: n, items: [item] });
  });
  return (
    <div ref={root}>
      <div data-palette-scrim aria-hidden="true" onMouseDown={() => finish(false)} className="fixed inset-0 z-[74] bg-black/45" />
      <div role="dialog" aria-modal="true" data-palette aria-label={t("palette.label")} onKeyDown={onKeyDown}
        className="fixed start-1/2 top-16 z-[75] flex max-h-[calc(100vh-110px)] w-[min(600px,calc(100vw-32px))] -translate-x-1/2 flex-col overflow-hidden rounded-2xl border border-line-subtle bg-raised shadow-modal">
        <label htmlFor={`${uid}-q`} className="sr-only">{t("palette.placeholder")}</label>
        <input ref={input} id={`${uid}-q`} type="text" role="combobox" aria-expanded={shown.length > 0} aria-controls={shown.length > 0 ? listId : undefined} aria-autocomplete="list"
          aria-haspopup="listbox" aria-activedescendant={shown.length > 0 ? optionId(active) : undefined} autoComplete="off" spellCheck={false}
          placeholder={t("palette.placeholder")} value={query}
          onChange={(event) => { setQuery(event.target.value); setIndex(0); }}
          className="w-full border-0 border-b border-line bg-transparent px-4 py-3.5 text-15 text-fg outline-none placeholder:text-muted focus-visible:outline-none focus-visible:[box-shadow:inset_0_-2px_0_hsl(var(--ring))] forced-colors:focus-visible:outline forced-colors:focus-visible:outline-2 forced-colors:focus-visible:-outline-offset-2 forced-colors:focus-visible:outline-[Highlight]" />
        {shown.length > 0 && <div id={listId} role="listbox" aria-label={t("palette.label")} className="min-h-0 overflow-auto p-1.5">
          {groups.map((g) => (
            <div key={g.group} role="group" aria-labelledby={`${uid}-h-${g.group}`}>
              <span id={`${uid}-h-${g.group}`} data-palette-heading className="block px-2.5 pb-1 pt-2 text-11.5 font-bold uppercase tracking-[.06em] text-muted">{labels[g.group]}</span>
              {g.items.map((item, offset) => {
                const n = g.first + offset;
                const on = n === active;
                return (
                  <div key={item.key} id={optionId(n)} role="option" aria-selected={on} aria-disabled={item.reason ? "true" : undefined}
                    data-group={item.group}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseMove={() => { if (n !== active) setIndex(n); }}
                    onClick={() => run(item)}
                    className={`relative flex min-h-[40px] cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1.5 text-start ${on ? "bg-accent/[.12] outline outline-1 -outline-offset-1 outline-ring/[var(--signal-border-opacity)] before:absolute before:inset-y-1.5 before:start-0 before:w-[3px] before:rounded-full before:bg-ring before:content-[''] forced-colors:outline-2 forced-colors:outline-[Highlight]" : "hover:bg-ctl"} ${item.reason ? "text-muted" : "text-fg"}`}>
                    <span className="text-muted"><GlyphIcon name={item.icon} /></span>
                    <span className="flex min-w-0 grow flex-col leading-[1.35]">
                      <span lang={item.lang} className={`truncate ${on ? "font-semibold" : ""}`}>{item.label}</span>
                      {item.sub && <span className="truncate text-xs text-muted">{item.sub}</span>}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </div>}
        {shown.length === 0 && <Card as="p" variant="dashed" className="m-2">{t("palette.empty")}</Card>}
        <div className="flex flex-wrap gap-x-3.5 gap-y-1.5 border-t border-line px-3.5 py-2 text-xs text-muted">
          <span><Kbd>↑</Kbd> <Kbd>↓</Kbd> {t("palette.move")}</span>
          <span><Kbd>⏎</Kbd> {t("palette.open")}</span>
          <span><Kbd>Esc</Kbd> {t("palette.close")}</span>
          <span><Kbd>{helpHint}</Kbd> {t("palette.shortcuts")}</span>
        </div>
        {/* Result count for screen readers: a live region that is always mounted, so a change is announced. */}
        <p role="status" className="sr-only">{query ? t("palette.count", { count: shown.length }) : ""}</p>
      </div>
    </div>
  );
}

function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded-sm border border-current px-[5px] py-px font-mono text-10.5 leading-[1.3]">{children}</kbd>;
}
