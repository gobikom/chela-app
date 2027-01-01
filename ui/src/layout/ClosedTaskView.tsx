import { Card } from "../ui/Card";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { BreakHints } from "../i18n/BreakHints";
import { savedPromptNotice, type ClosedMessage, type ClosedTask } from "../bridge/closed-tasks";
import { splitFiles } from "../chat/files-prompt";
import { FindProvider, useFind } from "../chat/FindBar";
import { findMarkClass, findMatches } from "../chat/find-text";
import { noteKey } from "../chat/continue-prompt";
import { Markdown } from "../chat/Markdown";
import { lexReply, MD_MAX_CHARS } from "../chat/markdown-reply";
import { SentFiles } from "./AttachFiles";
import { HomeComposer, type Confirmed } from "./Composer";
import { importedParts, unsafeName } from "./drawable";
import { otherModalOpen } from "./Palette";
import { useSendReason } from "./send-reason";
import { isEditable, isTypingIme } from "./shortcuts";
import { useTabTitle } from "./TaskStatus";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";

// The find bar returns focus to the element with this id (the heading) and points its buttons at `${id}-log`.
const FIND_ID = "closed-task-find";
const noCopy = () => () => {};

function Bubble({ message, source }: { message: ClosedMessage; source: ClosedTask["source"] }) {
  const { t } = useTranslation();
  const assistant = message.role === "assistant";
  const promptNotice = savedPromptNotice(message);
  // The same safe renderer as a live reply; a reply it cannot draw is plain text.
  const tree = useMemo(() => assistant && message.text.length <= MD_MAX_CHARS ? lexReply(message.text) : null, [assistant, message.text]);
  const { query, active, navigationRequest, register } = useFind();
  // A message with added files is stored as the text that was sent; it is drawn as it looked: words, then the files.
  const sent = useMemo(() => assistant ? null : splitFiles(message.text), [assistant, message.text]);
  const text = sent?.typed ?? message.text;
  const searchable = tree?.projection ?? text;
  const matches = useMemo(() => findMatches(searchable, query), [searchable, query]);
  const index = active?.messageId === message.id ? active.index : undefined;
  const activeMark = useRef<HTMLElement>(null);
  const id = message.id;
  useEffect(() => { register(id, matches.length); }, [id, matches.length, register]);
  useEffect(() => () => register(id, 0), [id, register]);
  const activeStart = index === undefined ? undefined : matches[index]?.start;
  useEffect(() => {
    if (activeStart !== undefined) activeMark.current?.scrollIntoView?.({ block: "nearest" });
  }, [index, activeStart, navigationRequest, query]);
  return (
    <Card as="li" pad="sm" data-closed-message={message.role} size="14" className="flex flex-col gap-1">
      <span className="text-xs font-semibold text-muted">{t(!assistant ? "chat.you" : source === "imported-codex" ? "chat.codex" : source === "imported-claude-code" ? "chat.claude_code" : "chat.chela")}</span>
      {sent && <SentFiles files={sent.names.map((name) => ({ name, nameOnly: false }))} />}
      {tree ? <Markdown tree={tree} matches={matches} activeIndex={index} activeRef={activeMark} beginCopy={noCopy} />
        : (
          <p style={{ whiteSpace: "pre-line" }}>
            {matches.length === 0 ? text : (
              <>
                {matches.map(({ start, end }, i) => (
                  <Fragment key={start}>
                    {text.slice(matches[i - 1]?.end ?? 0, start)}
                    <mark ref={index === i ? activeMark : undefined} data-active={index === i ? "" : undefined} className={findMarkClass(index === i)}>{text.slice(start, end)}</mark>
                  </Fragment>
                ))}
                {text.slice(matches.at(-1)!.end)}
              </>
            )}
          </p>
        )}
      {message.note && <p className="text-xs text-muted" data-prompt-note>{t(noteKey(message.note))}</p>}
      {promptNotice === "never-sent" && <p data-never-sent className="text-xs text-warn">{t("chat.prompt_not_sent")}</p>}
      {message.incomplete === true && promptNotice !== "never-sent" && <p className="text-xs text-warn">{t(message.text === "" ? "chat.incomplete_empty" : "chat.incomplete")}</p>}
      {promptNotice === "unknown" && <p className="text-xs text-muted">{t("chat.prompt_unknown")}</p>}
    </Card>
  );
}

/** What the deck gives the view so its "Continue in chela" composer starts a task exactly like Home's. */
export type ContinueStart = {
  folder: string | null; recent: string[]; onFolder: (folder: string) => void;
  full: boolean; connected: boolean; busy: boolean; creating?: boolean; sending: boolean; error: string | null;
  modelOpen?: boolean; onModelOpened?: () => void;
};

const CONTINUE_ID = "continue-input";
const CONTINUE_ERROR = "continue-error";

/** The composer under an imported chat (#352). The same HomeComposer (folder + Safety chip, model chip, Send) as Home. */
function ContinueSection({ start, onContinue }: { start: ContinueStart; onContinue: (text: string, confirmed: Confirmed | null) => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const reason = useSendReason({ connected: start.connected, full: start.full, busy: start.busy, sending: start.sending, folder: start.folder, text });
  const { error } = start;
  return (
    <section aria-labelledby="continue-title" data-continue className="flex flex-col gap-2">
      <h2 id="continue-title" className="m-0 text-xs font-semibold tracking-[.04em] text-muted">{t("closed.continue_title")}</h2>
      <HomeComposer value={text} onChange={setText} onSend={(confirmed) => onContinue(text, confirmed)} reason={reason} folder={start.folder} recent={start.recent}
        onFolder={start.onFolder} busy={start.sending || start.busy} frozen={start.sending || (start.creating ?? start.busy)} modelOpen={start.modelOpen} onModelOpened={start.onModelOpened}
        inputId={CONTINUE_ID} placeholder={t("closed.continue_placeholder")}
        folderErrorId={error?.startsWith("folder.error.") ? CONTINUE_ERROR : undefined} />
      <p id={CONTINUE_ERROR} role={error ? "alert" : "status"} className={error ? "text-sm text-warn" : start.sending ? "text-sm text-muted" : "sr-only"}>
        {error ? <BreakHints text={t(error)} /> : start.sending ? t("home.sending") : ""}
      </p>
      <p className="m-0 text-xs leading-[1.45] text-muted" data-continue-note>{t("closed.continue_note")}</p>
    </section>
  );
}

/**
 * A closed task's chat, read-only (#348): no composer, no approvals, no activity. Back / Esc returns to Home; Save and
 * Remove are the only actions. The heading takes focus when the view opens.
 */
export function ClosedTaskView({ task, onBack, onSave, onRemove, removeFailed = false, removeBlocked = false, onRefresh, refreshing = false, onContinue, start, load, onRetry, resume }: {
  task: ClosedTask; onBack: () => void; onSave: (task: ClosedTask) => void; onRemove: (task: ClosedTask) => void;
  /** The desktop could not delete the stored copy (#483): the row stays and one fixed line says so. */
  removeFailed?: boolean;
  /** The chat is being started again: Remove waits. */
  removeBlocked?: boolean;
  /** Imported chats picked on the desktop only (#352): read the file again. */
  onRefresh?: (task: ClosedTask) => void; refreshing?: boolean;
  /** Imported chats only (#352): start a new task with this chat as context. Without both, no composer is drawn. */
  onContinue?: (text: string, confirmed: Confirmed | null) => void; start?: ContinueStart;
  /** A chat from the stored list reads its text when opened (#511): still loading, or the desktop could not read it (Retry). */
  load?: "loading" | "failed"; onRetry?: () => void;
  /** A kept chat chela may be able to carry on: decides what takes the copy box's place (it is given to it). */
  resume?: (copy: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation();
  const heading = useRef<HTMLHeadingElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const searching = useRef(false);
  useEffect(() => { heading.current?.focus(); }, [task.id]);
  // Open at the newest message (#507), as the live chat does, once its text is there. Only once per chat, so Find and a refresh keep their place.
  const scrolledFor = useRef<string | null>(null);
  useEffect(() => {
    if (load !== undefined || scrolledFor.current === task.id) return;
    const el = scroller.current;
    if (!el) return;
    scrolledFor.current = task.id;
    el.scrollTop = el.scrollHeight;
  }, [task.id, load, task.messages]);
  // Esc is Back from anywhere (focus may be on the body), unless a popover, dialog, menu or the palette owns the key,
  // or the find bar is open (its field closes the bar and stops the key first; with focus elsewhere Esc does nothing).
  const back = useRef(onBack);
  back.current = onBack;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Esc while typing (the Continue composer) belongs to the field, never to Back.
      if (event.key !== "Escape" || event.defaultPrevented || isTypingIme(event) || searching.current || isEditable(event.target)) return;
      if (otherModalOpen() || document.querySelector("[data-palette]") !== null) return;
      event.preventDefault();
      back.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const tabTitle = useTabTitle();
  const name = task.name !== null && !unsafeName(task.name) ? task.name : null;
  const imported = task.source !== "closed";
  const parts = importedParts(task);
  const source = t(task.source === "imported-codex" ? "closed.imported_codex" : "closed.imported_claude_code");
  const folder = task.folder !== null && !unsafeName(task.folder) ? task.folder : null;
  return (
    <FindProvider rootRef={root} composerId={FIND_ID} visible={task.messages !== null && load === undefined} messageIds={load === undefined ? task.messages?.map((m) => m.id) ?? [] : []}>
      {(findBar, isSearching, findAnnouncement) => {
        searching.current = isSearching;
        return (
    <div ref={root} tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col outline-none" data-closed-view>
      {findBar}
      {findAnnouncement}
      {/* Header and the Continue box stay put; only the messages scroll (#507), like the live chat. */}
      <div className="mx-auto flex w-full max-w-[780px] shrink-0 flex-col gap-4 px-8 pb-4 pt-8" data-closed-header>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" size="sm" data-closed-back onClick={onBack}>
            {t("closed.back")}
          </Button>
        </div>
        <div className="flex min-w-0 flex-col">
          {/* #522: an imported chat's heading is its title; the source and the folder move to the line under it. A chat with no safe title keeps the fixed source label as its heading.
              QA7 M2: the heading is cut at 2 lines (a 3-line title squeezed the transcript at 960x640); the whole title stays its accessible text and its tooltip. */}
          <h1 id={FIND_ID} ref={heading} tabIndex={-1} {...(imported && parts.title !== null && { title: parts.title })} className="h1 line-clamp-2 outline-none [overflow-wrap:anywhere]">{imported ? (parts.title !== null ? <bdi dir="auto">{parts.title}</bdi> : source) : task.number > 0 ? (task.recovered === true ? t("recover.task_label", { number: task.number }) : t("closed.title", { number: task.number })) : t("closed.recovered_untitled")}</h1>
          {/* The source stays whole; the folder is cut first (never below a readable width). */}
          {imported && (parts.title !== null || parts.folder !== null) && (
            <span className="flex min-w-0 text-13 text-muted" data-closed-detail title={[parts.title !== null ? source : null, parts.folder].filter((part) => part !== null).join(" · ")}>
              {parts.title !== null && <span className="shrink-0 whitespace-nowrap" data-closed-source-line>{source}</span>}
              {parts.title !== null && parts.folder !== null && <span className="shrink-0 whitespace-pre"> · </span>}
              {parts.folder !== null && <bdi dir="ltr" className={`block truncate ${parts.title !== null ? "min-w-[10ch]" : "min-w-0"}`} data-folder>{parts.folder}</bdi>}
            </span>
          )}
          {!imported && (name ?? folder) !== null && <span className="min-w-0 truncate text-13 text-muted" title={tabTitle(task.number, folder, name, true)}><bdi dir="auto">{name ?? folder}</bdi></span>}
        </div>
        <div className="flex flex-wrap gap-2">
          {task.messages !== null && load === undefined && (
            <Button variant="secondary" size="sm" data-closed-save onClick={() => onSave(task)}>
              {t("closed.save")}
            </Button>
          )}
          {imported && task.importId !== undefined && onRefresh && (
            <Button variant="secondary" size="sm" data-closed-refresh aria-disabled={refreshing || undefined} onClick={() => { if (!refreshing) onRefresh(task); }}>
              {t("closed.refresh")}
            </Button>
          )}
          <Button variant="secondary" size="sm" data-closed-remove aria-disabled={removeBlocked || undefined} onClick={() => { if (!removeBlocked) onRemove(task); }}>
            {t("closed.remove")}
          </Button>
        </div>
        {!imported && <p className="m-0 text-13 text-muted" data-closed-own-copy>{t("resume.remove_note")}</p>}
        {/* Always mounted, so the line is announced when it appears. */}
        <p role="status" data-closed-remove-failed className={removeFailed ? "m-0 text-13 text-warn" : "sr-only"}>{removeFailed ? t("closed.remove_failed") : ""}</p>
        {task.truncated === true && <p className="text-13 text-muted" data-closed-truncated>{t("closed.imported_truncated")}</p>}
        {task.cut === true && <p className="text-13 text-muted" data-closed-cut>{t("closed.cut")}</p>}
        {task.recoveredTooLong === true && <p className="text-13 text-muted" data-closed-too-long-crash>{t("recover.too_long")}</p>}
        {/* A chat kept from when the app closed (#488): what was kept, and what was not. Static text, no focus move; the last reply keeps its own "may be incomplete" line. */}
        {task.recovered === true && (
          <Notice data-recover-chat-notice as="section" tone="info" icon="info" title={t("recover.chat_title")}>
            <p className="m-0 text-text2">{t("recover.chat_body")}</p>
            <p className="m-0 text-text2">{t("recover.chat_files")}</p>
          </Notice>
        )}
      </div>
      {/* Focusable so the keyboard can scroll a plain-text transcript (no tabbable child; WebKit 277290). */}
      <div ref={scroller} tabIndex={0} role="region" aria-label={t("closed.scroll_region")} className="min-h-0 flex-1 overflow-auto focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2" data-closed-scroll>
        <div className="mx-auto flex w-full max-w-[780px] flex-col gap-4 px-8 pb-4">
          {load === "loading" ? <p role="status" data-closed-loading className="m-0 text-13 text-muted">{t("closed.loading")}</p>
            : load === "failed" ? (
              <div className="flex flex-col items-start gap-2">
                <p role="alert" data-closed-load-failed className="m-0 text-13 text-warn">{t("closed.load_failed")}</p>
                <Button variant="secondary" size="sm" data-closed-load-retry onClick={() => onRetry?.()}>{t("closed.load_retry")}</Button>
              </div>
            )
            : task.messages === null
            ? <Card as="p" pad="sm" size="13" tone="muted" data-closed-too-long>{t("closed.too_long")}</Card>
            : <ul id={`${FIND_ID}-log`} aria-label={t(imported ? "closed.log_imported" : "closed.log")} className="m-0 flex list-none flex-col gap-2.5 p-0">{task.messages.map((message) => <Bubble key={message.id} message={message} source={task.source} />)}</ul>}
        </div>
      </div>
      {task.messages !== null && task.messages.length > 0 && task.unloaded !== true && load === undefined && onContinue && start && (
        <div className="mx-auto w-full max-w-[780px] shrink-0 px-8 pb-6 pt-3" data-closed-footer>
          {resume ? resume(<ContinueSection start={start} onContinue={onContinue} />) : <ContinueSection start={start} onContinue={onContinue} />}
        </div>
      )}
    </div>
        );
      }}
    </FindProvider>
  );
}
