import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { useStore as useZustand } from "zustand";
import { useTranslation } from "react-i18next";
import { useAttentionNotify, taskForNotification } from "../bridge/attention-notify";
import { connect, TERMINAL_DRAIN_MS, type Client } from "../bridge/client";
import { canRereadChat, forgetChat, hasNativePicker, notifyLang, onNotificationClick } from "../bridge/desktop";
import type { BotsOutcome, CreateOptions, LinkStatus, Outcome, SaveResult } from "../bridge/manager-client";
import { type AllowAllFailed, type Bot, BOT_LIMIT, type ContinueFailed, type ManagedTask, type Revision, spoofable, type TaskId, type TaskPhase, taskSocket } from "../bridge/management";
import { createClosedTasks, NEVER_SENT, useClosedTasks, type ClosedTask } from "../bridge/closed-tasks";
import { OwnerContext, TaskOwner } from "../bridge/owner";
import { activeCompact, activeGoal, createTaskStore, markLastAssistant, savedMessages, type PromptDisplay, type TaskStore } from "../bridge/store";
import type { SafetyLevel } from "../protocol";
import { messagesHeld, messagesWaiting, queuedAsMessages, queueOf, type Queue } from "../bridge/queue";
import { newHistoryId } from "../bridge/chat-history";
import { newBotId } from "../bots/bot-id";
import { buildBotSetupPrompt, type BotAnswers } from "../bots/setup-prompt";
import { useSaveNotesClose } from "../bots/useSaveNotesClose";
import { buildContinue } from "../chat/continue-prompt";
import { attachFiles } from "../bridge/attach";
import { MAX_MANAGED_PROMPT_BYTES } from "../bridge/client";
import { promptWireBytes } from "../bridge/prompt-limit";
import { Chat } from "../chat/Chat";
import { iconButtonClasses } from "../ui/IconButton";
import { Notice } from "../ui/Notice";
import { Icon } from "../ui/icons";
import { TASK_TAB_LIST, taskTabClass } from "../ui/taskTab";
import { TipButton } from "../ui/Tooltip";
import { TaskView, useBotsSlot, useChatHistoryTab, useChangesRegistry, useNewTaskAction, useRecentRegistry, useSection, type RecentItem } from "./AppShell";
import { CloseWaitingDialog } from "./CloseWaiting";
import { BotForm, type BotDraft, type BotPresetDraft } from "./BotForm";
import { BotPresetPicker } from "./BotPresetPicker";
import { Bots, type BotRow } from "./Bots";
import { FolderBar } from "./FolderBar";
import { GoalProvider, useGoalEditor } from "./Goal";
import { type Confirmed, SkillsChip } from "./Composer";
import { TaskContextChip } from "./FolderChip";
import { NO_ATTACHMENTS, TaskAttachButton, type Attachments } from "./AttachFiles";
import { composeWithFiles, hasPromptFileIds, promptWithFiles, splitFiles } from "../chat/files-prompt";
import { MODEL_ERROR, basename, createErrorKey } from "./folder";
import { AllowAllIcon } from "./AllowAll";
import { ClosedTaskView } from "./ClosedTaskView";
import { Home, useLastActive } from "./Home";
import { TaskModelLabel } from "./ModelChip";
import { usePaletteTasks } from "./Palette";
import { usePreferences } from "./preferences";
import { useModelChoice } from "./model-choice";
import { useAskAvailable, useSafetyChoice, useSafetyMode, type SafetyChoice } from "./safety";
import { matchKey, shortcut } from "./shortcuts";
import { TaskMenu } from "./TaskMenu";
import { orderTasks, TaskLabelsProvider, useTaskLabels } from "./task-labels";
import { continueFolder as askContinueFolder } from "../bridge/chat-sources";
import { importedParts, unsafeName, unsafeTitle } from "./drawable";
import { useTaskNumbers } from "./taskNumbers";
import { hadMessagesBefore, rememberMessages } from "../bridge/open-chat";
import { StatusIcon, TaskReporter, tabState, useStateLabel, useTabTitle, type TaskReport, type TabState } from "./TaskStatus";
import { ChatHistoryContext, ChatHistoryStatus, ChatImportContext, useChatHistory } from "./chat-history";
import { useContinueChat } from "./continue-chat";
import { ImportChatNotice, useImportChat, useImportFound } from "./import-chat";
import { SaveChatNotice, useHasChat, useSaveChat } from "./save-chat";
import { Welcome } from "./Welcome";
import { Workspace } from "./Workspace";

type Open = (url: string, protocols: string[]) => WebSocket;
/** What a bot's task starts with (#356): its folder, Safety always workspace-write, and its model (used only while offered). */
type BotTarget = { folder: string; sandbox: "workspace-write"; model: string | null; botId: string };
const targetOf = (bot: Bot): BotTarget => ({ folder: bot.folder, sandbox: "workspace-write", model: bot.model, botId: bot.id });
/** A task that has not reported yet cannot be asked for a preview (its rows are not listed either). */
const noPreview = () => {};
const sameBot = (a: Bot | undefined, b: Bot) => a !== undefined && a.name === b.name && a.emoji === b.emoji && a.folder === b.folder && a.model === b.model;
const offline: Pick<Client, "send" | "retry"> = { send: () => false, retry: () => {} };
/** Gives AI services (drawn by TaskView) the selected task's store; with no task there is none. */
function VisibleTask({ store, children }: { store: TaskStore | null; children: ReactNode }) {
  // Always the same element type: swapping it when a task appears would remount every panel (and redial its socket).
  return <OwnerContext.Provider value={store}>{children}</OwnerContext.Provider>;
}

/** Background notifications for one task (#277): desktop only, and only with the saved toggle on. Renders nothing. */
function AttentionNotifier({ id, number, interactive }: { id: TaskId; number: number; interactive: boolean }) {
  const { i18n } = useTranslation();
  const enabled = usePreferences()?.notifications === true && hasNativePicker();
  useAttentionNotify({ enabled, number, taskId: id, interactive, lang: notifyLang(i18n.resolvedLanguage ?? i18n.language) });
  return null;
}

/** Phases in which a task will never open its socket (or is leaving), so a held first prompt cannot be sent. */
const DEFINITE_FAILURE: TaskPhase[] = ["failed", "failed_unconfirmed", "closing"];

/** What to say for an Allow all task that did not start: the reason the host could tell, else only that. */
const ALLOW_FAILED = { too_old: "allow.too_old", limited: "allow.limited" } as const;
function allowNotStarted(failed: AllowAllFailed[] | undefined, id: TaskId): string {
  const reason = failed?.find((one) => one.task === id)?.reason;
  return reason ? ALLOW_FAILED[reason] : "allow.not_started";
}

function startupFailed(phase: TaskPhase): boolean {
  return phase === "failed" || phase === "failed_unconfirmed";
}

const tailSeen = (s: ReturnType<TaskStore["getState"]>) => s.promptTail || s.stopped !== null;
// Once either path starts draining, the other uses the same boundary and deadline.
const tailWaits = new WeakMap<TaskStore, Promise<void>>();

/** The task menu with the goal item only for a live chat whose goal the engine proved supported. */
function PanelTaskMenu({ canGoal, ...props }: ComponentProps<typeof TaskMenu> & { canGoal: boolean }) {
  const openGoal = useGoalEditor();
  return <TaskMenu {...props} onGoal={canGoal && openGoal ? openGoal : undefined} />;
}

function waitForTail(store: TaskStore): Promise<void> | undefined {
  const state = store.getState();
  if (tailSeen(state)) return;
  const waiting = tailWaits.get(store);
  if (waiting) return waiting;
  const queue = queueOf(store).store.getState();
  if (!state.running && activeCompact(state) === null && activeGoal(state) === null && !queue.steer && !queue.owed && !state.messages.some((m) => m.awaitingWrite)) return;
  if (state.connection !== "open") {
    state.markMissed();
    return;
  }
  const wait = new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(deadline);
      unwatch();
      if (!tailSeen(store.getState())) store.getState().markMissed();
      resolve();
    };
    const unwatch = store.subscribe((s) => { if (s.connection !== "open" || tailSeen(s)) finish(); });
    const deadline = setTimeout(finish, TERMINAL_DRAIN_MS);
  });
  tailWaits.set(store, wait);
  return wait;
}

function Panel({ task, number, state, folder, kept, onHide, token, open, canSendPrompt, selected, initial, isBot, botName, closeReason, firstPrompt, firstPromptDisplay, firstPromptSent, firstPromptFailed, firstPromptWritten, firstPromptLevel, boxEmpty, allNotStarted, onPutFirstPrompt, onDismissFirstPrompt, firstPromptMessage, onFirstPromptSent, onFirstPromptDone, onFirstPromptFailed, onFirstPromptEdited, onClose, onVisible, onReport, onSaveChat, onStore }: {
  task: ManagedTask;
  /** The task's 1-based position, for the close button's name. */
  number: number;
  state: TabState;
  folder: string | null;
  onHide: () => void;
  token: string;
  open?: Open;
  canSendPrompt: () => boolean;
  selected: boolean;
  initial: boolean;
  /** This task was started with "Allow all" from this window: a failed start says that nothing else was tried. */
  /** The i18n key to show if this task does not start; null unless it was started with Allow all. */
  allNotStarted: string | null;
  /** This task belongs to a bot (#356): closing it first asks the bot to save its notes. */
  isBot: boolean;
  /** Why Close does nothing right now (null while it works), in the person's language. */
  closeReason: string | null;
  /** The bot's emoji and name as Home writes it, for a task started from a bot; null otherwise or when the name is not safe to draw. */
  botName: string | null;
  /** What Home started this task with, until the task has sent it (or given it back as a draft). */
  firstPrompt: string | null;
  /** What the bubble and the card show when it is not what is sent (Continue in chela). */
  firstPromptDisplay?: PromptDisplay;
  /** The task cannot take it: show it back in the composer with a notice. */
  firstPromptFailed: boolean;
  firstPromptWritten: boolean;
  boxEmpty: boolean;
  onPutFirstPrompt: () => void;
  onDismissFirstPrompt: () => void;
  onFirstPromptFailed: () => void;
  onFirstPromptEdited: (text: string, shown?: PromptDisplay) => void;
  firstPromptSent: boolean;
  firstPromptLevel?: SafetyLevel | null;
  firstPromptMessage: string | null;
  onFirstPromptSent: (message: string | null) => void;
  onFirstPromptDone: (receipt: "queued") => void;
  onClose: () => void;
  /** Reports this task's store while it is the selected one, so AI services can read the visible task. */
  onVisible: (update: (current: TaskStore | null) => TaskStore | null) => void;
  /** The app keeps closed chats, so one that looks empty after a reload can say where its messages are. */
  kept: boolean;
  /** Reports this task (null on unmount). Must be a stable callback. */
  onReport: (id: TaskId, report: TaskReport | null) => void;
  /** Saves this task's chat as a Markdown file (#346). */
  onSaveChat: (store: TaskStore, number: number) => void;
  /** Hands the deck this task's store, so its chat can be kept if the task is closed (#348). */
  onStore: (id: TaskId, store: TaskStore) => void;
}) {
  const { t } = useTranslation();
  const { section } = useSection();
  const tabTitle = useTabTitle();
  const { labels } = useTaskLabels();
  const [reopened] = useState(() => hadMessagesBefore(task.task));
  const [store] = useState(() => createTaskStore(reopened ? null : undefined));
  useLayoutEffect(() => { onStore(task.task, store); }, [onStore, task.task, store]);
  const messageCount = useZustand(store, (s) => s.messages.length);
  useEffect(() => { if (messageCount > 0) rememberMessages(task.task); }, [messageCount, task.task]);
  const [client, setClient] = useState<Client | null>(null);
  const notes = useSaveNotesClose({ client, store, isBot, closeReason, close: onClose });
  // Closing with messages waiting asks first: they are never sent.
  // One the bridge holds for a Safety change has not been written either.
  const inLine = useZustand(queueOf(store).store, (q) => messagesWaiting(q.items));
  const waiting = inLine + useZustand(store, messagesHeld);
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  if (leaving && waiting === 0) setLeaving(null);
  const closing = (run: () => void) => {
    const leave = () => { queueOf(store).pause("closing"); run(); };
    if (messagesWaiting(queueOf(store).store.getState().items) + messagesHeld(store.getState()) === 0) leave();
    else setLeaving(() => leave);
  };
  const active = useRef<Client | null>(null);
  const url = taskSocket(task.task);
  const ready = task.phase === "ready";
  const goal = useZustand(store, (s) => s.goal);
  const goalLive = useZustand(store, (s) => s.stopped === null && s.connection !== "terminal" && s.connection !== "failed");
  const goalMenu = ready && client !== null && goal !== null && goalLive;
  const composerId = initial ? "composer-input" : `composer-${task.task}`;
  useEffect(() => {
    if (!selected) return;
    onVisible(() => store);
    return () => onVisible((current) => (current === store ? null : current));
  }, [selected, store, onVisible]);
  // Socket identity outlives Ready and, if the management socket wins the race, the row itself.
  useLayoutEffect(() => () => {
    const client = active.current;
    const tail = waitForTail(store);
    if (tail && client) {
      client.halt();
      void tail.then(client.close);
    } else client?.close();
    active.current = null;
  }, [store, token, url, open]);
  useLayoutEffect(() => {
    if (task.phase === "stopped") {
      // The socket stays open for a preview until the task closes (the bridge ends it); it no longer redials.
      // No `agent_stopped` may have arrived (an abnormal disconnect): cancel any queued redial, keep an open socket.
      if (active.current) active.current.halt();
      else store.getState().setConnection("terminal");
    } else if (task.phase === "closing" || task.phase === "unconfirmed") {
      // The management phase disables sending, but disposition frames still arrive on the task socket.
      active.current?.halt();
    } else if (url && ready) {
      const { connection, stopped } = store.getState();
      if (!active.current && connection !== "terminal" && stopped === null) {
        // A socket this page took down earlier: what was said in between is not coming.
        if (connection === "closed") store.getState().markMissed();
        active.current = connect({ store, token, url, socket: open, stopReconnectOnAgentStop: true, canSendPrompt });
      }
      setClient(active.current);
    } else if (active.current) {
      active.current.close();
      active.current = null;
      store.getState().setConnection("closed");
      setClient(null);
    }
  }, [task.phase, ready, store, token, url, open, canSendPrompt]);

  const closeLabel = isBot ? t("bots.close_save", { number }) : t("tabs.close", { number });
  return (
    <div
      id={`panel-${task.task}`}
      aria-labelledby={`tab-${task.task}`}
      role="tabpanel"
      hidden={!selected}
      className={selected ? "flex min-h-0 flex-1 flex-col" : undefined}
    >
      <TaskOwner store={store}>
        <GoalProvider client={ready ? (client ?? offline) : offline} fallbackId={composerId}>
        <TaskReporter id={task.task} visible={selected && section === "tasks"} phase={task.phase}
          interactive={ready && client !== null} client={ready || task.phase === "stopped" ? client : null} onReport={onReport} />
        <AttentionNotifier id={task.task} number={number} interactive={ready && client !== null} />
        {/* The task's own header row: where it works and how much it may change, plus Close. */}
        <div className="flex min-h-[44px] shrink-0 items-center gap-2.5 border-b border-line px-5 py-1.5">
          <FolderBar />
          <div className="ms-auto flex shrink-0 items-center gap-1.5">
          {selected && section === "tasks" && <PanelTaskMenu id={task.task} title={tabTitle(number, folder, labels[task.task]?.name || null, true, botName)} state={state} onHide={onHide}
            canGoal={goalMenu} goalSet={goal?.state === "set"}
            onCloseNow={isBot ? () => closing(notes.closeNow) : undefined} closeNowReason={closeReason}
            onSaveChat={() => onSaveChat(store, number)} />}
          <TipButton data-task-action="close" aria-label={closeLabel} label={closeLabel}
            reason={notes.saving ? t("bots.saving_notes") : closeReason} side="below-end" onActivate={() => closing(notes.requestClose)}
            className={iconButtonClasses()}>
            <Icon name="x" size={14} />
          </TipButton>
          </div>
        </div>
        {startupFailed(task.phase) ? (
          // One notice says it: what happened, and why when the host could tell (only that part is new to a screen reader).
          <Notice shape="strip" tone="warn" data-start-failed="" title={allNotStarted ? t(`tabs.phase.${task.phase}`) : undefined}>
            {allNotStarted ? <span role="alert">{t(allNotStarted)}</span> : t(`tabs.phase.${task.phase}`)}
          </Notice>
        ) : task.phase !== "ready" && <p>{t(`tabs.phase.${task.phase}`)}</p>}
        {leaving && waiting > 0 && <CloseWaitingDialog count={waiting} onKeep={() => setLeaving(null)} onClose={() => { setLeaving(null); leaving(); }} />}
        {/* Mounted for good (a live region inserted already filled is often not announced); only its text comes and goes. */}
        <p role="status" className={notes.saving ? "shrink-0 px-5 py-1.5 text-sm text-muted" : "sr-only"}>{notes.saving ? t("bots.saving_notes") : ""}</p>
        {notes.notSaved && <p role="alert" className="shrink-0 px-5 py-1.5 text-sm text-warn">{t("bots.notes_not_saved")}</p>}
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,3fr)_minmax(0,2fr)] max-[720px]:grid-cols-1 max-[720px]:grid-rows-[minmax(18rem,3fr)_minmax(12rem,2fr)] max-[720px]:overflow-y-auto">
          <section className="flex min-h-0 flex-col">
            {kept && reopened && messageCount === 0 && !startupFailed(task.phase) && (
              <p className="m-0 shrink-0 px-4 pt-3 text-center text-13 text-muted" data-chat-reload-note>{t("chat.still_open")}</p>
            )}
            <div className="min-h-0 flex-1">
            <Chat
              client={ready ? (client ?? offline) : offline}
              composerId={composerId}
              interactive={ready && client !== null}
              visible={selected && section === "tasks"}
              taskScoped
              attachmentScope={`task:${task.task}`}
              previewToken={token}
              startFailed={startupFailed(task.phase)}
              showStopHint={ready || task.phase === "stopped"}
              bar={<><TaskContextChip /><TaskAttachButton /><SkillsChip /><TaskModelLabel /></>}
              firstPrompt={firstPrompt}
              firstPromptDisplay={firstPromptDisplay}
              firstPromptFailed={firstPromptFailed}
              firstPromptWritten={firstPromptWritten}
              boxEmpty={boxEmpty}
              onDismissFirstPrompt={onDismissFirstPrompt}
              onPutFirstPrompt={onPutFirstPrompt}
              onFirstPromptFailed={onFirstPromptFailed}
              onFirstPromptEdited={onFirstPromptEdited}
              firstPromptSent={firstPromptSent}
              firstPromptLevel={firstPromptLevel}
              firstPromptMessage={firstPromptMessage}
              onFirstPromptSent={onFirstPromptSent}
              onFirstPromptDone={onFirstPromptDone}
            />
            </div>
          </section>
          <Workspace client={ready ? client : null} />
        </div>
        </GoalProvider>
      </TaskOwner>
    </div>
  );
}

type Props = {
  tasks: ManagedTask[];
  token: string;
  open?: Open;
  connected: boolean;
  /** The management link's state; the bot form offers Try again when it is "failed" (#416). */
  link?: LinkStatus;
  /** Starts a new connection after the link gave up; absent when there is none (no Try again then). */
  retry?: () => void;
  /** A create or close is waiting for its result. */
  inFlight: boolean;
  /** A preferences save is waiting for its result; it never counts as a create result. */
  saving?: boolean;
  startupFailures: TaskId[];
  allowAllFailed?: AllowAllFailed[];
  /** Why chela refused to carry a kept chat on, for the latest ones. */
  continueFailed?: ContinueFailed[];
  pendingClose?: TaskId;
  acceptedCloses?: TaskId[];
  /** Send the create with the chosen folder (and Safety level, when the host has one); false when it could not be sent. */
  create: (options: CreateOptions) => boolean | void;
  /** The bridge's answer to the last command, and the work folders it offers. */
  outcome?: Outcome | null;
  recentFolders?: string[];
  /** The stored bots (#356); null or absent when the host cannot keep them (no bots UI then). */
  bots?: Bot[] | null;
  /** A bots save is waiting for its result; like a preferences save it never counts as a create result. */
  savingBots?: boolean;
  botsOutcome?: BotsOutcome | null;
  /** The revision of the snapshot `bots` came from: the `base` of a write built from it (#369). */
  botsRevision?: Revision | null;
  /** Counts snapshot frames; a bots save that ended `unknown` is settled by the first one after `botsUnknownAt` (#393). */
  snapshotSeq?: number;
  /** The `snapshotSeq` at the moment the bots outcome became `unknown`, captured by the manager. */
  botsUnknownAt?: number;
  /** Sends the full bot list (replace) fenced by `base`. Anything but "sent" means nothing went out. */
  saveBots?: (bots: Bot[], base: Revision | null | undefined) => SaveResult;
  close: (task: TaskId) => void;
  /** Rendered right after the strip (the management status line). */
  notice?: ReactNode;
};

export function ManagedDeck(props: Props) {
  const [reports, setReports] = useState<Record<TaskId, TaskReport>>({});
  const ids = useMemo(() => props.tasks.map((task) => task.task), [props.tasks]);
  return <TaskLabelsProvider ids={ids} reports={reports}><Deck {...props} reports={reports} setReports={setReports} /></TaskLabelsProvider>;
}

function Deck({ tasks, token, open, connected, link, retry, inFlight, saving = false, startupFailures, allowAllFailed, continueFailed, pendingClose, acceptedCloses, create: send, close, notice, outcome = null, recentFolders = [], bots = null, botsRevision, snapshotSeq = 0, botsUnknownAt, savingBots = false, botsOutcome = null, saveBots, reports, setReports }: Props & {
  reports: Record<TaskId, TaskReport>;
  setReports: React.Dispatch<React.SetStateAction<Record<TaskId, TaskReport>>>;
}) {
  const { t } = useTranslation();
  // The creates this page sent: only such a task has been followed since its first word (a page loaded again has not seen the rest).
  const mine = useRef(new Set<string>());
  const quitting = useRef(false);
  const canSendPrompt = useCallback(() => !quitting.current, []);
  const create = useCallback((options: CreateOptions) => canSendPrompt() && send({ ...options, onRequest: (request) => { mine.current.add(request); options.onRequest?.(request); } }), [send, canSendPrompt]);
  const { section, show, settingsTab } = useSection();
  const safetyMode = useSafetyMode();
  const { allowAll, setAllowAll, preset, ask } = useSafetyChoice();
  const askAvailable = useAskAvailable();
  const modelChoice = useModelChoice();
  const [visible, setVisible] = useState<TaskStore | null>(null);
  // Home's draft, folder and the answer to its last create live here, so leaving Home and coming back keeps them.
  const [draft, setDraft] = useState("");
  const [homeFiles, setHomeFiles] = useState<Attachments>(NO_ATTACHMENTS);
  const [homeAttachmentScopes, setHomeAttachmentScopes] = useState<Record<string, string>>({});
  // Which message Home's files are for; kept here because Home is unmounted while a task is on screen.
  const homeMessage = useRef(0);
  const [pickedFolder, setPickedFolder] = useState<string | null>(null);
  // Continue in chela on an imported chat starts in the folder that chat was started in. `folder` is what the person picked on that chat's page (or
  // null after the bridge refused the chat's own folder), which then wins over it; without an entry the chat's folder is the default.
  const [chatFolders, setChatFolders] = useState<Record<TaskId, { chip: string | null; outsideHome: boolean }>>({});
  const asked = useRef(new Set<TaskId>());
  const [continueFolder, setContinueFolder] = useState<{ row: TaskId; folder: string | null } | null>(null);
  const [homeError, setHomeError] = useState<string | null>(null);
  // Remove's own line, so its outcome and another line (an edit closed because its bot went) can show together.
  const [removeNotice, setRemoveNotice] = useState<string | null>(null);
  // The message Home sent with a create; once the new task appears it becomes that task's first prompt.
  const sending = useRef<string | null>(null);
  // Copying an earlier chat to a new task keeps its title, not the follow-up request.
  const sendingTitle = useRef<string | null | undefined>(undefined);
  // Kept rows do not record whether their name was given by a person. Inherit it for display only, including a kept absence.
  const [inheritedTitles, setInheritedTitles] = useState<Partial<Record<TaskId, string | null>>>({});
  // Continue in chela sends the earlier chat as context but shows only the follow-up in the new bubble.
  const sendingShown = useRef<PromptDisplay | undefined>(undefined);
  const sendingLevel = useRef<SafetyLevel | null>(null);
  // The bot that message was started for (#356), so the new task can show it.
  const sendingBot = useRef<string | null>(null);
  const [botByTask, setBotByTask] = useState<Record<TaskId, string>>({});
  // The folder (its name only) each create was started in, by the create's request id (Welcome and Home alike), so two
  // overlapping starts can never take each other's. A task row that carries the request takes it into `folderByTask` (#368).
  const startFolders = useRef(new Map<string, string>());
  const [folderByTask, setFolderByTask] = useState<Record<TaskId, string>>({});
  // A task keeps its number while the app runs (#368); the tab order is a separate matter.
  const [keptNumbers, setKeptNumbers] = useState<Record<TaskId, number>>({});
  const numberOf = useTaskNumbers(tasks, keptNumbers);
  // Held per task, owned by that task id and nothing else: a later create, or any draft, can never overwrite it.
  // `sent`: the task's socket took it (written, not yet receipted). `failed`: no receipt will come: shown as a card, as
  // "not sent" when it was never written, or as "may not have been received" when it was. A held copy never blocks Home.
  type Held = { text: string; shown?: PromptDisplay; /** The level the task was asked to start with. */ level: SafetyLevel | null; sent?: boolean; failed?: boolean; message?: string | null };
  const [held, setHeld] = useState<Record<string, Held>>({});
  const heldNow = useRef(held);
  heldNow.current = held;
  const patchHeld = (task: string, patch: (now: Held) => Held | null) => setHeld((all) => {
    const now = all[task];
    if (!now) return all;
    const next = patch(now);
    if (next === now) return all;
    const rest = Object.fromEntries(Object.entries(all).filter(([id]) => id !== task));
    return next === null ? rest : { ...rest, [task]: next };
  });
  // A held first message may be under edit in its task's queue. Kept past the row: the task can be gone before the card is made.
  const queues = useRef(new Map<string, Queue>());
  // The one way a held copy fails: a copy never written takes the words as last typed with it. One given back and still
  // in the line was never taken by chela, so it counts as never written.
  const failHeld = (task: string) => {
    const queue = queues.current.get(task);
    const edited = queue?.unsavedFirst();
    const line = queue?.store.getState();
    const back = line?.items.some((item) => item.kind === "message" && !!item.first && item.bounced === true && !item.uncertainSteer && line.steer?.rowId !== item.id) === true;
    patchHeld(task, (now) => {
      if (now.failed) return now;
      const sent = now.sent === true && !back;
      return { ...now, failed: true, sent, ...(edited && !sent && { text: promptWithFiles(edited.text, edited.files), shown: edited.first?.display }) };
    });
  };
  // Taking away the card of a first message frees its stored files only where it was never written. A copy not failed
  // is the queue's: removing its row frees them there.
  const dropHeld = (task: string) => {
    const copy = held[task];
    if (copy?.failed && !copy.sent) {
      const inBox = new Set(homeFiles.files.flatMap((file) => (file.gone ? [] : [file.id])));
      for (const { id, gone } of copy.shown?.files?.list ?? []) {
        if (id !== undefined && !gone && !inBox.has(id)) void attachFiles(`task:${task}`, { op: "remove", id });
      }
    }
    patchHeld(task, () => null);
  };
  // The request id of the create Home sent: the new task is the row that carries it, never "the next unseen task".
  const homeRequest = useRef<string | null>(null);
  // The chat a Continue create was sent from (set for the one create in flight), so a late refusal is shown only while that chat is on screen.
  const pendingContinueRow = useRef<TaskId | null>(null);
  const continueFrom = useRef<TaskId | null>(null);
  const viewingNow = useRef<TaskId | null>(null);
  // The tasks list as it was when the bridge accepted Home's create: a later list without the new task releases the wait.
  const acceptedAt = useRef<ManagedTask[] | null>(null);
  const [homeSending, setHomeSending] = useState(false);
  // Home's create in flight was "Allow all"; and the tasks that came from one, to say so if one fails to start.
  const sendingAll = useRef(false);
  const [startedAll, setStartedAll] = useState<TaskId[]>([]);
  // A model refusal that arrives while Home is not on screen (the Welcome started the task) is shown here instead.
  const [modelRefusedClosed, setModelRefusedClosed] = useState(false);
  const wasInFlight = useRef(false);
  // Set when this deck sent a create, so only that create's result can raise the refusal notice.
  const createSent = useRef(false);
  // New task and Close wait for any command, a preferences save included (one command at a time).
  const busy = inFlight || saving || savingBots;
  // Per-task report (attention, tab state, changed files, folder), sent by each Panel. A stable callback that skips unchanged values, so a report never re-renders every Panel.
  const { labels } = useTaskLabels();
  const onReport = useCallback((id: TaskId, next: TaskReport | null) => {
    setReports((all) => {
      const now = all[id];
      if (next === null) {
        if (!now) return all;
        const copy = { ...all };
        delete copy[id];
        return copy;
      }
      if (now && now.attention === next.attention && now.unseen === next.unseen && now.unseenReply === next.unseenReply && now.state === next.state && now.changes === next.changes && now.folder === next.folder && now.known === next.known && now.data === next.data && now.firstTitle === next.firstTitle && now.historyId === next.historyId && now.observedAt === next.observedAt && now.lastReply === next.lastReply && now.replyAt === next.replyAt && now.readOnly === next.readOnly && now.allowAll === next.allowAll && now.preview === next.preview && now.openPreview === next.openPreview) return all;
      return { ...all, [id]: next };
    });
  }, [setReports]);
  const attentionOf = (id: TaskId) => reports[id]?.attention ?? null;
  // Until the task's own info arrives (no report, or one without it) the tab shows the folder it was started in; from then on
  // the report is the only word, and a folder it suppressed stays hidden (never the provisional alias).
  const folderOf = useCallback((id: TaskId): string | null => {
    const report = reports[id];
    return report?.known ? report.folder : folderByTask[id] ?? null;
  }, [reports, folderByTask]);
  // A task started from a bot is named by the bot in its tab, like Home; a name the person gave it wins (#366).
  const botNameOf = useCallback((id: TaskId): string | null => {
    const bot = bots?.find((candidate) => candidate.id === botByTask[id]);
    return bot && !unsafeName(bot.name) ? t("bots.task_suffix", { emoji: bot.emoji, name: bot.name }) : null;
  }, [bots, botByTask, t]);
  const stateLabel = useStateLabel();
  const tabTitle = useTabTitle();
  const { headerSlot } = useSection();
  // Each open task's changed files, in tab order: the rail badge and the Changes screen read this one registry.
  useChangesRegistry(useMemo(() => tasks.map((task) => {
    const report = reports[task.task];
    return { id: task.task, number: numberOf(task.task), folder: folderOf(task.task), name: labels[task.task]?.name ?? null, bot: botNameOf(task.task), state: report?.state ?? tabState({ phase: task.phase, stopped: false, attention: null, running: false, lastEnd: null }), changes: report?.data ?? null, readOnly: report?.readOnly ?? false, allowAll: report?.allowAll ?? false, preview: report?.preview ?? null, openPreview: report?.openPreview ?? noPreview };
  }), [tasks, reports, labels, folderOf, botNameOf, numberOf]));
  const [requested, setRequested] = useState<TaskId | null>(null);
  // "Continue this chat": the request of the task still starting behind the chat's page. It is not shown by itself.
  const [carrying, setCarrying] = useState<string | null>(null);
  const current = tasks.find((task) => task.task === requested && (section === "tasks" || !labels[task.task]?.hidden))
    ?? tasks.find((task) => !labels[task.task]?.hidden && (carrying === null || task.request !== carrying));
  const ordered = orderTasks(tasks, labels);
  const displayed = ordered.filter((task) => !labels[task.task]?.hidden || task === current);
  const moveHomeAfterHide = () => {
    flushSync(() => { setRequested(null); show("home"); });
    document.getElementById("home-tasks-title")?.focus();
  };
  const exitUnconfirmed = current?.phase === "unconfirmed" || current?.phase === "failed_unconfirmed";
  const empty = useRef<HTMLDivElement>(null);
  const newTask = useRef<HTMLButtonElement>(null);
  const usable = (button: HTMLElement | null) => button !== null && button.getAttribute("aria-disabled") !== "true";
  const lastFocus = useRef<HTMLElement | null>(null);
  const previousSnapshot = useRef<{ tasks: ManagedTask[]; failures: TaskId[] }>({ tasks: [], failures: [] });
  const [failedNotices, setFailedNotices] = useState<TaskId[]>([]);
  const [removal, setRemoval] = useState({ sequence: 0, closed: 0, unlisted: 0 });
  const deferredRemoval = useRef<ManagedTask | undefined>(undefined);
  // Closed tasks of this session (#348), memory only. `stores` and `meta` remember what a task looked like while open: by the
  // time the list drops it, its panel, report and label are already gone.
  const protectedChats = useRef<ReadonlySet<string>>(new Set());
  const [closedTasks] = useState(() => createClosedTasks(() => protectedChats.current));
  const closedList = useClosedTasks(closedTasks);
  const stores = useRef(new Map<TaskId, TaskStore>());
  const meta = useRef(new Map<TaskId, { number: number; name?: string | null; inheritedTitle?: string | null; folder: string | null; bot: string | null; request: string | null }>());
  // The history id a task carries on: set by "Continue this chat" before the task's own info says it.
  const carriedBy = useRef<(id: TaskId) => string | undefined>(() => undefined);
  tasks.forEach((task) => { meta.current.set(task.task, { number: numberOf(task.task), name: labels[task.task]?.name, inheritedTitle: inheritedTitles[task.task], folder: folderOf(task.task), bot: botNameOf(task.task), request: task.request }); });
  // Where the desktop offers it (#483), closed tasks and imported chats are also kept in a user-only folder: when a task closes, when a chat
  // is imported or refreshed, and at Quit.
  const history = useChatHistory({ closedTasks });
  const { closeTask: closeHistoryTask, imported: importedHistory, refreshed: refreshedHistory, quit: quitHistory, label: labelHistoryTask } = history;
  // The desktop keeps a safety copy of each open chat (#488) and is told the task's number and name once it has them (best effort).
  const syncLabel = useCallback((id: TaskId) => {
    const historyId = stores.current.get(id)?.getState().taskInfo?.historyId;
    const info = meta.current.get(id);
    if (historyId !== undefined && info) labelHistoryTask(historyId, info.number, info.name ?? null);
  }, [labelHistoryTask]);
  const onStore = useCallback((id: TaskId, store: TaskStore) => {
    stores.current.set(id, store);
    queues.current.set(id, queueOf(store));
    // The id arrives with the task's first `task_info`; the label goes out then, and again when the name changes (the effect below).
    let announced = false;
    store.subscribe(() => {
      if (announced || store.getState().taskInfo?.historyId === undefined) return;
      announced = true;
      syncLabel(id);
    });
  }, [syncLabel]);
  useEffect(() => { tasks.forEach((task) => syncLabel(task.task)); }, [tasks, labels, keptNumbers, syncLabel]);
  // What a task looked like while open, as the close path needs it. Closed mid-turn: the reply being written is cut off, and says so like any
  // other interrupted reply.
  const drainingCloses = useRef(new Set<TaskId>());
  const closedInputOf = useCallback((id: TaskId) => {
    const store = stores.current.get(id);
    const info = meta.current.get(id);
    if (!store || !info) return null;
    const { messages, firstTitle, running, failure, taskInfo, notSent, missed, unsurePromptIds } = store.getState();
    const { request, ...shown } = info;
    // The id the desktop's safety copy of this chat is kept under, so the saved chat and the copy are one (#488).
    const historyId = carriedBy.current(id) ?? taskInfo?.historyId;
    const waiting = queuedAsMessages(store);
    // A Home prompt handed to a task that is still starting is held outside the regular queue.
    const first = quitting.current ? heldNow.current[id] : undefined;
    if (first && !first.sent) waiting.unshift({ id: "waiting-first", role: "user", text: first.shown?.text ?? first.text, ...NEVER_SENT });
    return {
      id, ...shown, name: shown.name ?? null, nameReset: shown.name === null, firstTitle, ...(historyId !== undefined && { historyId }),
      messages: [...savedMessages({ notSent, messages: running ? markLastAssistant(messages, failure === null, failure ?? undefined) : messages }), ...waiting],
      whole: request !== null && mine.current.has(request) && !missed &&
        !queueOf(store).store.getState().items.some((item) => item.kind === "message" && item.uncertainSteer !== undefined) &&
        !queueOf(store).store.getState().steer,
      unsurePromptIds,
    };
  }, []);
  // The native hook runs only after any confirmation and commits to exit, even if saving fails.
  const openTasksRef = useRef(tasks);
  openTasksRef.current = tasks;
  useEffect(() => {
    const w = window as unknown as { __chelaQuitSave?: () => void };
    w.__chelaQuitSave = () => {
      if (quitting.current) return;
      quitting.current = true;
      const ids = new Set([...openTasksRef.current.map((task) => task.task), ...drainingCloses.current]);
      const tails = [...ids].flatMap((id) => {
        const store = stores.current.get(id);
        if (!store) return [];
        queueOf(store).pause("closing");
        return waitForTail(store) ?? [];
      });
      void Promise.all(tails).then(() => quitHistory([...ids].flatMap((id) => closedInputOf(id) ?? [])));
    };
    return () => { delete w.__chelaQuitSave; };
  }, [closedInputOf, quitHistory]);
  const [viewing, setViewing] = useState<TaskId | null>(null);
  viewingNow.current = viewing;
  // "Continue this chat": chela carries the viewed chat on. The task is shown once it can take a message.
  const [wantsComposer, setWantsComposer] = useState<TaskId | null>(null);
  const startContinue = useCallback((options: Pick<CreateOptions, "continueChat" | "onRequest">) => {
    // The app's usual choices for a new task; an earlier "Allow all" is never brought back.
    const sent = create({
      ...options,
      ...(safetyMode === "choose" && { sandbox: preset }),
      ...(modelChoice.sendId !== null && { model: modelChoice.sendId }),
      ...(askAvailable !== undefined && ask !== null && { askCommands: ask }),
    }) !== false;
    if (sent) createSent.current = true;
    return sent;
  }, [create, safetyMode, preset, modelChoice.sendId, askAvailable, ask]);
  const onContinueChip = useCallback((row: TaskId, chip: string | null, outsideHome: boolean) => setChatFolders((all) =>
    all[row]?.chip === chip && all[row]?.outsideHome === outsideHome ? all : { ...all, [row]: { chip, outsideHome } }), []);
  const onContinueTask = useCallback((id: TaskId, folder: string | null, kept: { number: number; name: string | null }) => {
    if (folder !== null && !spoofable(folder)) setFolderByTask((all) => ({ ...all, [id]: basename(folder) }));
    if (kept.number > 0) setKeptNumbers((all) => (all[id] === kept.number ? all : { ...all, [id]: kept.number }));
    setInheritedTitles((all) => ({ ...all, [id]: kept.name !== null && !unsafeTitle(kept.name) ? kept.name : null }));
  }, []);
  const onContinueReady = useCallback((id: TaskId, row: TaskId) => {
    setCarrying(null);
    // Only for someone still looking at the chat they pressed it on.
    if (viewingNow.current !== row) return;
    setWantsComposer(id);
    setViewing(null);
    setRequested(id);
    show("tasks");
  }, [show]);
  // Said wherever the person is, without moving them or their focus, until they are back on that chat.
  const [continueAway, setContinueAway] = useState<{ row: TaskId; key: string } | null>(null);
  const onContinueError = useCallback((key: string, row: TaskId) => {
    if (viewingNow.current === row) return;
    if (key === "resume.not_continued") setContinueAway({ row, key }); else setHomeError(key);
  }, []);
  // Gone on the chat it is about, and with that chat's row (Clear chat history).
  useEffect(() => { setContinueAway((now) => (now !== null && (now.row === viewing || !closedList.some((row) => row.id === now.row)) ? null : now)); }, [viewing, closedList]);
  const resume = useContinueChat({
    viewed: closedList.find((row) => row.id === viewing) ?? null, kept: history.kept, tasks, inFlight, outcome, failed: continueFailed,
    connected, busy, stores: stores.current, create: startContinue, onHold: setCarrying, onChip: onContinueChip, onTask: onContinueTask, onReady: onContinueReady, onStartError: onContinueError,
  });
  carriedBy.current = resume.historyOf;
  protectedChats.current = resume.open;
  // A chat that is open again is that task, not also an Earlier chat.
  const listedClosed = resume.open.size === 0 ? closedList : closedList.filter((row) => row.historyId === undefined || !resume.open.has(row.historyId));
  useEffect(() => {
    if (wantsComposer === null) return;
    // A move to another task gives the wish up.
    if (section !== "tasks" || current?.task !== wantsComposer) { setWantsComposer(null); return; }
    // The box can be used only once its task is connected, which the deck is not told about: watch the box itself.
    const take = () => {
      const box = document.getElementById(`composer-${wantsComposer}`) as HTMLTextAreaElement | null;
      if (!box || box.disabled) return;
      // Never taken from somewhere the person has since moved to.
      const at = document.activeElement;
      if (at === null || at === document.body || at.id === `tab-${wantsComposer}`) box.focus();
      watch.disconnect();
      setWantsComposer(null);
    };
    const watch = new MutationObserver(take);
    watch.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled"] });
    take();
    return () => watch.disconnect();
  }, [wantsComposer, section, current?.task]);
  const homeOn = section === "home" || (section === "tasks" && !current);
  const homeOnRef = useRef(false);
  homeOnRef.current = homeOn;
  // A closed task's view belongs to Home: leaving Home (a task tab, Settings, ...) ends it.
  useEffect(() => { if (!homeOn) setViewing(null); }, [homeOn]);
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const sectionRef = useRef(section);
  sectionRef.current = section;
  // Chats restored at this launch (#547): the app starts on Home that one time, so the banner is on the first screen. Only while the person is
  // still on the start screen (they may already have moved on), and only once; a normal launch has nothing restored and is unchanged.
  const startedOnHome = useRef(false);
  // "Still untouched": no key or pointer press since the page opened, no message in any task and no draft on Home. A late result
  // never pulls the person out of a task they have already started.
  const touched = useRef(false);
  useEffect(() => {
    const mark = () => { touched.current = true; };
    document.addEventListener("keydown", mark, true);
    document.addEventListener("pointerdown", mark, true);
    return () => { document.removeEventListener("keydown", mark, true); document.removeEventListener("pointerdown", mark, true); };
  }, []);
  useEffect(() => {
    if (!history.startOnHome || startedOnHome.current) return;
    startedOnHome.current = true;
    const started = touched.current || draft !== "" || [...stores.current.values()].some((store) => store.getState().messages.length > 0);
    if (sectionRef.current === "tasks" && !started) show("home");
  }, [history.startOnHome, show, draft]);
  // A clicked background notification (#277) opens its task; one that closed meanwhile only brings the window forward.
  useEffect(() => onNotificationClick((id) => {
    const task = taskForNotification(id);
    if (task === undefined || !tasksRef.current.some((open) => open.task === task)) return;
    setRequested(task);
    show("tasks");
  }), [show]);
  const { reset: resetModel } = modelChoice;
  const retireUncertainDraftFiles = useCallback(() => {
    const attached = sendingShown.current?.files;
    if (!attached || !hasPromptFileIds(attached.list)) return;
    // The host may have promoted these IDs. Keep the names visible, but require a new attachment.
    setHomeFiles((now) => now.folder === attached.folder && now.files === attached.list
      ? { ...now, files: now.files.map((file) => file.id !== undefined ? { ...file, gone: true, preview: false } : file) }
      : now);
    if (attached.folder) {
      const folder = attached.folder;
      const scope = `draft:${newHistoryId()}`;
      setHomeAttachmentScopes((scopes) => ({ ...scopes, [folder]: scope }));
    }
  }, []);
  // The bridge's answer to a create this deck sent. A refusal keeps Home's draft and says why, next to the composer.
  useEffect(() => {
    if (wasInFlight.current && !inFlight && createSent.current) {
      const key = createErrorKey(outcome);
      if (key !== null) {
        if (sending.current !== null) {
          if (outcome === "unknown") retireUncertainDraftFiles();
          sending.current = null;
          sendingBot.current = null;
          sendingAll.current = false;
          setHomeSending(false);
          // A refusal of a Continue send belongs to the chat it was sent from: after the person moved to another chat it is dropped.
          if (continueFrom.current === null || continueFrom.current === viewingNow.current) setHomeError(key);
        }
        continueFrom.current = null;
        // Nobody is looking at Home (the person left it, or the Welcome started this create): say it here.
        if (key === MODEL_ERROR && !homeOnRef.current) setModelRefusedClosed(true);
        // The list changed under the choice: fall back to the default model.
        if (key === MODEL_ERROR) resetModel();
      } else if (outcome === "accepted" && sending.current !== null) {
        acceptedAt.current = tasksRef.current;
      } else if (outcome === "duplicate" && sending.current !== null) {
        // The bridge already had this create: nothing new will start, so stop waiting and keep the draft.
        sending.current = null;
        sendingBot.current = null;
        setHomeSending(false);
      }
      createSent.current = false;
    }
    wasInFlight.current = inFlight;
  }, [inFlight, outcome, resetModel, retireUncertainDraftFiles]);
  useEffect(() => { if (homeOn) setModelRefusedClosed(false); }, [homeOn]);
  // A refused model sends the person to where they pick another one (or to Send, when there is nothing to pick).
  useEffect(() => {
    if (!homeError || !homeOnRef.current) return;
    // A refused folder sends the person to the folder chip (which points at the error); a refused model, to the model chip.
    const target = homeError === MODEL_ERROR
      ? document.querySelector<HTMLElement>('button[data-chip="model"]') ?? document.querySelector<HTMLElement>('[data-task-action="send"]')
      : homeError.startsWith("folder.error.") ? document.querySelector<HTMLElement>('[data-chips="home"] [data-chip="folder"]') : null;
    target?.focus();
  }, [homeError]);
  function focusCurrent() {
    if (current) document.getElementById(`tab-${current.task}`)?.focus();
    else if (usable(newTask.current)) newTask.current?.focus();
    else empty.current?.focus();
  }
  useLayoutEffect(() => {
    const previous = lastFocus.current;
    // A closing dialog hands focus back to what opened it (the effect above), not to the new-task fallback.
    if (formOpener.current?.isConnected) return;
    if (previous && (!previous.isConnected || previous.matches(":disabled") || (current && previous === empty.current)) &&
      (document.activeElement === document.body || document.activeElement === previous)) {
      focusCurrent();
    }
  });
  useEffect(() => {
    const previous = previousSnapshot.current;
    // Legacy snapshots may omit a previously reported marker. Remember it so
    // an unchanged history cannot resurrect a warning after a new startup.
    previousSnapshot.current = { tasks, failures: startupFailures.length ? startupFailures : previous.failures };
    const rowsChanged = previous.tasks.length !== tasks.length ||
      tasks.some((task) => !previous.tasks.some((old) => old.task === task.task && old.phase === task.phase));
    const wasFailed = (id: TaskId) => previous.failures.includes(id) ||
      previous.tasks.some((task) => task.task === id && startupFailed(task.phase));
    const reportedFailures = [...new Set([
      ...tasks.filter((task) => startupFailed(task.phase)).map((task) => task.task),
      ...startupFailures,
    ])].filter((id) => !wasFailed(id));
    const newStartup = tasks.some((task) =>
      (task.phase === "starting" || task.phase === "ready") &&
      !previous.tasks.some((old) => old.task === task.task));
    // A new startup supersedes warnings already shown. First observations in
    // that same snapshot still count, even if their rows were never seen.
    if (reportedFailures.length) {
      setFailedNotices((current) => {
        const retained = newStartup ? [] : current.filter((id) => !reportedFailures.includes(id));
        return [...retained, ...reportedFailures].slice(-2);
      });
    } else if (newStartup) {
      setFailedNotices([]);
    }
    const waiting = deferredRemoval.current;
    const removed = [...previous.tasks, ...(waiting ? [waiting] : [])].filter(({ task }) =>
      !wasFailed(task) && !startupFailures.includes(task) &&
      !tasks.some((present) => present.task === task));
    const wasClosing = ({ phase }: ManagedTask) => phase === "closing" || phase === "unconfirmed" || phase === "stopped";
    // A snapshot may remove the row before its correlated Close receipt arrives.
    deferredRemoval.current = removed.find((row) => row.task === pendingClose && !wasClosing(row));
    const settled = removed.filter((row) => row !== deferredRemoval.current);
    if (!rowsChanged && settled.length === 0) return;
    const closedRows = settled.filter((row) => wasClosing(row) || acceptedCloses?.includes(row.task));
    for (const row of closedRows) {
      const store = stores.current.get(row.task);
      if (!store) continue;
      const save = () => {
        drainingCloses.current.delete(row.task);
        const input = closedInputOf(row.task);
        if (input) closeHistoryTask(input);
        store.getState().clearHelperDetails();
        store.getState().clearToolOutput();
        stores.current.delete(row.task);
        meta.current.delete(row.task);
      };
      const tail = waitForTail(store);
      if (!tail) save();
      else {
        drainingCloses.current.add(row.task);
        void tail.then(save);
      }
    }
    // Forget unlisted tasks, except those still awaiting a close receipt or its task-socket tail.
    for (const id of new Set([...stores.current.keys(), ...meta.current.keys()])) {
      if (id !== deferredRemoval.current?.task && !drainingCloses.current.has(id) && !tasks.some((task) => task.task === id)) {
        const state = stores.current.get(id)?.getState();
        state?.clearHelperDetails();
        state?.clearToolOutput();
        stores.current.delete(id);
        meta.current.delete(id);
      }
    }
    const closed = closedRows.length;
    setRemoval((event) => ({
      sequence: event.sequence + 1,
      closed,
      unlisted: settled.length - closed,
    }));
  }, [tasks, startupFailures, pendingClose, acceptedCloses, closeHistoryTask, closedInputOf]);

  // Sends a create with the folder plus this session's Safety (or the given one) and model. A bot's task passes the bot:
  // its model goes only while the catalog still offers it and it is not the default; the session's model choice is not used.
  // `confirmed`: "Allow all", which the person has just confirmed for this one create. Never for a bot's task.
  function startIn(folder: string, sandbox?: SafetyChoice, bot?: { model: string | null }, home = false, fromChat = false, confirmed: Confirmed | null = null, attachmentDraft?: string): boolean {
    const all = confirmed !== null;
    const model = confirmed ? confirmed.model : bot
      ? (bot.model !== null && bot.model !== modelChoice.defaultModel && modelChoice.models.some((m) => m.id === bot.model) ? bot.model : null)
      : modelChoice.sendId;
    const sent = create({
      onRequest: (request) => {
        // A create that is refused never gets a row: keep only the latest few, so none can pile up.
        if (startFolders.current.size >= 8) startFolders.current.delete(startFolders.current.keys().next().value as string);
        startFolders.current.set(request, folder);
        follow.current = { request, known: tasksRef.current.map((task) => task.task), from: sectionRef.current };
        if (home) { homeRequest.current = request; continueFrom.current = pendingContinueRow.current; }
      },
      folder,
      ...(fromChat && { folderFromChat: true }),
      ...(attachmentDraft && { attachmentDraft }),
      ...(safetyMode === "choose" && (all && !bot ? { sandbox: "allow-all" as const, confirmAllowAll: true } : { sandbox: sandbox ?? preset })),
      ...(bot && { bot: true }),
      ...(model !== null && { model }),
      // Said only to a host that knows the setting; the host refuses the task, never drops the asking, when its chela cannot.
      // "Allow all" never asks: nothing is said, and the saved setting is left as it is.
      ...(!all && askAvailable !== undefined && ask !== null && { askCommands: ask }),
    }) !== false;
    if (sent) createSent.current = true;
    return sent;
  }
  // The create to show once its task appears (the latest start, from the Welcome or from Home), by its request id.
  // `known`: the tasks listed when it was sent; a create the bridge already had (duplicate) shows the next task not in it.
  // `from`: the section it was sent in; the person is only taken to the new task while still there.
  const follow = useRef<{ request: string; known: TaskId[]; from: string } | null>(null);
  // Each started task keeps the folder it was started in until its own report brings the real one. Matched by request id
  // alone, so it never depends on which start is being followed.
  useEffect(() => {
    if (startFolders.current.size === 0) return;
    const taken: Record<TaskId, string> = {};
    for (const task of tasks) {
      const started = task.request === null ? undefined : startFolders.current.get(task.request);
      if (started === undefined) continue;
      startFolders.current.delete(task.request as string);
      // Never an unsafe one.
      if (!spoofable(started)) taken[task.task] = basename(started);
    }
    if (Object.keys(taken).length > 0) setFolderByTask((all) => ({ ...all, ...taken }));
  }, [tasks]);
  useEffect(() => {
    const followed = follow.current;
    // Home's create is matched by its request id; so is the Welcome's (it has no message to hand over).
    const mine = sending.current !== null ? homeRequest.current : null;
    if (followed === null && mine === null) return;
    const added = mine !== null ? tasks.find((task) => task.request === mine) : undefined;
    const followedRow = followed === null ? undefined
      : tasks.find((task) => task.request === followed.request) ?? (mine === null ? tasks.find((task) => !followed.known.includes(task.task)) : undefined);
    if (added && canSendPrompt()) {
      // A task started from Home: hand it the message Home was holding.
      const text = sending.current!;
      const shown = sendingShown.current;
      const title = sendingTitle.current;
      sendingTitle.current = undefined;
      if (title !== undefined) setInheritedTitles((all) => ({ ...all, [added.task]: title }));
      const level = sendingLevel.current;
      sending.current = null;
      setHomeSending(false);
      const botId = sendingBot.current;
      sendingBot.current = null;
      if (botId !== null) setBotByTask((all) => ({ ...all, [added.task]: botId }));
      // The task started: the composer goes back to the saved level.
      if (sendingAll.current) {
        sendingAll.current = false;
        setAllowAll(false);
        setStartedAll((ids) => [...ids, added.task]);
      }
      // Continue in chela and a bot's setup (shown set, no files) leave Home's own draft alone. Only files that went with
      // the message are taken out: ones held for another folder stay.
      if (!shown || shown.files) setDraft("");
      if (shown?.files) {
        homeMessage.current += 1;
        setHomeFiles(NO_ATTACHMENTS);
        const folder = shown.files.folder;
        if (folder && hasPromptFileIds(shown.files.list)) {
          const next = `draft:${newHistoryId()}`;
          setHomeAttachmentScopes((scopes) => ({ ...scopes, [folder]: next }));
        }
      }
      setHeld((all) => ({ ...all, [added.task]: { text, level, ...(shown && { shown }) } }));
    }
    if (followedRow) {
      const from = followed?.from;
      follow.current = null;
      // Followed to the new task only while the person is still where the create began: one who has gone on to Bots (or
      // anywhere else) while it was pending stays there, with their search and selection.
      if (from === undefined || sectionRef.current === from) {
        setRequested(followedRow.task);
        if (sectionRef.current === "home" || sectionRef.current === "bots") show("tasks");
      }
    } else if (added) {
      // Home's task appeared, but a later start is the one being followed.
    } else if (!inFlight && outcome !== null && outcome !== "accepted" && outcome !== "duplicate") {
      follow.current = null;
    } else if (acceptedAt.current !== null && tasks !== acceptedAt.current && sending.current !== null) {
      // Accepted, but the next list has no new task: it is gone. Keep the draft, without reusing possibly promoted IDs.
      retireUncertainDraftFiles();
      acceptedAt.current = null;
      follow.current = null;
      sending.current = null;
      sendingBot.current = null;
      setHomeSending(false);
      setHomeError(sendingAll.current ? "allow.not_started" : ask === true ? "home.ask_not_started" : "home.not_started");
    }
    if (added) acceptedAt.current = null;
  }, [tasks, inFlight, outcome, show, ask, setAllowAll, canSendPrompt, retireUncertainDraftFiles]);
  const welcomeStart = {
    available: connected && tasks.length < 2,
    start: (folder: string, sandbox: SafetyChoice | undefined) => {
      const sent = startIn(folder, sandbox);
      if (!sent) follow.current = null;
      return sent;
    },
  };

  const unlistedFailures = failedNotices.filter((id) =>
    !tasks.some((task) => task.task === id && startupFailed(task.phase))
    // A refused "Continue this chat" is said on that chat's own page.
    && !continueFailed?.some((refusal) => refusal.task === id));
  const unlistedAll = unlistedFailures.find((id) => startedAll.includes(id));

  // Home is always reachable: it says itself why Send cannot run (offline, two tasks open, busy), in words.
  const [homeFocus, setHomeFocus] = useState(0);
  const openNewTask = () => { setViewing(null); show("home"); setHomeFocus((n) => n + 1); };
  // An error card's "Start a new task with another AI service": Home, with the model picker opened once.
  const [homeModelOpen, setHomeModelOpen] = useState(false);
  const openNewTaskWithModel = () => { setViewing(null); show("home"); setHomeModelOpen(true); };
  // A request nobody consumed (Home went away) must not open the picker the next time Home shows.
  useEffect(() => { if (!homeOn) setHomeModelOpen(false); }, [homeOn]);
  useNewTaskAction({ reason: null, open: openNewTask, openWithModel: openNewTaskWithModel,
    startingReason: busy || homeSending ? t("tabs.reason.busy") : null });
  // Bots (#356). Only with the Safety choice: a bot's task is workspace-write. The selection is this window's, never saved.
  const botsUsable = safetyMode === "choose";
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const selectedBot = botsUsable ? bots?.find((bot) => bot.id === selectedBotId) ?? null : null;
  // A removed bot (here or in another window) leaves the composer.
  useEffect(() => {
    if (selectedBotId !== null && bots !== null && !bots.some((bot) => bot.id === selectedBotId)) setSelectedBotId(null);
  }, [bots, selectedBotId]);
  // The Bots screen's rows: a bot's last reply, when it settled and whether it is unseen exist only while its task is open (memory only).
  const botRows = useMemo(() => {
    // A bot can have several open chats: it is unread when ANY of them has an unseen reply, and the preview (and "Open chat")
    // is the chat whose reply is shown: an unread one first, then the most recent reply, then the newest chat.
    const rows: Record<string, BotRow> = {};
    const rank = (row: BotRow) => (row.unread ? 2 : 0) + (row.lastReply !== null ? 1 : 0);
    let anyUnread: Record<string, boolean> = {};
    for (const task of tasks) {
      const id = botByTask[task.task];
      if (id === undefined || !bots?.some((bot) => bot.id === id)) continue;
      const report = reports[task.task];
      const next: BotRow = { taskId: task.task, lastReply: report?.lastReply ?? null, at: report?.replyAt ?? null, unread: report?.unseenReply === true };
      if (next.unread) anyUnread = { ...anyUnread, [id]: true };
      const kept = rows[id];
      if (kept === undefined || rank(next) > rank(kept) || (rank(next) === rank(kept) && (next.at ?? 0) >= (kept.at ?? 0))) rows[id] = next;
    }
    for (const id of Object.keys(anyUnread)) rows[id] = { ...rows[id]!, unread: true };
    return rows;
  }, [tasks, botByTask, bots, reports]);
  const unreadBots = Object.values(botRows).filter((row) => row.unread).length;
  useBotsSlot(bots === null ? null : { unread: unreadBots });
  // The deck provides the importer, so it is the one that offers Settings › Chat history (tab, Recent link, palette entry).
  useChatHistoryTab(true);
  // Leaving a bot store (the host stopped offering one) while on its screen goes back to Tasks.
  useEffect(() => { if (section === "bots" && bots === null) show("tasks"); }, [section, bots, show]);
  // Only titles available to this page: a local name, a title from existing history data, or the first prompt it saw.
  const chatNameOf = (id: TaskId): string | null => {
    const report = reports[id];
    const historyId = resume.historyOf(id) ?? report?.historyId;
    const keptName = historyId === undefined ? undefined : closedList.find((row) => row.historyId === historyId)?.name;
    const explicit = labels[id]?.name;
    const inherited = inheritedTitles[id] === undefined ? keptName : inheritedTitles[id];
    const display = explicit === null ? report?.firstTitle : explicit ?? (inherited === undefined ? report?.firstTitle : inherited);
    return display != null && !unsafeTitle(display) ? display : null;
  };
  const visibleTitleOf = (id: TaskId) => chatNameOf(id) ?? (labels[id]?.name === null || reports[id]?.firstTitle === null || inheritedTitles[id] === null
    ? t("tabs.named", { number: numberOf(id) }) : tabTitle(numberOf(id), folderOf(id), null, false, botNameOf(id)));
  const lastActive = useLastActive();
  const isolate = (text: string | null | undefined) => text ? `\u2068${text}\u2069` : null;
  const metadata = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(" · ");
  // Recent: open tasks, then the existing Earlier chats. Its second line uses only metadata we already know.
  const recentItems: RecentItem[] = (() => {
    const open: RecentItem[] = displayed.map((task) => {
      const report = reports[task.task];
      const number = numberOf(task.task);
      const folder = folderOf(task.task);
      const bot = botNameOf(task.task);
      const at = report?.replyAt ?? report?.observedAt;
      return {
        id: task.task,
        title: visibleTitleOf(task.task),
        metadata: metadata(t("tabs.named", { number }), isolate(folder), isolate(bot)),
        time: at === undefined ? undefined : lastActive(at),
        state: report?.state ?? tabState({ phase: task.phase, stopped: false, attention: null, running: false, lastEnd: null }),
        closed: false,
        allowAll: report?.allowAll === true,
        current: section === "tasks" && current?.task === task.task,
        open: () => { setRequested(task.task); show("tasks"); },
      };
    });
    const earlier: RecentItem[] = listedClosed.map((row) => {
      const imported = row.source !== "closed";
      const parts = importedParts(row);
      const number = row.number > 0 ? t(row.recovered ? "recover.task_label" : "tabs.named", { number: row.number }) : null;
      const source = imported ? t(row.source === "imported-codex" ? "chat.codex" : "chat.claude_code") : null;
      const unnamed = t(imported ? (row.source === "imported-codex" ? "closed.imported_codex" : "closed.imported_claude_code") : "closed.recovered_untitled");
      const folder = imported ? parts.folder : row.folder !== null && !unsafeName(row.folder) ? row.folder : null;
      return { id: row.id, title: parts.title ?? (imported ? unnamed : number ?? folder ?? unnamed),
        metadata: metadata(number ?? (parts.title ? source : null), isolate(folder), isolate(row.bot)), time: lastActive(row.closedAt),
        closed: true, current: false, open: () => { setViewing(row.id); show("home"); } };
    });
    return [...open, ...earlier];
  })();
  // "Show all" brings up the lists on Home: once they are on screen, focus moves to their heading (never left on the sidebar
  // link that is gone from under it, never taken by the message box).
  const [listFocus, setListFocus] = useState(0);
  useRecentRegistry(recentItems, () => { setViewing(null); show("home"); setListFocus((n) => n + 1); });
  useEffect(() => {
    if (listFocus === 0 || section !== "home") return;
    (document.getElementById("closed-tasks-title") ?? document.getElementById("home-tasks-title"))?.focus();
  }, [listFocus, section]);
  // A task row names its bot, and keeps its started-in folder, only while the task is open.
  useEffect(() => {
    setFolderByTask((all) => {
      const kept = Object.entries(all).filter(([id]) => tasks.some((task) => task.task === id));
      return kept.length === Object.keys(all).length ? all : Object.fromEntries(kept);
    });
    setInheritedTitles((all) => {
      const kept = Object.entries(all).filter(([id]) => tasks.some((task) => task.task === id));
      return kept.length === Object.keys(all).length ? all : Object.fromEntries(kept);
    });
    setBotByTask((all) => {
      const kept = Object.entries(all).filter(([id]) => tasks.some((task) => task.task === id));
      return kept.length === Object.keys(all).length ? all : Object.fromEntries(kept);
    });
  }, [tasks]);
  // Once a task's own info has arrived its report is authoritative: the provisional folder is dropped, so it can never come back.
  useEffect(() => {
    setFolderByTask((all) => {
      const kept = Object.entries(all).filter(([id]) => !reports[id as TaskId]?.known);
      return kept.length === Object.keys(all).length ? all : Object.fromEntries(kept);
    });
  }, [reports]);
  // An edit form is pinned to the revision of the list it opened on: its write is refused when the list changed since (#369).
  type BotFormState = { mode: "pick" } | { mode: "new"; preset: BotPresetDraft | null } | { mode: "edit"; id: string; revision: Revision | null | undefined; original: Bot | undefined; again?: "offered" | "gone"; gen?: number };
  type Pending = { kind: "new"; bot: Bot; answers: BotAnswers; base: Revision | null | undefined; retry: boolean; detached?: boolean } | { kind: "edit"; target: Bot; detached?: boolean; again?: boolean } | { kind: "remove"; removed: string };
  const [botForm, setBotForm] = useState<BotFormState | null>(null);
  // Counts the presets picked, so the form remounts (and pre-fills afresh) on every pick.
  const [presetPick, setPresetPick] = useState(0);
  // The id a New draft was last submitted with, per draft (`presetPick`): a retry after a denial reuses it, so a copy the host
  // already stored (a result that got lost) is replaced rather than duplicated.
  const submittedId = useRef<{ pick: number; id: string } | null>(null);
  const [botFormError, setBotFormError] = useState<string | null>(null);
  // A re-apply of a refused bot edit was accepted (#404): the form has closed, so this is announced from outside it.
  const [botApplied, setBotApplied] = useState(false);
  // The accepted re-apply waits here until the form is gone: its text is published only after the form's cleanup removed `inert` from
  // the page, since a live region changed while inert is not spoken (#404).
  const [botAppliedPending, setBotAppliedPending] = useState(false);
  useEffect(() => {
    if (!botAppliedPending || botForm !== null) return;
    setBotAppliedPending(false);
    setBotApplied(true);
  }, [botAppliedPending, botForm]);
  // The save the person is waiting on. A new bot's setup task starts only once a snapshot lists it.
  const [botPending, setBotPending] = useState<Pending | null>(null);
  const formOpener = useRef<HTMLElement | null>(null);
  // True from opening a form until its close has been handled, so the first mount never steals focus.
  const formWasOpen = useRef(false);
  const openBotForm = (next: BotFormState, opener?: HTMLElement) => {
    const active = document.activeElement;
    formWasOpen.current = true;
    // The control the person activated: a WebKit click does not focus it, and an Edit menu item unmounts (#410).
    formOpener.current = opener ?? (active instanceof HTMLElement && active !== document.body ? active : null);
    setBotFormError(null);
    setBotForm(next);
  };
  // Closing while a new bot is still being saved: the save carries on, but no task starts; Home says so once it is saved.
  const closeBotForm = () => { setBotForm(null); setBotPending((now) => (now?.kind === "new" || now?.kind === "edit" ? { ...now, detached: true } : now)); setBotFormError(null); };
  // The dialog has unmounted and removed inert from what was behind it: focus goes back to what opened it.
  useEffect(() => {
    if (botForm !== null || !formWasOpen.current) return;
    formWasOpen.current = false;
    const opener = formOpener.current;
    formOpener.current = null;
    const unfocused = () => document.activeElement === document.body || !document.activeElement;
    if (!unfocused()) return;
    if (opener?.isConnected) opener.focus();
    // The opener went away while the dialog was open (Home unmounted, edit target removed): same fallback as above.
    if (unfocused()) focusCurrent();
  }, [botForm]);
  useEffect(() => {
    if (botForm?.mode !== "edit" || bots === null || bots.some((bot) => bot.id === botForm.id)) return;
    // The edit target went away: the form closes, and a save still on its way is detached like a closed form's (#369).
    setBotForm(null);
    setHomeError("bots.edit_gone");
    setBotPending((now) => (now?.kind === "edit" ? { ...now, detached: true } : now));
  }, [bots, botForm]);
  useEffect(() => {
    const pending = botPending;
    if (pending === null || savingBots) return;
    // #369: a refused (stale) write is dropped and said so, never resent.
    const key = botsOutcome === "stale" ? "bots.stale" : botsOutcome === "busy" ? "tabs.reason.busy" : "bots.save_failed";
    const fail = () => { if (pending.kind === "remove") setRemoveNotice(key); else setBotFormError(key); };
    // A retry's id was already listed before it was sent: the host's explicit accept plus that same id in the snapshot is enough.
    const proven = (listed: Bot | undefined) => listed !== undefined && (pending.kind !== "new" || !pending.retry || botsOutcome === "accepted");
    // #393: the link dropped before the result. The outcome is unknown, and no later snapshot can settle it (the host now commits its list
    // only after the disk write, but this deliberately never trusts a snapshot after a lost outcome), so it is never reported as saved or failed: the first snapshot after the drop only ends the wait.
    if (botsOutcome === "unknown") {
      const settled = botsUnknownAt !== undefined && snapshotSeq > botsUnknownAt && bots !== null;
      // The notice goes where the person is looking: the form while it is open, otherwise Home (beside any bots.edit_gone).
      const hidden = pending.kind === "remove" || pending.detached || (pending.kind === "edit" && bots !== null && !bots.some((bot) => bot.id === pending.target.id));
      if (!hidden) setBotFormError("bots.unconfirmed");
      else if (pending.kind === "remove" || settled) setRemoveNotice("bots.unconfirmed");
      // #404: a re-apply that may already have landed is never offered again; the draft stays, Save is the person's own choice.
      if (pending.kind === "edit" && pending.again) {
        const id = pending.target.id;
        setBotForm((form) => (form?.mode === "edit" && form.id === id && form.again !== undefined ? { ...form, again: undefined } : form));
      }
      if (settled) setBotPending(null);
      return;
    }
    // Every explicit rejection of a New (stale, denied, busy, invalid, offline...) is settled before any list is looked at: the host's
    // list may already hold the bot from an earlier attempt (a retry), and a listed id is no sign this write landed. It settles at once, whatever the link did, with no snapshot to wait for.
    if (pending.kind === "new" && botsOutcome !== null && botsOutcome !== "accepted") {
      setBotPending(null);
      if (pending.detached) setRemoveNotice(key); else setBotFormError(key); // a closed form's failure is a bot-write notice on Home: the next bot write clears it, other Home errors stay
      return;
    }
    // The write's outcome reached the page before its snapshot (link drop): until a snapshot newer than that, a cached
    // list says nothing about it, so neither the bot's presence nor its absence settles a New.
    if (pending.kind === "new" && botsUnknownAt !== undefined && snapshotSeq <= botsUnknownAt) return;
    if (pending.kind === "new") {
      // After a link drop an accepted outcome reaches the page before its snapshot: the first snapshot after the drop decides whether the bot is there.
      // Or a snapshot at a revision other than the one the write was built from: the host's list moved on after the write,
      // so it is not the pre-write list the fixture-style interim snapshot shows, and a missing bot was removed since.
      const authoritative = (botsUnknownAt !== undefined && snapshotSeq > botsUnknownAt)
        || (botsRevision != null && pending.base != null && botsRevision !== pending.base);
      if (pending.detached) {
        const listed = bots?.find((bot) => bot.id === pending.bot.id);
        if (proven(listed)) { setBotPending(null); setHomeError("bots.saved_later"); }
        else if (botsOutcome === "accepted" && (authoritative || listed !== undefined)) setBotPending(null); // gone again, or not changed by this retry: nothing to start
      } else if (bots?.some((bot) => bot.id === pending.bot.id) && !proven(bots.find((bot) => bot.id === pending.bot.id))) {
        // A retry's listed row is the earlier attempt's until the host answers this one: nothing to judge yet.
      } else if (bots?.some((bot) => bot.id === pending.bot.id)) {
        setBotPending(null);
        // Setup runs for the bot as the authoritative list has it (another client may have changed its folder), never the submission.
        const listed = bots.find((bot) => bot.id === pending.bot.id) ?? pending.bot;
        const started = startFromHome(buildBotSetupPrompt({ ...pending.answers, name: listed.name, emoji: listed.emoji }), { text: t("bots.setup_bubble", { name: listed.name }), titleSource: "automatic" }, targetOf(listed));
        setBotForm(null);
        // The bot is saved but the task could not start now (two tasks open, offline): Home says so.
        if (!started) setHomeError("home.not_started");
      } else if (botsOutcome === "accepted" && authoritative) { setBotPending(null); setBotFormError("bots.setup_gone"); } // gone again (another lease): no setup, said inline
      return;
    }
    if (botsOutcome === null) return;
    // A refused re-apply rebuilds the form from the host's bot, so it waits for the snapshot after a result that came without one (#404).
    if (pending.kind === "edit" && pending.again && botsOutcome === "stale" && botsUnknownAt !== undefined && snapshotSeq <= botsUnknownAt) return;
    setBotPending(null);
    // An edit whose bot is gone said so once already (`bots.edit_gone`), a refusal included.
    if (pending.kind === "edit" && bots !== null && !bots.some((bot) => bot.id === pending.target.id)) return;
    // A closed Edit never touches a form opened since (#369). A failure is said on Home, as for a closed New (#401); `stale`
    // stays silent here (the owner's decision: a closed edit says nothing about a list that moved on).
    if (pending.kind === "edit" && pending.detached) {
      if (botsOutcome !== "accepted" && botsOutcome !== "stale") setRemoveNotice(key); // as for a closed New above
      return;
    }
    if (botsOutcome === "stale" && pending.kind === "edit") {
      // #404: the form stays open with the draft and offers one explicit action; nothing is resent. A refused re-apply cannot be
      // offered again: the form is rebuilt from the bot the host saved and says so (the draft is dropped, the host's bot shown).
      const id = pending.target.id;
      if (pending.again) setBotForm((form) => (form?.mode === "edit" && form.id === id ? { ...form, again: "gone", gen: (form.gen ?? 0) + 1, revision: botsRevision, original: bots?.find((bot) => bot.id === id) } : form));
      else setBotForm((form) => (form?.mode === "edit" && form.id === id ? { ...form, again: "offered" } : form));
      setBotFormError(pending.again ? "bots.stale_gone" : "bots.stale");
    }
    else if (botsOutcome !== "accepted") {
      fail();
      // A refused re-apply that left nothing behind (busy, offline) stays offered; any other ending is the host's word on it (#404).
      if (pending.kind === "edit" && pending.again && botsOutcome !== "busy" && botsOutcome !== "not_sent") {
        const id = pending.target.id;
        setBotForm((form) => (form?.mode === "edit" && form.id === id ? { ...form, again: undefined } : form));
      }
    }
    else if (pending.kind === "edit") {
      setBotForm(null);
      if (pending.again) setBotAppliedPending(true); // #404: said through the always-mounted status below, once the form has closed
    }
  }, [botPending, bots, botsOutcome, savingBots, snapshotSeq, botsUnknownAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const writeBots = (next: Bot[], pending: Pending, base: Revision | null | undefined, onFail: (key: string) => void) => {
    // One bot write at a time: a second action must not replace the one being tracked (#393).
    if (botPending !== null) { onFail("tabs.reason.busy"); return; }
    const sent = saveBots?.(next, base);
    // A busy or offline refusal says so; only a real failure says the save failed (#391).
    if (sent !== "sent") { onFail(sent === "busy" ? "tabs.reason.busy" : sent === "offline" ? "tabs.reason.offline" : "bots.save_failed"); return; }
    // Earlier bots notices on Home are out of date once a new write is under way; other Home errors stay.
    setBotApplied(false);
    setBotAppliedPending(false);
    setRemoveNotice(null);
    setHomeError((now) => (now?.startsWith("bots.") ? null : now));
    setBotPending(pending);
  };
  const submitBot = (draft: BotDraft) => {
    if (bots === null) return;
    setBotFormError(null);
    if (botForm?.mode === "edit") {
      const id = botForm.id;
      const stored = bots.find((bot) => bot.id === id);
      if (!stored) return;
      if (botForm.again === "offered") {
        // #404: Apply my change again (and Save while it is offered): only what the person changed from the form's own original goes
        // over the bot the host holds now, with the latest revision. An untouched folder stays byte-identical (#389).
        const original = botForm.original;
        const changed: Partial<Bot> = {};
        if (draft.name !== original?.name) changed.name = draft.name;
        if (draft.emoji !== original?.emoji) changed.emoji = draft.emoji;
        if (draft.folder !== original?.folder) changed.folder = draft.folder;
        if (draft.model !== original?.model) changed.model = draft.model;
        const rebased = { ...stored, ...changed };
        // The host already holds exactly this: nothing to send, the form closes as for an accepted edit.
        if (sameBot(stored, rebased)) { setBotForm(null); return; }
        // The form's own original stays: it is what tells the person's edits from the host's changes if the action runs again.
        writeBots(bots.map((bot) => (bot.id === id ? rebased : bot)), { kind: "edit", target: rebased, again: true }, botsRevision, setBotFormError);
        return;
      }
      if (botForm.again === "gone") setBotForm((form) => (form?.mode === "edit" && form.id === id ? { ...form, again: undefined } : form)); // a new write: the old refusal no longer applies
      const next = { ...stored, name: draft.name, emoji: draft.emoji, folder: draft.folder, model: draft.model };
      // Nothing changed from what the form opened with (not from a list that moved since): no command, the form closes (#389).
      if (sameBot(botForm.original ?? stored, next)) { setBotForm(null); return; }
      writeBots(bots.map((bot) => (bot.id === id ? next : bot)), { kind: "edit", target: next }, botForm.revision, setBotFormError);
      return;
    }
    const id = submittedId.current?.pick === presetPick ? submittedId.current.id : newBotId();
    submittedId.current = { pick: presetPick, id };
    const bot: Bot = { id, name: draft.name, emoji: draft.emoji, folder: draft.folder, model: draft.model };
    // Kept as answers until launch: the prompt is built then, with the name and emoji the snapshot lists.
    const answers: BotAnswers = { name: draft.name, emoji: draft.emoji, role: draft.role, personality: draft.personality, rules: draft.rules, callMe: draft.callMe, language: draft.language };
    writeBots(bots.some((listed) => listed.id === id) ? bots.map((listed) => (listed.id === id ? bot : listed)) : [...bots, bot],
      { kind: "new", bot, answers, base: botsRevision, retry: bots.some((listed) => listed.id === id) }, botsRevision, setBotFormError);
  };
  // `base`: the revision the Remove confirmation opened on, so a list that moved meanwhile is refused (#397).
  const removeBot = (id: string, base: Revision | null | undefined) => {
    if (bots === null) return;
    setRemoveNotice(removeBlocked);
    if (removeBlocked !== null) return;
    writeBots(bots.filter((bot) => bot.id !== id), { kind: "remove", removed: id }, base, setRemoveNotice);
  };
  const removeBlocked = !connected ? "tabs.reason.offline" : busy || botPending !== null ? "tabs.reason.busy" : null;
  const editing = botForm?.mode === "edit" ? bots?.find((bot) => bot.id === botForm.id) : undefined;
  const botBlocked = !connected ? "tabs.reason.offline" : inFlight || saving || botPending !== null ? "tabs.reason.busy"
    : botForm?.mode !== "new" && botForm?.mode !== "pick" ? null : !botsUsable ? "bots.unavailable" : tasks.length >= 2 ? "home.full" : (bots?.length ?? 0) >= BOT_LIMIT && !(botForm?.mode === "new" && submittedId.current?.pick === presetPick && bots?.some((listed) => listed.id === submittedId.current?.id)) ? "bots.limit" : null;
  const recent = recentFolders;
  const homeFolder = pickedFolder ?? recent[0] ?? null;
  const composerFolder = selectedBot?.folder ?? homeFolder;
  const homeAttachmentScope = composerFolder === null ? undefined : homeAttachmentScopes[composerFolder];
  useEffect(() => {
    if (composerFolder === null || homeAttachmentScope !== undefined) return;
    const scope = `draft:${newHistoryId()}`;
    setHomeAttachmentScopes((scopes) => ({ ...scopes, [composerFolder]: scope }));
  }, [composerFolder, homeAttachmentScope]);
  // `text` is what is sent; `shown` (Continue in chela) is what the person typed, the only part ever drawn or saved.
  // `target` (a bot's task, #356) brings its own folder, Safety and model; it never touches the session's choices.
  // `confirmed`: the composer's dialog was just answered with "Start with Allow all"; its folder and model are used.
  function startFromHome(text: string, shown?: PromptDisplay, target?: BotTarget, folderOverride?: string | null, folderFromChat = false, confirmed: Confirmed | null = null, inheritedTitle?: string | null): boolean {
    const folder = target?.folder ?? confirmed?.folder ?? folderOverride ?? homeFolder;
    if (!canSendPrompt() || text === "" || folder === null || sending.current !== null || !connected || tasks.length >= 2 || busy) return false;
    const attachmentDraft = shown?.files && hasPromptFileIds(shown.files.list) ? homeAttachmentScope : undefined;
    if (shown?.files && hasPromptFileIds(shown.files.list) && attachmentDraft === undefined) return false;
    // A bot's task needs the Safety choice (workspace-write); without it a bot cannot start one.
    if (target && safetyMode !== "choose") return false;
    const all = confirmed !== null && !target && safetyMode === "choose";
    // "Allow all" is picked but was not confirmed: start nothing. Never another level in its place.
    if (!all && !target && allowAll && safetyMode === "choose") return false;
    setHomeError(null);
    acceptedAt.current = null;
    homeRequest.current = null;
    follow.current = null;
    sending.current = text;
    sendingShown.current = shown;
    sendingTitle.current = inheritedTitle;
    // What `startIn` asks the task to be, kept as the loosest its first message may run at.
    sendingLevel.current = safetyMode !== "choose" ? null : { sandbox: all ? "allow-all" : target?.sandbox ?? preset, ask: !all && askAvailable !== undefined && ask === true };
    sendingBot.current = target?.botId ?? null;
    sendingAll.current = all;
    setHomeSending(true);
    if (!startIn(folder, target?.sandbox, target, true, folderFromChat, all ? confirmed : null, attachmentDraft)) {
      follow.current = null;
      sending.current = null;
      sendingBot.current = null;
      setHomeSending(false);
      setHomeError("tabs.manager.not_sent");
      return false;
    }
    return true;
  }
  const sendHome = (confirmed: Confirmed | null) => {
    const typed = (confirmed?.text ?? draft).trim();
    // Added files belong to the folder they were checked in; under another folder they are not sent.
    const folder = selectedBot?.folder ?? homeFolder;
    const files = confirmed ? confirmed.files ?? [] : homeFiles.folder === folder ? homeFiles.files : [];
    if (files.some((file) => file.gone)) return;
    const text = promptWithFiles(typed, files);
    const shown = files.length > 0 ? { text: composeWithFiles(typed, files), files: { typed, list: files, folder } } : undefined;
    if (shown && promptWireBytes(shown.text) > MAX_MANAGED_PROMPT_BYTES) { setHomeError("error.prompt_too_long"); return; }
    if (typed !== "" || hasPromptFileIds(files)) startFromHome(text, shown, selectedBot ? targetOf(selectedBot) : undefined, undefined, false, confirmed);
  };
  // Only a folder the host has checked can prefill a chat's own folder.
  const chatFolderOf = (row: ClosedTask): string | null => chatFolders[row.id]?.chip ?? null;
  // Outside home, the notice asks for an explicit choice, not a silent fallback to Home's folder.
  const continueFolderOf = (row: ClosedTask): string | null => {
    if (continueFolder?.row === row.id) return continueFolder.folder ?? homeFolder;
    return chatFolders[row.id]?.outsideHome ? null : chatFolderOf(row) ?? homeFolder;
  };
  // "Continue in chela" on an Earlier chat (imported #352, or a closed task #509): a new task like Home's, whose first prompt is the chat as context + the request.
  function sendContinue(row: ClosedTask, typed: string, confirmed: Confirmed | null) {
    const request = (confirmed?.text ?? typed).trim();
    const folder = continueFolderOf(row);
    if (folder === null || request === "" || row.messages === null || row.unloaded === true) return;
    const source = row.source === "imported-codex" ? "codex" : row.source === "closed" ? "closed" : "claude-code";
    const context = row.messages.flatMap((m) => {
      const text = m.role === "user" ? splitFiles(m.text)?.typed ?? m.text : m.text;
      return text.trim() ? [{ ...m, text }] : [];
    });
    const { prompt, sent, omitted } = buildContinue({ source, messages: context, text: request });
    // With no room left for the transcript, the request alone can still be too big: start nothing, keep the draft (#507).
    if (promptWireBytes(prompt) > MAX_MANAGED_PROMPT_BYTES) { setHomeError("error.prompt_too_long"); return; }
    // While the chip still shows the chat's untouched prefill, the create says so (`folderFromChat`) and the bridge checks that the folder is still
    // an ordinary one in the same step as creating the task. If it is not, nothing starts, the draft stays, the chip stays and the reason is shown
    // (`folder.error.continue_refused`). A folder the person picked is checked the normal way. The page keeps no answer of its own about the folder.
    const own = chatFolderOf(row);
    const untouched = continueFolder?.row !== row.id && own !== null;
    pendingContinueRow.current = row.id;
    startFromHome(prompt, { text: request, note: source, earlier: { messages: sent, omitted } }, undefined, folder, untouched, confirmed, row.name !== null && !unsafeTitle(row.name) ? row.name : null);
    pendingContinueRow.current = null;
  }
  // A definite failure before the receipt (the task failed, is closing, or is gone) turns the held copy into a notice card.
  // It never touches a composer or Home's draft, and it is never resent.
  useEffect(() => {
    for (const [id, copy] of Object.entries(held)) {
      if (copy.failed) continue;
      const row = tasks.find((task) => task.task === id);
      // Never written: any phase that cannot take a prompt now ends it. Written: only a definite end (no receipt can follow).
      const over = !row || (copy.sent ? DEFINITE_FAILURE.includes(row.phase) : row.phase !== "starting" && row.phase !== "ready");
      if (over) failHeld(id);
    }
    for (const id of queues.current.keys()) if (!tasks.some((task) => task.task === id)) queues.current.delete(id);
  }, [tasks, held]); // eslint-disable-line react-hooks/exhaustive-deps
  // Cards of tasks that are gone live on Home; a listed task shows its own in its view.
  const homeNotices = Object.entries(held)
    .filter(([id, copy]) => copy.failed && !tasks.some((task) => task.task === id))
    .map(([task, copy]) => ({ task, text: copy.shown?.files?.typed ?? copy.shown?.text ?? copy.text, files: copy.shown?.files?.list, written: copy.sent === true }));
  // Home's box holds words and files. Files held for another folder count too: they are hidden, not gone.
  const homeBoxEmpty = draft === "" && homeFiles.files.length === 0;
  const putNoticeInBox = (task: string) => {
    const copy = held[task];
    if (!copy || !homeBoxEmpty) return;
    homeMessage.current += 1; // an "Add files" answer still in flight is not for the message put back
    setDraft(copy.shown?.files?.typed ?? copy.shown?.text ?? copy.text);
    const files = copy.shown?.files;
    // A promoted staged ID is bound to the old task, never to this new draft. Keep its name and require re-adding it.
    const folder = files?.folder;
    if (folder && files) {
      setHomeFiles({ folder, files: files.list.map((file) => file.id === undefined ? file : { ...file, gone: true, preview: false }) });
      if (selectedBot?.folder !== folder) {
        setSelectedBotId(null); // a bot in another folder would hide the files
        setPickedFolder(folder);
      }
    } else {
      setHomeFiles(NO_ATTACHMENTS);
    }
    dropHeld(task);
    setViewing(null);
    show("home");
    setHomeFocus((n) => n + 1);
  };
  const saveChat = useSaveChat();
  // A chat picked from Settings › Chat history opens at once, on Home (where an Earlier chat is viewed).
  const onImported = useCallback((id: TaskId) => { importedHistory(id); setViewing(id); show("home"); }, [importedHistory, show]);
  const importChat = useImportChat(closedTasks, onImported, refreshedHistory);
  const { importFile: pickImportFile, busy: importBusy, notice: importNotice } = importChat;
  const { importFoundBatch, batching, progress, cancel, result: importResult, ackResult } = useImportFound(closedTasks, importedHistory, history.importGeneration, history.adoptImport);
  const savedCount = closedList.length;
  const historyReady = history.ready;
  const importControl = useMemo(() => ({ importFile: () => { void pickImportFile(); }, busy: importBusy, notice: importNotice, importFoundBatch, batching, progress, cancel, result: importResult, ackResult, saved: savedCount, ready: historyReady }),
    [pickImportFile, importBusy, importNotice, importFoundBatch, batching, progress, cancel, importResult, ackResult, savedCount, historyReady]);
  const [removeFailed, setRemoveFailed] = useState<TaskId | null>(null);
  const visibleHasChat = useHasChat(visible);
  usePaletteTasks(tasks.map((task) => {
    const state = reports[task.task]?.state ?? tabState({ phase: task.phase, stopped: false, attention: null, running: false, lastEnd: null });
    const folder = folderOf(task.task);
    const name = chatNameOf(task.task);
    const number = numberOf(task.task);
    const bot = botNameOf(task.task);
    return {
      id: task.task,
      title: name === null ? visibleTitleOf(task.task) : t("tabs.chat_name", { number, title: isolate(name) }),
      titleDetail: name ?? folder ?? bot,
      searchContext: [folder, bot].filter(Boolean).join(" "),
      state: reports[task.task]?.allowAll ? `${t("safety.short.allow-all")} · ${stateLabel(state)}` : stateLabel(state),
      // Focus once the palette has closed and its inert background is lifted (an inert tab cannot take focus).
      save: visible && visibleHasChat && section === "tasks" && current?.task === task.task ? () => saveChat.save(visible, numberOf(task.task), name) : null,
      select: () => { setRequested(task.task); show("tasks"); setTimeout(() => document.getElementById(`tab-${task.task}`)?.focus(), 0); },
    };
  }));
  const viewedClosed: ClosedTask | null = closedList.find((row) => row.id === viewing) ?? null;
  // Opening a chat, or leaving it, puts away the line about an earlier Send (a refusal belongs to the screen it was shown on).
  useEffect(() => { setHomeError(null); }, [viewing]);
  useEffect(() => {
    const row = viewedClosed;
    if (row === null || row.source === "closed" || row.folder === null || asked.current.has(row.id)) return;
    asked.current.add(row.id);
    void askContinueFolder(row.folder).then((chip) => onContinueChip(row.id, chip, false));
  }, [viewedClosed, onContinueChip]);
  // A chat that came from the stored list has no text yet (#511): the host reads it when the chat is opened.
  const [loadFailed, setLoadFailed] = useState<{ id: TaskId; attempt: number } | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const unloadedId = viewedClosed?.unloaded === true ? viewedClosed.id : null;
  const loadChat = history.load;
  useEffect(() => {
    if (unloadedId === null) return;
    const row = closedTasks.getState().find((other) => other.id === unloadedId);
    if (!row) return;
    let live = true;
    void loadChat(row).then((result) => { if (live && result === "failed") setLoadFailed({ id: unloadedId, attempt: loadAttempt }); });
    return () => { live = false; };
  }, [unloadedId, loadAttempt, loadChat, closedTasks]);
  const closedLoad: "loading" | "failed" | undefined = viewedClosed?.unloaded !== true ? undefined
    : loadFailed?.id === viewedClosed.id && loadFailed.attempt === loadAttempt ? "failed" : "loading";
  // The viewed row went away (evicted by newer closes) while open: back to Home, focus on its list rather than the body.
  const viewLost = useRef(false);
  useLayoutEffect(() => {
    if (viewing !== null && viewedClosed === null) { viewLost.current = true; setViewing(null); }
    else if (viewing === null && viewLost.current) {
      viewLost.current = false;
      if (homeOn && (!document.activeElement || document.activeElement === document.body)) {
        (document.getElementById("closed-tasks-title") ?? document.getElementById("home-tasks-title"))?.focus();
      }
    }
  }, [viewing, viewedClosed, homeOn]);
  const backFromClosed = () => {
    const id = viewing;
    setHomeError(null);
    flushSync(() => setViewing(null));
    (document.querySelector<HTMLElement>(`[data-closed-task="${id}"]`) ?? document.getElementById("home-tasks-title"))?.focus();
  };
  const headerContent = (
    <>
      {displayed.length > 0 && <div role="tablist" aria-label={t("tabs.label")} className={`flex min-w-0 gap-1 overflow-x-auto [scrollbar-width:none] ${TASK_TAB_LIST}`}>
        {displayed.map((task, index) => {
          const selected = current?.task === task.task;
          const report = reports[task.task];
          const state = report?.state ?? tabState({ phase: task.phase, stopped: false, attention: null, running: false, lastEnd: null });
          const number = numberOf(task.task);
          const name = chatNameOf(task.task);
          const title = visibleTitleOf(task.task);
          const duplicate = displayed.some((other) => other.task !== task.task && visibleTitleOf(other.task) === title);
          const accessible = name === null ? title : t("tabs.chat_name", { number, title: isolate(name) });
          const words = stateLabel(state);
          const on = selected && section === "tasks";
          const all = report?.allowAll === true;
          return (
            <TipButton
              key={task.task}
              id={`tab-${task.task}`}
              type="button"
              role="tab"
              aria-controls={`panel-${task.task}`}
              aria-selected={on}
              aria-label={[accessible, all ? t("safety.short.allow-all") : null, words].filter(Boolean).join(", ")}
              title={[isolate(title), all ? t("safety.short.allow-all") : null, words].filter(Boolean).join(" — ")}
              label={all ? t("safety.short.allow-all") : undefined} portalTip side="below-start"
              className={taskTabClass(on)}
              tabIndex={selected || (!current && index === 0) ? 0 : -1}
              onActivate={() => { setRequested(task.task); show("tasks"); }}
              onKeyDown={(event) => {
                const { key } = event;
                const first = matchKey(event, shortcut.first_item);
                const last = matchKey(event, shortcut.last_item);
                if (!first && !last && key !== "ArrowLeft" && key !== "ArrowRight") return;
                event.preventDefault();
                const direction = key === "ArrowLeft" ? -1 : 1;
                const nextIndex = first ? 0
                  : last ? displayed.length - 1
                    : (index + direction + displayed.length) % displayed.length;
                const next = displayed[nextIndex];
                if (!next) return;
                setRequested(next.task);
                show("tasks");
                document.getElementById(`tab-${next.task}`)?.focus();
              }}
            >
              <StatusIcon state={state} />
              {duplicate && <span aria-hidden="true" data-tab-number className="shrink-0 text-11 text-muted">#{number}</span>}
              <bdi dir="auto" className="page-tab-label min-w-0 truncate" data-label={title}>{title}</bdi>
              {all && <AllowAllIcon described />}
              {/* The state is also in the accessible name. */}
              {state === "starting" && <span aria-hidden="true" className="shrink-0 text-11 text-muted">{words}</span>}
            </TipButton>
          );
        })}
      </div>}
      <TipButton ref={newTask} data-task-action="new" label={t("tabs.new")} side="below-start" onActivate={openNewTask}
        className={iconButtonClasses()}>
        <Icon name="plus" size={16} />
        <span className="sr-only">{t("tabs.new")}</span>
      </TipButton>
    </>
  );

  return (
    <ChatHistoryContext.Provider value={history.control}>
    <ChatImportContext.Provider value={importControl}>
    <div className="flex flex-1 min-h-0 flex-col"
      onFocusCapture={(event) => { if (event.target instanceof HTMLElement) lastFocus.current = event.target; }}
      onBlurCapture={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) lastFocus.current = null;
      }}>
      {headerSlot ? createPortal(headerContent, headerSlot) : <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-3 py-2">{headerContent}</div>}
      {/* Notice and live status stay outside TaskView so they remain visible and announced on Settings. */}
      {notice}
      {/* Always mounted: a region that appears already filled is often not announced. */}
      <p role="status" className={modelRefusedClosed ? "px-3 py-1 text-sm text-warn" : "sr-only"}>
        {modelRefusedClosed ? t("ai.error.model_not_offered") : ""}
      </p>
      {/* Always mounted, so the text is announced when it appears (a region that appears already filled often is not). */}
      <p role="status" className="sr-only" data-bot-applied>{botApplied ? t("settings.applied") : ""}</p>
      <SaveChatNotice notice={saveChat.notice} />
      {/* The one live region for an import failure; a file pick's failure shows inline too while Settings › Chat history is open (a Refresh failure stays here). */}
      <ImportChatNotice notice={importChat.notice} quiet={section === "settings" && settingsTab === "history" && importChat.notice?.kind !== "refresh_failed"} />
      <ChatHistoryStatus notices={history.notices} />
      <div role="status" aria-label={t("tabs.updates")} className="px-3 text-sm">
        {tasks.map((task) => (
          // A failed start on screen says so in its own panel: here it is only announced, not drawn a second time.
          <p key={task.task} className={task.phase === "ready" || (startupFailed(task.phase) && section === "tasks" && current?.task === task.task) ? "sr-only" : "text-warn"}>
            {t("tabs.task_status", { number: numberOf(task.task), status: t(`tabs.phase.${task.phase}`) })}
          </p>
        ))}
        {/* Only for a task the user is not looking at; the visible one announces through Chat. Keyed by kind: a change re-announces, no change does not. */}
        {tasks.map((task) => {
          const kind = attentionOf(task.task);
          return kind && !(section === "tasks" && current?.task === task.task)
            ? <p key={`attention-${task.task}-${kind}`} className="sr-only">{t(`attention.announce.${kind}`, { number: numberOf(task.task) })}</p>
            : null;
        })}
        {exitUnconfirmed && (
          <p className="text-muted">
            {t(tasks.length > 1 ? "tabs.unconfirmed_hint" : "tabs.unconfirmed_quit_hint")}
          </p>
        )}
        {/* On Home it stands in the content column, like what Home itself says about a start. */}
        {continueAway !== null && <p className={homeOn ? "mx-auto w-full max-w-[756px] px-5 pt-3 text-warn" : "text-warn"}>{t(continueAway.key)}</p>}
        {unlistedFailures.length > 0 && (
          <p key={unlistedFailures.join(",")} className="text-warn">
            {unlistedAll !== undefined ? t(allowNotStarted(allowAllFailed, unlistedAll)) : unlistedFailures.length === 1
              ? t("tabs.phase.failed")
              : t("tabs.startup_failures", { count: unlistedFailures.length })}
          </p>
        )}
        {(removal.closed > 0 || removal.unlisted > 0) && (
          <div key={removal.sequence}>
            {removal.closed > 0 && <p className="sr-only">{t("tabs.closed", { count: removal.closed })}</p>}
            {removal.unlisted > 0 && <p className="text-muted">{t("tabs.unlisted", { count: removal.unlisted })}</p>}
          </div>
        )}
      </div>
      <VisibleTask store={visible}>
      <TaskView className={current ? "flex min-h-0 flex-1 flex-col" : "shrink-0"}>
      <div ref={empty} hidden={tasks.length > 0} role="group" aria-label={t("tabs.label")}
        tabIndex={-1} className="sr-only">
        {connected && tasks.length === 0 && t("tabs.empty")}
      </div>
      {tasks.map((task) => (
        <Panel
          key={task.task}
          task={task}
          kept={history.kept}
          token={token}
          open={open}
          canSendPrompt={canSendPrompt}
          selected={current?.task === task.task}
          initial={task.request === null}
          isBot={botByTask[task.task] !== undefined}
          botName={botNameOf(task.task)}
          allNotStarted={startedAll.includes(task.task) ? allowNotStarted(allowAllFailed, task.task) : null}
          number={numberOf(task.task)}
          state={reports[task.task]?.state ?? tabState({ phase: task.phase, stopped: false, attention: null, running: false, lastEnd: null })}
          folder={folderOf(task.task)}
          onHide={moveHomeAfterHide}
          closeReason={!connected ? t("tabs.reason.offline") : busy ? t("tabs.reason.busy") : task.phase === "closing" ? t("tabs.reason.closing") : task.phase !== "ready" && task.phase !== "starting" && task.phase !== "stopped" ? t("tabs.reason.close_unavailable") : null}
          firstPrompt={held[task.task]?.text ?? null}
          firstPromptDisplay={held[task.task]?.shown}
          firstPromptSent={held[task.task]?.sent === true}
          firstPromptLevel={held[task.task]?.level}
          firstPromptFailed={held[task.task]?.failed === true}
          firstPromptWritten={held[task.task]?.sent === true}
          boxEmpty={homeBoxEmpty}
          onPutFirstPrompt={() => putNoticeInBox(task.task)}
          onFirstPromptFailed={() => failHeld(task.task)}
          onFirstPromptEdited={(text, shown) => patchHeld(task.task, (now) => ({ ...now, text, shown }))}
          firstPromptMessage={held[task.task]?.message ?? null}
          onFirstPromptSent={(message) => patchHeld(task.task, (now) => (now.sent && now.message === message ? now : { ...now, sent: true, message }))}
          onFirstPromptDone={() => patchHeld(task.task, () => null)}
          onDismissFirstPrompt={() => dropHeld(task.task)}
          onClose={() => { flushSync(() => show("tasks")); focusCurrent(); close(task.task); }}
          onVisible={setVisible}
          onReport={onReport}
          onSaveChat={(store, number) => saveChat.save(store, number, chatNameOf(task.task))}
          onStore={onStore}
        />
      ))}
      </TaskView>
      {homeOn && viewedClosed && (
        <ClosedTaskView task={viewedClosed} onBack={backFromClosed} load={closedLoad} onRetry={() => setLoadAttempt((n) => n + 1)}
          onContinue={(typed, confirmed) => sendContinue(viewedClosed, typed, confirmed)} resume={resume.footer}
          start={{ folder: continueFolderOf(viewedClosed), recent: chatFolderOf(viewedClosed) !== null && !recent.includes(chatFolderOf(viewedClosed)!) ? [chatFolderOf(viewedClosed)!, ...recent] : recent, onFolder: (folder) => { setContinueFolder({ row: viewedClosed.id, folder }); setPickedFolder(folder); setHomeError(null); }, full: tasks.length >= 2, connected, busy, creating: inFlight, sending: homeSending, error: homeError,
            modelOpen: homeModelOpen, onModelOpened: () => setHomeModelOpen(false) }}
          onRefresh={canRereadChat() ? importChat.refresh : undefined} refreshing={importChat.busy}
          onSave={(row) => {
            if (!row.messages || row.unloaded === true) return;
            const messages = row.messages.map((m) => ({ ...m }));
            if (row.source === "closed") saveChat.saveMessages(messages, Math.max(row.number, 1), row.name);
            else if (row.source === "imported-codex") saveChat.saveMessages(messages, 0, t("closed.imported_codex"), "Codex");
            else saveChat.saveMessages(messages, 0, t("closed.imported_claude_code"), "Claude Code");
          }}
          removeFailed={removeFailed === viewedClosed.id}
          removeBlocked={resume.startingRow === viewedClosed.id}
          onRemove={(row) => {
            const done = () => {
              flushSync(() => { setViewing(null); setRemoveFailed(null); });
              // The same file picked twice shares one id: forget it only when no other row still uses it.
              if (row.importId !== undefined && !closedTasks.getState().some((other) => other.importId === row.importId)) void forgetChat(row.importId);
              (document.getElementById("closed-tasks-title") ?? document.getElementById("home-tasks-title"))?.focus();
            };
            setRemoveFailed(null);
            const outcome = history.remove(row);
            // With a stored copy the row stays until the host has deleted it; a failure keeps the row and says so.
            if (outcome === "ok") done(); else void outcome.then((result) => { if (result === "ok") done(); else setRemoveFailed(row.id); });
          }} />
      )}
      {homeOn && !viewedClosed && (
        <Home closedTasks={listedClosed} historyKept={history.kept} historyNotices={history.notices} onDismissHistoryNotice={history.dismiss}
          restored={history.restored} onDismissRestored={() => { history.hideRestored(); document.getElementById("closed-tasks-title")?.focus(); }}
          onOpenClosed={(id) => { const row = closedList.find((r) => r.id === id); if (row) history.viewedRestored(row); setHomeError(null); setViewing(id); }} openTasks={ordered.map((task) => ({
            id: task.task, number: numberOf(task.task), folder: folderOf(task.task),
            ...labels[task.task],
            chatTitle: visibleTitleOf(task.task),
            allowAll: reports[task.task]?.allowAll === true,
            bot: bots?.find((bot) => bot.id === botByTask[task.task]) ?? null,
            state: reports[task.task]?.state ?? tabState({ phase: task.phase, stopped: false, attention: null, running: false, lastEnd: null }),
          }))}
          hiddenCount={tasks.filter((task) => labels[task.task]?.hidden).length}
          onHideTask={() => document.getElementById("home-tasks-title")?.focus()}
          onOpenTask={(id) => { setRequested(id); show("tasks"); }}
          draft={draft} onDraft={(text) => { setDraft(text); }} folder={selectedBot?.folder ?? homeFolder} recent={recent}
          bots={bots} selectedBotId={selectedBot?.id ?? null} onSelectBot={setSelectedBotId}
          onFolder={(folder) => { setPickedFolder(folder); setHomeError(null); }}
          attachments={homeFiles} onAttachments={setHomeFiles} attachMessage={homeMessage} attachmentScope={homeAttachmentScope} previewToken={token}
          full={tasks.length >= 2} connected={connected} busy={busy} creating={inFlight} sending={homeSending} error={homeError}
          notSent={homeNotices} onPutNotSent={putNoticeInBox} onDismissNotSent={dropHeld}
          onSend={sendHome} focusKey={section === "home" ? homeFocus : 0}
          modelOpen={homeModelOpen} onModelOpened={() => setHomeModelOpen(false)} />
      )}
      {section === "bots" && bots !== null && (
        <Bots bots={bots} rows={botRows} usable={botsUsable} connected={connected} busy={homeSending || busy} full={tasks.length >= 2}
          onOpenTask={(id) => { setRequested(id); show("tasks"); }}
          onMessage={(id) => { setSelectedBotId(id); setViewing(null); show("home"); setHomeFocus((n) => n + 1); }}
          onNew={(opener) => openBotForm({ mode: "pick" }, opener)}
          onEdit={(id, opener) => openBotForm({ mode: "edit", id, revision: botsRevision, original: bots.find((bot) => bot.id === id) }, opener)}
          onRemove={removeBot} revision={botsRevision} blocked={removeBlocked} removeNotice={removeNotice} error={homeError} />
      )}
      {bots !== null && botForm?.mode === "pick" && (
        <BotPresetPicker blocked={botBlocked} onPick={(preset) => { setPresetPick((n) => n + 1); setBotForm({ mode: "new", preset }); }} onCancel={closeBotForm} />
      )}
      {bots !== null && (botForm?.mode === "new" || editing) && (
        <BotForm key={botForm?.mode === "edit" ? `${botForm.id}-${botForm.gen ?? 0}` : `new-${presetPick}`} mode={botForm?.mode === "edit" ? "edit" : "new"} bot={editing} blocked={botBlocked}
          preset={botForm?.mode === "new" ? botForm.preset ?? undefined : undefined}
          onBack={botForm?.mode === "new" ? () => setBotForm({ mode: "pick" }) : undefined}
          saving={botPending !== null && botPending.kind !== "remove" && !botPending.detached} unanswered={botPending !== null && botPending.kind !== "remove" && !botPending.detached && botsOutcome !== "accepted"} error={botFormError} link={link} onRetry={retry}
          again={botForm?.mode === "edit" ? botForm.again : undefined} canApplyAgain={connected && !(botsUnknownAt !== undefined && snapshotSeq <= botsUnknownAt)} onSubmit={submitBot} onCancel={closeBotForm} />
      )}
      {/* First launch only: reads the launch task's folder, so it sits inside the visible task's owner. */}
      <Welcome folderStart={welcomeStart} />
      </VisibleTask>
    </div>
    </ChatImportContext.Provider>
    </ChatHistoryContext.Provider>
  );
}
