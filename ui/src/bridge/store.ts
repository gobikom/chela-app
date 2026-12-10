import { createStore, type StoreApi } from "zustand/vanilla";
import type { ActivityCategory, Provider, SandboxPreset, StopReason, TurnFailureReason, UiCommand, UiEvent } from "../protocol";

export const ACTIVITY_LIMIT = 20;

export type PromptStatus = "pending" | "queued" | "unknown";
export type Message = {
  id: string; role: "user" | "assistant"; text: string; incomplete?: boolean; promptStatus?: PromptStatus;
  failure?: TurnFailureReason;
};
export type ChangedFiles = Omit<Extract<UiEvent, { type: "changed_files" }>, "type">;
export type Connection = "connecting" | "open" | "closed" | "failed" | "terminal";

export type State = {
  activity: { id: number; category: ActivityCategory }[];
  connection: Connection;
  messages: Message[];
  running: boolean;
  turnStartedAt: number | null;
  /** Why the last turn ended; null while a turn runs or before the first one. Set only by endTurn. */
  lastEnd: "clean" | "interrupted" | "failed" | null;
  /** Reason the bridge gave for the running or last turn's failure; set only by `turn_failed` while running, reset by `turn_started`. */
  failure: TurnFailureReason | null;
  /** Approval ids the bridge asked about and has not resolved in the running turn; read-only, never shown. A reconnect forgets them; an older bridge sends no status, so they are its only source. */
  pendingApprovals: string[];
  /**
   * #251: the bridge's card nonce of each pending approval id, from its `approval_asked`. A reply must echo it
   * (see `approvalReply`), so it can only ever answer the card it was given for. Cleared with `pendingApprovals`.
   */
  approvalNonces: ReadonlyMap<string, string>;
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
   * `approvalStatus`. It lists only what chela's own file tools changed; `unlisted` says other tools may have changed more.
   */
  changes: ChangedFiles | null;
  /**
   * The folder (the bridge's display form, home as `~`) and sandbox preset this task was started with, from its
   * `task_info` frame; null until that frame arrives. Read-only, kept across reconnects (a task never changes them);
   * `sandbox` is null when the host passed no preset.
   */
  taskInfo: { folder: string; sandbox: SandboxPreset | null; model: string | null; provider: Provider;
    /** chela's own counts for this task (folder skills, connected MCP servers); null: not reported. */
    skills: number | null; connectors: number | null } | null;
  /** The fixed stop code once the agent has stopped (#200); null while it is alive. Never shown as text. */
  stopped: StopReason | null;
  /** Stable code of the last refused command; cleared on reconnect and on the next sent prompt. */
  error: string | null;
  setConnection: (connection: Connection) => void;
  addUser: (text: string, promptStatus?: PromptStatus) => string;
  settlePrompt: (id: string, status: Exclude<PromptStatus, "pending">) => void;
  /** Show a stable refusal code (e.g. a command that could not be sent). */
  fail: (code: string) => void;
  /** A frame was unreadable: show it and end any running turn (its end may be the lost frame). The reason is for the client's log. */
  drop: (reason: string) => void;
  apply: (event: UiEvent, now?: number) => void;
};

/** Mark the running turn's reply: the latest assistant message, even when a prompt queued mid-turn follows it. */
function markLastAssistant(messages: Message[], failure?: TurnFailureReason): Message[] {
  const marker = { incomplete: true, ...(failure && { failure }) };
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") return messages.map((m, j) => (j === i ? { ...m, ...marker } : m));
  }
  return [...messages, { id: `failed-${messages.length}`, role: "assistant", text: "", ...marker }];
}

/**
 * `stop_reason` values that mean the reply is whole. Real chela (`stop_reason_for` in main.rs) sends
 * done, assistant_stopped (a normal reply), done_failure, context_exhausted, duplicate_skipped and
 * interrupted; the bridge adds error. Anything not listed fails closed (marked incomplete).
 */
const CLEAN = new Set(["done", "assistant_stopped", "end_turn"]);

/**
 * The ONLY code that clears `running`. Marking the reply and the announcement both follow `lastEnd`,
 * so a new way for a turn to end cannot forget either. No-op when no turn is running.
 */
function endTurn(s: State, clean: boolean): Partial<State> {
  if (!s.running) return {};
  // A recorded failure overrides a clean stop reason (fail closed) and any later "interrupted" cause.
  const failed = s.failure !== null;
  return {
    running: false,
    turnStartedAt: null,
    pendingApprovals: [],
    approvalNonces: new Map(),
    lastEnd: failed ? "failed" : clean ? "clean" : "interrupted",
    messages: clean && !failed ? s.messages : markLastAssistant(s.messages, s.failure ?? undefined),
  };
}

/**
 * The `approval_reply` for a pending card, bound to it by the card nonce of its `approval_asked` (#251); null when no
 * card is pending for `id` (it was resolved or cancelled), so a late click sends nothing.
 */
export function approvalReply(s: Pick<State, "approvalNonces">, id: string, decision: string): Extract<UiCommand, { type: "approval_reply" }> | null {
  const nonce = s.approvalNonces.get(id);
  return nonce === undefined ? null : { type: "approval_reply", id, nonce, decision };
}

/** One task's store. Everything a task owns lives here, including its message and Activity counters. */
export type TaskStore = StoreApi<State>;

/**
 * Build one task's store, fed only by protocol events and by the user's own sent prompts. There is no
 * module-level instance: the owner creates one and hands it to its client and its views (see `owner.tsx`).
 */
export function createTaskStore(): TaskStore {
  let counter = 0;
  let activityId = 0;
  const nextId = () => `m${++counter}`;
  return createStore<State>()((set) => ({
    connection: "connecting",
    activity: [],
    messages: [],
    running: false,
    turnStartedAt: null,
    lastEnd: null,
    failure: null,
    pendingApprovals: [],
    approvalNonces: new Map(),
    approvalStatus: null,
    changes: null,
    taskInfo: null,
    stopped: null,
    error: null,
    // A reconnect cannot know whether a turn is still streaming (the bridge sends no snapshot
    // yet), so a dropped socket ends the running state; the conversation itself is kept.
    // A drop mid-turn may have lost events, so the last reply is marked incomplete.
    // Approval status, changed files and Activity are per socket; neither carries over on reconnect.
    setConnection: (connection) =>
      set((s) => ({
        connection,
        activity: [],
        approvalStatus: null,
        changes: null,
        ...(connection === "open" ? { error: null } : endTurn(s, false)),
      })),
    addUser: (text, promptStatus) => {
      const id = nextId();
      const message: Message = { id, role: "user", text, ...(promptStatus && { promptStatus }) };
      set((s) => ({ messages: [...s.messages, message], error: null }));
      return id;
    },
    settlePrompt: (id, promptStatus) => set((s) => ({
      // "unknown" -> "queued": a late receipt for the same prompt id still counts.
      messages: s.messages.map((message) => message.id === id && (message.promptStatus === "pending" || (promptStatus === "queued" && message.promptStatus === "unknown"))
        ? { ...message, promptStatus }
        : message),
    })),
    fail: (code) => set({ error: code }),
    drop: () => set((s) => ({ error: "bad_frame", ...endTurn(s, false) })),
    apply: (event, now = Date.now()) =>
      set((s) => {
        switch (event.type) {
          case "turn_started": {
            // A second turn_started means the earlier turn's end was lost: end it, marked incomplete.
            const ended = endTurn(s, false);
            return {
              running: true,
              turnStartedAt: now,
              lastEnd: null,
              failure: null,
              pendingApprovals: [],
              approvalNonces: new Map(),
              error: null,
              messages: [...(ended.messages ?? s.messages), { id: nextId(), role: "assistant", text: "" }],
            };
          }
          case "text": {
            const last = s.messages[s.messages.length - 1];
            if (!last || last.role !== "assistant") {
              return { messages: [...s.messages, { id: nextId(), role: "assistant", text: event.text }] };
            }
            return { messages: [...s.messages.slice(0, -1), { ...last, text: last.text + event.text }] };
          }
          case "turn_ended":
            return endTurn(s, CLEAN.has(event.stop_reason));
          case "turn_failed":
            // Not running (the turn already ended locally, e.g. after a reconnect): still show it, as Activity.
            return s.running
              ? { failure: event.reason }
              : { activity: [...s.activity, { id: ++activityId, category: "upstream_warning" as const }].slice(-ACTIVITY_LIMIT) };
          case "agent_stopped":
            return { ...endTurn(s, false), stopped: event.reason };
          case "error":
            // Lagged subscribers lost events, so a running turn's end is unknown: end it, marked.
            return { error: event.code, ...(event.code === "events_lost" ? endTurn(s, false) : {}) };
          case "activity":
            return { activity: [...s.activity, { id: ++activityId, category: event.category }].slice(-ACTIVITY_LIMIT) };
          case "approval_status":
            return { approvalStatus: event.waiting };
          case "changed_files": {
            const { files, more, outside, unshown, unlisted } = event;
            return { changes: { files, more, outside, unshown, unlisted } };
          }
          case "task_info":
            return { taskInfo: { folder: event.folder, sandbox: event.sandbox, model: event.model, provider: event.provider, skills: event.skills, connectors: event.connectors } };
          case "approval_asked":
            // Passive: only a running turn can wait on an approval; the id is kept to match its resolution.
            // #251: a repeat of a pending id keeps the first card's nonce, so a reply can never bind to another card.
            return s.running && !s.pendingApprovals.includes(event.id)
              ? { pendingApprovals: [...s.pendingApprovals, event.id], approvalNonces: new Map(s.approvalNonces).set(event.id, event.nonce) }
              : {};
          case "approval_resolved":
          case "approval_auto_denied":
            // `approval_auto_denied` `duplicate_approval` (#251): the bridge cancelled this card for safety.
            if (!s.pendingApprovals.includes(event.id)) return {};
            {
              const approvalNonces = new Map(s.approvalNonces);
              approvalNonces.delete(event.id);
              return { pendingApprovals: s.pendingApprovals.filter((id) => id !== event.id), approvalNonces };
            }
          default:
            return {}; // thinking and tools: not shown. diagnostic: bridge-internal (e.g. unhandled chela event "provider_usage"), never shown to the user.
        }
      }),
  }));
}
