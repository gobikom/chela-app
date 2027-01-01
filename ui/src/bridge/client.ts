import { classifyEvent, type Classified, type SafetyLevel, type UiCommand } from "../protocol";
import { MAX_PROMPT_WIRE_BYTES, promptWireBytes, wellFormed } from "./prompt-limit";
import { newHistoryId } from "./chat-history";
import type { PromptDisplay, TaskStore } from "./store";
import { MAX_FILES } from "../chat/files-prompt";

const PROTOCOL = "chela.v1.";
// Private to the managed task socket, mirrored by bridge/src/server.rs.
const MANAGED_TERMINAL_CLOSE = 4001;
export const TERMINAL_DRAIN_MS = 2_000;
const PROMPT_RECEIPT_MS = 3_000;
/** How long a `skill_info` request may wait for its reply (the bridge's own read gives up after 2 s). */
/** How many sent prompts are still matched to what the bridge says of them; it holds at most 32. */
const SENT_PROMPTS = 64;

export const SKILL_DEADLINE_MS = 5_000;
export const MAX_MANAGED_PROMPT_BYTES = MAX_PROMPT_WIRE_BYTES; // mirrors Bridge MAX_TEXT: counted as JSON-escaped bytes (#507)

/** Read the launch token from `#t=...` and remove it from the address bar and history. */
export function takeToken(win: Window = window): string | null {
  const token = new URLSearchParams(win.location.hash.slice(1)).get("t");
  win.history.replaceState(null, "", win.location.pathname + win.location.search);
  return token;
}

/**
 * What the person saw of a prompt, for the desktop's safety copy of an open chat (#488): the typed words and the imported chat's tag, never the earlier chat that
 * went along as context. The managed socket's frame holds the prompt and this copy together (its limit is six prompts wide), so this copy is only left out
 * when the bridge itself would refuse it (more than one prompt's budget); the typed words of a prompt that was sent whole never are.
 */
function shownOf(display: PromptDisplay | undefined, sent: string): { shown?: { text: string; note?: "claude-code" | "codex" } } {
  // Identical display text needs no second copy (legacy folder-relative files). Staged file names are only in `shown`.
  if (display === undefined || (display.files !== undefined && !display.files.list.some((file) => file.id !== undefined) && wellFormed(display.text) === sent)) return {};
  const text = wellFormed(display.text);
  if (promptWireBytes(text) > MAX_MANAGED_PROMPT_BYTES) return {};
  const { note } = display;
  return { shown: { text, ...((note === "claude-code" || note === "codex") && { note }) } };
}

/** What to log for an unreadable frame: a fixed code or a field name from the static shape table, never frame content. */
const describeDrop = (frame: Extract<Classified, { kind: "malformed" }> | null): string =>
  frame === null ? "non-text frame" : frame.cause;

/** Valid events this UI does not display. Each kind is noted once per socket, by its fixed name only. */
export const QUIET = new Set(["thinking", "diagnostic"]);

export type Client = {
  send: (command: UiCommand) => boolean;
  /** Managed only. Records an attempt and waits for a Bridge queue receipt. */
  /** `display`: what the bubble shows when it differs from what is sent (an imported chat is sent as context, never drawn). */
  /** `skill`: the name of a listed skill to load for this turn; `text` is then its arguments (may be empty). */
  /** `limit`: the loosest Safety level the prompt may be written at (#568); the bridge looks at it again. */
  sendPrompt?: (text: string, display?: PromptDisplay, skill?: string, limit?: SafetyLevel | null, promptId?: string) => boolean | "too_long";
  /** Dial again after the connection gave up (`failed`); a no-op while a socket or retry timer is live. */
  retry: () => void;
  /**
   * The task is known to be stopped (a snapshot says so) though no `agent_stopped` came: cancel any queued redial and
   * never dial again, but leave an open socket alone, since a preview may still use it (#268).
   */
  halt: () => void;
  close: () => void;
};

type Options = {
  /** The owning task's store: the only place this client writes. There is no default. */
  store: TaskStore;
  token: string;
  url?: string;
  socket?: (url: string, protocols: string[]) => WebSocket;
  delay?: (attempt: number) => number;
  /** How long a socket must stay open before the retry budget is refilled. */
  stableMs?: number;
  /** Treat an agent stop or the private terminal close code as irreversible. */
  stopReconnectOnAgentStop?: boolean;
  /** Shared by all task sockets in a managed page, including ones opened during Quit. */
  canSendPrompt?: () => boolean;
};

/** Retries after the first dial before giving up (so MAX_ATTEMPTS + 1 dials): about 23 s with the default backoff. */
export const MAX_ATTEMPTS = 6;

/** An open that drops sooner than this does not count as a working connection. */
export const STABLE_OPEN_MS = 3000;

/** A close code for the log: an integer in the WebSocket range, otherwise nothing. */
const safeCode = (code: unknown): number | undefined =>
  typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 4999 ? code : undefined;

export const backoff = (attempt: number) => Math.min(500 * 2 ** attempt, 8000);

export function connect({
  store: owner, token, url, socket, delay = backoff, stableMs = STABLE_OPEN_MS,
  stopReconnectOnAgentStop = false, canSendPrompt,
}: Options): Client {
  const target = url ?? `ws://${window.location.host}/ws`;
  const open = socket ?? ((u, p) => new WebSocket(u, p));
  let ws: WebSocket | null = null;
  let attempt = 0;
  let closed = false;
  let retired = false;
  // chela ended (managed): no redial and no prompt, but the open socket still carries a preview until the task closes.
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stable: ReturnType<typeof setTimeout> | undefined;
  const store = owner.getState;
  let promptSequence = 0;
  const sentPrompts = new Map<number, string>();
  let pending: { id: number; message: string; timeout: ReturnType<typeof setTimeout> } | undefined;

  const unreceipted = new Map<number, string>();
  const settlePrompt = (status: "queued" | "unknown") => {
    if (!pending) return;
    const { timeout, message, id } = pending;
    pending = undefined;
    clearTimeout(timeout);
    // A prompt that timed out may still be receipted later on this socket: remember it so that receipt is not thrown away.
    if (status === "unknown") unreceipted.set(id, message);
    store().settlePrompt(message, status);
  };

  const disconnect = () => {
    const current = ws;
    ws = null;
    settlePrompt("unknown");
    unreceipted.clear(); // a receipt can only arrive on the socket that took the prompt
    current?.close();
  };

  const halt = () => {
    if (closed || retired || stopped) return;
    stopped = true;
    clearTimeout(timer);
    timer = undefined;
    clearTimeout(stable);
    // No socket to carry a preview: the retry that was queued will not come.
    if (!ws) store().setConnection("terminal");
  };

  // One preview request is in flight at a time: when it settles, only the latest waiting pick is sent (with its own id).
  const pumpPreview = (socket: WebSocket) => {
    const next = store().previewDue();
    if (next === null) return;
    try {
      socket.send(JSON.stringify({ type: "preview", id: next.id, path: next.path }));
    } catch {
      store().previewFailed(next.path, "unavailable");
    }
  };

  // A skill's details are asked for through the store (`skillAsk`): the one request out is sent here, once, when a socket
  // can take it, else it reads as unavailable. Its reply is matched by id in the store.
  let skillSent: string | null = null;
  let skillTimer: ReturnType<typeof setTimeout> | undefined;
  const unwatchSkill = owner.subscribe((state) => {
    const out = state.skillOut;
    // The request is answered, replaced or dropped: its deadline goes with it.
    if (out === null || out.id !== skillSent) clearTimeout(skillTimer);
    if (out === null || out.id === skillSent) return;
    skillSent = out.id;
    if (!ws || ws.readyState !== WebSocket.OPEN || retired) return state.skillFailed(out.id);
    try {
      ws.send(JSON.stringify({ type: "skill_info", id: out.id, name: out.name }));
    } catch {
      return state.skillFailed(out.id);
    }
    // A reply that never comes (a stuck bridge) settles as unavailable: the details never load forever.
    skillTimer = setTimeout(() => owner.getState().skillFailed(out.id), SKILL_DEADLINE_MS);
  });

  const dial = () => {
    if (closed || retired) return;
    store().setConnection("connecting");
    unreceipted.clear(); // a receipt only counts on the socket that took the prompt
    let current: WebSocket;
    try {
      current = open(target, [PROTOCOL + token]);
    } catch (err) {
      // A constructor throw (bad URL, SecurityError) is permanent: no retry. Log a fixed error name only.
      const raw = (err as { name?: unknown } | null)?.name;
      const name = raw === "SecurityError" || raw === "SyntaxError" ? raw : "unknown";
      console.error("chela-app: could not open the connection", name);
      store().setConnection("failed");
      return;
    }
    ws = current;
    // Only the socket in `ws` may touch the connection; a replaced or closed one is ignored.
    current.onopen = () => {
      if (closed || ws !== current) return;
      store().setConnection("open");
      // The retry budget refills only once the connection has stayed open: open-then-drop loops must hit the cap.
      clearTimeout(stable);
      stable = setTimeout(() => {
        if (ws === current) attempt = 0;
      }, stableMs);
    };
    // Diagnostics are kept per socket: a replacement socket starts fresh, and a stale one never reaches them.
    const noted = new Set<string>();
    current.onmessage = (message) => {
      if (closed || ws !== current) return;
      const frame = typeof message.data === "string" ? classifyEvent(message.data) : null;
      if (frame?.kind === "managed-prompt-queued" && stopReconnectOnAgentStop) {
        if (frame.id === pending?.id) settlePrompt("queued");
        else {
          const late = unreceipted.get(frame.id);
          if (late !== undefined) {
            unreceipted.delete(frame.id);
            store().settlePrompt(late, "queued");
          }
        }
        return;
      }
      if (frame?.kind === "known" && frame.event.type === "managed_prompt_tail") {
        if (stopReconnectOnAgentStop) {
          stopped = true;
          clearTimeout(timer);
          clearTimeout(stable);
          store().setConnection("terminal", true);
        }
        return;
      }
      if (frame?.kind === "known" && frame.event.type === "prompt_file_refused") {
        const { prompt_id: promptId, rule, index } = frame.event;
        if (!stopReconnectOnAgentStop || promptId === undefined) return;
        const message = store().messages.find((m) => !m.id.startsWith("m-") && m.promptId === promptId);
        if (!message?.files?.list.some((file) => file.id !== undefined)) return;
        if (pending?.message === message.id) {
          clearTimeout(pending.timeout);
          pending = undefined;
        }
        store().promptFate(message.id, "not_sent", { rule, index });
        return;
      }
      if (frame?.kind === "known" && frame.event.type === "managed_prompt_state") {
        const { id, prompt_id: promptId, state } = frame.event;
        const message = promptId === undefined ? sentPrompts.get(id) : store().messages.find((m) => m.promptId === promptId)?.id;
        if (message !== undefined) store().promptFate(message, state);
        return;
      }
      if (frame?.kind === "known") {
        const type = frame.event.type;
        if (QUIET.has(type) && !noted.has(type)) {
          noted.add(type);
          console.info("chela-app: event not shown", type);
        }
        // An ask with no live turn here (an older bridge sends no approval status after a reconnect) is
        // not shown and starts nothing; say so once per socket, with a fixed line and no ids or fields.
        if (type === "approval_asked" && !store().running && !noted.has("approval-orphan")) {
          noted.add("approval-orphan");
          console.warn("chela-app: approval request without an active turn");
        }
        store().apply(frame.event);
        pumpPreview(current);
        if (stopReconnectOnAgentStop && type === "agent_stopped") {
          stopped = true;
          clearTimeout(timer);
          clearTimeout(stable);
        }
        return;
      }
      if (frame?.kind === "unknown-type" || frame?.kind === "managed-prompt-queued") {
        // A newer bridge may speak more. Keep the turn going and say so once per socket, without the type string.
        // Trade-off: the UI cannot prove an unknown event is a turn exit, so it forces no terminal transition; a
        // renamed turn_ended would leave the turn running until the socket drops or a known exit arrives.
        if (!noted.has("unknown-type")) {
          noted.add("unknown-type");
          console.warn("chela-app: unknown event type ignored");
        }
        return;
      }
      if (frame?.kind === "ignored-tool-output") return;
      if (frame?.kind === "ignored-activity") {
        if (!noted.has(frame.reason)) {
          noted.add(frame.reason);
          console.warn("chela-app: ignored activity frame", frame.reason);
        }
        return;
      }
      const reason = describeDrop(frame);
      console.warn("chela-app: dropped frame", reason);
      // An unreadable reply that names the request in flight settles it (so the queue never sticks); it is not a chat error.
      // Any frame type counts, if it carries that id. A preview-shaped frame with another id is ignored; any other
      // malformed frame with another id is still a dropped frame.
      // A skill_info reply that cannot be read is passive: it settles the request it names (as unavailable) and is
      // otherwise discarded. It never ends a turn or becomes a chat error.
      // Like an unreadable skill reply, usage is passive: it never ends a turn or becomes a chat error.
      if (frame?.kind === "malformed" && frame.cause.startsWith("task_usage.")) return;
      if (frame?.kind === "malformed" && frame.cause.startsWith("skill_info.")) {
        if (frame.previewId !== undefined) store().skillFailed(frame.previewId);
        return;
      }
      if (frame?.kind === "malformed" && frame.previewId !== undefined) {
        const inFlight = store().previewOut?.id === frame.previewId;
        if (inFlight) store().previewUnreadable(frame.previewId);
        if (inFlight || frame.cause.startsWith("preview.")) {
          pumpPreview(current);
          return;
        }
      }
      store().drop(reason);
    };
    current.onclose = (event?: CloseEvent) => {
      if (ws !== current) return;
      ws = null;
      clearTimeout(stable);
      settlePrompt("unknown");
      if (closed) return;
      const { connection, promptTail, stopped: agentStop } = store();
      const had = connection === "open";
      if (retired || stopped || (stopReconnectOnAgentStop && event?.code === MANAGED_TERMINAL_CLOSE)) {
        // A terminal close code alone doesn't establish that the output reached the page.
        if (had && !promptTail && agentStop === null) store().markMissed();
        retired = true;
        store().setConnection("terminal");
        return;
      }
      if (had) store().markMissed();
      // A refused or flapping socket never stays open, so `attempt` is not reset and it reaches the cap.
      if (attempt >= MAX_ATTEMPTS) {
        console.warn("chela-app: connection failed", { attempts: attempt, code: safeCode(event?.code) });
        store().setConnection("failed");
        return;
      }
      store().setConnection("closed");
      timer = setTimeout(() => {
        timer = undefined;
        dial();
      }, delay(attempt++));
    };
  };
  dial();

  const sendPrompt = (raw: string, display?: PromptDisplay, skill?: string, limit?: SafetyLevel | null, promptId = newHistoryId()): boolean | "too_long" => {
    if (canSendPrompt?.() === false) return false;
    const fileIds = display?.files?.list.flatMap((file) => file.id === undefined ? [] : [file.id]) ?? [];
    if (fileIds.length > MAX_FILES || display?.files?.list.some((file) => file.gone) || new Set(fileIds).size !== fileIds.length || fileIds.some((id) => !/^[0-9a-f]{32}$/.test(id))) return false;
    const text = wellFormed(raw);
    if (fileIds.length > 0 && (!display || promptWireBytes(wellFormed(display.text)) > MAX_MANAGED_PROMPT_BYTES)) return "too_long";
    if (promptWireBytes(text) > MAX_MANAGED_PROMPT_BYTES) return "too_long";
    if (retired || stopped || !ws || ws.readyState !== WebSocket.OPEN || pending || promptSequence === 0xffff_ffff) return false;
    const id = ++promptSequence;
    try {
      ws.send(JSON.stringify({ type: "managed_prompt", id, prompt_id: promptId, text, ...(skill !== undefined && { skill }), ...(fileIds.length > 0 && { file_ids: fileIds }), ...shownOf(display, text), ...(limit && { limit: { sandbox: limit.sandbox, ask: limit.ask } }) }));
    } catch {
      return false;
    }
    const timeout = setTimeout(() => settlePrompt("unknown"), PROMPT_RECEIPT_MS);
    pending = { id, message: store().addUser(display === undefined ? text : wellFormed(display.text), "pending", display?.note, display?.earlier, display?.files, promptId, display?.titleSource), timeout };
    // What the bridge later says of a prompt names its number, on this socket only.
    sentPrompts.set(id, pending.message);
    if (sentPrompts.size > SENT_PROMPTS) sentPrompts.delete(sentPrompts.keys().next().value!);
    return true;
  };

  return {
    send: (command) => {
      if ((command.type === "prompt" || command.type === "steer") && canSendPrompt?.() === false) return false;
      if (retired || !ws || ws.readyState !== WebSocket.OPEN) return false;
      try { ws.send(JSON.stringify(command)); } catch { return false; }
      return true;
    },
    ...(stopReconnectOnAgentStop && { sendPrompt }),
    retry: () => {
      if (closed || retired || stopped || ws || timer !== undefined) return;
      attempt = 0;
      dial();
    },
    halt,
    close: () => {
      closed = true;
      unwatchSkill();
      clearTimeout(skillTimer);
      clearTimeout(timer);
      clearTimeout(stable);
      disconnect();
    },
  };
}
