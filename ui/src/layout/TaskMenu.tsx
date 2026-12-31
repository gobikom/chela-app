import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import type { TaskId } from "../bridge/management";
import { OwnerContext } from "../bridge/owner";
import { placePopover } from "../ui/Popover";
import { PopoverPanel } from "./PopoverPanel";
import { useHasChat } from "./save-chat";
import { checkName, hideable, nameLength, useTaskLabels } from "./task-labels";
import type { TabState } from "./TaskStatus";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { IconButton } from "../ui/IconButton";

const control = "rounded-md hover:bg-ctl-h hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring";

/** `onSaveChat` is given only where the task's chat is at hand (its own panel); the item shows only when that chat has messages. */
export function TaskMenu({ id, title, state, onHide, onSaveChat, onGoal, goalSet = false, onCloseNow, closeNowReason = null }: {
  id: TaskId; title: string; state: TabState; onHide: () => void; onSaveChat?: () => void;
  /** Opens the goal dialog; given only for a live chat whose goal is known. */
  onGoal?: (opener: HTMLElement | null) => void;
  /** Whether the chat already has a goal (the item says "Change" instead of "Set"). */
  goalSet?: boolean;
  /** Given for a bot's task (#356): closes at once without asking the bot to save notes. */
  onCloseNow?: () => void;
  /** Why closing is not possible right now; the item is then disabled. */
  closeNowReason?: string | null;
}) {
  const { t } = useTranslation();
  const hasChat = useHasChat(useContext(OwnerContext));
  const { labels, update } = useTaskLabels();
  const label = labels[id];
  const button = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const reasonId = useId();
  const [panel, setPanel] = useState<"menu" | "rename" | null>(null);
  const close = () => { setPanel(null); button.current?.focus(); };
  const [position, setPosition] = useState<CSSProperties>({});
  useLayoutEffect(() => {
    if (panel !== "menu") return;
    const place = () => {
      if (!button.current || !menu.current) return;
      const box = button.current.getBoundingClientRect();
      const width = menu.current.offsetWidth;
      const p = placePopover({ top: box.top, bottom: box.bottom, left: box.right - width, right: box.right }, width, { width: window.innerWidth, height: window.innerHeight });
      setPosition({ left: p.left, top: p.top, bottom: p.bottom, maxHeight: p.maxHeight });
    };
    place();
    menu.current?.querySelector("button")?.focus();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [panel]);
  useEffect(() => {
    if (panel !== "menu") return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setPanel(null);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [panel]);
  const actionLabel = t("tasks.menu.label", { title });
  const item = (text: string, action: () => void) => (
    <button type="button" role="menuitem" tabIndex={-1} className={`${control} px-3 py-2 text-start`} onClick={action}>{text}</button>
  );
  return (
    <div ref={root} className="relative shrink-0">
      <IconButton ref={button} aria-haspopup="menu" aria-expanded={panel === "menu"} aria-controls={panel === "menu" ? menuId : undefined}
        aria-label={actionLabel}
        onClick={() => setPanel(panel === null ? "menu" : null)}><span aria-hidden="true">⋯</span></IconButton>
      {panel === "menu" && (
        <>
        <div ref={menu} id={menuId} role="menu" aria-label={actionLabel} style={position}
          className="fixed z-40 flex w-max min-w-36 flex-col overflow-auto rounded-xl border border-line-subtle bg-raised p-1 text-sm shadow-pop"
          onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setPanel(null); }}
          onKeyDown={(event) => {
            if (event.key === "Escape") { event.stopPropagation(); event.preventDefault(); close(); return; }
            const items = Array.from(event.currentTarget.querySelectorAll("button"));
            const index = items.findIndex((item) => item === event.target);
            const next = { ArrowDown: (index + 1) % items.length, ArrowUp: (index - 1 + items.length) % items.length, Home: 0, End: items.length - 1 }[event.key];
            if (next === undefined) return;
            event.preventDefault();
            items[next]?.focus();
          }}>
          {item(t("tasks.menu.rename"), () => setPanel("rename"))}
          {item(label?.pinned ? t("tasks.menu.unpin") : t("tasks.menu.pin"), () => { update(id, { pinned: !label?.pinned }); close(); })}
          {onGoal && item(t(goalSet ? "tasks.menu.goal_change" : "tasks.menu.goal_set"), () => {
            const opener = button.current;
            close();
            onGoal(opener);
          })}
          {onSaveChat && hasChat && item(t("tasks.menu.save_chat"), () => { close(); onSaveChat(); })}
          {onCloseNow && (
            <button type="button" role="menuitem" tabIndex={-1} aria-disabled={closeNowReason !== null} title={closeNowReason ?? undefined}
                aria-describedby={closeNowReason !== null ? reasonId : undefined}
                className={`${control} px-3 py-2 text-start ${closeNowReason !== null ? "cursor-not-allowed text-dim opacity-60" : ""}`}
                onClick={() => { if (closeNowReason !== null) return; close(); onCloseNow(); }}>{t("bots.close_without_notes")}</button>
          )}
          {label?.hidden ? item(t("tasks.menu.show"), () => { update(id, { hidden: false }); close(); })
            : hideable(state) && item(t("tasks.menu.hide"), () => { update(id, { hidden: true }); close(); onHide(); })}
        </div>
        {onCloseNow && closeNowReason !== null && <span id={reasonId} className="sr-only">{closeNowReason}</span>}
        </>
      )}
      {panel === "rename" && <RenameDialog anchor={button.current} title={title} name={label?.name ?? ""} onClose={() => setPanel(null)}
        onSave={(name) => { update(id, { name }); close(); }} />}
    </div>
  );
}

function RenameDialog({ anchor, title, name, onClose, onSave }: {
  anchor: HTMLButtonElement | null; title: string; name: string; onClose: () => void; onSave: (name: string | null) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(name);
  const [error, setError] = useState<"unsafe" | "too_long" | null>(null);
  const id = useId();
  const save = () => {
    const result = checkName(draft);
    if (result.ok) onSave(result.name);
    else setError(result.reason);
  };
  return (
    <PopoverPanel anchor={anchor} label={t("tasks.rename.title", { title })} onClose={onClose} escapeScope="popover">
      <div className="flex flex-col gap-2 p-2 text-sm">
        <p className="font-semibold">{t("tasks.rename.title", { title })}</p>
        <label htmlFor={id}>{t("tasks.rename.field")}</label>
        <Field id={id} dir="auto" value={draft} maxLength={200} autoComplete="off" spellCheck={false}
          aria-invalid={error !== null} aria-describedby={`${id}-count ${id}-error`}
          onChange={(event) => { setDraft(event.target.value); setError(null); }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            save();
          }} />
        <p id={`${id}-count`} className="text-muted">{t("tasks.rename.count", { count: nameLength(draft.trim()) })}</p>
        <p id={`${id}-error`} role={error ? "alert" : undefined} className="text-warn">
          {error === "unsafe" ? t("tasks.rename.unsafe") : error === "too_long" ? t("tasks.rename.too_long") : null}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" onClick={save}>{t("tasks.rename.save")}</Button>
          <Button variant="ghost" size="sm" onClick={() => onSave(null)}>{t("tasks.rename.reset")}</Button>
        </div>
        <p className="text-xs text-muted">{t("tasks.rename.session_note")}</p>
      </div>
    </PopoverPanel>
  );
}
