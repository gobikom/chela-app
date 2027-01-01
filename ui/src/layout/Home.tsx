import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { BreakHints } from "../i18n/BreakHints";
import { CLOSED_LIMIT, type ClosedTask } from "../bridge/closed-tasks";
import type { Bot, TaskId } from "../bridge/management";
import { Icon, type IconName } from "../ui/icons";
import { CopyCommand } from "../ui/CopyCommand";
import { ChatHistoryNotices, type HistoryNotices } from "./chat-history";
import { TipButton } from "../ui/Tooltip";
import { AllowAllIcon } from "./AllowAll";
import { HomeComposer, type Confirmed } from "./Composer";
import type { AttachedFile } from "../bridge/attach";
import { DropOverlay, NO_ATTACHMENTS, useAttachments, type Attachments } from "./AttachFiles";
import { botName } from "./BotMenu";
import { TaskMenu } from "./TaskMenu";
import { matches } from "./match";
import { importedParts, unsafeName, unsafeTitle } from "./drawable";
import { useModelChoice } from "./model-choice";
import { NotSentCard } from "./NotSent";
import { StatusIcon, useStateLabel, useTabTitle, type TabState } from "./TaskStatus";
import { hasPromptFileIds } from "../chat/files-prompt";
import { useSendReason } from "./send-reason";
import { Button, FOCUS_INSET } from "../ui/Button";
import { Card } from "../ui/Card";
import { Checkbox } from "../ui/Checkbox";
import { Field } from "../ui/Field";
import { Badge } from "../ui/Badge";
import { Notice, noticeClasses, NoticeIcon } from "../ui/Notice";

/** The four starting points chela really does (plan Q14). Each fills the draft; none sends anything. */
export const SUGGESTIONS = [
  { key: "sort", icon: "folder" },
  { key: "docs", icon: "doc" },
  { key: "translate", icon: "translate" },
  { key: "rename", icon: "edit" },
] as const satisfies readonly { key: string; icon: IconName }[];

/** One open task, as Home lists it. `folder` is the folder's name (null when unknown); Home itself refuses one that cannot be drawn safely. */
/** Terminal sign-in commands. Constants, never translated and never text from chela (same as Settings > AI services). */
const LOGIN_SERVICES = [
  { provider: "chatgpt", command: "chela login codex" },
  { provider: "grok", command: "chela login grok" },
] as const;

export type HomeTask = { id: TaskId; number: number; folder: string | null; state: TabState; chatTitle?: string; name?: string | null; pinned?: boolean; hidden?: boolean; bot?: { emoji: string; name: string } | null; /** Started with "Allow all" (its host said so). */ allowAll?: boolean };

export type HomeProps = {
  /** The open tasks (at most two), in tab order. Past tasks do not exist here. */
  openTasks: HomeTask[];
  onOpenTask: (id: TaskId) => void;
  hiddenCount?: number;
  onHideTask?: () => void;
  draft: string;
  onDraft: (text: string) => void;
  /** The files added to the draft; kept with it by the deck. */
  attachments?: Attachments;
  onAttachments?: (next: Attachments) => void;
  /** Which message the files are for; the deck keeps it because Home can be unmounted while a dialog is open. */
  attachMessage?: { current: number };
  attachmentScope?: string;
  previewToken?: string;
  folder: string | null;
  recent: string[];
  onFolder: (folder: string) => void;
  /** Two tasks are open: Send is refused and the page says so. */
  full: boolean;
  connected: boolean;
  /** Another command (a create, a close, a save) is waiting for the bridge. */
  busy: boolean;
  /** A create is waiting for its result. */
  creating?: boolean;
  /** This Home's own create is waiting. */
  sending: boolean;
  /** Held first messages of tasks that are gone, never taken by the bridge: read-only cards, each owned by its task. */
  notSent: { task: string; text: string; files?: readonly AttachedFile[]; written: boolean }[];
  onPutNotSent: (task: string) => void;
  onDismissNotSent: (task: string) => void;
  /** The i18n key of why the last create was refused; the draft is still here. */
  error: string | null;
  onSend: (confirmed: Confirmed | null) => void;
  /** Raised each time the person opens Home: the message box takes focus (0: it is only the empty state). */
  focusKey: number;
  /** Open the model picker once (an error card sent the person here); `onModelOpened` clears the request. */
  modelOpen?: boolean;
  onModelOpened?: () => void;
  /** Tasks closed this session, newest first (#348); none → no section. */
  closedTasks?: readonly ClosedTask[];
  onOpenClosed?: (id: TaskId) => void;
  /** The desktop keeps these chats on this computer (#483): the hint says so, and the fixed history lines show above the list. */
  historyKept?: boolean;
  historyNotices?: HistoryNotices;
  onDismissHistoryNotice?: () => void;
  /** Chats the desktop restored at this launch that the banner still lists (#488); none → no banner. View opens one through `onOpenClosed`. */
  restored?: readonly ClosedTask[];
  onDismissRestored?: () => void;
  /** The stored bots (#356): only to name the bot chosen for the next task (the list is the Bots screen); null when the host has none. */
  bots?: Bot[] | null;
  selectedBotId?: string | null;
  onSelectBot?: (id: string | null) => void;
};

// An open or closed task row: a rounded fill on hover and a rounded inset ring on focus (never clipped by the list).
const ROW = `flex min-h-[48px] min-w-0 flex-1 items-center gap-3 rounded-xl bg-transparent px-3.5 py-2 text-start text-fg hover:bg-ctl ${FOCUS_INSET} forced-colors:focus-visible:-outline-offset-2`;

/**
 * Home (v6 `05-home`, D2): the title, the composer (message, folder + Safety chip, model picker, Send) and the four
 * suggestion cards, then the open tasks (5d: search, open the tab) and a line saying task history is not here yet.
 * Send creates the task; the message is delivered as its first prompt by the deck.
 */
export function Home({ openTasks, onOpenTask, hiddenCount = 0, onHideTask, draft, onDraft, folder, recent, onFolder, full, connected, busy, creating, sending, error, onSend, focusKey, notSent, onPutNotSent, onDismissNotSent, modelOpen = false, onModelOpened, closedTasks = [], onOpenClosed, historyKept = false, historyNotices, onDismissHistoryNotice, restored = [], onDismissRestored, bots = null, selectedBotId = null, onSelectBot, attachments = NO_ATTACHMENTS, onAttachments, attachMessage, attachmentScope, previewToken }: HomeProps) {
  const { t } = useTranslation();
  // An empty catalog only means the bridge offered no model choice. It does not prove nothing is set up (legacy defaults can still
  // launch), so the note says just that and points to the sign-in help.
  const { models, selected, canChoose } = useModelChoice();
  const [choosePictures, setChoosePictures] = useState(false);
  const noService = connected && models.length === 0;
  // While a message is being created or handed to its task, the cards cannot replace what is held.
  const holding = sending;
  const selectedBot = bots?.find((bot) => bot.id === selectedBotId) ?? null;
  const imageSupport = selectedBot?.model ? models.find((m) => m.id === selectedBot.model)?.pictures : selected?.pictures;
  const attach = useAttachments({ folder: selectedBot?.folder ?? folder, value: attachments, onChange: onAttachments ?? (() => {}), active: true, disabled: sending || busy, message: attachMessage,
    scope: attachmentScope, previewToken, imageSupport, modelName: selectedBot?.model ?? selected?.id, onChooseModel: !selectedBot && canChoose ? () => setChoosePictures(true) : undefined });
  const why = useSendReason({ connected, full, busy, sending, folder, text: draft, hasAttachments: hasPromptFileIds(attach.files) });
  const reason = attach.outsideBlocked ? t("attach.outside_answer_first") : why ?? (attach.goneBlocked ? t("notsent.files_readd") : attach.imageBlocked ? t("attach.image_unsupported") : null);
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
    <DropOverlay attach={attach} />
    <div className="min-h-0 min-w-0 flex-1 overflow-auto" data-home>
      <div className="mx-auto flex min-h-full w-full max-w-[780px] flex-col gap-5 px-8 pb-16 pt-10 [@media(max-height:700px)]:gap-3 [@media(max-height:700px)]:pt-4">
        <h1 className="text-center text-28 font-bold leading-tight tracking-[-0.02em]">{t("home.title")}</h1>
        {restored.length > 0 && onOpenClosed && onDismissRestored && <RestoredBanner chats={restored} onOpen={onOpenClosed} onDismiss={onDismissRestored} />}
        {notSent.map(({ task, text, files, written }) => (
          <NotSentCard key={task} id={`home-notsent-${task}`} text={text} files={files} readdFiles={!!files && hasPromptFileIds(files)} written={written} boxEmpty={draft === "" && attachments.files.length === 0} filesOnly={draft === "" && attachments.files.length > 0}
            onPut={() => { attach.forget(); onPutNotSent(task); }} onDismiss={() => onDismissNotSent(task)} />
        ))}
        <p role="status" className={full ? noticeClasses({ tone: "warn", className: "[overflow-wrap:anywhere]" }) : "sr-only"} data-home-full={full ? "" : undefined}>
          {full && <NoticeIcon tone="warn" />}
          {full ? (hiddenCount > 0 ? t("home.full_hidden", { count: hiddenCount }) : t("home.full")) : ""}
        </p>
        {noService && (
          <Notice data-home-noservice tone="warn" title={<span role="status">{t("home.noservice.text")}</span>}>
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
          </Notice>
        )}
        <HomeComposer attach={onAttachments ? attach : undefined} value={draft} onChange={onDraft} onSend={(confirmed) => { attach.forget(); onSend(confirmed); }} reason={reason} folder={folder} recent={recent}
          onFolder={onFolder} busy={sending || busy} frozen={sending || (creating ?? busy)} focusKey={focusKey} modelOpen={modelOpen || choosePictures} onModelOpened={() => { setChoosePictures(false); onModelOpened?.(); }}
          folderErrorId={error?.startsWith("folder.error.") ? "home-error" : undefined}
          bot={selectedBot ? { emoji: selectedBot.emoji, name: botName(selectedBot, t("bots.unshown")), onClear: () => onSelectBot?.(null) } : undefined} />
        {/* Always mounted so a refusal or the wait is announced. */}
        <p id="home-error" role={error ? "alert" : "status"} className={error ? "text-sm text-warn" : holding ? "text-sm text-muted" : "sr-only"}>
          {error ? <BreakHints text={t(error)} /> : sending ? t("home.sending") : ""}
        </p>
        <section aria-label={t("home.suggestions")} className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2.5">
          {SUGGESTIONS.map(({ key, icon }) => (
            <Card as="button" variant="interactive" key={key} data-suggest={key} aria-disabled={holding || undefined} aria-describedby={holding ? "home-error" : undefined}
              onClick={() => { if (holding) return; onDraft(t(`home.suggest.${key}.prompt`)); document.getElementById("home-input")?.focus(); }}
              className="flex flex-col gap-1">
              <span className="text-accent-t"><Icon name={icon} size={18} /></span>
              <span className="text-13.5 font-semibold">{t(`home.suggest.${key}.title`)}</span>
              <span className="text-xs leading-[1.45] text-muted">{t(`home.suggest.${key}.desc`)}</span>
            </Card>
          ))}
        </section>
        <OpenTasks tasks={openTasks} onOpen={onOpenTask} hiddenCount={hiddenCount} onHide={onHideTask} />
        {onOpenClosed && <ClosedTasksList tasks={closedTasks} onOpen={onOpenClosed} kept={historyKept} notices={historyNotices} onDismissNotice={onDismissHistoryNotice} />}
      </div>
    </div>
    </div>
  );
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
    const metadata = tabTitle(task.number, folder, null, false, bot);
    return { ...task, folder, name, botText: bot, words: stateLabel(task.state), metadata, chatTitle: task.chatTitle ?? name };
  });
  const shown = rows.filter((row) => matches(query, `${row.chatTitle ?? ""} ${row.metadata} ${row.words}`));
  const showPinSlot = shown.some((row) => row.pinned);
  return (
    <section aria-labelledby="home-tasks-title" data-home-tasks className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2.5">
        <h2 id="home-tasks-title" tabIndex={-1} className="m-0 flex-1 text-xs font-semibold uppercase tracking-[.04em] text-muted outline-none focus:[outline-style:none]">{t("home.tasks.title")}</h2>
        {hiddenCount > 0 && <Checkbox checked={showHidden} onChange={(checked) => { setUsed(true); setShowHidden(checked); }}
          label={t("home.tasks.show_hidden", { count: hiddenCount })} />}
        {visible.length > 0 && (
          <div role="search" className="relative inline-flex items-center">
            <span aria-hidden="true" className="pointer-events-none absolute start-2.5 text-muted"><Icon name="search" size={14} /></span>
            <Field type="text" size="sm" icon value={query} onChange={(event) => { setUsed(true); setQuery(event.target.value); }} aria-label={t("home.tasks.search")}
              placeholder={t("home.tasks.search")} autoComplete="off" spellCheck={false} data-home-search
              className="w-[240px] max-w-full" />
          </div>
        )}
      </div>
      {/* Always mounted so the count after each keystroke is announced. */}
      <p role="status" className="sr-only">{used ? t("home.tasks.shown", { count: shown.length }) : ""}</p>
      {tasks.length === 0 ? (
        <Card as="p" pad="sm" size="13" tone="muted" data-home-tasks-empty>{t("home.tasks.empty")}</Card>
      ) : visible.length === 0 ? null : shown.length === 0 ? (
        <Card as="p" pad="sm" size="13" tone="muted" data-home-tasks-none>{t("home.tasks.none_match")}</Card>
      ) : (
        <Card as="ul" variant="list" className="m-0 flex list-none flex-col">
          {shown.map((row) => (
            <li key={row.id} className="flex min-w-0 items-center">
              <TipButton data-open-task={row.id} onActivate={() => onOpen(row.id)}
                label={row.allowAll ? t("safety.short.allow-all") : undefined} portalTip side="above-end" className={ROW}>
                {showPinSlot && (
                  <span className="inline-flex w-[14px] shrink-0 text-muted">
                    {row.pinned && <><Icon name="pin" size={14} /><span className="sr-only">{t("tasks.pinned")}</span></>}
                  </span>
                )}
                <StatusIcon state={row.state} />
                <span className="min-w-0 flex-1 text-start">
                  {row.chatTitle !== null && row.chatTitle !== row.metadata && (
                    <bdi dir="auto" title={row.chatTitle} className="block truncate text-14 font-medium" data-open-title>{row.chatTitle}</bdi>
                  )}
                  <span className={`flex min-w-0 whitespace-pre ${row.chatTitle !== null && row.chatTitle !== row.metadata ? "text-xs text-muted" : "text-14 font-medium"}`} title={row.metadata}>
                    <span className="shrink-0">{t("tabs.named", { number: row.number })}{row.folder !== null || row.botText !== null ? " · " : ""}</span>
                    {row.botText !== null && <span className="flex min-w-0 max-w-[45%]" data-task-bot><bdi dir="auto" className="block min-w-0 truncate">{row.botText}</bdi></span>}
                    {row.botText !== null && row.folder !== null && <span className="shrink-0"> · </span>}
                    {row.folder !== null && <bdi dir="ltr" className="block min-w-0 overflow-hidden text-ellipsis" data-folder>{row.folder}</bdi>}
                  </span>
                </span>
                {row.hidden && <Badge className="shrink-0">{t("tasks.hidden_badge")}</Badge>}
                {row.allowAll && <AllowAllIcon />}
                <span className="shrink-0 whitespace-nowrap text-13 text-muted">{row.words}</span>
                <Badge tone="accent" className="shrink-0">{t("home.tasks.open")}</Badge>
              </TipButton>
              {onHide && <div className="shrink-0 pe-2"><TaskMenu id={row.id} title={tabTitle(row.number, row.folder, row.name, true, row.botText)} state={row.state} onHide={() => { if (!showHidden) onHide(); }} /></div>}
            </li>
          ))}
        </Card>
      )}
    </section>
  );
}

/**
 * An imported row's words: the chat's title and its folder, like a closed task's name and folder ("Fix the login page · shop"), with the source in
 * a chip beside the time. With no title (an older row, a file with no typed text) it is the fixed source label, with the folder after it when there is one.
 */
function ImportedLabel({ task }: { task: ClosedTask }) {
  const { t } = useTranslation();
  const { title, folder } = importedParts(task);
  const label = t(task.source === "imported-codex" ? "closed.imported_codex" : "closed.imported_claude_code");
  return (
    <>
      {title !== null ? <bdi dir="auto" title={title} className="block min-w-0 truncate" data-task-name>{title}</bdi> : label}
      {folder !== null && <><span className="shrink-0"> · </span><bdi dir="ltr" className="block min-w-0 max-w-[40%] shrink-0 truncate" data-folder>{folder}</bdi></>}
    </>
  );
}

/** Tasks closed this session (#348). Names and folders get the same unsafe-name handling and clipping as open rows. */
/**
 * When a chat was last active: the time alone when that was today, otherwise the date and the time (#547, #549), both in the
 * person's language. A value a `Date` cannot hold shows as nothing.
 */
export function useLastActive(): (ms: number) => string {
  const { i18n } = useTranslation();
  const formats = useMemo(() => ({
    today: new Intl.DateTimeFormat(i18n.language, { timeStyle: "short" }),
    other: new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium", timeStyle: "short" }),
  }), [i18n.language]);
  return (ms) => {
    if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return "";
    return new Date(ms).toDateString() === new Date().toDateString() ? formats.today.format(ms) : formats.other.format(ms);
  };
}

/**
 * What a closed row is called: "Task 2 · name", or the name or folder alone for a chat restored with no number (#488: the page's label never
 * reached the desktop), or the fixed word "Chat" when it has neither. A name and a folder come from the computer and get the usual safe drawing.
 */
function ClosedWords({ task }: { task: ClosedTask }) {
  const { t } = useTranslation();
  const folder = task.folder !== null && !unsafeName(task.folder) ? task.folder : null;
  const name = task.name && !unsafeTitle(task.name) ? task.name : null;
  const numbered = task.number > 0;
  // A restored chat's number belongs to the run that ended, not to the live "Task N" of this one (#547): it says so in its label.
  const numberWords = task.recovered === true ? t("recover.task_label", { number: task.number }) : t("tabs.named", { number: task.number });
  const prefix = numbered ? <span className="shrink-0">{numberWords}{name !== null || folder !== null ? " · " : ""}</span> : null;
  if (name !== null) return <>{prefix}<bdi dir="auto" title={name} className="block min-w-0 truncate" data-task-name>{name}</bdi></>;
  if (folder !== null) return <>{prefix}<bdi dir="ltr" className="block min-w-0 overflow-hidden text-ellipsis" data-folder>{folder}</bdi></>;
  return <>{numbered ? numberWords : t("closed.recovered_untitled")}</>;
}

/**
 * Chats that were still open when the app closed, now kept as Earlier chats (#488). An info notice under the title, never a dialog: it takes no
 * focus and needs no answer. Its announcement is `ChatHistoryStatus`'s (always mounted); View opens one chat read-only and its line leaves.
 */
function RestoredBanner({ chats, onOpen, onDismiss }: { chats: readonly ClosedTask[]; onOpen: (id: TaskId) => void; onDismiss: () => void }) {
  const { t } = useTranslation();
  const lastActive = useLastActive();
  return (
    <Notice data-recover-banner as="section" tone="info" icon="info" aria-labelledby="recover-banner-title"
      title={<span id="recover-banner-title">{t("recover.banner_title", { count: chats.length })}</span>}
      action={<Button variant="secondary" size="sm" data-recover-dismiss onClick={onDismiss}>{t("history.dismiss")}</Button>}>
      <p className="m-0 text-text2">{t("recover.banner_body")}</p>
      <ul className="m-0 mt-1 flex list-none flex-col gap-1.5 p-0">
        {chats.map((task) => (
          <li key={task.id} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <span id={`recover-words-${task.id}`} className="flex min-w-0 flex-1 whitespace-pre text-13 font-medium"><ClosedWords task={task} /></span>
            <span className="shrink-0 whitespace-nowrap text-13 text-text2">{t("recover.last_active", { time: lastActive(task.closedAt) })}</span>
            {/* "View" then the chat's own words, so each button has a name of its own (the visible word comes first). */}
            <Button id={`recover-open-${task.id}`} aria-labelledby={`recover-open-${task.id} recover-words-${task.id}`} variant="secondary" size="sm" data-recover-open={task.id} onClick={() => onOpen(task.id)}>{t("home.closed.open")}</Button>
          </li>
        ))}
      </ul>
    </Notice>
  );
}

function ClosedTasksList({ tasks, onOpen, kept, notices, onDismissNotice }: { tasks: readonly ClosedTask[]; onOpen?: (id: TaskId) => void; kept: boolean; notices?: HistoryNotices; onDismissNotice?: () => void }) {
  const { t } = useTranslation();
  const lastActive = useLastActive();
  return (
    <section aria-labelledby="closed-tasks-title" data-home-closed className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2.5">
        <h2 id="closed-tasks-title" tabIndex={-1} className="m-0 flex-1 text-xs font-semibold uppercase tracking-[.04em] text-muted outline-none focus:[outline-style:none]">{t("home.closed.title")}</h2>
      </div>
      {notices && onDismissNotice && <ChatHistoryNotices notices={notices} onDismiss={onDismissNotice} />}
      <p className="m-0 text-xs leading-[1.45] text-muted" data-home-history-soon>{t(kept ? "home.history.kept" : "home.history.soon", { max: CLOSED_LIMIT })}</p>
      {tasks.length > 0 && onOpen && <Card as="ul" variant="list" className="m-0 flex list-none flex-col">
        {tasks.map((task) => {
          return (
            <li key={task.id} className="flex min-w-0 items-center">
              <button type="button" data-closed-task={task.id} onClick={() => onOpen(task.id)}
                className={`${ROW} flex-wrap gap-y-1`}>
                {/* The words come first and keep at least 12rem; the source, time and Open wrap below them when the row is narrow (large Thai text). */}
                <span className="flex min-w-[12rem] flex-1 flex-col">
                  <span className="flex min-w-0 whitespace-pre text-14 font-medium">
                    {task.source !== "closed" ? <ImportedLabel task={task} /> : <ClosedWords task={task} />}
                  </span>
                  {/* A restored chat says so on its own line (#488); the wording is neutral: the app may have been quit, not only crashed. */}
                  {task.recovered === true && <span className="text-xs text-muted" data-recovered-note>{t("recover.row_note")}</span>}
                </span>
                {task.source !== "closed" && importedParts(task).title !== null && <Badge tone="neutral" className="shrink-0" data-closed-source>{t(task.source === "imported-codex" ? "chat.codex" : "chat.claude_code")}</Badge>}
                <span className="shrink-0 whitespace-nowrap text-13 text-muted">{t(task.recovered === true || task.recoveredTooLong === true ? "recover.last_active" : task.source === "closed" ? "home.closed.at" : "home.closed.imported_at", { time: lastActive(task.closedAt) })}</span>
                {task.unsaved && <Badge tone="warn" className="shrink-0">{t("closed.unsaved")}</Badge>}
                <Badge tone="accent" className="shrink-0">{t("home.closed.open")}</Badge>
              </button>
            </li>
          );
        })}
      </Card>}
    </section>
  );
}
