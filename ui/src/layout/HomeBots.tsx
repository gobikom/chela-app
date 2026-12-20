import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BreakHints } from "../i18n/BreakHints";
import { BOT_LIMIT, spoofable, type Bot, type Revision } from "../bridge/management";
import { unsafeName } from "./drawable";
import { basename } from "./folder";
import { Button, FOCUS_EDGE } from "../ui/Button";
import { IconButton } from "../ui/IconButton";

const control = "rounded-lg hover:bg-ctl-h hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring";

/** A bot's name as it may be drawn: one that could spoof is replaced by a fixed label. */
export const botName = (bot: Pick<Bot, "name">, unshown: string) => (unsafeName(bot.name) ? unshown : bot.name);

type Props = {
  bots: Bot[];
  selectedId: string | null;
  /** Safety can be chosen on this host: a bot's task needs it. Without it the cards are view-only. */
  usable: boolean;
  /** A command or a create is waiting for the bridge. */
  busy: boolean;
  onSelect: (id: string | null) => void;
  onNew: (opener: HTMLElement) => void;
  onEdit: (id: string, opener: HTMLElement) => void;
  onRemove: (id: string, base: Revision | null | undefined) => void;
  /** The revision of the list shown; a Remove confirmation pins it when it opens (#397). */
  revision?: Revision | null;
  /** Why Remove cannot run now, as an i18n key (#391). */
  blocked?: string | null;
};

/**
 * Home's Bots section (#356): a card per bot (emoji, name, the folder's name), a ⋯ menu (Edit / Remove) and a dashed
 * "New bot" card. Only a folder's last segment is drawn; the full path is never text here.
 */
export function HomeBots({ bots, selectedId, usable, busy, onSelect, onNew, onEdit, onRemove, revision, blocked = null }: Props) {
  const { t } = useTranslation();
  const full = bots.length >= BOT_LIMIT;
  const canNew = usable && !busy && !full;
  return (
    <section aria-labelledby="home-bots-title" data-home-bots className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2.5">
        <h2 id="home-bots-title" className="m-0 flex-1 text-xs font-semibold uppercase tracking-[.04em] text-muted">{t("bots.title")}</h2>
        {!full && (
          <Button variant="secondary" size="sm" data-bot-new aria-disabled={!canNew || undefined} onClick={(event) => { if (canNew) onNew(event.currentTarget); }}>
            <BreakHints text={t("bots.new")} />
          </Button>
        )}
      </div>
      {!usable && <p id="home-bots-unavailable" role="status" data-bots-unavailable className="m-0 rounded-xl bg-warn/[.12] px-3.5 py-2.5 text-13 text-warn"><BreakHints text={t("bots.unavailable")} /></p>}
      {full && <p className="m-0 text-xs text-muted"><BreakHints text={t("bots.limit")} /></p>}
      <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(210px,1fr))] gap-2.5 p-0">
        {bots.map((bot) => (
          <BotCard key={bot.id} bot={bot} selected={bot.id === selectedId} usable={usable} busy={busy}
            onSelect={() => onSelect(bot.id === selectedId ? null : bot.id)} onEdit={(opener) => onEdit(bot.id, opener)} onRemove={(base) => onRemove(bot.id, base)} revision={revision} blocked={blocked} />
        ))}
        {!full && (
          <li className="flex">
            <button type="button" data-bot-new-card aria-disabled={!canNew || undefined} onClick={(event) => { if (canNew) onNew(event.currentTarget); }}
              className={`flex min-h-[64px] w-full items-center justify-center rounded-2xl border border-dashed border-line-subtle bg-transparent p-3 text-13 text-muted hover:border-ring/45 hover:text-fg aria-disabled:cursor-not-allowed aria-disabled:text-dim focus-visible:border-solid ${FOCUS_EDGE}`}>
              <BreakHints text={`+ ${t("bots.new_card")}`} />
            </button>
          </li>
        )}
      </ul>
    </section>
  );
}

function BotCard({ bot, selected, usable, busy, onSelect, onEdit, onRemove, revision, blocked }: {
  bot: Bot; selected: boolean; usable: boolean; busy: boolean; onSelect: () => void; onEdit: (opener: HTMLElement) => void;
  onRemove: (base: Revision | null | undefined) => void; revision?: Revision | null; blocked: string | null;
}) {
  const { t } = useTranslation();
  const [panel, setPanel] = useState<"menu" | "confirm" | null>(null);
  const root = useRef<HTMLLIElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const reasonId = useId();
  // The list revision when the confirmation opened: what the removal is fenced by.
  const base = useRef<Revision | null | undefined>(undefined);
  const name = botName(bot, t("bots.unshown"));
  const hidden = spoofable(bot.folder);
  const folder = hidden ? t("ctx.folder_unshown") : basename(bot.folder);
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
    <li ref={root} data-bot={bot.id} className="relative flex">
      <button type="button" data-bot-select={bot.id} aria-pressed={selected} aria-disabled={!usable || busy || undefined}
        aria-describedby={usable ? undefined : "home-bots-unavailable"} onClick={() => { if (usable && !busy) onSelect(); }}
        className={`flex min-h-[64px] w-full min-w-0 flex-col justify-center gap-0.5 rounded-2xl border bg-card py-2.5 ps-3.5 pe-11 text-start text-fg hover:border-ring/45 aria-disabled:cursor-not-allowed *:aria-disabled:opacity-60 ${FOCUS_EDGE} ${selected ? "border-ring" : "border-card-line"}`}>
        <span className="flex min-w-0 items-center gap-2 text-14 font-semibold">
          <span aria-hidden="true">{bot.emoji}</span>
          <bdi dir="auto" className="block min-w-0 truncate" data-bot-name>{name}</bdi>
        </span>
        <span className="flex min-w-0 items-center gap-1 text-xs text-muted" title={hidden ? undefined : bot.folder}>
          <span aria-hidden="true">📁</span>
          <span className="sr-only">{t("bots.folder_label", { name: folder })}</span>
          <bdi aria-hidden="true" dir="ltr" className="block min-w-0 truncate" data-bot-folder>{folder}</bdi>
        </span>
      </button>
      <div className="absolute end-1.5 top-1.5">
        <IconButton ref={button} aria-haspopup="menu" aria-expanded={panel !== null} aria-controls={panel === null ? undefined : menuId}
          aria-label={label} data-bot-menu={bot.id}
          onClick={() => setPanel(panel === null ? "menu" : null)}><span aria-hidden="true">⋯</span></IconButton>
        {panel !== null && (
          <div ref={menu} id={menuId} role={panel === "menu" ? "menu" : "group"} aria-label={label}
            className="absolute end-0 top-full z-40 mt-1 flex w-max min-w-40 max-w-[260px] flex-col overflow-auto rounded-xl border border-line-subtle bg-raised p-1 text-sm shadow-lg"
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
    </li>
  );
}
