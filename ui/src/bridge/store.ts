import { createStore, type StoreApi } from "zustand/vanilla";
import type { AttachedFile } from "./attach";
import { type SteerResult, type CompactCode, type CompactResult, type GoalInfo, type GoalResult, type BackgroundInfo, type BackgroundStopCode, type ModelSwitchCode, type PendingSwitch, APPROVAL_CANCELLED, type ActivityCategory, type HelperKind, type HelperStatus, type HelperTool, type InstructionRow, type PreviewRefusal, type Provider, type SandboxPreset, type SkillList, type AgentList, type StopReason, type FailureClass, type FailureCode, type ToolDetail, type PromptFate, type PromptFileFailure, type SafetyLevel, type TurnFailureReason, type UiCommand, type UiEvent } from "../protocol";
import { composeWithFiles, splitFiles } from "../chat/files-prompt";
import { chatTitle } from "../chat/import-chat";
import { NEVER_SENT, type ClosedMessage } from "./closed-tasks";

export const ACTIVITY_LIMIT = 20;

/** "held": the bridge keeps it until a Safety change is over (#559). */
export type PromptStatus = "pending" | "queued" | "unknown" | "held";
/** A prompt the bridge gave back: chela never got it (`written` false), or may not have. */
/** `safety`: it was waiting for a Safety change, which is why it was given back. */
export type NotSentPrompt = { id: string; promptId?: string; text: string; files?: readonly AttachedFile[]; attachmentFailure?: PromptFileFailure; written: boolean; safety?: true; /** Over its limit where it was to be written: the queue takes it back. */ over?: true };
export type Message = {
  id: string; promptId?: string; role: "user" | "assistant"; text: string; incomplete?: boolean; promptStatus?: PromptStatus;
  /** A managed attempt without an authoritative write result (a queue receipt is not one). */
  awaitingWrite?: true;
  failure?: TurnFailureReason;
  /** The fixed class the bridge gave a generic failure (shown as "Details"); only with `failure`. */
  failureDetail?: FailureClass;
  /**
   * The reply being written (#467): chela's `message_delta` text so far, not confirmed. The authoritative `message`
   * replaces it. It becomes incomplete reply text only at an end this page saw (#587); a failure or a lost connection voids it.
   */
  preview?: string;
  /** Stop withdrew this preview; keep it visible until a replacement or the turn's end. */
  withdrawn?: true;
  /** A user message that went out with an imported chat attached as context: the chat itself is never kept here. */
  note?: PromptNote;
  /** With `note`: the earlier messages that were actually sent as context (oldest first), shown dimmed above this message. In memory only; never saved. */
  earlier?: EarlierContext;
  /** A user message that went out with added files. */
  files?: PromptFiles;
};
/** What a prompt shows when it is not what was sent (#352): the typed text, and which imported chat was attached. */
export type PromptNote = "claude-code" | "codex" | "closed";
/** The part of an earlier chat that went out with a continued task: exactly the sent messages, and whether older ones were left out. */
export type EarlierContext = { messages: { role: "user" | "assistant"; text: string }[]; omitted: boolean };
/**
 * A message with added files: what the person typed and the files, which the bubble draws as chips. The message's own
 * `text` is the whole of what was sent (typed words and the name list), so a saved or kept chat says it too.
 * `folder`: the task folder the names belong to, kept only to put an unsent message back.
 */
export type PromptFiles = { typed: string; list: readonly AttachedFile[]; folder?: string | null };
export type PromptDisplay = { text: string; note?: PromptNote; earlier?: EarlierContext; files?: PromptFiles; titleSource?: "automatic" | "skill-only" };
export type ChangedFiles = Omit<Extract<UiEvent, { type: "changed_files" }>, "type">;
/**
 * The file preview of one task (#214): the listed `path` it is for and what is known of it. The text is untrusted file
 * content, kept as a string and drawn as a text node only. A preview is dropped as soon as its path is no longer in the changed-files list.
 */
export type PreviewState =
  | { path: string; status: "loading" }
  | { path: string; status: "text"; text: string }
  | { path: string; status: "refused"; code: PreviewRefusal };
/**
 * The details view of one skill (D2): the listed `name` it is for and what is known of its description. The text is
 * third-party content, drawn as a text node only. `none`: no readable description; `unavailable`: it could not be asked or read.
 */
export type SkillDetail = { name: string } & (
  | { status: "loading" }
  | { status: "ok"; description: string }
  | { status: "none" | "unavailable" });
/** What kind of thing chela asks to do. A closed set derived from the tool id; the tool string itself is never kept. */
export type ApprovalKind = "command" | "file" | "web" | "agent" | "connector" | "other";
/**
 * One open ask. `masked`: the bridge says `action` is chela's own masked `action_display` (`action_masked`); when it
 * is false `action` is chela's raw text, shown the same way (Q1 = A, #260: chela >= 1.50.0 only asks when it can show it in full).
 */
export type ApprovalAsk = { id: string; kind: ApprovalKind; action: string; masked: boolean };
/**
 * How the last ask ended. `closed`: chela's ack came back with an error, so the answer never landed. `auto_denied`:
 * the bridge declined a request it could not show (#200), so the user was never asked.
 */
export type ApprovalOutcome = "allowed" | "denied" | "closed" | "cancelled" | "auto_denied";

/**
 * The bridge's fixed id for a request whose own id was not a short token (#200, `MALFORMED_APPROVAL_ID` in
 * bridge/src/session.rs). It names no request chela can be answered for, so it never gets a card.
 */
export const MALFORMED_APPROVAL_ID = "bridge-malformed-approval";
/** The id shape the bridge forwards (`valid_approval_id`); anything else is never answered from the UI. */
const APPROVAL_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** Whether the UI may offer Allow / Deny for this id. */
export function answerable(id: string): boolean {
  return id !== MALFORMED_APPROVAL_ID && APPROVAL_ID.test(id);
}

/** chela's tool ids (chela-tools) by kind. Anything not listed is "other", which claims nothing about the action. */
const KINDS: Record<string, ApprovalKind> = {
  bash: "command", monitor_start: "command", monitor_stop: "command",
  edit_file: "file", write_file: "file", apply_patch: "file",
  web_fetch: "web", http_fetch: "web", web_search: "web",
  agent_send: "agent", agent_list: "agent", agent_status: "agent", await_reply: "agent", ping_reply: "agent",
};
/** chela's own tools reach the model through its built-in MCP server (`mcp__chela__*`): not a user connector. */
const CHELA_MCP = "mcp__chela__";
export function kindOf(tool: string): ApprovalKind {
  if (Object.hasOwn(KINDS, tool)) return KINDS[tool]!;
  if (tool.startsWith(CHELA_MCP)) return "other";
  return tool.startsWith("mcp__") ? "connector" : "other";
}

/** At most this many helpers are kept per task (the oldest are dropped). */
export const HELPER_LIMIT = 200;
/**
 * One chela helper (sub-agent) of this task. `number` is the bridge's own counter. `status` is `running` until the
 * bridge reports the end, or `stopped` when the turn, the agent or the connection ended first. Times are the UI's own
 * clock (`startedAt`, `endedAt`); `durationSecs` is chela's figure when it sent one.
 *
 * Details (owner decision 2026-12-25): `step` joins the helper to its `agent` tool step; `agent` is a custom agent's name chela
 * itself listed; `tools` / `last` are chela's latest progress; `description`, `prompt` and `answer` are the model's own text.
 * All of it is untrusted text for the person's screen only (a text node, never markup), is never logged or written anywhere,
 * lives only as long as the open chat, and is dropped by `clearHelperDetails` when the chat closes.
 */
export type Helper = {
  number: number; kind: HelperKind; model: string | null;
  /** `background`: a background helper (`run_in_background`) whose turn ended cleanly. An ended state that claims nothing live: the bridge drops its helpers at turn end, so nobody can say whether it still works. */
  status: "running" | "stopped" | "background" | HelperStatus;
  startedAt: number; endedAt: number | null; durationSecs: number | null;
  step: string | null; agent: string | null;
  background: boolean; tools: number | null; last: HelperTool | null;
  description: string | null; prompt: string | null; answer: string | null;
};

/**
 * Every helper still running becomes `stopped` (no change, and the same array, when none runs). With `cleanEnd` (the turn ended
 * normally) a background helper becomes `background` instead: it was never told to stop, so it is not shown as stopped.
 */
function stopHelpers(helpers: Helper[], now: number, cleanEnd = false): Helper[] {
  return helpers.some((h) => h.status === "running")
    ? helpers.map((h) => (h.status === "running" ? { ...h, status: cleanEnd && h.background ? "background" as const : "stopped" as const, endedAt: now } : h))
    : helpers;
}

/** At most this many tool steps are kept for the running or last turn (the oldest are dropped). */
export const STEP_LIMIT = 200;
/**
 * One tool call of the running or last turn (#467). `detail` is the bridge's bounded display summary (untrusted text, drawn
 * as a text node, never logged). Live command output is a bounded replacement tail, not the tool result.
 * `stopped`: the turn ended before the result.
 */
export type Step = {
  id: string; name: string; detail?: ToolDetail; status: "running" | "ok" | "unknown" | "error" | "stopped";
  startedAt: number; endedAt: number | null;
  /** The full text of a shell command (#476), for the row to open on demand: untrusted, a text node only, never logged. */
  command?: string;
  /** Last lines seen while running; only for the open task's step list. */
  output?: string[];
  /** Why a failed call failed: a fixed code and, for `exit`, the exit status. */
  reason?: { code: FailureCode; exit?: number };
};
/** How the last turn went, for the collapsed "Worked for Ns" row; null while a turn runs or before the first. */
export type TurnSummary = { seconds: number; steps: number; failed: number };

function withoutPreview(m: Message): Message {
  if (m.preview === undefined) return m;
  const rest = { ...m };
  delete rest.preview;
  delete rest.withdrawn;
  return rest;
}

/** The latest reply, even when a prompt queued mid-turn follows it. */
function lastAssistantIndex(messages: readonly Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") return i;
  }
  return -1;
}

export type Connection = "connecting" | "open" | "closed" | "failed" | "terminal";

export type SafetyState = Omit<Extract<UiEvent, { type: "safety" }>, "type">;
/** "Safety changed to …", drawn after the message that was last when it happened. */
export type SafetyNote = { id: number; after: string | null; level: SafetyLevel; leftAllowAll: boolean; mayRun: boolean };
export type ModelNote = { after: string | null; from: string; model: string; provider: Provider };

export type State = {
  activity: { id: number; category: ActivityCategory }[];
  connection: Connection;
  /** Display-only, based on the first user message; undefined means none has been seen, null means it had no title. */
  firstTitle: string | null | undefined;
  messages: Message[];
  running: boolean;
  turnStartedAt: number | null;
  /** The tool calls of the running or last turn, oldest first (#467); reset by `turn_started`. */
  steps: Step[];
  /** chela said it is planning (#481); cleared by the next tool call, reply text or the end of the turn. */
  phase: "plan" | null;
  /** How many tool calls the running or last turn made and how many failed, counted apart from the capped `steps` rows. */
  stepTotal: number;
  stepFailed: number;
  /** Interrupted results after Stop, pending confirmation from the turn's end. */
  stepInterrupted: number;
  /**
   * The running turn's reply has its authoritative `text`: a `text_delta` that arrives now is a late one from that
   * reply and is ignored, until a tool call opens the next segment of the turn (chela sends no segment id).
   */
  replyFinal: boolean;
  /**
   * The turn was replayed to a socket that attached mid-turn: what chela said while the socket was away is unknown, so the reply stays
   * marked incomplete and no preview is shown until an authoritative `text` arrives after the reattach.
   */
  resumed: boolean;
  /** The socket dropped while a turn ran: the turn that a reattached socket replays continues that reply. */
  dropped: boolean;
  turnSummary: TurnSummary | null;
  /**
   * The reply the last ended turn belongs to (the latest assistant message when it ended), so its "Worked for ..." summary stays under
   * it when later messages (a refused prompt, a skipped repeat) follow with no turn of their own. Null while a turn runs or before one ended.
   */
  turnOwner: string | null;
  /** Why the last turn ended; null while a turn runs or before the first one. Set only by endTurn. */
  lastEnd: "clean" | "interrupted" | "failed" | null;
  /** Reason the bridge gave for the running or last turn's failure; set only by `turn_failed` while running, reset by `turn_started`. */
  failure: TurnFailureReason | null;
  /** The fixed class that came with `failure` (generic cards only); null when none. Reset with it. */
  failureDetail: FailureClass | null;
  /** Approval ids the bridge asked about and has not resolved in the running turn; read-only, never shown. A reconnect forgets them; an older bridge sends no status, so they are its only source. */
  pendingApprovals: string[];
  /**
   * #251: the bridge's card nonce of each pending approval id, from its `approval_asked`. A reply must echo it
   * (see `approvalReply`), so it can only ever answer the card it was given for. Cleared with `pendingApprovals`.
   */
  approvalNonces: ReadonlyMap<string, string>;
  /**
   * The asks the UI can answer, oldest first, kept in step with `pendingApprovals` (same branch adds, same events
   * remove, a turn end or start empties them). `action` is chela's display text; `masked` says chela sent it as its
   * masked `action_display` (the bridge's `action_masked`) or, when not masked, its raw text (Q1 = A). `reason` and the tool
   * string are never kept. Only a live ask carries an id, so a reconnect's status-only wait has no entry here.
   */
  asks: ApprovalAsk[];
  /** The ask whose answer was sent and not yet resolved or refused; null when none. Only that card is disabled. */
  answering: string | null;
  /**
   * How the last SHOWN ask in the running turn ended (`error !== null` is "closed", the raw text is never read), or
   * `auto_denied` when the bridge declined one during this turn without asking. Cleared by the next ask and when the
   * turn starts or ends: it describes a running turn only.
   */
  approvalOutcome: ApprovalOutcome | null;
  /**
   * The user said Deny to an ask in the running or last turn. Sticky for the turn: a later ask or outcome never
   * clears it, so a turn that then ends cleanly is still "Not done" (✕), never ✓. Reset by `turn_started`.
   */
  denied: boolean;
  /** The user's Stop reached the bridge during the running turn; cleared when a turn starts or ends. */
  stopSent: boolean;
  /**
   * The last turn ended because the user pressed Stop: Stop was sent in that turn and chela ended it as
   * `interrupted`. Any other unclean end (a drop, a dead agent, a failure) is not the user's doing. Reset by `turn_started`.
   */
  stoppedByYou: boolean;
  /**
   * The bridge's last observed approval wait, from its `approval_status` frame on THIS socket; null until that
   * frame arrives (an older bridge never sends it) and again whenever the socket changes. Once set it is the
   * only source of the passive wait: the live approval events and turn state no longer move it. It is a bridge
   * observation, not a query of chela, and it answers nothing.
   */
  approvalStatus: boolean | null;
  /**
   * The bridge's last `changed_files` snapshot for this task (replaced whole by each frame, kept across turns); null
   * until that frame arrives (an older bridge never sends it) and again whenever the socket changes, like
   * `approvalStatus`. It lists what chela's file tools changed and what the bridge's folder comparison found; `unlisted` says other tools may have changed more.
   */
  changes: ChangedFiles | null;
  /** Latest host snapshot for this open task, not part of the conversation. */
  usage: Omit<Extract<UiEvent, { type: "task_usage" }>, "type"> | null;
  /** This task's helpers, oldest first; kept across reconnects, but one still running is `stopped` when the socket drops. */
  helpers: Helper[];
  /** The file preview being shown for this task, or null. Per socket, like `changes`. */
  preview: PreviewState | null;
  /**
   * The one preview request on the wire: its own id and the path it is for, or null. At most one is in flight, and a
   * reply (or an error tied to it) counts only when it carries this id; any other id is ignored.
   */
  previewOut: { id: string; path: string } | null;
  /** The latest pick made while a request was in flight: sent, alone, once that request settles. Older picks are never sent. */
  previewNext: string | null;
  /** Counts the requests made on this store, so each gets an id of its own (`p1`, `p2`, ...). */
  previewSeq: number;
  /** The skill whose details are open for this task, or null (the list shows). Per task; reset when the socket changes. */
  skillDetail: SkillDetail | null;
  /** The one `skill_info` request not yet answered: its own id and the name it is for. The client sends it once. */
  skillOut: { id: string; name: string } | null;
  /** Counts the skill asks made on this store, answered or not (`skillAsk` moves it on every time), so each request gets an id of its own (`s1`, `s2`, ...) and an asker can tell its own ask from a later one. */
  skillSeq: number;
  /**
   * The folder (the bridge's display form, home as `~`) and sandbox preset this task was started with, from its
   * `task_info` frame; null until that frame arrives. Read-only, kept across reconnects (a task never changes them);
   * `sandbox` is null when the host passed no preset.
   */
  taskInfo: { folder: string; sandbox: SandboxPreset | null; model: string | null; provider: Provider;
    /** Confirmed native pictures for the active model (not merely the next pick). */
    pictures?: boolean;
    /** chela's own counts for this task (folder skills, connected MCP servers); null: not reported. */
    skills: number | null; connectors: number | null;
    /** Bridge-reported: chela is kept to the folder on this platform (#239). Gates the "only in this folder" line. */
    confined: boolean;
    /** chela's skill names and instruction layers for this task (#222, #224); absent when chela sent none. */
    skillList?: SkillList; instructions?: InstructionRow[];
    /** chela's agents for this task: third-party text, in memory for the open chat only, never logged or stored. */
    agentList?: AgentList;
    /** This bridge answers `skill_info` (an older one does not and is never asked). */
    skillDetails?: true;
    /** This chela loads a skill named in a prompt's `skill` (chela >= 1.62.0); otherwise a skill message goes as plain `/name args` text. */
    skillPrompts?: true;
    /** This task asks before running commands (a host where that is a setting), or was to and cannot. */
    askCommands?: true; askUnmet?: true;
    /** This task has been at a level that could write. */
    wasWritable?: true;
    /** This chela also loads a per-turn skill on a Claude Code model (chela >= 1.64.0, chela#536); without it skills stay off there. */
    skillsOnClaudeCode?: true;
    /** The id this open chat is saved under when its task closes (#488): the desktop also keeps a safety copy of it under the same id. */
    historyId?: string;
    /** The task's model can be changed; this is the one it was started with. */
    switchFrom?: string; /** This task's chela is too old to change models. */ switchUnmet?: true; /** Whether it can was not found out. */ switchUnchecked?: true; canCompact?: true; canSteer?: true } | null;
  /** The bridge-confirmed request and the local write are tracked independently. */
  compactRequest: string | null;
  compactSent: string | null;
  /** Until the first task_info, capability may still describe the previous connection. */
  compactReady: boolean;
  compactSeen: string[];
  compactResult: CompactResult | null;
  compactRefusal: CompactCode | null;
  /** The chat's goal as last reported; null until proved supported (or not supported). */
  goal: GoalInfo | null;
  /** The outstanding `set_goal` request, from the bridge snapshot. */
  goalRequest: string | null;
  /** The `set_goal` this page wrote and whose result it waits for. */
  goalSent: string | null;
  goalReady: boolean;
  goalResult: GoalResult | null;
  /** A change from this page finished other than `done` while its dialog was closed. */
  goalNotChanged: boolean;
  /** Whether a goal dialog is open; both providers share this task's fact. */
  goalDialogOpen: boolean;
  /** A `set_goal` for `request` was written. */
  noteGoal: (request: string) => void;
  /** The goal dialog opened or closed. Opening clears the line's notice. */
  noteGoalDialog: (open: boolean) => void;
  /** What chela keeps running in the background, once a `bg_state` proved support; null before or when not supported. */
  background: BackgroundInfo | null;
  /** This chat has had a monitor: its card stays even when the list is empty. */
  backgroundSeen: boolean;
  /** The last stop the person asked for (its code is null while it waits), for the line under the rows. */
  backgroundStop: { request: string; target: string; label: string; code: BackgroundStopCode | null } | null;
  /** Record a stop the person asked for; it replaces the previous line. */
  noteBackgroundStop: (request: string, target: string, label: string) => void;
  steerReady: boolean;
  steerRequest: string | null;
  steerResult: SteerResult | null;
  /** The `set_model` requests not answered yet, oldest first: the last one is what the next turn gets. The host's `task_info` restores them. */
  switching: PendingSwitch[];
  /** The model each request this page knows of asked for: a result is matched by its request, never by position. */
  asked: Record<string, string>;
  /** The last change that did not happen, until the next one or the next message. */
  switchFailure: { code: ModelSwitchCode; to: string } | null;
  /** A change the engine confirmed and no reply has finished since. */
  switched: { from: string; to: string } | null;
  /** The first reply after a change failed with nothing to show: the message is still in the chat. */
  unanswered: { from: string; to: string } | null;
  /** "Now using X" lines: each stands after message `after` (null: before any message). Only the engine's confirmation adds one. */
  modelNotes: ModelNote[];
  /** The turn was ended here without its `turn_ended`, or by an error that chela may follow with one: that one is expected. */
  endDue: boolean;
  /** Counts each `turn_ended` that found no turn and was not expected (the message queue reads it). */
  strayEnds: number;
  /** The bridge's Safety state for this socket; null until it says one (the level then cannot be changed). */
  safety: SafetyState | null;
  safetyNotes: SafetyNote[];
  /**
   * While the chat is on Allow all: whether this page saw that level chosen here (true), or merely loaded or
   * reconnected into it (false, so it cannot know which commands ran). null when not on Allow all.
   */
  allowAllWatched: boolean | null;
  /** A command started while this page could see the chat on Allow all. */
  allowAllCommand: boolean;
  /**
   * The two above as they were when the level left Allow all, until the line for that change is written: the Safety
   * state and `task_info` may both say the new level before it.
   */
  allowAllLeft: { watched: boolean; command: boolean } | null;
  /**
   * The level as the bridge last said it, in `task_info` and in the Safety state. `taskInfo` and `safety` above are
   * these two made to agree, so every place that shows the level shows the same one.
   */
  reportedLevel: ReportedLevel | null;
  reportedSafety: SafetyState | null;
  /** Prompts the bridge gave back, oldest first, until dismissed. */
  notSent: NotSentPrompt[];
  /** Explicitly unsure prompt IDs for journal merges, even after the notice is dismissed. */
  unsurePromptIds: string[];
  /** What the bridge said became of the prompt shown as message `id`. */
  promptFate: (id: string, fate: PromptFate, attachmentFailure?: PromptFileFailure) => void;
  dismissNotSent: (id: string) => void;
  /** Puts away a failed change when there is no chela left to tell (the bridge hears `dismiss_safety` otherwise). */
  hideSafetyFailure: () => void;
  /** A `set_model` for `to` was written to the socket. */
  noteSwitch: (request: string, to: string) => void;
  noteCompact: (request: string) => void;
  compactNotSent: (code: CompactCode) => void;
  /** The person moved on: the line about the last summary goes. */
  clearCompactLine: () => void;
  /** It could not be written. */
  switchNotSent: (to: string) => void;
  /** The fixed stop code once the agent has stopped (#200); null while it is alive. Never shown as text. */
  stopped: StopReason | null;
  /** Stable code of the last refused command; cleared on reconnect and on the next sent prompt. */
  error: string | null;
  setConnection: (connection: Connection, promptTail?: true) => void;
  /** Receipt of the bridge's final boundary, not just the end of the socket. */
  promptTail: boolean;
  /** Something the task said may not have reached this page: a socket that had opened dropped, or events were lost. */
  missed: boolean;
  markMissed: () => void;
  /** Puts a kept chat's messages above everything, for a task that carries the chat on. Once per store. */
  seed: (earlier: readonly Omit<ClosedMessage, "id">[]) => void;
  addUser: (text: string, promptStatus?: PromptStatus, note?: PromptNote, earlier?: EarlierContext, files?: PromptFiles, promptId?: string, titleSource?: "automatic" | "skill-only") => string;
  addSteered: (reply: string, request: string, text: string) => void;
  settlePrompt: (id: string, status: Exclude<PromptStatus, "pending">) => void;
  /** Show a stable refusal code (e.g. a command that could not be sent). */
  fail: (code: string) => void;
  /** "Show in chat" on a helper (or any step id): the chat opens that step's card and focuses it. `n` changes on every request, so asking twice works. */
  showStepRequest: { id: string; n: number } | null;
  showStep: (id: string) => void;
  /** Drops the command output tails when the chat closes. */
  clearToolOutput: () => void;
  /** Drops every helper's description, prompt and answer (the chat closed). The rows themselves stay as counts and states. */
  clearHelperDetails: () => void;
  /**
   * The user picked `path`: it shows as loading. Returns the id of the request to send now when none is in flight, or
   * null when one is, and this pick waits (replacing any earlier waiting pick) until `previewDue` hands it out.
   */
  previewAsk: (path: string) => string | null;
  /** The pick waiting for the in-flight request to settle, now in flight itself (the caller sends it), or null. */
  previewDue: () => { id: string; path: string } | null;
  /** A frame that was meant as the reply to request `id` could not be read: settles it (as unavailable) when it is the one in flight. */
  previewUnreadable: (id: string) => void;
  /** A preview of `path` cannot be asked for (no live socket): show the fixed reason. */
  previewFailed: (path: string, code: PreviewRefusal) => void;
  /** The user opened the details of skill `name`: it shows as loading and a request is made (a newer one replaces it). `read: false`: nothing can be read for it (no known file), so it shows as having no description at once. */
  skillAsk: (name: string, read?: boolean) => void;
  /** Back from the details view. A reply still in flight is then ignored. */
  skillClose: () => void;
  /** Request `id` could not be sent or its reply could not be read: it shows as unavailable (no-op unless it is the one out). */
  skillFailed: (id: string) => void;
  /** The user's Stop was sent for the running turn (no-op when none runs). */
  noteStop: () => void;
  /** The answer to ask `id` was written to the socket (no-op unless that ask is still open). */
  noteAnswer: (id: string) => void;
  /** A frame was unreadable: show it and end any running turn (its end may be the lost frame). The reason is for the client's log. */
  drop: (reason: string) => void;
  apply: (event: UiEvent, now?: number) => void;
};

/** A prompt still waiting when what becomes of it can no longer be heard. */
function unsureIfHeld(messages: Message[]): Message[] {
  return messages.some((m) => m.promptStatus === "held")
    ? messages.map((m) => (m.promptStatus === "held" ? { ...m, promptStatus: "unknown" as const } : m))
    : messages;
}

/** How far a preset lets chela go. */
const REACH: Record<SandboxPreset, number> = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2, "allow-all": 2 };

/** What the running process reported about its level. The model and provider live in `taskInfo` alone. */
type ReportedLevel = Pick<NonNullable<State["taskInfo"]>, "sandbox" | "askCommands" | "askUnmet">;

/**
 * One level for every place that shows it. `task_info` and the Safety state both report the running chela; should they
 * ever differ, the looser of the two is shown, never the stricter.
 */
function agreed(info: State["taskInfo"], reported: ReportedLevel | null, safety: SafetyState | null): { taskInfo: State["taskInfo"]; safety: SafetyState | null } {
  if (!info || !reported) return { taskInfo: info, safety };
  const task = { ...info, sandbox: reported.sandbox };
  delete task.askCommands;
  delete task.askUnmet;
  if (reported.askCommands) task.askCommands = true;
  if (reported.askUnmet) task.askUnmet = true;
  if (!safety) return { taskInfo: task, safety };
  const told = safety.level.sandbox;
  const sandbox = task.sandbox !== null && REACH[task.sandbox] > REACH[told] ? task.sandbox : told;
  const asks = task.askCommands === true && task.askUnmet !== true;
  const ask = safety.level.ask && asks;
  const shown = { ...task, sandbox: task.sandbox === null ? null : sandbox };
  // Asking that the Safety state says is off is not claimed; one that is wanted and cannot be has its own notice.
  if (shown.askCommands && !shown.askUnmet && !safety.level.ask) delete shown.askCommands;
  return { taskInfo: shown, safety: { ...safety, level: { sandbox, ask } } };
}

/** Tools that run no command themselves. Any other (a helper, a connector, one not known here) may have run one. */
const COMMAND_FREE: ReadonlySet<ToolDetail["kind"]> = new Set(["read", "edit", "search", "web", "web_search", "skill"]);

/**
 * Keep track of whether this page can tell if a command ran under the current Allow all level. Loading or
 * reconnecting into Allow all makes that unknown; a change watched in this page makes it known.
 */
function trackLevel(s: State, sandbox: SandboxPreset | null): Pick<State, "allowAllWatched" | "allowAllCommand" | "allowAllLeft"> {
  if (sandbox !== "allow-all") {
    if (s.allowAllWatched === null) return { allowAllWatched: null, allowAllCommand: false, allowAllLeft: s.allowAllLeft };
    // Left twice before a line for it came: what was true of either time counts.
    const allowAllLeft = { watched: s.allowAllWatched && s.allowAllLeft?.watched !== false, command: s.allowAllCommand || s.allowAllLeft?.command === true };
    return { allowAllWatched: null, allowAllCommand: false, allowAllLeft };
  }
  // Allow all again, while the line for leaving it may still be on its way: that line needs what was known then.
  const { allowAllLeft } = s;
  if (s.allowAllWatched !== null) return { allowAllWatched: s.allowAllWatched, allowAllCommand: s.allowAllCommand, allowAllLeft };
  // Only the level of this connection counts: what was true before a drop says nothing about what ran during it.
  const before = s.safety?.level.sandbox ?? null;
  if (before !== null && before !== "allow-all") return { allowAllWatched: true, allowAllCommand: false, allowAllLeft };
  return { allowAllWatched: false, allowAllCommand: false, allowAllLeft };
}

/**
 * Something that may be a command was seen. It counts for the Allow all level of now, and for one just left whose line
 * has not come yet: the news of a command may arrive after the new level.
 */
function sawCommand(s: Pick<State, "allowAllWatched" | "allowAllLeft">): Partial<State> {
  return { ...(s.allowAllWatched !== null && { allowAllCommand: true }), ...(s.allowAllLeft && { allowAllLeft: { ...s.allowAllLeft, command: true } }) };
}

/** The reply without the marks a lost connection gave it (the turn it continues is running again). */
function withoutMarks(m: Message): Message {
  const rest = { ...m };
  delete rest.incomplete;
  delete rest.failure;
  delete rest.failureDetail;
  return rest;
}

/** Mark the running turn's reply incomplete, even when a prompt follows it. `keep`: its standing preview stays as reply text (#587). */
export function markLastAssistant(messages: Message[], keep: boolean, failure?: TurnFailureReason, failureDetail?: FailureClass): Message[] {
  const marker = { incomplete: true, ...(failure && { failure, ...(failureDetail && { failureDetail }) }) };
  const at = lastAssistantIndex(messages);
  if (at < 0) return [...messages, { id: `failed-${messages.length}`, role: "assistant", text: "", ...marker }];
  return messages.map((m, i) => {
    if (i !== at) return withoutPreview(m);
    return { ...withoutPreview(m), text: m.text + (keep ? m.preview ?? "" : ""), ...marker };
  });
}

/**
 * `stop_reason` values that mean the reply is whole. Real chela (`stop_reason_for` in main.rs) sends
 * done, assistant_stopped (a normal reply), done_failure, context_exhausted, duplicate_skipped and
 * interrupted; the bridge adds error. Anything not listed fails closed (marked incomplete).
 */
const CLEAN = new Set(["done", "assistant_stopped", "end_turn"]);

/** Decisions this UI sends (or an older one did) that allow the action; anything else is never read as "allowed". */
const ALLOWING = new Set(["once", "always"]);

/** Bridge errors that refuse an `approval_reply`: the answer did not land, so the card that sent it is answerable again. */
export const REPLY_REFUSED: ReadonlySet<string> = new Set(["unknown_approval", "bad_decision", "stale_approval", "bad_command"]);

/** Take one ask out of the pending sets (its card, its nonce, and its in-flight answer). */
function settle(s: State, id: string): Partial<State> {
  const approvalNonces = new Map(s.approvalNonces);
  approvalNonces.delete(id);
  return {
    pendingApprovals: s.pendingApprovals.filter((pending) => pending !== id),
    approvalNonces,
    asks: s.asks.filter((ask) => ask.id !== id),
    ...(s.answering === id && { answering: null }),
  };
}

/**
 * The ONLY code that clears `running`. Marking the reply and the announcement both follow `lastEnd`,
 * so a new way for a turn to end cannot forget either. No-op when no turn is running.
 */
/**
 * The request in flight ended without an answer (events lost, or a refused command): it is no longer out. If it is the
 * pick on screen it reads as unavailable (a click asks again); a newer waiting pick is left loading and is sent next.
 */
function settled(s: State): Partial<State> {
  const shown = s.preview;
  return {
    previewOut: null,
    ...(shown?.status === "loading" && shown.path === s.previewOut?.path && s.previewNext === null && { preview: { path: shown.path, status: "refused" as const, code: "unavailable" as const } }),
  };
}

function endTurn(s: State, clean: boolean, stopReason?: string, now = Date.now(), keep = false): Partial<State> {
  if (!s.running) return {};
  // Steps with no result are neutral. Only a confirmed interrupted end attributes a result to Stop.
  const notInterrupted = stopReason !== "interrupted";
  const failedSteps = s.stepFailed + (notInterrupted ? s.stepInterrupted : 0);
  const steps = s.steps.some((st) => st.status === "running") || (notInterrupted && s.stepInterrupted > 0)
    ? s.steps.map((st): Step => {
      if (st.status === "running") return { ...st, status: "stopped", endedAt: now };
      if (notInterrupted && st.status === "stopped") return { ...st, status: "error", reason: { code: "interrupted" } };
      return st;
    })
    : s.steps;
  // A recorded failure overrides a clean stop reason (fail closed) and any later "interrupted" cause.
  const failed = s.failure !== null;
  // The first reply on a new model: a failure with no words and no steps is told as the model's.
  const reply = [...s.messages].reverse().find((m) => m.role === "assistant" || m.role === "user");
  const silent = s.stepTotal === 0 && (reply?.role !== "assistant" || (reply.text === "" && reply.preview === undefined));
  return {
    // A silent failure on the new model keeps the change open, so a retried reply that fails again still offers going back.
    ...(s.switched && {
      ...(!(failed && silent) && { switched: null }),
      ...(failed && silent && { unanswered: s.switched }),
    }),
    running: false,
    turnOwner: [...s.messages].reverse().find((m) => m.role === "assistant")?.id ?? null,
    turnStartedAt: null,
    steps,
    phase: null,
    turnSummary: { seconds: Math.max(0, Math.round((now - (s.turnStartedAt ?? now)) / 1000)), steps: s.stepTotal, failed: failedSteps },
    stepFailed: failedSteps,
    replyFinal: false,
    resumed: false,
    pendingApprovals: [],
    approvalNonces: new Map(),
    asks: [],
    answering: null,
    approvalOutcome: null,
    stopSent: false,
    stoppedByYou: !failed && !clean && s.stopSent && stopReason === "interrupted",
    lastEnd: failed ? "failed" : clean ? "clean" : "interrupted",
    // A preview still standing was never confirmed: its reply reads as incomplete, with the text only if `keep` and nothing failed.
    messages: clean && !failed && !s.resumed && !s.messages.some((m) => m.preview !== undefined)
      ? s.messages
      : markLastAssistant(s.messages, keep && !failed, s.failure ?? undefined, s.failureDetail ?? undefined),
  };
}

/** The socket is gone: the turn and what was waiting can no longer be followed. `final`: the bridge said everything had reached the page. */
function afterDrop(s: State, final = false): Partial<State> {
  const ended: Partial<State> = endTurn(s, false, undefined, undefined, final);
  return { ...ended, messages: unsureIfHeld(ended.messages ?? s.messages), helpers: stopHelpers(s.helpers, Date.now()), ...(s.running && { dropped: true }), ...(s.allowAllWatched === true && { allowAllWatched: false as const }) };
}

/** Events were lost: the same, for what a later event would have told. */
function afterLoss(s: State, now: number): Partial<State> {
  const ended: Partial<State> = endTurn(s, false);
  return { ...ended, messages: unsureIfHeld(ended.messages ?? s.messages), helpers: stopHelpers(s.helpers, now), allowAllLeft: null, ...(s.allowAllWatched === true && { allowAllWatched: false as const }) };
}

/**
 * The `approval_reply` for a pending card, bound to it by the card nonce of its `approval_asked` (#251); null when no
 * card is pending for `id` (it was resolved or cancelled), so a late click sends nothing.
 */
export function approvalReply(s: Pick<State, "approvalNonces">, id: string, decision: string): Extract<UiCommand, { type: "approval_reply" }> | null {
  const nonce = s.approvalNonces.get(id);
  return nonce === undefined ? null : { type: "approval_reply", id, nonce, decision };
}

/**
 * The conversation as a saved chat keeps it: the messages, and each one given back as not sent in the place it was sent.
 * Ids are numbered in the order messages are made, which is what gives the place.
 */
export function savedMessages(s: Pick<State, "messages" | "notSent">): Message[] {
  // A seeded message has a negative number; a steered row has no number at all and is skipped.
  const order = (id: string) => {
    const number = id.slice(1);
    return /^-?\d+$/.test(number) ? Number(number) : null;
  };
  const all = s.messages.map((m): Message => m.awaitingWrite || m.promptStatus === "held" ? { ...m, promptStatus: "unknown" } : m);
  for (const given of s.notSent) {
    const mark = order(given.id);
    let at = all.length;
    if (mark !== null) {
      at = 0;
      for (let i = 0; i < all.length; i++) {
        const number = order(all[i]!.id);
        if (number === null) continue;
        if (number > mark) break;
        at = i + 1;
      }
    }
    all.splice(at, 0, { id: given.id, ...(given.promptId && { promptId: given.promptId }), role: "user", text: composeWithFiles(given.text, given.files ?? []), ...(given.written ? { promptStatus: "unknown" as const } : NEVER_SENT) });
  }
  return all;
}

/** One task's store. Everything a task owns lives here, including its message and Activity counters. */
export type TaskStore = StoreApi<State>;

type CompactStatusState = Pick<State, "compactRequest" | "compactSent" | "compactSeen" | "compactResult" | "compactRefusal">;

export const activeCompact = (s: Pick<State, "compactRequest" | "compactSent">) => s.compactRequest ?? s.compactSent;

function compactOutcome(s: State, result: CompactResult, replay = false): Partial<CompactStatusState> {
  const { request } = result;
  if (s.compactSeen.includes(request)) return {};
  const own = s.compactSent === request;
  const active = s.compactRequest === request;
  return {
    compactSeen: [...s.compactSeen, request],
    ...(own && { compactSent: null }),
    ...(active && { compactRequest: null }),
    // A snapshot also carries the previous answer while a different request is running.
    ...((!replay || own || active || activeCompact(s) === null) && { compactResult: result, compactRefusal: null }),
  };
}

const clearedCompact = { compactSent: null, compactRequest: null, compactResult: null, compactRefusal: null };
const hasMonitor = (info: BackgroundInfo | null) => info !== null && info.state === "ok" && info.items.some((item) => item.kind === "monitor");
const hasWork = (info: BackgroundInfo | null) => info !== null && info.items.length + info.omitted > 0;
/** Set the background snapshot; the card stays once this chat has had a monitor. */
const applyBackground = (s: State, next: BackgroundInfo | null): Partial<State> => ({
  background: next,
  // Work in the background while Allow all is on: a warning too many is better than one too few.
  ...(hasWork(next) && sawCommand(s)),
  ...(hasMonitor(next) && !s.backgroundSeen ? { backgroundSeen: true as const } : {}),
});

export const activeGoal = (s: Pick<State, "goalRequest" | "goalSent">) => s.goalRequest ?? s.goalSent;

function goalOutcome(s: State, result: GoalResult): Partial<State> {
  const own = s.goalSent === result.request;
  const active = s.goalRequest === result.request;
  return {
    ...(own && { goalSent: null }),
    ...(active && { goalRequest: null }),
    goalResult: result,
    ...(result.code === "done"
      ? { goalNotChanged: false }
      : own && !s.goalDialogOpen
        ? { goalNotChanged: true }
        : {}),
  };
}

function recoverGoal(s: State, pending?: string): Partial<State> {
  const local = s.goalSent !== pending ? s.goalSent : null;
  const known = s.goalRequest !== pending ? s.goalRequest : null;
  const request = local ?? known;
  return {
    ...(local && { goalSent: null }),
    ...(known && { goalRequest: null }),
    ...(request && s.goalResult?.request !== request && {
      goalResult: { request, code: "unknown" as const },
      ...(local && !s.goalDialogOpen && { goalNotChanged: true }),
    }),
  };
}

function recoverCompact(s: State, pending?: string): Partial<CompactStatusState> {
  const local = s.compactSent !== pending ? s.compactSent : null;
  const known = s.compactRequest !== pending ? s.compactRequest : null;
  const request = local ?? known;
  return {
    ...(local && { compactSent: null }),
    ...(known && { compactRequest: null }),
    ...(request && { compactResult: { request, code: "unknown" }, compactRefusal: null }),
  };
}

/** The model and its provider change together, so the tile never shows the old service beside the new model. */
function switchedTo(s: State, model: string, provider: Provider): Partial<State> {
  const info = s.taskInfo;
  if (!info || info.model === model) return info ? { taskInfo: { ...info, provider } } : {};
  const taskInfo = { ...info, model, provider };
  delete taskInfo.pictures;
  const from = info.model ?? "";
  // Between turns: under the last reply, above a message already waiting for the new model.
  const anchor = [...s.messages].reverse().find((m) => m.role === "assistant") ?? s.messages.at(-1);
  const after = anchor?.id ?? null;
  const before = s.modelNotes.at(-1);
  // Two changes with nothing between them are one line, and none when the first model is back.
  const same = before !== undefined && before.after === after;
  const origin = same ? before.from : from;
  const rest = same ? s.modelNotes.slice(0, -1) : s.modelNotes;
  const back = origin === model;
  return {
    taskInfo,
    modelNotes: back ? rest : [...rest, { after, from: origin, model, provider }],
    switched: back || from === "" ? null : { from: origin, to: model },
    unanswered: null,
  };
}

/**
 * Build one task's store, fed only by protocol events and by the user's own sent prompts. There is no
 * module-level instance: the owner creates one and hands it to its client and its views (see `owner.tsx`).
 */
export function createTaskStore(firstTitle?: string | null): TaskStore {
  let counter = 0;
  let activityId = 0;
  const nextId = () => `m${++counter}`;
  return createStore<State>()((set, get) => ({
    connection: "connecting",
    activity: [],
    firstTitle,
    messages: [],
    running: false,
    turnStartedAt: null,
    steps: [],
    phase: null,
    stepTotal: 0,
    stepFailed: 0,
    stepInterrupted: 0,
    replyFinal: false,
    resumed: false,
    dropped: false,
    turnSummary: null,
    turnOwner: null,
    lastEnd: null,
    failure: null,
    failureDetail: null,
    pendingApprovals: [],
    approvalNonces: new Map(),
    asks: [],
    answering: null,
    approvalOutcome: null,
    denied: false,
    stopSent: false,
    stoppedByYou: false,
    approvalStatus: null,
    changes: null,
    usage: null,
    helpers: [],
    showStepRequest: null,
    preview: null,
    previewOut: null,
    previewNext: null,
    previewSeq: 0,
    skillDetail: null,
    skillOut: null,
    skillSeq: 0,
    taskInfo: null,
    switching: [],
    compactRequest: null,
    compactSent: null,
    compactReady: false,
    compactSeen: [],
    compactResult: null,
    compactRefusal: null,
    goal: null,
    goalRequest: null,
    goalSent: null,
    goalReady: false,
    goalResult: null,
    goalNotChanged: false,
    goalDialogOpen: false,
    background: null,
    backgroundSeen: false,
    backgroundStop: null,
    noteGoal: (goalSent) => set({ goalSent, goalResult: null }),
    noteGoalDialog: (open) => set({ goalDialogOpen: open, ...(open ? { goalNotChanged: false } : {}) }),
    noteBackgroundStop: (request, target, label) => set({ backgroundStop: { request, target, label, code: null } }),
    steerReady: false,
    steerRequest: null,
    steerResult: null,
    noteCompact: (compactSent) => set({ compactSent, compactResult: null, compactRefusal: null }),
    compactNotSent: (compactRefusal) => set((s) => activeCompact(s) === null ? { compactRefusal, compactResult: null } : s),
    clearCompactLine: () => set({ compactResult: null, compactRefusal: null }),
    asked: {},
    switchFailure: null,
    switched: null,
    unanswered: null,
    modelNotes: [],
    endDue: false,
    strayEnds: 0,
    safety: null,
    safetyNotes: [],
    allowAllWatched: null,
    allowAllCommand: false,
    allowAllLeft: null,
    reportedLevel: null,
    reportedSafety: null,
    notSent: [],
    unsurePromptIds: [],
    missed: false,
    promptTail: false,
    promptFate: (id, fate, attachmentFailure) => set((s) => {
      const message = s.messages.find((m) => m.id === id);
      if (!message) return {};
      if (fate === "held" || fate === "sent") {
        return { messages: s.messages.map((m) => {
          if (m !== message) return m;
          return fate === "held" ? { ...m, promptStatus: "held" } : { ...m, awaitingWrite: undefined, promptStatus: "queued" };
        }) };
      }
      // Not in the conversation: it is offered back instead.
      const text = message.files?.typed ?? message.text;
      const staged = message.files?.list.filter((file) => file.id !== undefined) ?? [];
      const failedIndex = attachmentFailure?.index;
      const failedFile = failedIndex === undefined ? undefined : staged[failedIndex];
      const failure = attachmentFailure && { rule: attachmentFailure.rule,
        ...(failedFile && { index: message.files!.list.indexOf(failedFile) }) };
      return {
        messages: s.messages.filter((m) => m !== message),
        ...(fate === "unsure" && message.promptId && { unsurePromptIds: [...s.unsurePromptIds, message.promptId] }),
        notSent: [...s.notSent, { id, promptId: message.promptId, text, ...(message.files && { files: message.files.list }), written: fate === "unsure",
          ...(failure && { attachmentFailure: failure }),
          ...(!failure && (fate === "not_sent" && (message.promptStatus === "held" || s.safety?.pending || s.safety?.changing) || fate === "over_limit") && { safety: true as const }),
          ...(fate === "over_limit" && { over: true as const }) }],
      };
    }),
    dismissNotSent: (id) => set((s) => ({ notSent: s.notSent.filter((p) => p.id !== id) })),
    hideSafetyFailure: () => set((s) => (s.safety ? { safety: { ...s.safety, failed: null }, reportedSafety: s.reportedSafety && { ...s.reportedSafety, failed: null } } : {})),
    noteSwitch: (request, to) => set((s) => ({ switching: [...s.switching, { request, model: to }], asked: { ...s.asked, [request]: to }, switchFailure: null, unanswered: null })),
    switchNotSent: (to) => set({ switchFailure: { code: "refused", to } }),
    stopped: null,
    error: null,
    // A reconnect cannot know whether a turn is still streaming (the bridge sends no snapshot
    // yet), so a dropped socket ends the running state; the conversation itself is kept.
    // A drop mid-turn may have lost events, so the last reply is marked incomplete.
    // Approval status, changed files and Activity are per socket; neither carries over on reconnect.
    markMissed: () => set({ missed: true }),
    setConnection: (connection, promptTail) =>
      set((s) => ({
        connection,
        ...(promptTail && { promptTail }),
        endDue: false,
        activity: [],
        approvalStatus: null,
        changes: null,
        usage: null, // sent again on attach; an old count must not look current
        preview: null,
        previewOut: null,
        previewNext: null,
        // The new socket's `task_info` says which model is in use and which requests are still pending.
        switching: [],
        asked: {},
        safety: null,
        reportedSafety: null,
        allowAllLeft: null,
        ...(s.allowAllWatched === true && { allowAllWatched: false as const }),
        // A request is per socket: one in flight is lost with it, and the open details read as unavailable, not as loading forever.
        skillOut: null,
        ...(s.skillDetail?.status === "loading" && { skillDetail: { name: s.skillDetail.name, status: "unavailable" as const } }),
        compactReady: false,
        goalReady: false,
        steerReady: false,
        background: null,
        backgroundStop: null,
        ...(connection === "terminal" && clearedCompact),
        ...(connection === "terminal" && { goal: null, goalRequest: null, goalSent: null, goalResult: null, goalNotChanged: false, goalDialogOpen: false, backgroundSeen: false }),
        ...(connection === "open" ? { error: null } : afterDrop(s, promptTail)),
      })),
    seed: (earlier) => set((s) => {
      // Negative numbers: they sort before every message made in this task (`savedMessages`).
      if (earlier.length === 0 || s.messages.some((m) => m.id.startsWith("m-"))) return {};
      const before = earlier.map(({ promptId, role, text, incomplete, promptStatus, note }, i): Message => {
        const sent = role === "user" ? splitFiles(text) : null;
        return {
          id: `m${i - earlier.length}`, role, text, ...(promptId && { promptId }),
          ...(incomplete === true && { incomplete }),
          // Keep the saved receipt as-is; the bubble interprets it as history, not a live prompt.
          ...(promptStatus && { promptStatus }),
          ...(sent && { files: { typed: sent.typed, list: sent.names.map((name) => ({ name, nameOnly: false })) } }),
          // Kept so that closing again saves it.
          ...(note && { note }),
        };
      });
      // These messages belong to the kept part, not this task's automatic title.
      return { messages: [...before, ...s.messages] };
    }),
    addUser: (text, promptStatus, note, earlier, files, promptId, titleSource) => {
      const id = nextId();
      const message: Message = { id, role: "user", text, ...(promptId && { promptId }), ...(promptId && promptStatus === "pending" && { awaitingWrite: true }), ...(promptStatus && { promptStatus }), ...(note && { note }), ...(earlier && earlier.messages.length > 0 && { earlier }), ...(files && { files }) };
      set((s) => ({ messages: [...s.messages, message], error: null, switchFailure: null, unanswered: null,
        ...(titleSource !== "automatic" && s.firstTitle === undefined && { firstTitle: titleSource === "skill-only" ? null : chatTitle(files?.typed ?? text) }) }));
      return id;
    },
    addSteered: (reply, request, text) => set((s) => {
      const at = s.messages.findIndex((m) => m.id === reply && m.role === "assistant");
      if (at < 0) return { missed: true };
      const message: Message = { id: `steered-${request}`, promptId: request, role: "user", text };
      return { messages: [...s.messages.slice(0, at), message, ...s.messages.slice(at)] };
    }),
    settlePrompt: (id, promptStatus) => set((s) => ({
      // "unknown" -> "queued": a late receipt for the same prompt id still counts.
      messages: s.messages.map((message) => message.id === id && (message.promptStatus === "pending" || (promptStatus === "queued" && message.promptStatus === "unknown"))
        ? { ...message, promptStatus }
        : message),
    })),
    fail: (code) => set({ error: code }),
    showStep: (id) => set((s) => ({ showStepRequest: { id, n: (s.showStepRequest?.n ?? 0) + 1 } })),
    clearToolOutput: () => set((s) => ({ steps: s.steps.map((step) => step.output === undefined ? step : { ...step, output: undefined }) })),
    clearHelperDetails: () => set((s) => ({
      helpers: s.helpers.map((h) => ({ ...h, description: null, prompt: null, answer: null })),
      showStepRequest: null,
    })),
    previewAsk: (path) => {
      const { previewOut, previewSeq } = get();
      if (previewOut !== null) {
        set({ preview: { path, status: "loading" }, previewNext: path });
        return null;
      }
      const id = `p${previewSeq + 1}`;
      set({ preview: { path, status: "loading" }, previewOut: { id, path }, previewNext: null, previewSeq: previewSeq + 1 });
      return id;
    },
    previewDue: () => {
      const { previewOut, previewNext, preview, previewSeq } = get();
      if (previewOut !== null || previewNext === null) return null;
      // A pick that was dropped meanwhile (its row left the list) is never sent.
      if (preview?.status !== "loading" || preview.path !== previewNext) {
        set({ previewNext: null });
        return null;
      }
      const out = { id: `p${previewSeq + 1}`, path: previewNext };
      set({ previewOut: out, previewNext: null, previewSeq: previewSeq + 1 });
      return out;
    },
    previewUnreadable: (id) => set((s) => (s.previewOut?.id === id ? settled(s) : {})),
    previewFailed: (path, code) => set((s) => ({
      preview: { path, status: "refused", code },
      // A request that could not be written is no longer in flight, and the pick it was for is no longer waiting.
      ...(s.previewOut?.path === path && { previewOut: null }),
      ...(s.previewNext === path && { previewNext: null }),
    })),
    skillAsk: (name, read = true) => set((s) => {
      // Every ask, whatever it comes to, moves the counter on: it is the one token a caller reads right after its own ask to
      // tell later, from the counter alone, whether the details slot still holds that ask (the Skills page may have asked since).
      const skillSeq = s.skillSeq + 1;
      if (!read) return { skillDetail: { name, status: "none" }, skillOut: null, skillSeq };
      // An older bridge would refuse the command: never send it, say unavailable.
      if (!s.taskInfo?.skillDetails) return { skillDetail: { name, status: "unavailable" }, skillOut: null, skillSeq };
      return { skillDetail: { name, status: "loading" }, skillOut: { id: `s${skillSeq}`, name }, skillSeq };
    }),
    skillClose: () => set({ skillDetail: null, skillOut: null }),
    skillFailed: (id) => set((s) => (s.skillOut?.id === id ? { skillOut: null, skillDetail: { name: s.skillOut.name, status: "unavailable" } } : {})),
    noteStop: () => set((s) => (s.running ? { stopSent: true } : {})),
    noteAnswer: (id) => set((s) => (s.asks.some((ask) => ask.id === id) ? { answering: id } : {})),
    drop: () => set((s) => ({ error: "bad_frame", endDue: s.running || s.endDue, ...endTurn(s, false), helpers: stopHelpers(s.helpers, Date.now()), allowAllLeft: null, ...(s.allowAllWatched === true && { allowAllWatched: false as const }) })),
    apply: (event, now = Date.now()) =>
      set((s) => {
        switch (event.type) {
          case "turn_started": {
            const tail = s.messages[s.messages.length - 1];
            // A socket that attached mid-turn is told the turn that was running when it dropped: it continues that reply.
            const resumed = s.dropped && tail?.role === "assistant" ? tail : null;
            // A second turn_started means the earlier turn's end was lost: end it, marked incomplete.
            const ended = endTurn(s, false, undefined, now);
            const base = ended.messages ?? s.messages;
            return {
              running: true,
              endDue: false,
              turnStartedAt: now,
              steps: [],
              phase: null,
              stepTotal: 0,
              stepFailed: 0,
              stepInterrupted: 0,
              replyFinal: false,
              resumed: resumed !== null,
              dropped: false,
              turnSummary: null,
              turnOwner: null,
              lastEnd: null,
              failure: null,
              failureDetail: null,
              pendingApprovals: [],
              approvalNonces: new Map(),
              asks: [],
              answering: null,
              approvalOutcome: null,
              denied: false,
              stopSent: false,
              stoppedByYou: false,
              error: null,
              // A new turn's steps are new: an earlier turn's helpers lose their text and their step (nothing joins them to a card any more).
              // A background helper keeps its step: it is the tool call id that joins it to an `agent` background item.
              // A turn replayed to a reattached socket is the same turn, so its helpers keep both.
              helpers: resumed !== null ? stopHelpers(s.helpers, now) : stopHelpers(s.helpers, now).map((h) => {
                const step = h.status === "background" ? h.step : null;
                return step === h.step && h.description === null && h.prompt === null && h.answer === null
                  ? h
                  : { ...h, step, description: null, prompt: null, answer: null };
              }),
              showStepRequest: null,
              // The reply keeps its incomplete mark when it is continued: text said during the outage is not recovered.
              messages: resumed ? s.messages : [...base, { id: nextId(), role: "assistant", text: "" }],
            };
          }
          case "text": {
            const last = s.messages[s.messages.length - 1];
            if (!last || last.role !== "assistant") {
              return { replyFinal: true, resumed: false, phase: null, messages: [...s.messages, { id: nextId(), role: "assistant", text: event.text }] };
            }
            // The authoritative text replaces the preview it was streamed as; a delta that follows is a late one.
            // After a reattach it is the first authoritative text since the outage: the reply is whole again (until the turn says otherwise).
            return { replyFinal: true, resumed: false, phase: null, messages: [...s.messages.slice(0, -1), { ...(s.resumed ? withoutMarks(withoutPreview(last)) : withoutPreview(last)), text: last.text + event.text }] };
          }
          case "text_delta": {
            if (!s.running || s.replyFinal || s.resumed) return {};
            const last = s.messages[s.messages.length - 1];
            if (!last || last.role !== "assistant") {
              return { phase: null, messages: [...s.messages, { id: nextId(), role: "assistant", text: "", preview: event.text }] };
            }
            return { phase: null, messages: [...s.messages.slice(0, -1), { ...withoutPreview(last), preview: (last.withdrawn ? "" : last.preview ?? "") + event.text }] };
          }
          case "turn_phase":
            // Only `plan` is shown; any other phase (or none running) just clears it.
            return s.running ? { phase: event.phase === "plan" ? "plan" : null } : {};
          case "reply_continues":
            // A call the bridge hides still opens the next segment of the reply: its deltas are live again.
            // It also ends a phase report: the next report (the bridge sends it right after this) sets it again.
            return { ...(s.replyFinal && { replyFinal: false }), ...(s.phase !== null && { phase: null }) };
          case "text_delta_reset": {
            const at = lastAssistantIndex(s.messages);
            if (!s.messages.some((m) => m.preview !== undefined)) return {};
            // Stop withdraws the attempt without hiding it; a retry, if any, starts from scratch. An older reply never keeps one.
            return { messages: s.messages.map((m, i) => m.preview === undefined ? m : i === at && s.stopSent ? { ...m, withdrawn: true as const } : withoutPreview(m)) };
          }
          case "tool_started": {
            if (!s.running || s.steps.some((st) => st.id === event.id)) return {};
            const step: Step = { id: event.id, name: event.name, ...(event.detail && { detail: event.detail }), ...(event.command !== undefined && { command: event.command }), status: "running", startedAt: now, endedAt: null };
            const command = event.detail === undefined || !COMMAND_FREE.has(event.detail.kind);
            // A tool call opens the next segment of the reply: its deltas are live again.
            return {
              steps: [...s.steps, step].slice(-STEP_LIMIT), stepTotal: s.stepTotal + 1, replyFinal: false, phase: null,
              ...(command && sawCommand(s)),
            };
          }
          case "tool_output": {
            if (!s.running) return {};
            const row = s.steps.find((st) => st.id === event.id);
            if (!row || row.status !== "running" || row.detail?.kind !== "command" ||
                (row.name !== "bash" && row.name !== "mcp__chela__bash")) return {};
            return { steps: s.steps.map((st) => st === row ? { ...st, output: event.lines } : st) };
          }
          case "tool_finished": {
            if (!s.running) return {};
            const row = s.steps.find((st) => st.id === event.id);
            // chela can send the interrupted result before the turn ends. A result with any other
            // code is still counted as before, even if it arrived after the person pressed Stop.
            const stopped = !event.ok && event.code === "interrupted" && s.stopSent;
            const failed = !event.ok && !stopped;
            // A result for a call whose row was evicted still counts (a failure is never lost to the row cap); a repeat does not.
            const count = stopped ? { stepInterrupted: s.stepInterrupted + 1 } : failed ? { stepFailed: s.stepFailed + 1 } : {};
            if (!row) return count;
            if (row.status !== "running") return {};
            const status: Step["status"] = stopped ? "stopped" : failed ? "error" : event.code === "unknown" ? "unknown" : "ok";
            return {
              steps: s.steps.map((st) => st === row ? { ...st, status, endedAt: now, ...(failed && { reason: { code: event.code, ...(event.exit !== undefined && { exit: event.exit }) } }) } : st),
              ...count,
            };
          }
          case "earlier_steps":
            // A replay's steps older than the ones it carries: they count in the turn's totals, though no row shows them.
            return s.running ? { stepTotal: s.stepTotal + event.steps, stepFailed: s.stepFailed + event.failed } : {};
          case "safety": {
            const { changeable, level, pending, changing, failed, on_command, command_left, ask_before, heard } = event;
            const reportedSafety = { changeable, level, pending, changing, failed, on_command, command_left, ask_before, heard };
            const agreedState = agreed(s.taskInfo, s.reportedLevel, reportedSafety);
            return { reportedSafety, ...agreedState, ...trackLevel(s, agreedState.safety?.level.sandbox ?? level.sandbox) };
          }
          case "safety_changed": {
            // A reply that ended with nothing in it is not drawn: a line placed after it would not be drawn either.
            // A message still waiting goes out after the change, so the line stands before it. One with no receipt yet
            // waits too: the state that says the change is done may arrive first, and the queue sends on it.
            const shown = s.messages.filter((m) => m.id.startsWith("m-") || (m.promptStatus !== "held" && m.promptStatus !== "pending"));
            const tail = shown.at(-1);
            const blank = tail?.role === "assistant" && tail.text === "" && tail.preview === undefined && !tail.incomplete && !s.running && s.steps.length === 0;
            // Leaving Allow all warns only when a command really ran under it (or this page cannot know whether one did).
            const known = s.allowAllLeft ?? (s.allowAllWatched === null ? null : { watched: s.allowAllWatched, command: s.allowAllCommand });
            const leftAllowAll = event.left_allow_all && (known === null || !known.watched || known.command);
            return {
              ...trackLevel(s, event.level.sandbox),
              allowAllLeft: null,
              safetyNotes: [...s.safetyNotes, { id: (s.safetyNotes.at(-1)?.id ?? 0) + 1, after: (blank ? shown.at(-2) : tail)?.id ?? null, level: event.level, leftAllowAll, mayRun: event.may_run }],
            };
          }
          case "model_switched":
            return switchedTo(s, event.model, event.provider);
          case "steer_result":
            return { steerResult: { request: event.request, code: event.code }, ...(s.steerRequest === event.request && { steerRequest: null }) };
          case "compact_result": {
            if (s.stopped !== null || s.connection === "terminal") return {};
            const { request, code, before, after } = event;
            return compactOutcome(s, { request, code, ...(before !== undefined && { before }), ...(after !== undefined && { after }) });
          }
          case "goal":
            if (s.stopped !== null || s.connection === "terminal") return {};
            return { goal: event.state === "set" ? { state: "set", text: event.text, saved: event.saved } : { state: "none" } };
          case "goal_result": {
            if (s.stopped !== null || s.connection === "terminal") return {};
            return goalOutcome(s, { request: event.request, code: event.code });
          }
          case "background": {
            if (s.stopped !== null || s.connection === "terminal") return {};
            return applyBackground(s, { state: event.state, items: event.items, queued: event.queued, omitted: event.omitted });
          }
          case "background_stop": {
            if (s.stopped !== null || s.connection === "terminal") return {};
            const rec = s.backgroundStop;
            if (!rec || rec.request !== event.request) return {};
            const code = event.code;
            const background = code === "stopping" && s.background !== null
              ? { ...s.background, items: s.background.items.map((item) => (item.target === rec.target ? { ...item, stopping: true as const } : item)) }
              : s.background;
            return { backgroundStop: { ...rec, code }, ...(background !== s.background && { background }) };
          }
          case "model_switch_result": {
            const capability = s.taskInfo && event.pictures !== undefined
              ? { taskInfo: { ...s.taskInfo, pictures: event.pictures } }
              : {};
            const to = s.asked[event.request];
            if (to === undefined) return capability;
            const asked = Object.fromEntries(Object.entries(s.asked).filter(([request]) => request !== event.request));
            const switching = s.switching.filter((pending) => pending.request !== event.request);
            const fine = event.code === "switched" || event.code === "already_active";
            return { ...capability, switching, asked, ...(!fine && { switchFailure: { code: event.code, to } }) };
          }
          case "turn_ended":
            // chela skipped a prompt that repeats the one just sent: no turn ran, so the person is told by one fixed line (the refusal line's place), never by chela's text.
            // With no turn running: either the second end of one already ended (expected once), or a prompt chela ended without starting.
            return { ...(s.running ? { endDue: event.stop_reason === "error" } : s.endDue ? { endDue: false } : { strayEnds: s.strayEnds + 1 }), ...endTurn(s, CLEAN.has(event.stop_reason), event.stop_reason, now, CLEAN.has(event.stop_reason) || event.stop_reason === "interrupted"), helpers: stopHelpers(s.helpers, now, CLEAN.has(event.stop_reason) && s.failure === null && !s.stopSent), ...(event.stop_reason === "duplicate_skipped" && { error: "duplicate_skipped" }) };
          case "turn_failed":
            // Not running (the turn already ended locally, e.g. after a reconnect): still show it, as Activity.
            return s.running
              ? { failure: event.reason, failureDetail: event.detail ?? null }
              : { activity: [...s.activity, { id: ++activityId, category: "upstream_warning" as const }].slice(-ACTIVITY_LIMIT) };
          case "agent_stopped": {
            const ended = endTurn(s, false, undefined, now, true);
            const active = activeGoal(s);
            return {
              ...ended,
              messages: unsureIfHeld(ended.messages ?? s.messages),
              helpers: stopHelpers(s.helpers, now),
              stopped: event.reason,
              ...clearedCompact,
              switching: [],
              asked: {},
              ...(active && s.goalResult?.request !== active && {
                goalResult: { request: active, code: "unknown" as const },
                ...(s.goalSent === active && !s.goalDialogOpen && { goalNotChanged: true }),
              }),
              goalSent: null,
              goalRequest: null,
              background: null,
              backgroundSeen: false,
              backgroundStop: null,
            };
          }
          case "error":
            // Lagged subscribers lost events, so a running turn's end is unknown: end it, marked.
            // A refused reply makes only the card that sent it answerable again, never every card.
            // An error that carries a preview request's id answers that request alone: it settles it when it is the
            // one in flight and is ignored otherwise, and it is not the chat's error.
            if (event.id !== undefined) {
              // The same for a skill request: it reads as unavailable.
              if (s.skillOut?.id === event.id) return { skillOut: null, skillDetail: { name: s.skillOut.name, status: "unavailable" as const } };
              if (s.previewOut?.id !== event.id) return {};
              // The task closed under the request (a preview is served after chela ends, until the close).
              return settled(s);
            }
            return {
              error: event.code,
              // Replies may have been lost with the events: nothing is still coming for the request in flight. A late
              // reply of that request is ignored (its id is no longer the one in flight).
              // The answer of a summary or of a message sent now may be among them: the task_info that follows says what still runs.
              ...(event.code === "events_lost" && { missed: true, compactReady: false, steerReady: false, goalReady: false }),
              // The answer to a stop may be lost too: let the button go, the list that follows is the truth.
              ...(event.code === "events_lost" && s.backgroundStop?.code === null && { backgroundStop: null }),
              ...(event.code === "events_lost" && settled(s)),
              ...(event.code === "events_lost" && s.skillOut !== null && { skillOut: null, skillDetail: { name: s.skillOut.name, status: "unavailable" as const } }),
              ...(REPLY_REFUSED.has(event.code) && { answering: null }),
              ...(event.code === "events_lost" ? { ...afterLoss(s, now), endDue: s.running || s.endDue } : {}),
            };
          case "activity":
            return { activity: [...s.activity, { id: ++activityId, category: event.category }].slice(-ACTIVITY_LIMIT) };
          case "helper_started":
            // A number already known, or a start outside a turn, is ignored (the bridge never repeats one).
            return !s.running || s.helpers.some((h) => h.number === event.helper) ? {} : {
              helpers: [...s.helpers, {
                number: event.helper, kind: event.kind, model: event.model, status: "running" as const, startedAt: now, endedAt: null, durationSecs: null,
                step: event.step ?? null, agent: event.agent ?? null, background: event.background === true, tools: null, last: null,
                description: event.description ?? null, prompt: event.prompt ?? null, answer: null,
              }].slice(-HELPER_LIMIT),
              // A short helper may end without any progress told, and one that forks has no tool step of its own.
              ...sawCommand(s),
            };
          case "helper_progress":
            // Only a running helper has progress; a late report for one that ended is ignored.
            return s.helpers.some((h) => h.number === event.helper && h.status === "running") ? {
              helpers: s.helpers.map((h) => (h.number === event.helper ? { ...h, tools: event.tools, last: event.last } : h)),
              // A helper started before Allow all goes on under it, and only its last tool is told: any of them may have been a command.
              ...sawCommand(s),
            } : {};
          case "helper_answer":
            // The answer of a helper this task knows; the first one stands.
            return s.helpers.some((h) => h.number === event.helper && h.answer === null) ? {
              helpers: s.helpers.map((h) => (h.number === event.helper ? { ...h, answer: event.text } : h)),
            } : {};
          case "helper_ended":
            // Only a running helper ends (or a stopped one of the running turn, started after it began); an unknown or already ended one is ignored.
            // A helper `stopped` by a drop of the socket or lost events, while this turn still runs, is settled by its real end.
            return s.helpers.some((h) => h.number === event.helper && (h.status === "running" || h.status === "background" || (h.status === "stopped" && s.running && (s.resumed || (s.turnStartedAt !== null && h.startedAt >= s.turnStartedAt))))) ? {
              helpers: s.helpers.map((h) => (h.number === event.helper ? { ...h, status: event.status, endedAt: now, durationSecs: event.duration_secs } : h)),
              ...sawCommand(s),
            } : {};
          case "approval_status":
            return { approvalStatus: event.waiting };
          case "task_usage": {
            const { read, written, missing, helpers, continued } = event;
            return { usage: { read, written, missing, helpers, continued } };
          }
          case "changed_files": {
            const { files, more, outside, unshown, unlisted } = event;
            // A preview of a file that left the list is dropped, so it never outlives its row.
            return { changes: { files, more, outside, unshown, unlisted }, ...(s.preview && !files.includes(s.preview.path) && { preview: null }), ...(s.previewNext !== null && !files.includes(s.previewNext) && { previewNext: null }) };
          }
          case "preview": {
            // Only the reply to the request in flight counts, matched by its id; any other id is ignored. The request
            // settles; the pick on screen changes only when it is this request's own (a newer pick is left alone, and
            // is sent next).
            const out = s.previewOut;
            if (out === null || event.id !== out.id) return {};
            const shown = s.preview;
            const own = shown?.status === "loading" && shown.path === out.path && s.previewNext === null;
            if (!own) return { previewOut: null };
            // A reply naming another file than its request is unreadable: settle it as unavailable, so the pane never sticks on Loading.
            if (event.path !== "" && event.path !== out.path) return { previewOut: null, preview: { path: out.path, status: "refused", code: "unavailable" } };
            if ("text" in event && !s.changes?.files.includes(out.path)) return { previewOut: null };
            return {
              previewOut: null,
              preview: "text" in event ? { path: out.path, status: "text", text: event.text } : { path: out.path, status: "refused", code: event.refused },
            };
          }
          case "skill_info": {
            // Only the reply to the request out counts, matched by its id; the details change only while they are still that skill's.
            const out = s.skillOut;
            if (out === null || event.id !== out.id) return {};
            if (s.skillDetail?.name !== out.name) return { skillOut: null };
            return {
              skillOut: null,
              skillDetail: event.status === "ok" ? { name: out.name, status: "ok", description: event.description } : { name: out.name, status: event.status },
            };
          }
          case "task_info": {
            const info = { folder: event.folder, sandbox: event.sandbox, model: event.model, provider: event.provider, skills: event.skills, connectors: event.connectors, confined: event.confined, ...(event.skill_list && { skillList: event.skill_list }), ...(event.agent_list && { agentList: event.agent_list }), ...(event.instructions && { instructions: event.instructions }), ...(event.skill_details && { skillDetails: true as const }), ...(event.skill_prompts && { skillPrompts: true as const }), ...(event.skills_on_claude_code && { skillsOnClaudeCode: true as const }), ...(event.ask_commands && { askCommands: true as const }), ...(event.ask_unmet && { askUnmet: true as const }), ...(event.was_writable && { wasWritable: true as const }), ...(event.history_id && { historyId: event.history_id }), ...(event.switch_from && { switchFrom: event.switch_from }), ...(event.switch_unmet && { switchUnmet: true as const }), ...(event.switch_unchecked && { switchUnchecked: true as const }), ...(event.can_compact && { canCompact: true as const }), ...(event.can_steer && { canSteer: true as const }) };
            // The host's list replaces this page's: after a reconnect or lost events it is what is still pending.
            const switching = event.switch_pending ?? [];
            const asked = { ...s.asked, ...Object.fromEntries(switching.map((pending) => [pending.request, pending.model])) };
            // A model other than the one shown: it changed while the event of that was lost. Whether a reply answered on
            // it since is not known either, so no "no answer" is read from the next failure.
            const shown = s.taskInfo?.model;
            const missed = shown && info.model && info.model !== shown ? { ...switchedTo(s, info.model, info.provider), switched: null } : {};
            const reportedLevel = { sandbox: info.sandbox, ...(info.askCommands && { askCommands: true as const }), ...(info.askUnmet && { askUnmet: true as const }) };
            // Live snapshots may omit the request before its result arrives; omission is not an answer.
            const terminal = s.stopped !== null || s.connection === "terminal";
            const outcome = !terminal && event.compact_result ? compactOutcome(s, event.compact_result, true) : {};
            const goal = event.goal ?? null;
            const goalOutcomeUpdate = !terminal && event.goal_result ? goalOutcome(s, event.goal_result) : {};
            const settled = { ...s, ...outcome, ...goalOutcomeUpdate };
            const request = terminal ? undefined : event.compact_request;
            const pending = request && !settled.compactSeen.includes(request) ? request : undefined;
            const recovery = s.compactReady || terminal ? {} : recoverCompact(settled, pending);
            const goalPending = terminal ? undefined : event.goal_request;
            const goalRecovery = s.goalReady || terminal ? {} : recoverGoal(settled, goalPending);
            const background = terminal ? null : event.background ?? null;
            const backgroundSeen = terminal ? false : s.backgroundSeen || hasMonitor(background);
            const agreedState = agreed({ ...info, ...(event.pictures !== undefined && { pictures: event.pictures }) }, reportedLevel, s.reportedSafety);
            const level = trackLevel(s, agreedState.taskInfo?.sandbox ?? info.sandbox);
            return { ...missed, reportedLevel, ...agreedState, ...level, switching, asked, compactReady: true,
              ...outcome, ...recovery,
              goal,
              goalReady: true,
              ...goalOutcomeUpdate, ...goalRecovery,
              ...(terminal ? { goalRequest: null, goalSent: null } : { goalRequest: goalPending ?? null }),
              background,
              // As in applyBackground: the event of a command that started while the page was away is lost.
              ...(hasWork(background) && sawCommand(level)),
              backgroundSeen,
              ...(terminal && { backgroundStop: null }),
              steerReady: true, steerRequest: event.steer_request ?? null, steerResult: event.steer_result ?? null,
              ...(pending && {
                compactRequest: pending,
                ...(pending !== activeCompact(settled) && { compactResult: null, compactRefusal: null }),
              }),
            };
          }
          case "approval_asked":
            // Only a running turn can wait on an approval; the id is kept to match its resolution. An id the UI
            // must not answer (the bridge's malformed placeholder, or not a short token) still counts as a wait,
            // so the status line tells the user, but it never gets a card: no Allow for a request that cannot be named.
            // #251: a repeat of a pending id keeps the first card and its nonce, so a reply can never bind to another card.
            return s.running && !s.pendingApprovals.includes(event.id)
              ? {
                pendingApprovals: [...s.pendingApprovals, event.id],
                approvalNonces: new Map(s.approvalNonces).set(event.id, event.nonce),
                ...(answerable(event.id) && {
                  // Q1 = A (#260): the action is kept masked or not (the bridge only serves chela >= 1.50.0); `reason` and the tool string are not.
                  asks: [...s.asks, { id: event.id, kind: kindOf(event.tool), action: event.action, masked: event.action_masked }],
                }),
                approvalOutcome: null,
              }
              : {};
          case "approval_resolved": {
            if (!s.pendingApprovals.includes(event.id)) return {};
            const shown = s.asks.some((ask) => ask.id === event.id);
            // `error` is a fixed code from the bridge: only whether it is there is read, except chela#1192's
            // `approval_cancelled` (chela withdrew the request itself). A decision this UI never sends reads as no
            // outcome at all rather than "allowed".
            const outcome = event.error === APPROVAL_CANCELLED ? "cancelled" as const
              : event.error !== null ? "closed" as const
              : event.decision === "reject" ? "denied" as const
                : ALLOWING.has(event.decision) ? "allowed" as const : null;
            return {
              ...settle(s, event.id),
              ...(shown && { approvalOutcome: outcome, ...(outcome === "denied" && { denied: true }) }),
            };
          }
          case "approval_auto_denied": {
            // The bridge declined a request without asking (it could not show it, or #251 `duplicate_approval`: chela
            // reused the id, so the bridge cancelled the card for safety). The malformed placeholder names no real
            // request, so it never clears one that happens to share its id.
            const named = event.id !== MALFORMED_APPROVAL_ID && s.pendingApprovals.includes(event.id);
            return {
              ...(named && settle(s, event.id)),
              ...(s.running && { approvalOutcome: "auto_denied" as const }),
            };
          }
          default:
            return {}; // thinking: not shown. diagnostic: bridge-internal (e.g. unhandled chela event "provider_usage"), never shown to the user.
        }
      }),
  }));
}
