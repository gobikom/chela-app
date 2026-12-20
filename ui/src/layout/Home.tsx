import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ClosedTask } from "../bridge/closed-tasks";
import type { Bot, Revision, TaskId } from "../bridge/management";
import { Icon, type IconName } from "../ui/icons";
import { CopyCommand } from "../ui/CopyCommand";
import { HomeComposer } from "./Composer";
import { botName, HomeBots } from "./HomeBots";
import { TaskMenu } from "./TaskMenu";
import { unsafeName } from "./drawable";
import { useModelChoice } from "./model-choice";
import { NotSentCard } from "./NotSent";
import { StatusIcon, useStateLabel, useTabTitle, type TabState } from "./TaskStatus";
import { useSendReason } from "./send-reason";
import { Button } from "../ui/Button";

/** The four starting points chela really does (plan Q14). Each fills the draft; none sends anything. */
export const SUGGESTIONS = [
  { key: "sort", icon: "folder" },
  { key: "pdf", icon: "doc" },
  { key: "translate", icon: "translate" },
  { key: "rename", icon: "edit" },
] as const satisfies readonly { key: string; icon: IconName }[];

/** One open task, as Home lists it. `folder` is the folder's name (null when unknown); Home itself refuses one that cannot be drawn safely. */
/** Terminal sign-in commands. Constants, never translated and never text from chela (same as Settings > AI services). */
const LOGIN_SERVICES = [
  { provider: "chatgpt", command: "chela login codex" },
  { provider: "grok", command: "chela login grok" },
] as const;

export type HomeTask = { id: TaskId; number: number; folder: string | null; state: TabState; name?: string | null; pinned?: boolean; hidden?: boolean; bot?: { emoji: string; name: string } | null };

export type HomeProps = {
  /** The open tasks (at most two), in tab order. Past tasks do not exist here. */
  openTasks: HomeTask[];
  onOpenTask: (id: TaskId) => void;
  hiddenCount?: number;
  onHideTask?: () => void;
  draft: string;
  onDraft: (text: string) => void;
  folder: string | null;
  recent: string[];
  onFolder: (folder: string) => void;
  /** Two tasks are open: Send is refused and the page says so. */
  full: boolean;
  connected: boolean;
  /** Another command (a create, a close, a save) is waiting for the bridge. */
  busy: boolean;
  /** This Home's own create is waiting. */
  sending: boolean;
  /** Held first messages of tasks that are gone, never taken by the bridge: read-only cards, each owned by its task. */
  notSent: { task: string; text: string; written: boolean }[];
  onPutNotSent: (task: string) => void;
  onDismissNotSent: (task: string) => void;
  /** The i18n key of why the last create was refused; the draft is still here. */
  error: string | null;
  onSend: () => void;
  /** Raised each time the person opens Home: the message box takes focus (0: it is only the empty state). */
  focusKey: number;
  /** Open the model picker once (an error card sent the person here); `onModelOpened` clears the request. */
  modelOpen?: boolean;
  onModelOpened?: () => void;
  /** Tasks closed this session, newest first (#348); none → no section. */
  closedTasks?: readonly ClosedTask[];
  onOpenClosed?: (id: TaskId) => void;
  /** "Import a chat…" (#352): shown with the Earlier chats section, even when that list is empty. */
  onImportChat?: () => void;
  importing?: boolean;
  /** The stored bots (#356); null or absent when the host cannot keep them: no Bots section then. */
  bots?: Bot[] | null;
  /** Bots can start a task here (Safety can be chosen). */
  botsUsable?: boolean;
  selectedBotId?: string | null;
  onSelectBot?: (id: string | null) => void;
  onNewBot?: () => void;
  onEditBot?: (id: string) => void;
  onRemoveBot?: (id: string, base: Revision | null | undefined) => void;
  /** The revision of the list on screen: a Remove confirmation pins it when it opens (#397). */
  botsRevision?: Revision | null;
  /** Why Remove cannot run now (offline or busy), as an i18n key; null when it can (#391). */
  removeBlocked?: string | null;
  /** Remove's own outcome line (an i18n key), shown beside `error` rather than replacing it. */
  removeNotice?: string | null;
};

/**
 * Home (v6 `05-home`, D2): the title, the composer (message, folder + Safety chip, model picker, Send) and the four
 * suggestion cards, then the open tasks (5d: search, open the tab) and a line saying task history is not here yet.
 * Send creates the task; the message is delivered as its first prompt by the deck.
 */
export function Home({ openTasks, onOpenTask, hiddenCount = 0, onHideTask, draft, onDraft, folder, recent, onFolder, full, connected, busy, sending, error, onSend, focusKey, notSent, onPutNotSent, onDismissNotSent, modelOpen = false, onModelOpened, closedTasks = [], onOpenClosed, onImportChat, importing = false, bots = null, botsUsable = true, selectedBotId = null, onSelectBot, onNewBot, onEditBot, onRemoveBot, botsRevision, removeBlocked = null, removeNotice = null }: HomeProps) {
  const { t } = useTranslation();
  // An empty catalog only means the bridge offered no model choice. It does not prove nothing is set up (legacy defaults can still
  // launch), so the note says just that and points to the sign-in help.
  const { models } = useModelChoice();
  const noService = connected && models.length === 0;
  const reason = useSendReason({ connected, full, busy, sending, folder, text: draft });
  // While a message is being created or handed to its task, the cards cannot replace what is held.
  const holding = sending;
  const selectedBot = bots?.find((bot) => bot.id === selectedBotId) ?? null;
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-auto" data-home>
      <div className="mx-auto flex min-h-full w-full max-w-[780px] flex-col gap-5 px-8 pb-16 pt-10">
        <h1 className="text-center text-28 font-bold leading-tight tracking-[-0.02em]">{t("home.title")}</h1>
        {notSent.map(({ task, text, written }) => (
          <NotSentCard key={task} id={`home-notsent-${task}`} text={text} written={written} boxEmpty={draft === ""}
            onPut={() => onPutNotSent(task)} onDismiss={() => onDismissNotSent(task)} />
        ))}
        <p role="status" className={full ? "rounded-xl bg-warn/[.12] px-3.5 py-2.5 text-13 text-warn" : "sr-only"} data-home-full={full ? "" : undefined}>
          {full ? (hiddenCount > 0 ? t("home.full_hidden", { count: hiddenCount }) : t("home.full")) : ""}
        </p>
        {noService && (
          <div data-home-noservice className="flex flex-col gap-2 rounded-xl bg-warn/[.12] px-3.5 py-2.5 text-13">
            <p role="status" className="flex gap-2 text-warn"><span aria-hidden="true">⚠</span><span>{t("home.noservice.text")}</span></p>
            <p className="text-text2">{t("ai.signin.device_steps")}</p>
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {LOGIN_SERVICES.map(({ provider, command }) => (
                <li key={provider} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="min-w-[64px] font-semibold text-fg">{t(`ai.provider.${provider}`)}</span>
                  <CopyCommand command={command} />
                </li>
              ))}
            </ul>
            <p className="text-text2">{t("ai.keys.note")}</p>
          </div>
        )}
        <HomeComposer value={draft} onChange={onDraft} onSend={onSend} reason={reason} folder={folder} recent={recent}
          onFolder={onFolder} busy={sending || busy} focusKey={focusKey} modelOpen={modelOpen} onModelOpened={onModelOpened}
          folderErrorId={error?.startsWith("folder.error.") ? "home-error" : undefined}
          bot={selectedBot ? { emoji: selectedBot.emoji, name: botName(selectedBot, t("bots.unshown")), onClear: () => onSelectBot?.(null) } : undefined} />
        {/* Always mounted so a refusal or the wait is announced. */}
        <p id="home-error" role={error ? "alert" : "status"} className={error ? "text-sm text-warn" : holding ? "text-sm text-muted" : "sr-only"}>
          {error ? t(error) : sending ? t("home.sending") : ""}
        </p>
        {removeNotice !== null && <p role="alert" data-bot-notice className="text-sm text-warn">{t(removeNotice)}</p>}
        {bots !== null && onSelectBot && onNewBot && onEditBot && onRemoveBot && (
          <HomeBots bots={bots} selectedId={selectedBotId} usable={botsUsable} busy={sending || busy}
            onSelect={onSelectBot} onNew={onNewBot} onEdit={onEditBot} onRemove={onRemoveBot} revision={botsRevision} blocked={removeBlocked} />
        )}
        <section aria-label={t("home.suggestions")} className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2.5">
          {SUGGESTIONS.map(({ key, icon }) => (
            <button key={key} type="button" data-suggest={key} aria-disabled={holding || undefined} aria-describedby={holding ? "home-error" : undefined}
              onClick={() => { if (holding) return; onDraft(t(`home.suggest.${key}.prompt`)); document.getElementById("home-input")?.focus(); }}
              className="flex flex-col gap-1 rounded-2xl border border-card-line bg-card p-3.5 text-start text-fg motion-safe:transition-colors hover:border-ring/45 aria-disabled:cursor-not-allowed aria-disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
              <span className="text-accent-t"><Icon name={icon} size={18} /></span>
              <span className="text-13.5 font-semibold">{t(`home.suggest.${key}.title`)}</span>
              <span className="text-xs leading-[1.45] text-muted">{t(`home.suggest.${key}.desc`)}</span>
            </button>
          ))}
        </section>
        <OpenTasks tasks={openTasks} onOpen={onOpenTask} hiddenCount={hiddenCount} onHide={onHideTask} />
        {((closedTasks.length > 0 && onOpenClosed) || onImportChat) && <ClosedTasksList tasks={closedTasks} onOpen={onOpenClosed} onImport={onImportChat} importing={importing} />}
      </div>
    </div>
  );
}

/** Every word typed must appear in the row's text (v6 `hasAll`), whatever the case. */
function matches(query: string, text: string): boolean {
  const words = query.toLocaleLowerCase().split(/\s+/).filter((word) => word !== "");
  const hay = text.toLocaleLowerCase();
  return words.every((word) => hay.includes(word));
}

/**
 * The open tasks (v6 `05-home` list, open tasks only): status icon, "Task N · folder", the state in words, and an "Open"
 * chip. A row opens its tab. The folder is a name from the computer: drawn in `<bdi>` as plain text, cut with an
 * ellipsis (never wrapped, never scrolled; the full text is in `title`), and not drawn at all when it could spoof.
 */
function OpenTasks({ tasks, onOpen, hiddenCount, onHide }: { tasks: HomeTask[]; onOpen: (id: TaskId) => void; hiddenCount: number; onHide?: () => void }) {
  const { t } = useTranslation();
  const [showHidden, setShowHidden] = useState(false);
  const visible = tasks.filter((task) => !task.hidden || (hiddenCount > 0 && showHidden));
  const [query, setQuery] = useState("");
  // Once the person has used the search, every change (even clearing it) says how many tasks are shown.
  const [used, setUsed] = useState(false);
  const stateLabel = useStateLabel();
  const tabTitle = useTabTitle();
  const rows = visible.map((task) => {
    const folder = task.folder !== null && !unsafeName(task.folder) ? task.folder : null;
    const name = task.name && !unsafeName(task.name) ? task.name : null;
    const bot = task.bot && !unsafeName(task.bot.name) ? t("bots.task_suffix", { emoji: task.bot.emoji, name: task.bot.name }) : null;
    return { ...task, folder, name, botText: bot, words: stateLabel(task.state), title: tabTitle(task.number, folder, name, false, bot) };
  });
  const shown = rows.filter((row) => matches(query, `${row.title} ${row.words}`));
  const showPinSlot = shown.some((row) => row.pinned);
  return (
    <section aria-labelledby="home-tasks-title" data-home-tasks className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2.5">
        <h2 id="home-tasks-title" tabIndex={-1} className="m-0 flex-1 text-xs font-semibold uppercase tracking-[.04em] text-muted outline-none focus:[outline-style:none]">{t("home.tasks.title")}</h2>
        {hiddenCount > 0 && <label className="inline-flex items-center gap-2 text-13 text-muted">
          <input type="checkbox" checked={showHidden} onChange={(event) => { setUsed(true); setShowHidden(event.target.checked); }} />
          {t("home.tasks.show_hidden", { count: hiddenCount })}
        </label>}
        {visible.length > 0 && (
          <div role="search" className="relative inline-flex items-center">
            <span aria-hidden="true" className="pointer-events-none absolute start-2.5 text-muted"><Icon name="search" size={14} /></span>
            <input type="text" value={query} onChange={(event) => { setUsed(true); setQuery(event.target.value); }} aria-label={t("home.tasks.search")}
              placeholder={t("home.tasks.search")} autoComplete="off" spellCheck={false} data-home-search
              className="min-h-[32px] w-[240px] max-w-full rounded-lg border border-control bg-ctl ps-8 pe-2.5 text-13 text-fg placeholder:text-dim" />
          </div>
        )}
      </div>
      {/* Always mounted so the count after each keystroke is announced. */}
      <p role="status" className="sr-only">{used ? t("home.tasks.shown", { count: shown.length }) : ""}</p>
      {tasks.length === 0 ? (
        <p className="rounded-2xl border border-card-line bg-card px-3.5 py-3 text-13 text-muted" data-home-tasks-empty>{t("home.tasks.empty")}</p>
      ) : visible.length === 0 ? null : shown.length === 0 ? (
        <p className="rounded-2xl border border-card-line bg-card px-3.5 py-3 text-13 text-muted" data-home-tasks-none>{t("home.tasks.none_match")}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-row-line overflow-hidden rounded-2xl border border-card-line bg-card p-0">
          {shown.map((row) => (
            <li key={row.id} className="flex min-w-0 items-center">
              <button type="button" data-open-task={row.id} onClick={() => onOpen(row.id)}
                className="flex min-h-[48px] min-w-0 flex-1 items-center gap-3 bg-transparent px-3.5 py-2 text-start text-fg hover:bg-ctl focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
                {showPinSlot && (
                  <span className="inline-flex w-[14px] shrink-0 text-muted">
                    {row.pinned && <><Icon name="pin" size={14} /><span className="sr-only">{t("tasks.pinned")}</span></>}
                  </span>
                )}
                <StatusIcon state={row.state} />
                <span className="flex min-w-0 flex-1 whitespace-pre text-14 font-medium" title={tabTitle(row.number, row.folder, row.name, true, row.botText)}>
                  {/* Same order as the tab: number, bot, then name or folder. The name is its own clipped box, so what is cut off never sits over the words beside it. */}
                  {row.name === null && row.folder === null && row.botText === null ? row.title : <span className="shrink-0">{t("tabs.named", { number: row.number })} · </span>}
                  {row.botText !== null && <span className="flex min-w-0 shrink-0 max-w-[45%]" data-task-bot><bdi dir="auto" className="block min-w-0 truncate">{row.botText}</bdi></span>}
                  {row.botText !== null && (row.name !== null || row.folder !== null) && <span className="shrink-0"> · </span>}
                  {row.name !== null ? <bdi dir="auto" title={row.name} className="block min-w-0 truncate" data-task-name>{row.name}</bdi>
                    : row.folder !== null ? <bdi dir="ltr" className="block min-w-0 overflow-hidden text-ellipsis" data-folder>{row.folder}</bdi> : null}
                </span>
                {row.hidden && <span className="shrink-0 rounded-full bg-ctl-h px-2 py-0.5 text-xs text-text2">{t("tasks.hidden_badge")}</span>}
                <span className="shrink-0 whitespace-nowrap text-13 text-muted">{row.words}</span>
                <span className="shrink-0 rounded-full bg-accent/[.12] px-2.5 py-0.5 text-xs font-medium text-accent-t">{t("home.tasks.open")}</span>
              </button>
              {onHide && <div className="shrink-0 pe-2"><TaskMenu id={row.id} title={tabTitle(row.number, row.folder, row.name, true, row.botText)} state={row.state} onHide={() => { if (!showHidden) onHide(); }} /></div>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Tasks closed this session (#348). Names and folders get the same unsafe-name handling and clipping as open rows. */
function ClosedTasksList({ tasks, onOpen, onImport, importing }: { tasks: readonly ClosedTask[]; onOpen?: (id: TaskId) => void; onImport?: () => void; importing: boolean }) {
  const { t, i18n } = useTranslation();
  const time = useMemo(() => new Intl.DateTimeFormat(i18n.language, { timeStyle: "short" }), [i18n.language]);
  return (
    <section aria-labelledby="closed-tasks-title" data-home-closed className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2.5">
        <h2 id="closed-tasks-title" tabIndex={-1} className="m-0 flex-1 text-xs font-semibold uppercase tracking-[.04em] text-muted outline-none focus:[outline-style:none]">{t("home.closed.title")}</h2>
        {onImport && (
          <Button variant="secondary" size="sm" data-import-chat aria-disabled={importing || undefined} onClick={() => { if (!importing) onImport(); }}>
            {t("home.closed.import")}
          </Button>
        )}
      </div>
      <p className="m-0 text-xs leading-[1.45] text-muted" data-home-history-soon>{t("home.history.soon")}</p>
      {tasks.length > 0 && onOpen && <ul className="m-0 flex list-none flex-col divide-y divide-row-line overflow-hidden rounded-2xl border border-card-line bg-card p-0">
        {tasks.map((task) => {
          const folder = task.folder !== null && !unsafeName(task.folder) ? task.folder : null;
          const name = task.name && !unsafeName(task.name) ? task.name : null;
          return (
            <li key={task.id} className="flex min-w-0 items-center">
              <button type="button" data-closed-task={task.id} onClick={() => onOpen(task.id)}
                className="flex min-h-[48px] min-w-0 flex-1 items-center gap-3 bg-transparent px-3.5 py-2 text-start text-fg hover:bg-ctl focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
                <span className="flex min-w-0 flex-1 whitespace-pre text-14 font-medium">
                  {task.source !== "closed" ? t(task.source === "imported-codex" ? "closed.imported_codex" : "closed.imported_claude_code")
                    : name !== null ? <><span className="shrink-0">{t("tabs.named", { number: task.number })} · </span><bdi dir="auto" title={name} className="block min-w-0 truncate" data-task-name>{name}</bdi></>
                    : folder === null ? t("tabs.named", { number: task.number }) : <><span className="shrink-0">{t("tabs.named", { number: task.number })} · </span><bdi dir="ltr" className="block min-w-0 overflow-hidden text-ellipsis" data-folder>{folder}</bdi></>}
                </span>
                <span className="shrink-0 whitespace-nowrap text-13 text-muted">{t(task.source === "closed" ? "home.closed.at" : "home.closed.imported_at", { time: time.format(task.closedAt) })}</span>
                <span className="shrink-0 rounded-full bg-accent/[.12] px-2.5 py-0.5 text-xs font-medium text-accent-t">{t("home.closed.open")}</span>
              </button>
            </li>
          );
        })}
      </ul>}
    </section>
  );
}
