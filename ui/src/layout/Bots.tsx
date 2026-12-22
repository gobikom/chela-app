import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { BreakHints } from "../i18n/BreakHints";
import { plainText } from "../i18n/plain";
import { BOT_LIMIT, spoofable, type Bot, type Revision, type TaskId } from "../bridge/management";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { Field } from "../ui/Field";
import { Icon } from "../ui/icons";
import { Notice } from "../ui/Notice";
import { RowButton } from "../ui/RowButton";
import { useHeadingFocus } from "./AppShell";
import { BotMenu, botName } from "./BotMenu";
import { basename } from "./folder";

/** What the deck knows of a bot's open task this session (memory only: the app keeps no bot conversations). */
export type BotRow = { taskId: TaskId | null; lastReply: string | null; at: number | null; unread: boolean };

type Props = {
  bots: Bot[];
  rows: Readonly<Record<string, BotRow>>;
  /** Safety can be chosen on this host: a bot's task needs it. Without it the screen is view-only. */
  usable: boolean;
  connected: boolean;
  /** A command or a create is waiting for the bridge. */
  busy: boolean;
  /** Two tasks are open: a third cannot start. */
  full: boolean;
  onOpenTask: (task: TaskId) => void;
  onMessage: (id: string) => void;
  onNew: (opener: HTMLElement) => void;
  onEdit: (id: string, opener: HTMLElement) => void;
  onRemove: (id: string, base: Revision | null | undefined) => void;
  /** The revision of the list shown; a Remove confirmation pins it when it opens (#397). */
  revision?: Revision | null;
  /** Why Remove cannot run now, as an i18n key (#391). */
  blocked?: string | null;
  /** Remove's own outcome line (an i18n key). */
  removeNotice?: string | null;
  /** The deck's one notice line (an i18n key): why a bot form closed, that a bot was saved but not started, ... Drawn here as it is on Home. */
  error?: string | null;
};

/** Every word typed must appear in the text, whatever the case. */
function matches(query: string, text: string): boolean {
  const words = query.toLocaleLowerCase().split(/\s+/).filter((word) => word !== "");
  const hay = text.toLocaleLowerCase();
  return words.every((word) => hay.includes(word));
}

function useWhen() {
  const { i18n } = useTranslation();
  return useMemo(() => {
    const clock = new Intl.DateTimeFormat(i18n.language, { hour: "numeric", minute: "2-digit" });
    const day = new Intl.DateTimeFormat(i18n.language, { weekday: "short" });
    return (at: number) => (new Date(at).toDateString() === new Date().toDateString() ? clock : day).format(at);
  }, [i18n.language]);
}

/**
 * The Bots screen (#468): the bot list (avatar, name, last reply, time, unread, search, New bot) beside the chosen bot's details.
 * A bot's last reply, time and unread dot exist only while it has an open task this session; otherwise the row shows its folder.
 * Chela's words are drawn as text nodes only, never as Markdown or HTML, never in a title or a log. Only a folder's last segment is drawn.
 */
export function Bots({ bots, rows, usable, connected, busy, full, onOpenTask, onMessage, onNew, onEdit, onRemove, revision, blocked = null, removeNotice = null, error = null }: Props) {
  const { t } = useTranslation();
  const heading = useHeadingFocus();
  const when = useWhen();
  const [query, setQuery] = useState("");
  const [pickedId, setPickedId] = useState<string | null>(null);
  const picked = bots.find((bot) => bot.id === pickedId) ?? null;
  const atLimit = bots.length >= BOT_LIMIT;
  const canNew = usable && !busy && !atLimit;
  const shown = bots.filter((bot) => matches(query, botName(bot, t("bots.unshown"))));
  return (
    <div data-bots className="flex min-h-0 min-w-0 flex-1">
      <section aria-labelledby="bots-title" className="flex min-h-0 w-[300px] shrink-0 flex-col gap-3 overflow-y-auto border-e border-line px-4 pb-6 pt-5">
        <div className="flex items-center gap-2.5">
          <h1 id="bots-title" ref={heading} tabIndex={-1} className="h1 m-0 flex-1 outline-none">{t("bots.title")}</h1>
          {!atLimit && (
            <Button variant="primary" size="sm" data-bot-new aria-disabled={!canNew || undefined} aria-describedby={usable ? undefined : "bots-unavailable"}
              onClick={(event) => { if (canNew) onNew(event.currentTarget); }}>
              <Icon name="plus" size={14} /><BreakHints text={t("bots.new")} />
            </Button>
          )}
        </div>
        {!usable && <Notice as="p" id="bots-unavailable" role="status" data-bots-unavailable className="m-0"><BreakHints text={t("bots.unavailable")} /></Notice>}
        {atLimit && <p className="m-0 text-xs text-muted"><BreakHints text={t("bots.limit")} /></p>}
        {error !== null && <p id="bots-error" role="alert" data-bots-error className="m-0 text-sm text-warn"><BreakHints text={t(error)} /></p>}
        {removeNotice !== null && <p role="alert" data-bot-notice className="m-0 text-sm text-warn"><BreakHints text={t(removeNotice)} /></p>}
        {bots.length === 0 ? (
          <Card variant="dashed" pad="lg" data-bots-empty><p className="m-0 text-13"><BreakHints text={t("bots.empty")} /></p></Card>
        ) : (
          <>
            <div role="search" className="relative flex items-center">
              <span aria-hidden="true" className="pointer-events-none absolute start-2.5 text-muted"><Icon name="search" size={14} /></span>
              <Field type="text" size="sm" icon value={query} onChange={(event) => setQuery(event.target.value)} aria-label={plainText(t("bots.search"))}
                placeholder={plainText(t("bots.search"))} autoComplete="off" spellCheck={false} data-bots-search className="w-full" />
            </div>
            {shown.length === 0 ? (
              <p role="status" className="m-0 text-13 text-muted"><BreakHints text={t("bots.search_none")} /></p>
            ) : (
              <Card as="ul" variant="list" className="m-0 flex list-none flex-col">
                {shown.map((bot) => {
                  const row = rows[bot.id];
                  const name = botName(bot, t("bots.unshown"));
                  const folder = spoofable(bot.folder) ? t("ctx.folder_unshown") : basename(bot.folder);
                  const reply = row?.lastReply ? row.lastReply.split("\n", 1)[0]!.trim() : "";
                  return (
                    <li key={bot.id} data-bot={bot.id} className="relative">
                      <RowButton selected={bot.id === picked?.id} data-bot-select={bot.id} onClick={() => setPickedId(bot.id)}>
                        <span className="me-8 flex min-w-0 flex-1 items-center gap-3">
                          <span aria-hidden="true" className="grid size-10 shrink-0 place-items-center rounded-full bg-ctl text-lg">{bot.emoji}</span>
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span className="flex min-w-0 items-baseline gap-2">
                              <bdi dir="auto" className="block min-w-0 flex-1 truncate text-14 font-semibold" data-bot-name>{name}</bdi>
                              {row?.at != null && <span className="shrink-0 whitespace-nowrap text-xs text-muted" data-bot-time>{when(row.at)}</span>}
                            </span>
                            <span className="flex min-w-0 items-center gap-1.5 text-13 text-muted">
                              {reply !== "" ? <bdi dir="auto" className="block min-w-0 truncate" data-bot-reply>{reply}</bdi>
                                : <bdi dir="ltr" className="block min-w-0 truncate" data-bot-folder>{folder}</bdi>}
                              {row?.unread && (
                                <>
                                  <span aria-hidden="true" data-bot-unread className="size-2 shrink-0 rounded-full bg-accent" />
                                  <span className="sr-only">{t("bots.unread")}</span>
                                </>
                              )}
                            </span>
                          </span>
                        </span>
                      </RowButton>
                      <BotMenu bot={bot} revision={revision} blocked={blocked} className="absolute end-1.5 top-1/2 -translate-y-1/2"
                        onEdit={(opener) => onEdit(bot.id, opener)} onRemove={(base) => onRemove(bot.id, base)} />
                    </li>
                  );
                })}
              </Card>
            )}
          </>
        )}
      </section>
      <section aria-label={plainText(t("bots.detail"))} data-bot-detail className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-8 pb-10 pt-6">
        {picked === null ? (
          <p className="m-0 text-13 text-muted"><BreakHints text={t("bots.pick")} /></p>
        ) : (
          <Detail bot={picked} row={rows[picked.id]} usable={usable} connected={connected} busy={busy} full={full} when={when}
            onOpenTask={onOpenTask} onMessage={onMessage} onEdit={onEdit} onRemove={onRemove} revision={revision} blocked={blocked} />
        )}
      </section>
    </div>
  );
}

function Detail({ bot, row, usable, connected, busy, full, when, onOpenTask, onMessage, onEdit, onRemove, revision, blocked }: {
  bot: Bot; row: BotRow | undefined; usable: boolean; connected: boolean; busy: boolean; full: boolean; when: (at: number) => string;
  onOpenTask: (task: TaskId) => void; onMessage: (id: string) => void; onEdit: (id: string, opener: HTMLElement) => void;
  onRemove: (id: string, base: Revision | null | undefined) => void; revision?: Revision | null; blocked: string | null;
}) {
  const { t } = useTranslation();
  const name = botName(bot, t("bots.unshown"));
  const folder = spoofable(bot.folder) ? t("ctx.folder_unshown") : basename(bot.folder);
  const taskId = row?.taskId ?? null;
  // The same reasons Home gives for a task that cannot start now.
  const reason = !usable ? "bots.unavailable" : !connected ? "tabs.reason.offline" : full ? "home.full" : busy ? "tabs.reason.busy" : null;
  return (
    <div className="flex max-w-[560px] flex-col gap-4">
      <header className="flex items-center gap-3">
        <span aria-hidden="true" className="grid size-12 shrink-0 place-items-center rounded-full bg-ctl text-2xl">{bot.emoji}</span>
        <div className="flex min-w-0 flex-1 flex-col">
          <h2 className="m-0 min-w-0 truncate text-lg font-semibold" data-bot-detail-name><bdi dir="auto">{name}</bdi></h2>
          <span className="flex min-w-0 items-center gap-1 text-13 text-muted">
            <span className="sr-only">{t("bots.folder_label", { name: folder })}</span>
            <bdi aria-hidden="true" dir="ltr" className="block min-w-0 truncate">{folder}</bdi>
          </span>
        </div>
        <BotMenu bot={bot} revision={revision} blocked={blocked}
          onEdit={(opener) => onEdit(bot.id, opener)} onRemove={(base) => onRemove(bot.id, base)} />
      </header>
      {taskId !== null ? (
        <>
          {row?.lastReply && (
            <Card pad="md" className="flex flex-col gap-1">
              <span className="text-xs font-semibold uppercase tracking-[.04em] text-muted">
                {row.at != null ? t("bots.last_reply_at", { time: when(row.at) }) : t("bots.last_reply")}
              </span>
              <bdi dir="auto" className="block whitespace-pre-wrap text-14 [overflow-wrap:anywhere]" data-bot-detail-reply>{row.lastReply}</bdi>
            </Card>
          )}
          <div><Button variant="primary" data-bot-open-chat onClick={() => onOpenTask(taskId)}>{t("bots.open_chat")}</Button></div>
        </>
      ) : (
        <>
          <p className="m-0 text-13 text-muted">{t("bots.no_task")}</p>
          <div className="flex flex-col items-start gap-2">
            <Button variant="primary" data-bot-message aria-disabled={reason !== null || undefined} aria-describedby={reason !== null ? "bot-message-reason" : undefined}
              onClick={() => { if (reason === null) onMessage(bot.id); }}>
              <bdi dir="auto">{t("bots.message", { name })}</bdi>
            </Button>
            {reason !== null && <p id="bot-message-reason" className="m-0 text-13 text-muted"><BreakHints text={t(reason)} /></p>}
          </div>
        </>
      )}
    </div>
  );
}
