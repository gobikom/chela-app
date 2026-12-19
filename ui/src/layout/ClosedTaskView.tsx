import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ClosedMessage, ClosedTask } from "../bridge/closed-tasks";
import { FindProvider, useFind } from "../chat/FindBar";
import { findMarkClass, findMatches } from "../chat/find-text";
import { Markdown } from "../chat/Markdown";
import { lexReply, MD_MAX_CHARS } from "../chat/markdown-reply";
import { HomeComposer } from "./Composer";
import { unsafeName } from "./drawable";
import { otherModalOpen } from "./Palette";
import { useSendReason } from "./send-reason";
import { isEditable, isTypingIme } from "./shortcuts";
import { useTabTitle } from "./TaskStatus";

// The find bar returns focus to the element with this id (the heading) and points its buttons at `${id}-log`.
const FIND_ID = "closed-task-find";
const noCopy = () => () => {};

function Bubble({ message, source }: { message: ClosedMessage; source: ClosedTask["source"] }) {
  const { t } = useTranslation();
  const assistant = message.role === "assistant";
  // The same safe renderer as a live reply; a reply it cannot draw is plain text.
  const tree = useMemo(() => assistant && message.text.length <= MD_MAX_CHARS ? lexReply(message.text) : null, [assistant, message.text]);
  const { query, active, navigationRequest, register } = useFind();
  const searchable = tree?.projection ?? message.text;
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
  const text = message.text;
  return (
    <li data-closed-message={message.role} className="flex flex-col gap-1 rounded-2xl border border-card-line bg-card px-3.5 py-2.5 text-14">
      <span className="text-xs font-semibold text-muted">{t(!assistant ? "chat.you" : source === "imported-codex" ? "chat.codex" : source === "imported-claude-code" ? "chat.claude_code" : "chat.chela")}</span>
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
      {message.note && <p className="text-xs text-muted" data-prompt-note>{t(message.note === "codex" ? "chat.imported_note_codex" : "chat.imported_note_claude_code")}</p>}
      {message.incomplete === true && <p className="text-xs text-warn">{t(message.text === "" ? "chat.incomplete_empty" : "chat.incomplete")}</p>}
      {message.promptStatus && <p className="text-xs text-muted">{t(`chat.prompt_${message.promptStatus}`)}</p>}
    </li>
  );
}

/** What the deck gives the view so its "Continue in chela" composer starts a task exactly like Home's. */
export type ContinueStart = {
  folder: string | null; recent: string[]; onFolder: (folder: string) => void;
  full: boolean; connected: boolean; busy: boolean; sending: boolean; error: string | null;
  modelOpen?: boolean; onModelOpened?: () => void;
};

const CONTINUE_ID = "continue-input";
const CONTINUE_ERROR = "continue-error";

/** The composer under an imported chat (#352). The same HomeComposer (folder + Safety chip, model chip, Send) as Home. */
function ContinueSection({ start, onContinue }: { start: ContinueStart; onContinue: (text: string) => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const reason = useSendReason({ connected: start.connected, full: start.full, busy: start.busy, sending: start.sending, folder: start.folder, text });
  const { error } = start;
  return (
    <section aria-labelledby="continue-title" data-continue className="flex flex-col gap-2">
      <h2 id="continue-title" className="m-0 text-xs font-semibold uppercase tracking-[.04em] text-muted">{t("closed.continue_title")}</h2>
      <HomeComposer value={text} onChange={setText} onSend={() => onContinue(text)} reason={reason} folder={start.folder} recent={start.recent}
        onFolder={start.onFolder} busy={start.sending || start.busy} modelOpen={start.modelOpen} onModelOpened={start.onModelOpened}
        inputId={CONTINUE_ID} placeholder={t("closed.continue_placeholder")}
        folderErrorId={error?.startsWith("folder.error.") ? CONTINUE_ERROR : undefined} />
      <p id={CONTINUE_ERROR} role={error ? "alert" : "status"} className={error ? "text-sm text-warn" : start.sending ? "text-sm text-muted" : "sr-only"}>
        {error ? t(error) : start.sending ? t("home.sending") : ""}
      </p>
      <p className="m-0 text-xs leading-[1.45] text-muted" data-continue-note>{t("closed.continue_note")}</p>
    </section>
  );
}

/**
 * A closed task's chat, read-only (#348): no composer, no approvals, no activity. Back / Esc returns to Home; Save and
 * Remove are the only actions. The heading takes focus when the view opens.
 */
export function ClosedTaskView({ task, onBack, onSave, onRemove, onRefresh, refreshing = false, onContinue, start }: {
  task: ClosedTask; onBack: () => void; onSave: (task: ClosedTask) => void; onRemove: (task: ClosedTask) => void;
  /** Imported chats picked on the desktop only (#352): read the file again. */
  onRefresh?: (task: ClosedTask) => void; refreshing?: boolean;
  /** Imported chats only (#352): start a new task with this chat as context. Without both, no composer is drawn. */
  onContinue?: (text: string) => void; start?: ContinueStart;
}) {
  const { t } = useTranslation();
  const heading = useRef<HTMLHeadingElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const searching = useRef(false);
  useEffect(() => { heading.current?.focus(); }, [task.id]);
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
  const folder = task.folder !== null && !unsafeName(task.folder) ? task.folder : null;
  return (
    <FindProvider rootRef={root} composerId={FIND_ID} visible={task.messages !== null} messageIds={task.messages?.map((m) => m.id) ?? []}>
      {(findBar, isSearching, findAnnouncement) => {
        searching.current = isSearching;
        return (
    <div ref={root} tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col outline-none" data-closed-view>
      {findBar}
      {findAnnouncement}
      <div className="min-h-0 flex-1 overflow-auto">
      <div className="mx-auto flex w-full max-w-[780px] flex-col gap-4 px-8 pb-16 pt-8">
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" data-closed-back onClick={onBack}
            className="rounded-lg px-2.5 py-1.5 text-13 text-muted hover:bg-ctl hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
            {t("closed.back")}
          </button>
        </div>
        <div className="flex min-w-0 flex-col">
          <h1 id={FIND_ID} ref={heading} tabIndex={-1} className="h1 outline-none">{imported ? t(task.source === "imported-codex" ? "closed.imported_codex" : "closed.imported_claude_code") : t("closed.title", { number: task.number })}</h1>
          {!imported && (name ?? folder) !== null && <span className="min-w-0 truncate text-13 text-muted" title={tabTitle(task.number, folder, name, true)}><bdi dir="auto">{name ?? folder}</bdi></span>}
        </div>
        <div className="flex flex-wrap gap-2">
          {task.messages !== null && (
            <button type="button" data-closed-save onClick={() => onSave(task)}
              className="rounded-lg border border-control bg-ctl px-3 py-1.5 text-13 text-fg hover:bg-ctl-h focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
              {t("closed.save")}
            </button>
          )}
          {imported && task.importId !== undefined && onRefresh && (
            <button type="button" data-closed-refresh aria-disabled={refreshing || undefined} onClick={() => { if (!refreshing) onRefresh(task); }}
              className="rounded-lg border border-control bg-ctl px-3 py-1.5 text-13 text-fg hover:bg-ctl-h aria-disabled:cursor-not-allowed aria-disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
              {t("closed.refresh")}
            </button>
          )}
          <button type="button" data-closed-remove onClick={() => onRemove(task)}
            className="rounded-lg border border-control bg-ctl px-3 py-1.5 text-13 text-fg hover:bg-ctl-h focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
            {t("closed.remove")}
          </button>
        </div>
        {task.truncated === true && <p className="text-13 text-muted" data-closed-truncated>{t("closed.imported_truncated")}</p>}
        {task.messages === null
          ? <p className="rounded-2xl border border-card-line bg-card px-3.5 py-3 text-13 text-muted" data-closed-too-long>{t("closed.too_long")}</p>
          : <ul id={`${FIND_ID}-log`} aria-label={t(imported ? "closed.log_imported" : "closed.log")} className="m-0 flex list-none flex-col gap-2.5 p-0">{task.messages.map((message) => <Bubble key={message.id} message={message} source={task.source} />)}</ul>}
        {imported && task.messages !== null && onContinue && start && <ContinueSection start={start} onContinue={onContinue} />}
      </div>
      </div>
    </div>
        );
      }}
    </FindProvider>
  );
}
