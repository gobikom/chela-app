import type { SafetyLevel, UiCommand } from "../protocol";
import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePartPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  useAui,
  useAuiState,
  type AppendMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { Fragment, createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { Client } from "../bridge/client";
import { approvalWaiting } from "../bridge/attention";
import { neverSent, savedPromptNotice } from "../bridge/closed-tasks";
import { useOwner, useOwnerStore } from "../bridge/owner";
import { useSection } from "../layout/AppShell";
import { AttachContext, AttachmentModelWarning, AttachNotices, DropOverlay, FileChips, NO_ATTACHMENTS, SentFiles, useAttachments, type Attachments } from "../layout/AttachFiles";
import { attachFiles, type AttachedFile } from "../bridge/attach";
import { composeWithFiles, hasPromptFileIds, promptWithFiles } from "./files-prompt";
import { COMPOSER_BOX, ComposerAttachmentDivider, SendGlyph } from "../layout/Composer";
import { NotSentCard } from "../layout/NotSent";
import { CompactContext, SwitchModelProvider } from "../layout/TaskModelMenu";
import { newRequest } from "../bridge/manager-client";
import { ModelNotes, ModelSwitchStatus } from "./ModelSwitch";
import { SafetyChangeProvider, SafetyNotes, SafetyStatus, type WithoutAsking } from "./SafetyChange";
import { switchable, toldBySwitch } from "../layout/model-switch";
import { modelLabel, useModelChoice } from "../layout/model-choice";
import { useOnline } from "../layout/online";
import { activeCompact, activeGoal, answerable, type Message, type PromptDisplay } from "../bridge/store";
import { AgentStopped } from "../status/AgentStopped";
import { Button, buttonClasses } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { ChelaMark } from "../ui/ChelaMark";
import { TipButton } from "../ui/Tooltip";
import { ApprovalCard, revealApproval } from "./ApprovalCard";
import { COPY_FEEDBACK_MS, type CopyResult } from "./CopyButton";
import { ErrorCard } from "./ErrorCard";
import { useReplyConverter } from "./reply-numbers";
import { noteKey } from "./continue-prompt";
import { EarlierMessages } from "./EarlierMessages";
import { skillsOffered } from "../layout/screen";
import { promptFor } from "./skill-prompt";
import { FindProvider, useFind } from "./FindBar";
import { findMarkClass, findMatches } from "./find-text";
import { Markdown } from "./Markdown";
import { lexReply, MD_MAX_CHARS } from "./markdown-reply";
import { ReplyActions } from "./ReplyActions";
import { ComposerInput, SkillsPickerProvider } from "./SkillsPicker";
import { TurnSteps } from "./TurnSteps";
import { HelperAnnouncer, HelpersContext, type HelpersView } from "./HelperCard";
import { turnStatus, useProgressAnnouncer, type TurnStatusView } from "./turn-status";
import { usePacedText } from "./usePacedText";
import type { Step, TurnSummary } from "../bridge/store";
import { AskNotice, useAskHeldReason } from "../layout/AskNotice";
import { useSafetyChoice } from "../layout/safety";
import { MAX_QUEUED, steerCandidate, waitsItsTurn, type MessageItem, type Sender } from "../bridge/queue";
import { editedMessage } from "../bridge/queue-reducer";
import { MAX_PROMPT_WIRE_BYTES, promptWireBytes, wellFormed } from "../bridge/prompt-limit";
import { GoalLine, GoalProvider } from "../layout/Goal";
import { QueuePanel, useQueue, useQueueRunner, useQueueState } from "./QueuePanel";

const CopyResultContext = createContext<() => (result: CopyResult) => void>(() => () => {});

/** The running or last turn, for the last reply (#467): its tool steps, the status line to show (#481) and whether chela waits on the person. */
type Turn = { owner: string | null; steps: Step[]; summary: TurnSummary | null; running: boolean; since: number | null; status: TurnStatusView | null; waiting: boolean; clean: boolean };
const TurnContext = createContext<Turn | null>(null);
/** The reply being written: the message it belongs to and its unconfirmed text so far. */
const PreviewContext = createContext<{ id: string; text: string } | null>(null);

/** Reduced motion is read when the reply is drawn, so a change in System Settings applies to the next one. */
const prefersReducedMotion = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The part of the reply chela has sent but not yet confirmed: plain text, revealed at a steady pace, with a caret. Never copied, never searched. */
function StreamingText({ received }: { received: string }) {
  const shown = usePacedText(received, { reduced: prefersReducedMotion() });
  return <>{shown}<span aria-hidden="true" className="chela-caret ms-0.5 inline-block h-[1em] w-[7px] bg-accent align-text-bottom motion-reduce:hidden" /></>;
}

const convert = (m: Message, replyNumber: number | null = null): ThreadMessageLike => ({
  id: m.id,
  role: m.role,
  content: [{ type: "text", text: m.files ? m.files.typed : m.text }],
  metadata: { custom: { incomplete: m.incomplete === true, promptStatus: m.promptStatus, awaitingWrite: m.awaitingWrite, failure: m.failure, failureDetail: m.failureDetail, note: m.note, earlier: m.earlier, files: m.files?.list, replyNumber } },
});

const textOf = (message: Pick<AppendMessage, "content">) =>
  message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

function useMarkdownReply(text: string, assistant: boolean, running: boolean) {
  const [sample, setSample] = useState(text);
  const latest = useRef(text);
  useLayoutEffect(() => { latest.current = text; }, [text]);
  const pending = assistant && sample !== text;
  useEffect(() => {
    if (!pending) return;
    if (!running) {
      setSample(latest.current);
      return;
    }
    // Do not restart on subsequent chunks: publish the newest snapshot at most four times a second.
    const timer = setTimeout(() => setSample(latest.current), 250);
    return () => clearTimeout(timer);
  }, [pending, running, sample]);
  const source = running ? sample : text;
  const supported = assistant && text.length <= MD_MAX_CHARS;
  return useMemo(() => supported ? lexReply(source) : null, [source, supported]);
}

function MessageText({ text }: { text: string }) {
  const messageId = useAuiState((s) => s.message.id);
  const role = useAuiState((s) => s.message.role);
  const running = useAuiState((s) => s.part.status.type === "running");
  const beginCopy = useContext(CopyResultContext);
  const tree = useMarkdownReply(text, role === "assistant", running);
  const markdown = useRef<HTMLDivElement | null>(null);
  const focusReturn = useRef<HTMLElement | null>(null);
  const markdownRef = useCallback((node: HTMLDivElement | null) => {
    if (!node && markdown.current?.contains(document.activeElement)) {
      focusReturn.current = markdown.current.closest<HTMLElement>('[role="log"]');
    }
    markdown.current = node;
  }, []);
  useLayoutEffect(() => {
    if (!tree && document.activeElement === document.body) focusReturn.current?.focus({ preventScroll: true });
    focusReturn.current = null;
  }, [tree]);
  const searchable = tree?.projection ?? text;
  const { query, active, navigationRequest, register } = useFind();
  const matches = useMemo(() => findMatches(searchable, query), [searchable, query]);
  const index = active?.messageId === messageId ? active.index : undefined;
  const activeMark = useRef<HTMLElement>(null);
  useEffect(() => { register(messageId, matches.length); }, [messageId, matches.length, register]);
  useEffect(() => () => register(messageId, 0), [messageId, register]);
  const activeStart = index === undefined ? undefined : matches[index]?.start;
  useEffect(() => {
    if (activeStart !== undefined) activeMark.current?.scrollIntoView?.({ block: "nearest" });
  }, [index, activeStart, navigationRequest, query]);

  const preview = useContext(PreviewContext);
  const received = preview?.id === messageId ? preview.text : "";
  const streaming = received !== "" ? <StreamingText received={received} /> : null;
  if (tree) return <div ref={markdownRef}><Markdown tree={tree} matches={matches} activeIndex={index} activeRef={activeMark} beginCopy={beginCopy} />{streaming && <p className="whitespace-pre-line">{streaming}</p>}</div>;

  return (
    <p style={{ whiteSpace: "pre-line" }}>
      {matches.length === 0 ? <MessagePartPrimitive.Text /> : (
        <>
          {matches.map(({ start, end }, i) => (
            <Fragment key={start}>
              {text.slice(matches[i - 1]?.end ?? 0, start)}
              <mark ref={index === i ? activeMark : undefined} data-active={index === i ? "" : undefined}
                className={findMarkClass(index === i)}>
                {text.slice(start, end)}
              </mark>
            </Fragment>
          ))}
          {text.slice(matches.at(-1)!.end)}
        </>
      )}
      {streaming}
    </p>
  );
}

/** "Jump to latest" floats over the bottom of the log: its top edge is 48px above the log's bottom (`-top-12`) and it is 32px tall. The log keeps
 *  permanent room under its content, the pill's 48px reach plus a 16px gap (`pb-16`), so the last content scrolls above the pill whenever it shows.
 *  Nothing mounts or unmounts as the pill comes and goes, so the content never jumps, and "at the latest" is still the true end of the log.
 *  Change these two together: the room must stay at least the pill's offset plus a gap. */
const JUMP_PILL_OFFSET = "-top-12";
const LOG_ROOM = "pb-16";

/** chela's author line. Its 14px mark is the one chela mark during a turn: it pinches while chela works, and is still while it waits on the person or is done (#481). */
function AuthorLine({ pinch }: { pinch: boolean }) {
  const { t } = useTranslation();
  return <p className="mb-1 flex items-center gap-1.5 text-xs text-muted"><ChelaMark size={14} pinch={pinch} />{t("chat.chela")}</p>;
}

function Bubble({ who, taskScoped, beginCopy, previewToken }: { who: "chat.you" | "chat.chela"; taskScoped: boolean; beginCopy: () => (result: CopyResult) => void; previewToken?: string }) {
  const { t } = useTranslation();
  const aui = useAui();
  const messageId = useAuiState((s) => s.message.id);
  const incomplete = useAuiState((s) => (s.message.metadata.custom as { incomplete?: boolean } | undefined)?.incomplete === true);
  const promptStatus = useAuiState((s) => s.message.metadata.custom?.promptStatus as Message["promptStatus"]);
  const awaitingWrite = useAuiState((s) => s.message.metadata.custom?.awaitingWrite === true);
  const failure = useAuiState((s) => s.message.metadata.custom?.failure as Message["failure"]);
  const failureDetail = useAuiState((s) => s.message.metadata.custom?.failureDetail as Message["failureDetail"]);
  const replyNumber = useAuiState((s) => (s.message.metadata.custom?.replyNumber as number | null | undefined) ?? null);
  const note = useAuiState((s) => s.message.metadata.custom?.note as Message["note"]);
  const files = useAuiState((s) => s.message.metadata.custom?.files as readonly AttachedFile[] | undefined);
  const earlier = useAuiState((s) => s.message.metadata.custom?.earlier as Message["earlier"]);
  const { newTask } = useSection();
  const { canChoose, models } = useModelChoice();
  const provider = useOwner((o) => o.taskInfo?.provider ?? null);
  const current = useOwner((o) => o.taskInfo?.model ?? null);
  const startedOn = useOwner((o) => o.taskInfo?.switchFrom ?? null);
  // While the model-switch notice above the message box is up (the same conditions as there).
  const switchNotice = useOwner((o) => o.unanswered !== null && o.switchFailure === null && o.connection === "open" && o.stopped === null && !o.running);
  // A new task helps only if the catalog offers a service other than this task's (an unknown one: more than one service).
  const known = provider !== null && provider !== "other";
  const canChangeHere = startedOn !== null && models.some((m) => m.id !== current && switchable(startedOn, m.id));
  const otherService = known ? models.some((m) => m.provider !== provider) : new Set(models.map((m) => m.provider)).size > 1;
  const empty = useAuiState((s) => s.message.content.every((c) => c.type !== "text" || c.text === ""));
  const isLast = useAuiState((s) => s.message.isLast);
  const turn = useContext(TurnContext);
  const user = who === "chat.you";
  const prompt = { role: user ? "user" : "assistant", incomplete, promptStatus } as const;
  const seeded = messageId.startsWith("m-");
  const savedNotice = seeded ? savedPromptNotice(prompt) : null;
  const notWritten = seeded ? savedNotice === "never-sent" : neverSent(prompt);
  const unsure = seeded ? savedNotice === "unknown" : promptStatus === "unknown";
  // The turn's steps sit above the text of the last reply; the copy row waits until the reply stops streaming.
  // After the turn ended, the summary stays with the reply it belongs to, even when a later message (a refused prompt) follows it.
  const id = useAuiState((s) => s.message.id);
  const lastReply = !user && turn !== null && (turn.running || turn.owner === null ? isLast : id === turn.owner);
  // A first reply that failed on the new model is told once, by that notice.
  const failureCovered = lastReply && switchNotice && failure !== undefined && toldBySwitch(failure, failureDetail);
  const finished = !user && !empty && !(isLast && turn?.running === true);
  return (
    <>
    <MessagePrimitive.Root className={`${user ? "mb-4 flex flex-col items-end" : "group mb-4"}`}>
      {user && note && earlier && <EarlierMessages earlier={earlier} source={note} status={promptStatus} />}
      {user ? <p className="sr-only">{t(who)}</p> : (
        <AuthorLine pinch={lastReply && turn.running && !turn.waiting} />
      )}
      {lastReply && <TurnSteps steps={turn.steps} summary={turn.summary} running={turn.running} since={turn.since} status={turn.status} clean={turn.clean} />}
      <div className={user ? "max-w-[80%] whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-line bg-raised px-4 py-3 text-sm"
        : "min-w-0 text-sm leading-relaxed [overflow-wrap:anywhere]"}>
        {user && files && <SentFiles files={files} previewToken={!seeded && !awaitingWrite && promptStatus === "queued" ? previewToken : undefined} />}
        <CopyResultContext.Provider value={beginCopy}>
          <MessagePrimitive.Parts components={{ Text: MessageText }} />
        </CopyResultContext.Provider>
      </div>
      {failure ? (
        !failureCovered && <ErrorCard reason={failure} detail={failureDetail ?? null} replyNumber={replyNumber} provider={provider} managed={taskScoped} canSwitch={canChoose && otherService}
          onNewTask={newTask ? newTask.openWithModel : null} startingReason={newTask?.startingReason ?? null} canChangeHere={canChangeHere} />
      ) : notWritten ? <p data-never-sent className="text-xs text-warn">{t("chat.prompt_not_sent")}</p>
        : incomplete && <p className="text-xs text-warn">{t(empty ? "chat.incomplete_empty" : "chat.incomplete")}</p>}
      {note && <p className="text-xs text-muted" data-prompt-note>{t(noteKey(note))}</p>}
      {/* Status by exception (#467): a sent message says nothing. Only "not sure it was sent" is worth a line. */}
      {unsure && <p className="text-xs text-muted">{t("chat.prompt_unknown")}</p>}
      {promptStatus === "held" && <p data-prompt-held className="text-xs text-muted">{t("chat.prompt_held")}</p>}
      {finished && <ReplyActions beginCopy={beginCopy} getText={() => textOf(aui.message().getState())} />}
    </MessagePrimitive.Root>
    <ModelNotes after={messageId} />
    <SafetyNotes after={messageId} />
    </>
  );
}


/**
 * "Couldn't send. Retry" (#467): the socket refused the last message, which is also back in the box. It stays until the message is
 * sent (by Retry or by the person) or the task stops, across a reconnect. Retry sends the held text through the same guards as the
 * composer's Send (open socket, no turn running, online, no prompt awaiting its receipt): while one fails, Retry is disabled.
 * An alert is announced as it appears.
 */
/**
 * Sends what the person typed. A message that starts with `/name` of a skill chela listed for this task goes as a skill prompt
 * (the name in `skill`, the rest as its arguments); any other goes as typed. The bubble shows what was typed either way.
 * Returns what the client returned; the bubble is added here when the client does not add it itself. `limit` is the loosest
 * Safety level it may be written at.
 */
function sendTyped(client: Pick<Client, "send" | "sendPrompt">, owner: ReturnType<typeof useOwnerStore>, typed: string, onSkill: (name: string | null) => void, files: readonly AttachedFile[], limit: SafetyLevel | null, promptId: string): boolean | "too_long" {
  const info = owner.getState().taskInfo;
  const { text, skill } = promptFor(typed, info?.skillList ?? null, info?.skillPrompts === true && skillsOffered(info));
  onSkill(skill ?? null);
  const body = promptWithFiles(text, files);
  // With files the message keeps what was sent; the bubble draws the typed words and the files.
  const titleSource = skill !== undefined && !text ? "skill-only" as const : undefined;
  const display: PromptDisplay | undefined = files.length > 0 ? { text: composeWithFiles(typed, files), files: { typed, list: files }, titleSource }
    : skill === undefined ? undefined : { text: typed, titleSource };
  if (client.sendPrompt) return client.sendPrompt(body, display, skill, limit, promptId);
  if (hasPromptFileIds(files)) return false;
  const sent = client.send({ type: "prompt", text: body, ...(skill !== undefined && { skill }) });
  if (sent === true) owner.getState().addUser(display?.text ?? typed, undefined, undefined, undefined, display?.files, promptId, titleSource);
  return sent;
}

function SendFailed({ held, canRetry, send, onSent, files }: { held: string | null; canRetry: boolean; send: (typed: string, files: readonly AttachedFile[]) => boolean | "too_long"; onSent: () => void; files: readonly AttachedFile[] }) {
  const { t } = useTranslation();
  const aui = useAui();
  if (held === null) return null;
  const retry = () => {
    if (!canRetry) return;
    if (send(held, files) !== true) return;
    onSent();
    if (aui.composer().getState().text.trim() === held.trim()) aui.composer().setText("");
  };
  return (
    <div className="px-4 pb-2">
      <Notice role="alert" tone="bad" shape="card" action={<Button variant="secondary" size="sm" disabled={!canRetry} onClick={retry}>{t("chat.retry")}</Button>}>
        {t("chat.send_failed")}
      </Notice>
    </div>
  );
}

function CompactStatus({ interactive }: { interactive: boolean }) {
  const { t, i18n } = useTranslation();
  const running = useOwner((s) => activeCompact(s) !== null);
  const result = useOwner((s) => s.compactResult);
  const refusal = useOwner((s) => s.compactRefusal);
  // Once the page has given up reconnecting, nothing here can be told or stopped any more: the connection's own notice stands alone.
  const open = useOwner((s) => s.connection !== "terminal" && s.connection !== "failed" && s.stopped === null) && interactive;
  const code = refusal ?? result?.code;
  let words = "";
  const warn = code === "blocked" || code === "failed" || code === "unknown";
  if (code === "done" && result?.before !== undefined && result.after !== undefined) {
    const number = new Intl.NumberFormat(i18n.resolvedLanguage);
    words = result.after < result.before
      ? t("chat.compact_saved", { before: number.format(result.before), after: number.format(result.after) })
      : t("chat.compact_same");
  } else if (code === "busy") words = t("model.compact_wait");
  else if (code) words = t(`chat.compact_${code === "blocked" ? "failed" : code}`);
  return (
    <div role="status" data-compact-status className={open && (running || words) ? undefined : "sr-only"}>
      {open && (running
        ? <Notice className="mx-4 mb-1" tone="info" title={t("chat.compact_running")}>{t("chat.compact_running_body")}</Notice>
        : words && <div className={`px-4 pb-1 text-sm ${warn ? "text-warn" : "text-text2"}`}>{words}</div>)}
    </div>
  );
}

function StopGlyph() {
  return <svg aria-hidden="true" focusable="false" width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><rect width="12" height="12" rx="2" /></svg>;
}

/** Exact, attachment-free /compact has its own Send path, even when ordinary Send is unavailable. */
function CompactSend({ enabled, send, children }: { enabled: boolean; send: () => void; children: ReactNode }) {
  const { t } = useTranslation();
  const exact = useAuiState((s) => s.composer.text.trim() === "/compact");
  if (!enabled || !exact) return children;
  return <Button shape="round" onClick={send}><span className="sr-only">{t("chat.send")}</span><SendGlyph /></Button>;
}

/** Picture-only sends bypass the text-only composer primitive; legacy files still need words. */
function WordsNeeded({ needed, onPictureOnly, disabled, children }: { needed: boolean; onPictureOnly?: () => void; disabled?: boolean; children: ReactNode }) {
  const { t } = useTranslation();
  const empty = useAuiState((s) => s.composer.text.trim() === "");
  if (!needed || !empty) return children;
  if (onPictureOnly) return <Button shape="round" type="button" data-task-action="chat-send" disabled={disabled} onClick={onPictureOnly}>
    <span className="sr-only">{t("chat.send")}</span><SendGlyph />
  </Button>;
  return (
    <TipButton reason={t("home.reason.empty")} side="above-end" className={buttonClasses({ shape: "round" })}>
      <span className="sr-only">{t("chat.send")}</span>
      <SendGlyph />
    </TipButton>
  );
}

/** The prompts the bridge gave back (#559), each to copy, put back in the message box, or dismiss. */
function GivenBack({ composerId, restore, files, onFiles }: { composerId: string; restore: { current: ((text: string) => void) | null }; files: readonly AttachedFile[]; onFiles: (files: readonly AttachedFile[]) => void }) {
  const { t } = useTranslation();
  const notSent = useOwner((s) => s.notSent);
  const stopped = useOwner((s) => s.stopped !== null);
  const dismiss = useOwner((s) => s.dismissNotSent);
  const noWords = useAuiState((s) => s.composer.text.trim() === "");
  if (notSent.length === 0) return null;
  const toBox = () => document.getElementById(composerId)?.focus();
  return (
    <div data-given-back className="max-h-64 min-h-14 overflow-y-auto">
      {notSent.map((p) => {
        const failure = p.attachmentFailure;
        const readdFiles = !!p.files && hasPromptFileIds(p.files) && (stopped || p.written);
        const restoredFiles = failure?.rule === "gone" ? p.files?.map((file, index) =>
          file.id !== undefined && (failure.index === undefined || index === failure.index) ? { ...file, gone: true, preview: false } : file) : p.files;
        const reason = failure ? t(`notsent.file_${failure.rule}`) : p.written ? (stopped ? undefined : t("notsent.restarted_body")) : p.safety ? t("notsent.safety_body") : undefined;
        const body = failure?.index !== undefined && reason ? t("notsent.file_index", { number: failure.index + 1, reason }) : reason;
        return <NotSentCard key={p.id} id={`${composerId}-given-${p.id}`} text={p.text} files={p.files} written={p.written}
          body={body} readdFiles={readdFiles}
          boxEmpty={noWords && files.length === 0} filesOnly={noWords && files.length > 0}
          onPut={() => {
            restore.current?.(p.text);
            if (restoredFiles && !readdFiles) onFiles(restoredFiles);
            dismiss(p.id);
            toBox();
          }}
          onDismiss={() => { dismiss(p.id); toBox(); }} />;
      })}
    </div>
  );
}

/** Hands the composer to `onNew`, which runs outside the provider and must restore a lost draft. */
function DraftKeeper({ keep }: { keep: { current: ((text: string) => void) | null } }) {
  const aui = useAui();
  useEffect(() => {
    keep.current = (text) => aui.composer().setText(text);
    return () => {
      keep.current = null;
    };
  }, [aui, keep]);
  return null;
}

export function Chat({ client, composerId = "composer-input", interactive = true, visible = true, taskScoped = false, attachmentScope, previewToken, showStopHint = true, startFailed = false, bar, firstPrompt = null, firstPromptDisplay, firstPromptFailed = false, boxEmpty = true, firstPromptWritten = false, onPutFirstPrompt, onDismissFirstPrompt, firstPromptSent = false, firstPromptLevel = null, firstPromptMessage = null, onFirstPromptSent, onFirstPromptDone, onFirstPromptFailed, onFirstPromptEdited }: {
  client: Pick<Client, "send" | "sendPrompt" | "retry">;
  attachmentScope?: string;
  previewToken?: string;
  composerId?: string;
  interactive?: boolean;
  visible?: boolean;
  taskScoped?: boolean;
  showStopHint?: boolean;
  /** The task never started: an empty chat does not offer to help. */
  startFailed?: boolean;
  /** The chips under the message box (a task's locked folder and Safety, its model, Skills). */
  bar?: ReactNode;
  /** The message Home started this task with: sent once when the connection opens, or put back as a draft. */
  firstPrompt?: string | null;
  /** What the bubble and the "not sent" card show when it is not the sent text (an imported chat is context, never drawn). */
  firstPromptDisplay?: PromptDisplay;
  /** The task cannot take it (it failed to start): show it back in this box with a notice. */
  /** The bridge definitely did not take the message: the task's view shows it in a "Message not sent" card. */
  firstPromptFailed?: boolean;
  onFirstPromptFailed?: () => void;
  onFirstPromptEdited?: (text: string, display?: PromptDisplay) => void;
  /** The box "Put in message box" fills is Home's (a failed task cannot take messages): empty, and the action. */
  boxEmpty?: boolean;
  onPutFirstPrompt?: () => void;
  onDismissFirstPrompt?: () => void;
  /** The socket write happened: the card says "may not have received", never "not sent". */
  firstPromptWritten?: boolean;
  /** The socket took the message (it is not yet receipted). */
  firstPromptSent?: boolean;
  /** The level the task was started with: the loosest its first prompt may run at. */
  firstPromptLevel?: SafetyLevel | null;
  /** The store id of the user message this prompt became, so its receipt is read by id, never by text. */
  firstPromptMessage?: string | null;
  onFirstPromptSent?: (message: string | null) => void;
  /** The bridge's answer: "queued" (its `managed_prompt_queued` receipt, or the turn started) or "unknown" (no receipt). */
  onFirstPromptDone?: (receipt: "queued") => void;
}) {
  const { t } = useTranslation();
  const owner = useOwnerStore();
  const { messages, running, turnStartedAt, lastEnd, failure, stopped, error, connection, pendingApprovals, approvalStatus, asks, approvalOutcome, denied, stoppedByYou, answering, stopSent, steps, phase, turnSummary, turnOwner, helpers, showStepRequest } = useOwner((s) => s);
  const { models: offered } = useModelChoice();
  const last = messages[messages.length - 1];
  // Only the newest managed prompt is active: a late receipt for an older one just updates its bubble.
  let promptProgress: Message["promptStatus"];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.id.startsWith("m-")) continue;
    promptProgress = messages[i]?.promptStatus;
    if (promptProgress) break;
  }
  // A card means chela waits on the user, not that it is thinking; it needs a live, open, interactive task.
  const live = interactive && stopped === null && connection === "open";
  const cards = useMemo(() => (live ? asks : []), [live, asks]);
  // The predicate is shared with the tab marker (bridge/attention.ts) so the two cannot drift.
  const waiting = approvalWaiting({ stopped, connection, approvalStatus, running, pendingApprovals }, interactive);
  // The status line shows until the reply has text (an open ask shows it too, as "Waiting for your OK").
  const silent = running && turnStartedAt !== null && (!last || last.role !== "assistant" || (last.text === "" && last.preview === undefined));
  const turnLine = useMemo(() => (silent ? turnStatus({ steps, phase, waiting: waiting || cards.length > 0 }, t) : null), [silent, steps, phase, waiting, cards.length, t]);
  // An empty assistant placeholder would render an empty bubble: hide it unless the turn runs, has tool steps to show, or ended
  // without text (then it is marked incomplete and stays visible, so the end is never invisible).
  const shown = last && last.role === "assistant" && last.text === "" && last.preview === undefined && !last.incomplete && !running && steps.length === 0 ? messages.slice(0, -1) : messages;
  const waitingOnYou = waiting || cards.length > 0;
  const turn = useMemo<Turn>(() => ({ owner: turnOwner, steps, summary: turnSummary, running, since: turnStartedAt, status: turnLine, waiting: waitingOnYou, clean: lastEnd === "clean" }),
    [turnOwner, steps, turnSummary, running, turnStartedAt, turnLine, waitingOnYou, lastEnd]);
  // The helpers of the turn, for their cards in the steps and the Helpers pane's "Show in chat". A model this app lists reads by its name; any other id reads as sent.
  const taskModel = useOwner((s) => s.taskInfo?.model ?? null);
  const helpersView = useMemo<HelpersView>(() => ({
    helpers, request: showStepRequest, consume: () => owner.setState({ showStepRequest: null }),
    model: (id) => (id === null ? "—" : id === taskModel || offered.some((m) => m.id === id) ? modelLabel(id) : id),
  }), [helpers, showStepRequest, owner, taskModel, offered]);
  // A "Show in chat" nobody has consumed (the chat was not on screen) is dropped when the chat is left, so it does not fire on a later visit.
  useEffect(() => {
    if (!visible) owner.setState({ showStepRequest: null });
  }, [visible, owner]);
  // One polite region for progress: the category of the work, throttled; approvals and the turn's end have their own regions.
  const progress = useProgressAnnouncer(turnLine, running ? turnStartedAt : null);
  const preview = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.preview !== undefined) return { id: m.id, text: m.preview };
    }
    return null;
  }, [messages]);
  // The last message is the person's own: while a turn runs (a prompt queued mid-turn) its steps stand alone, and so does an ended turn's summary when no reply of its own is drawn.
  const standalone = last?.role === "user" && (running || ((turnSummary?.steps ?? 0) > 0 && !shown.some((m) => m.id === turnOwner)));

  const [toast, setToast] = useState<CopyResult | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>();
  const latestCopy = useRef(0);
  useEffect(() => () => clearTimeout(toastTimer.current), []);
  const beginCopy = useCallback(() => {
    const attempt = ++latestCopy.current;
    return (result: CopyResult) => {
      if (attempt !== latestCopy.current) return;
      clearTimeout(toastTimer.current);
      setToast(result);
      toastTimer.current = setTimeout(() => setToast(null), COPY_FEEDBACK_MS);
    };
  }, []);
  const { section } = useSection();
  const components = useMemo(() => ({
    UserMessage: () => <Bubble who="chat.you" taskScoped={taskScoped} beginCopy={beginCopy} previewToken={previewToken} />,
    AssistantMessage: () => <Bubble who="chat.chela" taskScoped={taskScoped} beginCopy={beginCopy} />,
  }), [taskScoped, beginCopy, previewToken]);
  // The files added in this task's composer; they stay until the message is sent.
  const taskFolder = useOwner((s) => s.taskInfo?.folder ?? null);
  const imageSupport = useOwner((s) => s.taskInfo?.pictures);
  const startModel = useOwner((s) => s.taskInfo?.switchFrom);
  const canPickPictureModel = startModel !== undefined && offered.some((m) => m.id !== taskModel && m.pictures === true && switchable(startModel, m.id));
  const openTaskModel = () => document.getElementById(composerId)?.closest("[data-composer]")
    ?.querySelector<HTMLButtonElement>('button[data-chip="task-model"][aria-haspopup="dialog"]')?.click();
  const [attachments, setAttachments] = useState<Attachments>(NO_ATTACHMENTS);
  const attach = useAttachments({ folder: taskFolder, value: attachments, onChange: setAttachments, active: visible && section === "tasks",
    scope: attachmentScope, imageSupport, modelName: taskModel ?? undefined, previewToken, onChooseModel: canPickPictureModel && interactive && !stopped && connection === "open" ? openTaskModel : undefined,
    disabled: !interactive || stopped !== null || connection !== "open" });
  /** Hand off the files, rather than deleting host data that a queued prompt still needs. */
  const releaseAttachments = () => { attach.forget(); setAttachments(NO_ATTACHMENTS); };
  const restoreDraft = useRef<((text: string) => void) | null>(null);
  // The listed skill the last message named, for the refusal line ("chela doesn't have the X skill"). A name chela listed: allowed on screen, never logged.
  const lastSkill = useRef<string | null>(null);
  // The text of the last prompt the socket refused, for "Retry". Held here only: never in the store, never logged (rule #21).
  const [failedPrompt, setFailedPrompt] = useState<string | null>(null);
  // The browser says there is no network: Send is refused (with its reason) and Enter keeps the draft. Stop still works.
  const online = useOnline();
  const onlineNow = useRef(online);
  onlineNow.current = online;
  // This task was to ask before commands and its chela cannot: nothing is sent to it while asking is still on.
  const { ask } = useSafetyChoice();
  const askBlocked = useOwner((s) => s.taskInfo?.askUnmet === true) && ask !== false;
  const askBlockedNow = useRef(false);
  askBlockedNow.current = askBlocked;
  // A Safety change is being made (#559): chela is starting again, so nothing is sent for that moment.
  const changingSafety = useOwner((s) => s.safety?.changing != null);
  const changingNow = useRef(false);
  changingNow.current = changingSafety;
  // chela waits on an OK this app cannot answer (a reconnect lost the request): the bridge still forwards an interrupt
  // to chela, so Stop is offered, as the status line says, even though no turn is running on this socket.
  const compactRequest = useOwner(activeCompact);
  const goalRequest = useOwner(activeGoal);
  const compacting = compactRequest !== null;
  const goalChanging = goalRequest !== null;
  const canCompact = useOwner((s) => s.taskInfo?.canCompact === true && s.stopped === null && s.connection !== "terminal") && interactive;
  const busy = running || waiting || compacting || goalChanging;
  const showStop = running || waiting || compacting;
  const convertShown = useReplyConverter(shown, convert);
  // Messages written while chela replies wait in the task's queue (bridge/queue.ts), never in chela.
  const queue = useQueue();
  const blocksCompact = (state: ReturnType<typeof owner.getState>, q: ReturnType<typeof queue.store.getState>) =>
    !interactive || !onlineNow.current || askBlockedNow.current || state.connection !== "open" || !state.compactReady || state.stopped !== null ||
    state.running || state.steerRequest !== null || q.steer !== null || activeCompact(state) !== null || activeGoal(state) !== null || approvalWaiting(state, true) || state.asks.length > 0 ||
    state.switching.length > 0 || q.applying !== null ||
    q.owed || q.items.length > 0 || state.messages.some((m) => !m.id.startsWith("m-") && (m.awaitingWrite || m.promptStatus === "pending" || m.promptStatus === "held")) ||
    !!(state.safety?.pending || state.safety?.changing || state.reportedSafety?.pending || state.reportedSafety?.changing || q.asked || (q.wanted && !q.failed));
  const queueState = useQueueState((q) => q);
  const state = owner.getState();
  const compactBlocked = blocksCompact(state, queueState);
  const hasSkill = (text: string) => {
    const info = owner.getState().taskInfo;
    return promptFor(text, info?.skillList ?? null, info?.skillPrompts === true && skillsOffered(info)).skill !== undefined;
  };
  const canSteer = (id: string) => interactive && online && !!steerCandidate(state, queueState, id, hasSkill);
  const steer = (id: string) => {
    if (interactive && onlineNow.current) queue.steer(id, hasSkill, client.send);
  };
  // Only the explicit Send/Enter paths below consume a typed /compact. If nothing was written,
  // leave the composer alone; a later result never puts text back or reissues the request.
  const startCompact = (): boolean => {
    const state = owner.getState();
    // A summary can run the person's own hooks: it is held where a message is.
    if (state.taskInfo?.canCompact !== true || askBlockedNow.current) { state.compactNotSent("unavailable"); return false; }
    if (blocksCompact(state, queue.store.getState())) { state.compactNotSent("busy"); return false; }
    const request = newRequest();
    if (client.send({ type: "compact", request }) === true) {
      state.noteCompact(request);
      return true;
    }
    state.compactNotSent("failed");
    return false;
  };
  // A message that would meet a Safety change on its way waits as well (bridge/queue.ts).
  const holding = useQueueState((q) => waitsItsTurn(busy, q) || (!changingSafety && !queue.goesNow()));
  // "After this reply" is said only when there is one: the line can also wait on a change with no reply running.
  const owedReply = useQueueState((q) => q.owed);
  const addLabel = running || waiting || owedReply ? "queue.add" : "queue.add_waiting";
  const [queueFull, setQueueFull] = useState(false);
  const waiting_count = useQueueState((q) => q.items.length);
  useEffect(() => { setQueueFull(false); }, [waiting_count]);
  /** Whether the words and files of a message fit one prompt; says why when they do not. */
  const fitsPrompt = (text: string, files: readonly AttachedFile[]): boolean => {
    const info = owner.getState().taskInfo;
    const body = promptWithFiles(promptFor(text, info?.skillList ?? null, info?.skillPrompts === true && skillsOffered(info)).text, files);
    if (promptWireBytes(wellFormed(body)) <= MAX_PROMPT_WIRE_BYTES &&
      promptWireBytes(wellFormed(composeWithFiles(text, files))) <= MAX_PROMPT_WIRE_BYTES) return true;
    owner.getState().fail("prompt_too_long");
    return false;
  };
  /** The same for an edited row: measured as the prompt that will be sent, which can hold more than the row shows. */
  const fits = (item: MessageItem, text: string) => {
    const edited = editedMessage(item, text);
    return edited !== null && fitsPrompt(edited.text, edited.files);
  };
  /** Adds what was written to the queue. False leaves it where it is, with the reason said. */
  const enqueue = (raw: string): boolean => {
    const text = raw.trim();
    if ((!text && !hasPromptFileIds(attach.files)) || attach.blocked || !onlineNow.current || askBlockedNow.current) return false;
    if (!fitsPrompt(text, attach.files)) return false;
    if (queue.add(text, attach.files) === "full") { setQueueFull(true); return false; }
    setFailedPrompt(null);
    owner.getState().clearCompactLine();
    releaseAttachments();
    return true;
  };
  /** How the queue writes and tells. Its functions change with each render, so they are read through a ref. */
  const outlet = useRef<Sender>(null!);
  const [sender] = useState<Sender>(() => ({
    message: (item) => outlet.current.message(item),
    model: (model) => outlet.current.model(model),
    safety: (command) => outlet.current.safety(command),
    get online() { return onlineNow.current; },
    get blocked() { return askBlockedNow.current; },
  }));
  /** The one way a message goes out from here: the queue writes it now, or keeps it in line. */
  const sendNow = (typed: string, files: readonly AttachedFile[]): boolean | "too_long" => {
    if (!typed.trim() && !hasPromptFileIds(files)) return false;
    if (files.some((file) => file.gone) || (imageSupport === false && files.some((file) => file.id !== undefined && file.width !== undefined && file.height !== undefined))) return false;
    if (!fitsPrompt(typed, files)) return "too_long";
    const result = queue.submit(typed, files, sender);
    if (result === "full") setQueueFull(true);
    // Only what the person sends now ends the summary's line: one that waited goes out by itself, before the line is read.
    if (result === "sent" || result === "waits") owner.getState().clearCompactLine();
    return result === "sent" || result === "waits";
  };
  const stagedFiles = hasPromptFileIds(attach.files);
  const attachmentsBlocked = attach.blocked;
  const sendPictureOnly = () => {
    if (attachmentsBlocked || !stagedFiles || !onlineNow.current || askBlockedNow.current || changingNow.current) return;
    const sent = sendNow("", attach.files);
    if (sent === true) { setFailedPrompt(null); releaseAttachments(); }
    else if (sent === false && queue.store.getState().items.length < MAX_QUEUED) {
      setFailedPrompt("");
      owner.getState().fail("send_failed");
    }
  };
  const runtime = useExternalStoreRuntime<Message>({
    messages: shown,
    isRunning: busy,
    isDisabled: stopped !== null || connection !== "open",
    convertMessage: convertShown,
    onNew: async (message) => {
      const raw = textOf(message);
      const text = raw.trim();
      if (!text) return;
      if (attachmentsBlocked || !onlineNow.current || askBlockedNow.current) {
        // assistant-ui clears the composer even when onNew rejects, so put the draft back.
        setTimeout(() => restoreDraft.current?.(raw), 0);
        throw new Error(attachmentsBlocked ? "attachments_blocked" : !onlineNow.current ? "offline" : "ask_unavailable");
      }
      // Sent as it is while chela starts again, it would be read by neither.
      const q = queue.store.getState();
      if (changingNow.current && !waitsItsTurn(busy, q)) {
        setTimeout(() => restoreDraft.current?.(raw), 0);
        throw new Error("changing_safety");
      }
      const sent = sendNow(text, attach.files);
      if (sent !== true) {
        // assistant-ui clears the composer even when onNew rejects, so put the draft back.
        setTimeout(() => restoreDraft.current?.(raw), 0);
        // A full line has said so already.
        if (queue.store.getState().items.length >= MAX_QUEUED) return;
        const reason = sent === "too_long" ? "prompt_too_long" : "send_failed";
        setFailedPrompt(reason === "send_failed" ? text : null);
        owner.getState().fail(reason);
        throw new Error(reason);
      }
      setFailedPrompt(null);
      releaseAttachments();
    },
    onCancel: async () => {
      // The queue is paused here too: with no turn shown (a lost approval) `noteStop` records nothing.
      if (client.send({ type: "interrupt" })) { owner.getState().noteStop(); queue.pause("stopped"); }
      else owner.getState().fail("interrupt_failed");
    },
  });

  // The first prompt of a task started from Home is the first in its queue, at the level the task was started with: it
  // goes out as every message does. The deck keeps its own copy, silently, until the bridge receipts it. Only a
  // definite failure (the socket was lost before the write; the task failed, is closing or is gone) shows it, as a
  // notice card. Nothing here ever writes into a composer.
  useEffect(() => {
    if (firstPrompt === null || firstPromptSent) return;
    if (firstPromptFailed) queue.dropFirst();
    else if (stopped !== null || connection === "terminal" || connection === "failed") onFirstPromptFailed?.();
    else {
      queue.addFirst(firstPrompt, firstPromptDisplay, firstPromptLevel);
      // In this same turn where nothing stands in its way.
      if (interactive) queue.step(sender);
    }
  }, [firstPrompt, firstPromptDisplay, firstPromptLevel, firstPromptSent, firstPromptFailed, connection, stopped, online, interactive, queue, sender, onFirstPromptFailed]);
  const firstWireText = (item: MessageItem) => promptWithFiles(item.text, item.files);
  const writeFirst = (item: MessageItem): string | null => {
    const display = item.first!.display;
    const text = firstWireText(item);
    const staged = hasPromptFileIds(item.files);
    const sent = client.sendPrompt ? client.sendPrompt(text, display, undefined, item.limit, item.promptId) : !staged && client.send({ type: "prompt", text });
    if (sent !== true) { onFirstPromptFailed?.(); return null; }
    if (client.sendPrompt) {
      const id = owner.getState().messages.at(-1)!.id;
      onFirstPromptSent?.(id);
      return id;
    }
    const id = owner.getState().addUser(display?.text ?? item.text, undefined, display?.note, display?.earlier, display?.files, item.promptId, display?.titleSource);
    onFirstPromptDone?.("queued");
    return id;
  };
  // The receipt is the exact-id `managed_prompt_queued`: the client marks that prompt's message "queued" (even after its
  // own timeout), and the message is found by its store id, never by text. A late receipt clears the copy and any card.
  // No receipt yet ("unknown") shows nothing.
  const status = firstPrompt === null || !firstPromptSent || firstPromptMessage === null ? null
    : messages.find((m) => m.id === firstPromptMessage)?.promptStatus ?? null;
  const firstReturned = useOwner((s) => firstPromptMessage !== null && s.notSent.some((p) => p.id === firstPromptMessage && p.attachmentFailure));
  useEffect(() => {
    if (firstPrompt === null) return;
    if (status === "queued" || firstReturned) onFirstPromptDone?.("queued");
  }, [status, firstReturned, firstPrompt, onFirstPromptDone]);

  // Polite one-shot announcement of how a reply ended; streamed chunks are never live.
  // It follows `lastEnd` (why the turn ended), never `running`, so an interrupted reply is not "finished".
  const [announce, setAnnounce] = useState("");
  useEffect(() => {
    setAnnounce(lastEnd === null ? "" : lastEnd === "failed" && failure
      ? t(`err.${failure}.title`) // the card's own title: the announcement cannot say more than the card
      : t(lastEnd === "clean" ? "chat.reply_done" : "chat.reply_interrupted"));
  }, [lastEnd, failure, t]);

  const everOpen = useRef(false);
  if (connection === "open") everOpen.current = true;
  // Status by exception (#467): nothing is said while all is well. A lost connection after it was open is a banner; the first connect keeps its short line.
  const reconnecting = interactive && stopped === null && everOpen.current && (connection === "closed" || connection === "connecting");
  const sendFailed = interactive && stopped === null ? failedPrompt : null;
  // Retry goes through the composer's own guards.
  const canChangeSafety = useOwner((s) => s.safety?.changeable === true);
  // The level in use, where nothing waits: turning asking off is then told to the chat as well.
  const settledLevel = useOwner((s) => (s.safety?.changeable && !s.safety.pending && !s.safety.changing ? s.safety.level : undefined));
  const askReason = useAskHeldReason(canChangeSafety);
  const askNoticeId = `${composerId}-ask`;
  const promptPending = messages.some((m) => !m.id.startsWith("m-") && m.promptStatus === "pending");
  const canRetry = connection === "open" && !holding && online && !askBlocked && !changingSafety && !promptPending;
  const note =
    queueFull ? t("queue.full", { max: MAX_QUEUED })
    : !interactive || stopped !== null ? null
      : connection !== "open" ? (reconnecting ? null : t(`status.${connection}`))
        : error && error !== "send_failed" ? t(`error.${error}${(error === "unknown_skill" || error === "skill_unreadable") && lastSkill.current === null ? "_unnamed" : ""}`, { code: error, name: lastSkill.current ?? "", defaultValue: t("error.unknown", { code: error }) }) : null;
  const conversation = useRef<HTMLDivElement>(null);
  const noteLine = useRef<HTMLParagraphElement>(null);
  // The log before an approval arrives: whether the person was following is judged from this, not from the layout
  // after the card and the message box changed the log's height.
  const lastViewKey = useRef<string | undefined>(undefined);
  const gapBeforeChange = useRef<number | null>(null);
  // A line that appears under the log (a refused skill, a skipped repeat) takes its height from the log. When the person was at the bottom,
  // the view stays there, so the message just sent and the line are both whole (at a small window the bubble would be cut in half).
  const noteShown = useRef(false);
  useLayoutEffect(() => {
    const view = conversation.current;
    const line = noteLine.current;
    // Only when the line goes from hidden to shown: a change of its words is not a new line.
    const appeared = !!note && !noteShown.current;
    noteShown.current = !!note;
    if (!appeared || !view || !line) return;
    const gap = view.scrollHeight - view.scrollTop - view.clientHeight;
    if (gap > 0 && gap <= line.offsetHeight + 32) view.scrollTop = view.scrollHeight;
  }, [note]);
  const statusLine = "px-4 pb-1 text-sm text-muted";
  // No card: either a reconnect lost the ask, or its id is one the app must never answer (#200).
  const lostAsk = waiting && cards.length === 0
    ? t(pendingApprovals.some((id) => !answerable(id)) ? "approval.unanswerable" : "approval.lost") : "";
  const liveOutcome = interactive && running && cards.length === 0 ? approvalOutcome : null;
  const outcome = interactive && !running && lastEnd !== null && denied && !stoppedByYou ? "denied" : liveOutcome;
  const endedStopped = interactive && stoppedByYou && !running;
  // Stop reached chela while the reply is still ending: say so at once, until the turn ends.
  const stopping = interactive && running && stopSent && cards.length === 0;

  // The status-only approval wait (a reconnect lost the ask, so no card) is its own status line, independent of `note`: an error or a failed Stop never hides it,
  // and it never hides them. It shows only for a live turn on an open socket (endTurn clears the ids otherwise).
  // Positive feedback only for a genuinely open, error-free connection with a live agent; never replaces
  // the stopped / error / retry text, and not a live region (the status lines above stay the only announcements).
  // Polite one-shot announcement per ask; focus never moves (the user may be typing).
  // Every new ask is announced with its own number in the turn, so two asks in a row never read as the same text;
  // when the shown card moves on to one announced earlier, that is announced too. Cleared when no card is left.
  const card = cards[0];
  // Match the inline card's precedence if Stop is pressed while an answer is in flight.
  const approvalProgress = card === undefined ? null : answering === card.id ? "sending" : stopSent ? "stopping" : null;
  const announced = useRef<{ ids: Set<string>; shown: string | null }>({ ids: new Set(), shown: null });
  const [askAnnounce, setAskAnnounce] = useState("");
  useEffect(() => {
    const seen = announced.current;
    if (!running) seen.ids.clear();
    const fresh = cards.filter((ask) => !seen.ids.has(ask.id));
    for (const ask of fresh) seen.ids.add(ask.id);
    const latest = fresh.at(-1);
    // The shown card moved on to an ask announced earlier: said even when a new ask arrives in the same update.
    const promoted = card !== undefined && card.id !== seen.shown && !fresh.includes(card);
    const parts: string[] = [];
    if (promoted) parts.push(t("approval.announce_next", { index: 1, total: cards.length, title: t(`approval.title.${card.kind}`) }));
    if (fresh.length > 1) {
      // Several asks in one update: one announcement that names how many, never just the last one.
      parts.push(t("approval.announce_many", {
        first: seen.ids.size - fresh.length + 1, last: seen.ids.size, count: fresh.length,
        title: t(`approval.title.${(card ?? latest!).kind}`),
      }));
    } else if (latest !== undefined) {
      parts.push(t("approval.announce", { n: seen.ids.size, title: t(`approval.title.${latest.kind}`) }));
    }
    if (parts.length > 0) setAskAnnounce(parts.join(" "));
    else if (card === undefined) setAskAnnounce("");
    seen.shown = card?.id ?? null;
  }, [cards, card, running, t]);
  const inputDisabled = !interactive || connection === "terminal";
  // The host answers every `set_model` with one `model_switch_result`; a socket that takes nothing says so here.
  const switchModel = useCallback((model: string) => {
    const request = newRequest();
    const sent = client.send({ type: "set_model", model, request });
    if (sent === true) owner.getState().noteSwitch(request, model);
    else owner.getState().switchNotSent(model);
  }, [client, owner]);
  const sendSafety = useCallback((command: UiCommand) => client.send(command) === true, [client]);
  // A change of model picked while messages wait takes its place in the line.
  const pickModel = useCallback((model: string) => { if (!queue.takeModel(model)) switchModel(model); }, [queue, switchModel]);
  // Safety is the queue's to ask for: a pick is remembered there until it is made.
  const pickSafety = useCallback((command: UiCommand | WithoutAsking) => {
    if (command.type === "without_asking") queue.withoutAsking(command.level, sendSafety);
    else if (command.type === "set_safety") queue.pick({ sandbox: command.sandbox, ask: command.ask }, sendSafety);
    else if (command.type === "cancel_safety") queue.cancel(sendSafety);
    else if (command.type === "dismiss_safety") return queue.dismiss(sendSafety);
    else {
      const state = owner.getState();
      const stops = command.type === "safety_now" && (state.running || activeCompact(state) !== null || activeGoal(state) !== null);
      const sent = sendSafety(command);
      // "Stop and change now" is a Stop: what waits is not sent by itself after it.
      if (sent && stops) queue.pause("stopped");
      return sent;
    }
    queue.step(sender);
    return true;
  }, [queue, sendSafety, owner, sender]);
  outlet.current = {
    message: (item) => {
      if (item.first) return writeFirst(item);
      return sendTyped(client, owner, item.text, (name) => { lastSkill.current = name; }, item.files, item.limit, item.promptId) === true ? owner.getState().messages.at(-1)?.id ?? "" : null;
    },
    model: switchModel,
    safety: sendSafety,
    online,
    blocked: askBlocked,
  };
  useQueueRunner(sender, interactive, online, askBlocked);
  const sendAgain = (message: Message) => {
    if (!canRetry) return;
    if (sendNow(message.files?.typed ?? message.text, message.files?.list ?? []) === true) setFailedPrompt(null);
  };
  // A waiting approval makes the composer compact (above). Focus on something it hides goes to the message box.
  const asked = card?.id;
  const viewKey = `${asked ?? ""}|${visible}`;
  if (lastViewKey.current !== viewKey) {
    const view = conversation.current;
    // A hidden chat has no height to judge by.
    gapBeforeChange.current = view && view.clientHeight > 0 ? view.scrollHeight - view.scrollTop - view.clientHeight : null;
    lastViewKey.current = viewKey;
  }
  useLayoutEffect(() => {
    if (asked === undefined) return;
    const active = document.activeElement;
    const box = document.getElementById(composerId);
    const root = box?.closest("[data-composer]");
    const hidden = active instanceof HTMLElement && (root?.querySelector("[data-attached] ul")?.contains(active) || root?.parentElement?.querySelector("[data-refusals]")?.contains(active));
    if (hidden) box?.focus();
  }, [asked, composerId]);
  // The ask whose command has been on the screen with Allow and Deny. Kept while the chat is hidden.
  const read = useRef<{ ask: string; command: string } | null>(null);
  // The command must be seen, never the buttons alone: the log stays at its end, unless that would push the command out of
  // view; then the command is at the top, its answers below it. Only for a log that was following the reply, not while the person searches.
  useEffect(() => {
    const view = conversation.current;
    if (asked === undefined || !view || !visible) return;
    const card = view.querySelector<HTMLElement>("[data-approval-card]");
    if (!card) return;
    const paddingBottom = parseFloat(getComputedStyle(view).paddingBottom || "0");
    const following = gapBeforeChange.current !== null
      ? gapBeforeChange.current <= paddingBottom + 32
      : view.scrollHeight - view.scrollTop - view.clientHeight <= card.offsetHeight + paddingBottom + 32;
    if (!following) return;
    let frame = 0;
    let last: number | null = null;
    // Where the card stood in the log when it was last placed.
    let stood = 0;
    let height = 0;
    // What the person opened or closed in the log outside the card.
    const opened = new Set<Element>();
    // Scroll anchoring would move the log for words drawn above the card, which reads as a scroll by hand. WebKit has
    // none; without it a scroll position that moved was moved by the person (or to the end).
    view.style.overflowAnchor = "none";
    const moved = () => last !== null && Math.abs(view.scrollTop - last) > 1;
    const atEnd = () => view.scrollHeight - view.scrollTop - view.clientHeight <= 1;
    const standing = () => card.getBoundingClientRect().top - view.getBoundingClientRect().top;
    const commandBox = () => card.querySelector<HTMLElement>("[data-command-box]");
    // How far the answers reach below the log: 0 or less when they are on the screen.
    const below = () => {
      const answers = card.querySelector("[data-approval-answers]")?.getBoundingClientRect();
      return answers ? answers.bottom - view.getBoundingClientRect().bottom : null;
    };
    // Something they opened is still open and has the card away from where it was placed.
    const pushed = () => Math.abs(standing() - stood) > 1 && [...opened].some((it) => it.isConnected && it.getAttribute("aria-expanded") === "true");
    const place = () => {
      // One a frame, and never put off: words still being drawn would otherwise keep it waiting.
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        // Scrolled by hand since: it is left where it was put.
        if (moved() && !atEnd()) return;
        // Pushed away by an opening, the log stays, unless it then shrinks over answers that were on the screen.
        const away = pushed();
        // Past the end is clamped to the end by the browser.
        if (!away) { opened.clear(); revealApproval(view, card); }
        const shrunk = height - view.clientHeight;
        // A command already read keeps its answers on the screen when the log gets shorter, but two lines of it stay.
        const hidden = below();
        const box = commandBox();
        const top = view.getBoundingClientRect().top;
        if (hidden !== null && hidden > 1 && (!away || hidden <= shrunk + 1) && read.current?.ask === asked && (!box || box.textContent === read.current.command)) {
          const most = box ? box.getBoundingClientRect().bottom - top - 48 : Infinity;
          view.scrollTop += Math.max(0, Math.min(hidden + 8, most));
        }
        // Read: the answers are on the screen, and the command with them unless this ask has none to show.
        if ((below() ?? 1) <= 1 && !card.hasAttribute("data-command-hidden")) {
          const shown = box?.getBoundingClientRect();
          if (!shown || shown.bottom - view.getBoundingClientRect().top >= Math.min(48, shown.height) - 1) {
            read.current = { ask: asked, command: box?.textContent ?? "" };
          }
        }
        last = view.scrollTop;
        height = view.clientHeight;
        if (!away) stood = standing();
      });
    };
    // What is drawn above the card moves it without changing the size of the log or the card.
    const drawn = () => {
      if (last === null) return;
      if (!moved()) { if (Math.abs(standing() - stood) > 1) place(); }
      // Content got shorter and the browser cut the position back to the new end: nobody scrolled.
      else if (view.scrollTop < last && atEnd()) last = view.scrollTop;
    };
    // Hide and Show are the person's own: the card is placed again. Something else
    // they open in the log is theirs to read.
    const toggled = (event: Event) => {
      const toggle = (event.target as Element).closest("[aria-expanded]");
      if (!toggle) return;
      // The card's own resize places it. Placed from here as well, WebKit can still move the log afterwards.
      if (card.contains(toggle)) { opened.clear(); last = null; return; }
      opened.add(toggle);
      // Looked at once it has drawn: an opening that did not move the card holds nothing.
      place();
    };
    view.addEventListener("click", toggled, true);
    place();
    const words = new MutationObserver(drawn);
    words.observe(view, { subtree: true, childList: true, characterData: true });
    const stop = () => {
      words.disconnect();
      view.removeEventListener("click", toggled, true);
      view.style.overflowAnchor = "";
      cancelAnimationFrame(frame);
    };
    if (typeof ResizeObserver === "undefined") return stop;
    const watch = new ResizeObserver(place);
    watch.observe(view);
    watch.observe(card);
    return () => { watch.disconnect(); stop(); };
  }, [asked, visible]);
  const composerProps = {
    onPaste: attach.paste,
    disabled: inputDisabled,
    // #259: Esc never stops the reply; Stop is the visible button.
    cancelOnEscape: false,
    rows: 1,
    // A long draft grows to six lines, then scrolls inside the box: it must never push the page past the window.
    maxRows: cards.length > 0 ? 2 : 6,
    placeholder: t(holding ? "queue.placeholder" : "chat.placeholder"),
    className: `min-h-[3rem] ${cards.length > 0 ? "max-h-[3.25rem]" : "max-h-[10rem] [@media(max-height:700px)]:max-h-24"} w-full resize-none overflow-y-auto bg-transparent px-2 py-1.5 text-sm placeholder:text-muted focus:outline-none forced-colors:focus:[outline-style:none]`,
  };

  return (
    <GoalProvider client={client} fallbackId={composerId}>
    <AssistantRuntimeProvider runtime={runtime}>
     <TurnContext.Provider value={turn}>
      <HelpersContext.Provider value={helpersView}>
      <PreviewContext.Provider value={preview}>
      <SkillsPickerProvider composerId={composerId} visible={visible}>
      <DraftKeeper keep={restoreDraft} />
      <FindProvider rootRef={conversation} composerId={composerId} visible={visible && section === "tasks"} messageIds={shown.map((m) => m.id)}>
        {(findBar, searching, findAnnouncement) => (
      <SwitchModelProvider send={pickModel}>
      <CompactContext.Provider value={canCompact ? { blocked: compactBlocked ? (askBlocked ? askReason : t("model.compact_wait")) : null, start: startCompact } : null}>
      <SafetyChangeProvider send={pickSafety}>
      <ThreadPrimitive.Root className="relative flex h-full flex-col">
        <DropOverlay attach={attach} />
        <h2 className="sr-only">{t("chat.log")}</h2>
        {findBar}
        <ThreadPrimitive.Viewport
          id={`${composerId}-log`}
          autoScroll={!searching}
          scrollToBottomOnRunStart={!searching}
          ref={conversation}
          tabIndex={0}
          role="log"
          aria-label={t("chat.log")}
          aria-live="off"
          aria-busy={running}
          className={`min-h-16 flex-1 overflow-y-auto px-4 pt-4 ${LOG_ROOM} focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2`}
        >
          {!startFailed && (
            <ThreadPrimitive.Empty>
              <div className="flex min-h-full flex-col items-center justify-center py-16 text-center">
                <h2 className="text-2xl font-semibold">{t("chat.empty_title")}</h2>
                <p className="mt-2 text-sm text-muted">{t("chat.empty")}</p>
              </div>
            </ThreadPrimitive.Empty>
          )}
          <ModelNotes after={null} />
          <SafetyNotes after={null} />
          <ThreadPrimitive.Messages components={components} />
          {/* One card at a time (#251): the oldest open ask, with how many wait behind it. Keyed by id, so the next
              ask is a fresh card that arms itself again before it takes a click. */}
          {card !== undefined && (
            <ApprovalCard key={card.id} ask={card} index={1} total={cards.length} client={client}
              className={standalone ? "mb-4" : ""} onFocusLost={() => document.getElementById(composerId)?.focus()} />
          )}
          {standalone && <TurnSteps steps={steps} summary={turnSummary} running={running} since={turnStartedAt} status={null} clean={lastEnd === "clean"} />}
          {stopped !== null && <AgentStopped taskScoped={taskScoped} showHint={showStopHint} />}
        </ThreadPrimitive.Viewport>
        {/* Following the reply stops when the person scrolls up (assistant-ui follows only from the bottom); this brings them back. */}
        <div className="relative h-0 self-center">
          <ThreadPrimitive.ScrollToBottom asChild>
            <Button variant="secondary" size="sm" className={`absolute ${JUMP_PILL_OFFSET} -translate-x-1/2 shadow-pop disabled:hidden`}>{t("chat.jump_latest")}</Button>
          </ThreadPrimitive.ScrollToBottom>
        </div>
        <p role="status" className={lostAsk ? statusLine : "sr-only"}>
          {lostAsk}
        </p>
        <p role="status" className="sr-only" data-turn-progress>{progress}</p>
        <HelperAnnouncer />
        {/* While the turn runs: how the last ask ended. The store clears it when the turn ends; a Deny then stays as
            the turn's result ("Not done" ✕), never ✓, unless the user's own Stop ended the turn. */}
        <p role="status" className={outcome ? statusLine : "sr-only"}>
          {outcome === "denied" && <span aria-hidden="true" className="mr-1.5 text-bad">✕</span>}
          {outcome ? t(`approval.outcome.${outcome}`) : ""}
        </p>
        <p role="status" className={stopping || endedStopped ? statusLine : "sr-only"}>
          {/* v6: a Stop is ■, never ✓. */}
          {stopping ? t("chat.stopping") : endedStopped && <><span aria-hidden="true" className="mr-1.5 text-text2">■</span>{t("chat.stopped_by_you")}</>}
        </p>
        {/* Everything that can stack above the queue and the box. When the window is short this part gives way and scrolls:
            the box and its buttons stay on the screen (#568). */}
        <div data-dock className="relative flex min-h-0 flex-col overflow-y-auto [&>*]:shrink-0">
        {firstPrompt !== null && firstPromptFailed && (
          <div className="min-h-14 overflow-y-auto">
            <NotSentCard id={`${composerId}-notsent`} text={firstPromptDisplay?.files?.typed ?? firstPromptDisplay?.text ?? firstPrompt} files={firstPromptDisplay?.files?.list}
              readdFiles={!!firstPromptDisplay?.files && hasPromptFileIds(firstPromptDisplay.files.list)} written={firstPromptWritten} boxEmpty={boxEmpty} boxElsewhere
              onPut={() => onPutFirstPrompt?.()} onDismiss={() => onDismissFirstPrompt?.()} />
          </div>
        )}
        {/* Always mounted, like the other live regions: the banner and the alert appear only when something is wrong. */}
        <div role="status">
          {reconnecting && (
            <Notice shape="strip" tone="warn" title={t("status.reconnecting")}>{t("status.reconnecting_body")}</Notice>
          )}
        </div>
        <GivenBack composerId={composerId} restore={restoreDraft} files={attach.files} onFiles={(files) => setAttachments({ folder: taskFolder, files })} />
        <SafetyStatus composer={composerId} compact={cards.length > 0} />
        {askBlocked && <div className="px-4 pb-2"><AskNotice id={askNoticeId} composer={composerId} changeable={canChangeSafety} level={settledLevel} /></div>}
        <ModelSwitchStatus canSend={canRetry} compact={cards.length > 0} onRetry={sendAgain} />
        <CompactStatus interactive={interactive} />
        <GoalLine interactive={interactive} />
        <SendFailed held={sendFailed} canRetry={canRetry} send={sendNow} onSent={() => { setFailedPrompt(null); releaseAttachments(); }} files={attach.files} />
        {/* Always mounted: a region that appears already filled is often not announced. */}
        <p ref={noteLine} role="status" className={note ? "px-4 pb-1 text-sm text-warn" : "sr-only"}>
          {note}
        </p>
        {interactive && connection === "failed" && stopped === null && (
          <div className="px-4 pb-2">
            <Button variant="secondary" onClick={(event) => {
              if (document.activeElement === event.currentTarget) conversation.current?.focus();
              client.retry();
            }}>
              {t("status.retry")}
            </Button>
          </div>
        )}
        <div aria-live="polite" className="sr-only">
          {announce}
        </div>
        <div aria-live="polite" className="sr-only">
          {askAnnounce}
        </div>
        {/* One pre-mounted region outside the busy log. Announce only the changed line, not both statuses again. */}
        <div role="status" aria-atomic="false" className="sr-only" data-testid="chat-progress">
          <div>{promptProgress && promptProgress !== "queued" ? t(`chat.prompt_${promptProgress}`) : ""}</div>
          <div>{approvalProgress ? t(`approval.${approvalProgress}`) : ""}</div>
        </div>
        {findAnnouncement}
        <div role="status" className={toast ? `mx-4 self-end rounded-md border border-line bg-raised px-2 py-1 text-xs ${toast === "failed" ? "text-warn" : "text-fg"}` : "sr-only"}>
          {toast === "copied" ? t("copy.copied") : toast === "failed" ? t("copy.failed") : ""}
        </div>
        {/* A waiting approval needs the room, so the refusals step aside until it is answered. */}
        <div data-refusals className={cards.length > 0 ? "hidden" : attach.refused ? "flex min-h-14 flex-col px-3" : undefined}><AttachNotices attach={attach} showModelWarning={false} /></div>
        </div>
        <QueuePanel composer={composerId} fits={fits} compact={cards.length > 0} steerId={queueState.steer?.rowId} canSteer={canSteer} onSteer={steer}
          onSave={(item) => {
            if (item.first) onFirstPromptEdited?.(firstWireText(item), item.first.display);
          }}
          onDiscard={({ first, fileIds }) => {
            if (first) onDismissFirstPrompt?.();
            if (!attachmentScope) return;
            for (const id of fileIds) {
              if (!attachments.files.some((file) => file.id === id)) void attachFiles(attachmentScope, { op: "remove", id });
            }
          }} />
        <ComposerPrimitive.Root data-composer className={`m-3 shrink-0 ${COMPOSER_BOX}`} onKeyDownCapture={(event) => {
          if (attachmentsBlocked && (event.target as HTMLElement).id === composerId && event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          if (stagedFiles && !inputDisabled && (event.target as HTMLElement).id === composerId && event.key === "Enter" && !event.shiftKey && !event.defaultPrevented && !event.nativeEvent.isComposing && event.keyCode !== 229 &&
            runtime.thread.composer.getState().text.trim() === "") {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) {
              if (holding) { if (enqueue("")) void runtime.thread.composer.setText(""); }
              else if (!busy && !promptPending) sendPictureOnly();
            }
            return;
          }
          if (!canCompact || inputDisabled || attachmentsBlocked || attach.files.length !== 0 || (event.target as HTMLElement).id !== composerId ||
            event.key !== "Enter" || event.shiftKey || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
            runtime.thread.composer.getState().text.trim() !== "/compact") return;
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat && startCompact()) void runtime.thread.composer.setText("");
        }} onKeyDown={(event) => {
          // While busy the library leaves Enter alone: here it adds the message to the queue instead.
          if (!busy || inputDisabled || event.key !== "Enter" || event.shiftKey || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
          if ((event.target as HTMLElement).id !== composerId) return;
          event.preventDefault();
          if (!event.repeat && enqueue(runtime.thread.composer.getState().text)) void runtime.thread.composer.setText("");
        }}>
          <FileChips attach={attach} compact={cards.length > 0} />
          {attach.available && (attach.outside || (attach.files.length > 0 && cards.length === 0)) && <ComposerAttachmentDivider />}
          <AttachmentModelWarning attach={attach} />
          <label htmlFor={composerId} className="sr-only">
            {t("chat.input_label")}
          </label>
          {composerId === "composer-input"
            ? <ComposerInput id="composer-input" {...composerProps} />
            : <ComposerInput id={composerId} {...composerProps} />}
          <div className="flex items-end gap-1.5">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"><AttachContext.Provider value={attach}>{bar}</AttachContext.Provider></div>
            <CompactSend enabled={canCompact && !inputDisabled && !attachmentsBlocked && attach.files.length === 0} send={() => {
              if (startCompact()) void runtime.thread.composer.setText("");
              document.getElementById(composerId)?.focus();
            }}>
            {!online || askBlocked || attachmentsBlocked || (changingSafety && !holding) ? (
              <TipButton reason={attach.outsideBlocked ? t("attach.outside_answer_first") : !online ? t("offline.send_reason") : attach.goneBlocked ? t("attach.gone_body") : attach.imageBlocked ? t("attach.image_unsupported") : changingSafety ? t("safety.change.changing") : askReason} aria-describedby={online && !attachmentsBlocked && !changingSafety ? askNoticeId : undefined} side="above-end" className={buttonClasses({ shape: "round" })}>
                <span className="sr-only">{t("chat.send")}</span>
                <SendGlyph />
              </TipButton>
            ) : holding ? (
              <WordsNeeded needed={!stagedFiles && attach.files.length > 0 && !inputDisabled}>
                <Button shape="round" disabled={inputDisabled} onClick={() => {
                  if (enqueue(runtime.thread.composer.getState().text)) void runtime.thread.composer.setText("");
                  document.getElementById(composerId)?.focus();
                }}>
                  <span className="sr-only">{t(addLabel)}</span>
                  <SendGlyph />
                </Button>
              </WordsNeeded>
            ) : !busy ? (
              <WordsNeeded needed={attach.files.length > 0 && !inputDisabled} onPictureOnly={stagedFiles ? sendPictureOnly : undefined} disabled={inputDisabled || promptPending}>
                <ComposerPrimitive.Send asChild disabled={inputDisabled || promptPending}>
                  <Button shape="round" data-task-action="chat-send">
                    <span className="sr-only">{t("chat.send")}</span>
                    <SendGlyph />
                  </Button>
                </ComposerPrimitive.Send>
              </WordsNeeded>
            ) : null}
            </CompactSend>
            {compactRequest !== null ? (
              <Button variant="secondary" shape="round" disabled={inputDisabled} onClick={() => {
                if (client.send({ type: "stop_compact", request: compactRequest })) queue.pause("stopped");
                else owner.getState().fail("interrupt_failed");
              }}>
                <span className="sr-only">{t("chat.interrupt")}</span>
                <StopGlyph />
              </Button>
            ) : showStop && (
              <ThreadPrimitive.If running>
                <ComposerPrimitive.Cancel asChild disabled={inputDisabled}>
                  <Button variant="secondary" shape="round">
                    <span className="sr-only">{t("chat.interrupt")}</span>
                    <StopGlyph />
                  </Button>
                </ComposerPrimitive.Cancel>
              </ThreadPrimitive.If>
            )}
          </div>
        </ComposerPrimitive.Root>
      </ThreadPrimitive.Root>
      </SafetyChangeProvider>
      </CompactContext.Provider>
      </SwitchModelProvider>
        )}
      </FindProvider>
      </SkillsPickerProvider>
      </PreviewContext.Provider>
      </HelpersContext.Provider>
     </TurnContext.Provider>
    </AssistantRuntimeProvider>
    </GoalProvider>
  );
}
