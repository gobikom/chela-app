import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BreakHints } from "../i18n/BreakHints";
import type { Bot, Revision } from "../bridge/management";
import { unsafeName } from "./drawable";
import { IconButton } from "../ui/IconButton";

const control = "rounded-md hover:bg-ctl-h hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring";

/** A bot's name as it may be drawn: one that could spoof is replaced by a fixed label. */
export const botName = (bot: Pick<Bot, "name">, unshown: string) => (unsafeName(bot.name) ? unshown : bot.name);

/**
 * A bot's ⋯ button and its menu (Edit / Remove with a confirmation). Moved out of the Home card (#356) so the Bots screen draws it
 * in its list and its detail pane. The Remove confirmation pins the list revision when it opens (#397); `blocked` is why Remove
 * cannot run now (#391).
 */
export function BotMenu({ bot, revision, blocked, onEdit, onRemove, className = "" }: {
  bot: Bot; revision?: Revision | null; blocked: string | null; className?: string;
  onEdit: (opener: HTMLElement) => void; onRemove: (base: Revision | null | undefined) => void;
}) {
  const { t } = useTranslation();
  const [panel, setPanel] = useState<"menu" | "confirm" | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const reasonId = useId();
  // The list revision when the confirmation opened: what the removal is fenced by.
  const base = useRef<Revision | null | undefined>(undefined);
  const name = botName(bot, t("bots.unshown"));
  const close = () => { setPanel(null); button.current?.focus(); };
  useEffect(() => {
    if (panel === null) return;
    menu.current?.querySelector("button")?.focus();
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setPanel(null);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [panel]);
  const label = t("bots.menu", { name });
  const item = (text: string, action: () => void) => (
    <button type="button" role="menuitem" tabIndex={-1} className={`${control} px-3 py-2 text-start`} onClick={action}><BreakHints text={text} /></button>
  );
  return (
    <div ref={root} className={className === "" ? "relative" : className}>
      <IconButton ref={button} aria-haspopup="menu" aria-expanded={panel !== null} aria-controls={panel === null ? undefined : menuId}
        aria-label={label} data-bot-menu={bot.id}
        onClick={() => setPanel(panel === null ? "menu" : null)}><span aria-hidden="true">⋯</span></IconButton>
      {panel !== null && (
        <div ref={menu} id={menuId} role={panel === "menu" ? "menu" : "group"} aria-label={label}
          className="absolute end-0 top-full z-40 mt-1 flex w-max min-w-40 max-w-[260px] flex-col overflow-auto rounded-xl border border-line-subtle bg-raised p-1 text-sm shadow-pop"
          onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setPanel(null); }}
          onKeyDown={(event) => {
            if (event.key === "Escape") { event.stopPropagation(); event.preventDefault(); close(); return; }
            const items = Array.from(event.currentTarget.querySelectorAll("button"));
            const index = items.findIndex((entry) => entry === event.target);
            const next = { ArrowDown: (index + 1) % items.length, ArrowUp: (index - 1 + items.length) % items.length, Home: 0, End: items.length - 1 }[event.key];
            if (next === undefined) return;
            event.preventDefault();
            items[next]?.focus();
          }}>
          {panel === "menu" ? (
            <>
              {item(t("bots.edit"), () => { const opener = button.current; setPanel(null); if (opener) onEdit(opener); })}
              {item(t("bots.remove"), () => { base.current = revision; setPanel("confirm"); })}
            </>
          ) : (
            <>
              <p role="alert" className="m-0 px-3 py-2 text-13"><BreakHints text={t("bots.remove_confirm")} /></p>
              {blocked !== null && <p id={reasonId} className="m-0 px-3 py-2 text-13 text-warn" data-bot-remove-blocked><BreakHints text={t(blocked)} /></p>}
              <button type="button" data-bot-remove-yes aria-disabled={blocked !== null || undefined} aria-describedby={blocked !== null ? reasonId : undefined}
                className={`${control} px-3 py-2 text-start text-warn aria-disabled:cursor-not-allowed aria-disabled:opacity-60`}
                onClick={() => { if (blocked !== null) return; setPanel(null); onRemove(base.current); }}><BreakHints text={t("bots.remove_yes")} /></button>
              <button type="button" className={`${control} px-3 py-2 text-start`} onClick={close}>{t("bots.cancel")}</button>
            </>
          )}
        </div>
      )}
    </div>

  );
}
