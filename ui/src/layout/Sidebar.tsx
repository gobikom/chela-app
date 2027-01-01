import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";
import { AllowAllIcon } from "./AllowAll";
import { Button } from "../ui/Button";
import { ChelaMark } from "../ui/ChelaMark";
import { Disclosure } from "../ui/Disclosure";
import { Icon, type IconName } from "../ui/icons";
import { NavItem } from "../ui/NavItem";
import { TipButton } from "../ui/Tooltip";
import { iconButtonClasses } from "../ui/IconButton";
import { useSection, type Section } from "./AppShell";
import { usePalette } from "./Palette";
import { glyphs, matchKey, shortcut } from "./shortcuts";
import { StatusIcon } from "./TaskStatus";

/** How many Recent rows the sidebar shows before "Show all". */
export const RECENT_LIMIT = 5;
export const SIDEBAR_ID = "app-sidebar";

type Slot = { key: "home" | "search" | Exclude<Section, "home" | "settings">; icon: IconName };

/**
 * The collapse / expand button. It sits at the top while expanded and at the bottom on the rail, so it is a new element after a flip:
 * a flip while this button has focus (a click, or the shortcut) hands focus to the one that replaces it.
 */
function SidebarToggle({ flipped }: { flipped: MutableRefObject<boolean> }) {
  const { t } = useTranslation();
  const { collapsed, toggleSidebar } = useSection();
  const self = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (flipped.current) { flipped.current = false; self.current?.focus(); }
  }, [flipped]);
  const name = t(collapsed ? "rail.expand" : "rail.collapse");
  return (
    <TipButton ref={self} label={name} aria-label={name} side={collapsed ? "right" : "below-end"} data-sidebar-toggle
      onFocus={() => { flipped.current = true; }} onBlur={() => { flipped.current = false; }}
      aria-expanded={!collapsed} aria-controls={SIDEBAR_ID} aria-keyshortcuts={shortcut.sidebar.aria}
      onActivate={() => toggleSidebar()} className={iconButtonClasses("shrink-0")}>
      <span aria-hidden="true" className={collapsed ? "rtl:-scale-x-100" : "-scale-x-100 rtl:scale-x-100"}><Icon name="sidebar" size={18} /></span>
    </TipButton>
  );
}

function Recent({ flipped }: { flipped: MutableRefObject<boolean> }) {
  const { t } = useTranslation();
  const { recent, showAllRecent, show, historyTab } = useSection();
  const [open, setOpen] = useState(true);
  // Where chats cannot be brought in (the single-task page) an empty Recent stays out of the way, as before.
  if (recent.length === 0 && !historyTab) return null;
  if (recent.length === 0) {
    // Nothing to list yet: say so, and offer the one way to bring chats in (Settings › Chat history). A link, so a ghost Button (DESIGN: ghost = navigation).
    return (
      <div onFocus={() => { flipped.current = true; }} onBlur={() => { flipped.current = false; }} className="flex min-h-0 flex-col">
        <Disclosure label={t("rail.recent")} open={open} onToggle={() => setOpen(!open)} className="mt-3 min-h-0 overflow-y-auto">
          <p data-recent-empty className="m-0 px-2 py-1 text-13 text-muted">{t("rail.recent_none")}</p>
          <Button variant="ghost" size="sm" data-recent-import onClick={() => show("history_settings", { focusHeading: true })}>{t("rail.recent_import")}</Button>
        </Disclosure>
      </div>
    );
  }
  const rows = recent.slice(0, RECENT_LIMIT);
  return (
    // Focus inside Recent when the sidebar collapses is handed to the Expand button that replaces it (the rows are gone then).
    <div onFocus={() => { flipped.current = true; }} onBlur={() => { flipped.current = false; }} className="flex min-h-0 flex-col">
    <Disclosure label={t("rail.recent")} open={open} onToggle={() => setOpen(!open)} className="mt-3 min-h-0 overflow-y-auto" >
      <ul data-recent className="m-0 flex list-none flex-col gap-0.5 p-0">
        {rows.map((item) => {
          // Keep the visible title and metadata together in the accessible name for voice control.
          const metadata = [item.metadata, item.time].filter(Boolean).join(" · ");
          const label = [item.title, metadata].filter(Boolean).join(" ");
          return (
            <li key={item.id}>
              <NavItem label={item.title} name={[
                item.closed ? t("rail.recent_closed", { title: label }) : label,
                item.allowAll ? t("safety.short.allow-all") : null,
              ].filter(Boolean).join(", ")}
                sub={metadata ? <span aria-hidden="true" className="min-w-0 text-xs text-text2 [overflow-wrap:anywhere]">
                  {item.metadata}{item.metadata && item.time ? " · " : null}{item.time && <span className="inline-block whitespace-nowrap" data-recent-time>{item.time}</span>}
                </span> : undefined}
                leading={item.state && <span className="shrink-0 self-start pt-0.5"><StatusIcon state={item.state} /></span>}
                trailing={item.allowAll && <AllowAllIcon described />}
                tooltip={item.allowAll ? t("safety.short.allow-all") : undefined}
                current={item.current} title={item.title} data-recent-item={item.id} onActivate={item.open} />
            </li>
          );
        })}
        {recent.length > RECENT_LIMIT && (
          <li><NavItem label={t("rail.recent_all")} data-recent-all onActivate={showAllRecent} /></li>
        )}
      </ul>
    </Disclosure>
    </div>
  );
}

/**
 * The sidebar (mockup 1 / 1b): brand and collapse, New task, Search, the screens, Recent, Settings. Collapsed it is an icon rail where
 * every button carries its name and a tooltip. The primary group is one vertical toolbar (arrows, Home, End), like the old rail.
 */
export function Sidebar() {
  const { t } = useTranslation();
  const { section, show, changesCount, newTask, botsSlot, jobListsSlot, collapsed } = useSection();
  const { openPalette } = usePalette();
  const [focusKey, setFocusKey] = useState("home");
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const flipped = useRef(false);
  const slots: Slot[] = [
    { key: "home", icon: "compose" }, { key: "search", icon: "search" }, { key: "tasks", icon: "list" },
    ...(jobListsSlot ? [{ key: "jobs", icon: "jobs" } as const] : []),
    ...(botsSlot ? [{ key: "bots", icon: "bot" } as const] : []),
    { key: "skills", icon: "slash" }, { key: "connectors", icon: "plug" },
    { key: "changes", icon: "diff" },
  ];
  const at = Math.max(0, slots.findIndex((slot) => slot.key === focusKey));

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const last = slots.length - 1;
    const next = matchKey(event, shortcut.first_item) ? 0
      : matchKey(event, shortcut.last_item) ? last
        : { ArrowDown: at === last ? 0 : at + 1, ArrowUp: at === 0 ? last : at - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setFocusKey(slots[next]!.key);
    refs.current[next]?.focus();
  };

  const unread = botsSlot?.unread ?? 0;
  return (
    <nav id={SIDEBAR_ID} aria-label={t("rail.label")} data-sidebar={collapsed ? "collapsed" : "expanded"}
      className={`relative z-30 col-start-1 row-span-2 row-start-1 flex min-h-0 flex-col border-e border-line bg-panel ${collapsed ? "items-center" : ""}`}>
      <div className={`flex h-[52px] shrink-0 items-center border-b border-line ${collapsed ? "justify-center" : "gap-1.5 ps-3 pe-2"}`}>
        {/* The way back to the task view from any screen, even with no task open (so no tab to click). */}
        <NavItem data-brand leading={<ChelaMark size={22} />} label={t("app.title")} name={`${t("app.title")}, ${t("rail.tasks")}`}
          collapsed={collapsed} className={collapsed ? "" : "min-w-0 flex-1 font-bold"} onActivate={() => show("tasks")} />
        {!collapsed && <SidebarToggle flipped={flipped} />}
      </div>
      <div role="toolbar" aria-orientation="vertical" onKeyDown={onKeyDown}
        className={`flex flex-col gap-0.5 pt-2 ${collapsed ? "items-center" : "px-2"}`}>
        {slots.map((slot, index) => {
          const count = slot.key === "changes" ? changesCount : 0;
          const base = t(slot.key === "home" ? "rail.new_task" : `rail.${slot.key}`);
          const name = slot.key === "changes" && count > 0 ? t("rail.changes_count", { count })
            : slot.key === "bots" && unread > 0 ? t("rail.bots_unread", { count: unread }) : base;
          return (
            <NavItem key={slot.key} ref={(el) => { refs.current[index] = el; }} icon={slot.icon} label={base} name={name}
              collapsed={collapsed} current={slot.key === section}
              tabIndex={index === at ? 0 : -1} onFocus={() => setFocusKey(slot.key)}
              data-rail={slot.key}
              reason={slot.key === "home" ? (newTask === null ? t("tabs.soon") : newTask.reason) : null}
              count={count} dot={slot.key === "bots" && unread > 0}
              hint={slot.key === "search" ? glyphs(shortcut.palette)[0] : undefined}
              aria-haspopup={slot.key === "search" ? "dialog" : undefined}
              aria-keyshortcuts={slot.key === "search" ? shortcut.palette.aria : undefined}
              onActivate={() => {
                if (slot.key === "home") newTask?.open();
                else if (slot.key === "search") openPalette(refs.current[index]);
                else show(slot.key);
              }} />
          );
        })}
      </div>
      {!collapsed && <div className="flex min-h-0 flex-col px-2"><Recent flipped={flipped} /></div>}
      <span className="flex-1" />
      <div className={`flex flex-col gap-0.5 pb-2 ${collapsed ? "items-center" : "px-2"}`}>
        <NavItem icon="settings" label={t("rail.settings")} collapsed={collapsed} current={section === "settings"}
          data-rail="settings" onActivate={() => show("settings")} />
        {collapsed && <SidebarToggle flipped={flipped} />}
      </div>
    </nav>
  );
}
