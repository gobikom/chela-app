import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BOT_LIMIT, spoofable, type Bot } from "../bridge/management";
import { unsafeName } from "./drawable";
import { basename } from "./folder";

const control = "rounded-lg hover:bg-ctl-h hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";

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
  onNew: () => void;
  onEdit: (id: string) => void;
  onRemove: (id: string) => void;
};

/**
 * Home's Bots section (#356): a card per bot (emoji, name, the folder's name), a ⋯ menu (Edit / Remove) and a dashed
 * "New bot" card. Only a folder's last segment is drawn; the full path is never text here.
 */
export function HomeBots({ bots, selectedId, usable, busy, onSelect, onNew, onEdit, onRemove }: Props) {
  const { t } = useTranslation();
  const full = bots.length >= BOT_LIMIT;
  const canNew = usable && !busy && !full;
  return (
    <section aria-labelledby="home-bots-title" data-home-bots className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2.5">
        <h2 id="home-bots-title" className="m-0 flex-1 text-xs font-semibold uppercase tracking-[.04em] text-muted">{t("bots.title")}</h2>
        {!full && (
          <button type="button" data-bot-new aria-disabled={!canNew || undefined} onClick={() => { if (canNew) onNew(); }}
            className="rounded-lg border border-control bg-ctl px-3 py-1.5 text-13 text-fg hover:bg-ctl-h aria-disabled:cursor-not-allowed aria-disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
            {t("bots.new")}
          </button>
        )}
      </div>
      {!usable && <p id="home-bots-unavailable" role="status" data-bots-unavailable className="m-0 rounded-xl bg-warn/[.12] px-3.5 py-2.5 text-13 text-warn">{t("bots.unavailable")}</p>}
      {full && <p className="m-0 text-xs text-muted">{t("bots.limit")}</p>}
      <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(210px,1fr))] gap-2.5 p-0">
        {bots.map((bot) => (
          <BotCard key={bot.id} bot={bot} selected={bot.id === selectedId} usable={usable} busy={busy}
            onSelect={() => onSelect(bot.id === selectedId ? null : bot.id)} onEdit={() => onEdit(bot.id)} onRemove={() => onRemove(bot.id)} />
        ))}
        {!full && (
          <li className="flex">
            <button type="button" data-bot-new-card aria-disabled={!canNew || undefined} onClick={() => { if (canNew) onNew(); }}
              className="flex min-h-[64px] w-full items-center justify-center rounded-2xl border border-dashed border-line2 bg-transparent p-3 text-13 text-muted hover:border-accent/45 hover:text-fg aria-disabled:cursor-not-allowed aria-disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
              + {t("bots.new_card")}
            </button>
          </li>
        )}
      </ul>
    </section>
  );
}

function BotCard({ bot, selected, usable, busy, onSelect, onEdit, onRemove }: {
  bot: Bot; selected: boolean; usable: boolean; busy: boolean; onSelect: () => void; onEdit: () => void; onRemove: () => void;
}) {
  const { t } = useTranslation();
  const [panel, setPanel] = useState<"menu" | "confirm" | null>(null);
  const root = useRef<HTMLLIElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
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
    <button type="button" role="menuitem" tabIndex={-1} className={`${control} px-3 py-2 text-start`} onClick={action}>{text}</button>
  );
  return (
    <li ref={root} data-bot={bot.id} className="relative flex">
      <button type="button" data-bot-select={bot.id} aria-pressed={selected} aria-disabled={!usable || busy || undefined}
        aria-describedby={usable ? undefined : "home-bots-unavailable"} onClick={() => { if (usable && !busy) onSelect(); }}
        className={`flex min-h-[64px] w-full min-w-0 flex-col justify-center gap-0.5 rounded-2xl border bg-card py-2.5 ps-3.5 pe-11 text-start text-fg motion-safe:transition-colors hover:border-accent/45 aria-disabled:cursor-not-allowed aria-disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${selected ? "border-accent bg-accent/[.08]" : "border-line"}`}>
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
        <button ref={button} type="button" aria-haspopup="menu" aria-expanded={panel !== null} aria-controls={panel === null ? undefined : menuId}
          aria-label={label} data-bot-menu={bot.id} className={`${control} grid size-8 place-items-center text-muted`}
          onClick={() => setPanel(panel === null ? "menu" : null)}><span aria-hidden="true">⋯</span></button>
        {panel !== null && (
          <div ref={menu} id={menuId} role={panel === "menu" ? "menu" : "group"} aria-label={label}
            className="absolute end-0 top-full z-40 mt-1 flex w-max min-w-40 max-w-[260px] flex-col overflow-auto rounded-xl border border-line2 bg-raised p-1 text-sm shadow-lg"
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
                {item(t("bots.edit"), () => { setPanel(null); onEdit(); })}
                {item(t("bots.remove"), () => setPanel("confirm"))}
              </>
            ) : (
              <>
                <p role="alert" className="m-0 px-3 py-2 text-13">{t("bots.remove_confirm")}</p>
                <button type="button" data-bot-remove-yes aria-disabled={busy || undefined} className={`${control} px-3 py-2 text-start text-warn aria-disabled:cursor-not-allowed aria-disabled:opacity-60`} onClick={() => { if (busy) return; setPanel(null); onRemove(); }}>{t("bots.remove_yes")}</button>
                <button type="button" className={`${control} px-3 py-2 text-start`} onClick={close}>{t("bots.cancel")}</button>
              </>
            )}
          </div>
        )}
      </div>
    </li>
  );
}
