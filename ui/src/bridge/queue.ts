/**
 * Messages written while chela replies wait here, in the page, one queue per task. chela is never given a second prompt
 * early: it would start it at once after a Stop, and it cannot be edited or taken back there.
 *
 * A change of model or Safety picked while messages wait is a row in the same line. The row holds no setting of its own:
 * when it is its turn it is handed to the one path that already makes that change (`set_model`, `set_safety`), and the
 * line waits for what that path reports.
 *
 * Invariants: only the head is ever sent; it leaves the line before it is written (so it is sent at most once); nothing
 * is sent while a reply is owed or running; anything but a clean end of a reply pauses the line.
 */
import { createStore, type StoreApi } from "zustand/vanilla";
import { composeWithFiles } from "../chat/files-prompt";
import type { SafetyLevel, SandboxPreset } from "../protocol";
import type { AttachedFile } from "./attach";
import type { ClosedMessage } from "./closed-tasks";
import type { State, TaskStore } from "./store";

/** The most messages that wait in one task (chela itself holds 64; a saved chat holds 2 MiB of text). */
export const MAX_QUEUED = 20;

export type MessageItem = { kind: "message"; id: string; text: string; files: readonly AttachedFile[] };
export type ModelItem = { kind: "model"; id: string; model: string; failed?: true };
export type SafetyItem = { kind: "safety"; id: string; level: SafetyLevel; confirmed: boolean; /** Tighter than what was in force before it. */ stricter: boolean; failed?: true };
export type QueueItem = MessageItem | ModelItem | SafetyItem;
export type PauseReason = "stopped" | "failed" | "ended" | "lost" | "closing" | "change";
/** One short line for a screen reader; `n` makes the same words said twice two announcements. */
export type Said = { n: number; key: string; count?: number };

export type QueueState = {
  items: readonly QueueItem[];
  paused: PauseReason | null;
  /** The message open for editing: it is not sent, and nothing behind it goes first. */
  editing: string | null;
  /** The change row handed over and not settled yet; `seen`: the Safety state has said it has it. */
  applying: { id: string; seen: boolean } | null;
  /** A prompt was written and its reply has not started. */
  owed: boolean;
  said: Said | null;
};

export type Sender = {
  /** True when the prompt was written. */
  message: (item: MessageItem) => boolean;
  model: (model: string) => void;
  safety: (level: SafetyLevel, confirmed: boolean) => boolean;
};

export type Queue = {
  store: StoreApi<QueueState>;
  add: (text: string, files: readonly AttachedFile[]) => "ok" | "full";
  edit: (id: string | null) => void;
  save: (id: string, text: string) => void;
  remove: (id: string) => void;
  clear: () => void;
  resume: () => void;
  pause: (reason: PauseReason) => void;
  /** A change picked while messages wait: true when the line took it (the caller then sends nothing). */
  takeModel: (model: string) => boolean;
  takeSafety: (level: SafetyLevel, confirmed: boolean) => boolean;
  /** Send what may be sent now: at most one message or one change. */
  step: (send: Sender) => void;
};

const RANK: Record<SandboxPreset, number> = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2, "allow-all": 3 };
const same = (a: SafetyLevel, b: SafetyLevel) => a.sandbox === b.sandbox && a.ask === b.ask;
/** Tighter in at least one way and looser in none. */
export const stricterThan = (to: SafetyLevel, from: SafetyLevel): boolean =>
  !same(to, from) && RANK[to.sandbox] <= RANK[from.sandbox] && (to.ask || !from.ask || to.sandbox !== from.sandbox);

const isMessage = (item: QueueItem): item is MessageItem => item.kind === "message";
export const messagesWaiting = (items: readonly QueueItem[]): number => items.filter(isMessage).length;

/** Whether a message written now waits: a reply is running or owed, or others wait in a line that is moving. */
export const waitsItsTurn = (busy: boolean, queue: Pick<QueueState, "owed" | "items" | "paused">): boolean =>
  busy || queue.owed || (queue.items.length > 0 && queue.paused === null);

/** The level the Safety state itself reports. The one shown waits for `task_info` to agree and errs looser until then. */
const levelNow = (s: State): SafetyLevel | null => s.reportedSafety?.level ?? s.safety?.level ?? null;

let ids = 0;

function createQueue(task: TaskStore): Queue {
  const store = createStore<QueueState>(() => ({ items: [], paused: null, editing: null, applying: null, owed: false, said: null }));
  let spoken = 0;
  const say = (key: string, count?: number): Said => ({ n: ++spoken, key, ...(count !== undefined && { count }) });
  /** Every change of the line goes through here: with no message left there is nothing to pause, and a failed change goes. */
  const put = (items: readonly QueueItem[], more: Partial<QueueState> = {}) => {
    const messages = items.some(isMessage);
    const kept = messages ? items : items.filter((item) => item.kind === "message" || !item.failed);
    store.setState((q) => {
      const next = { ...q, ...more, items: kept };
      return {
        ...next,
        paused: messages ? next.paused : null,
        editing: kept.some((item) => item.id === next.editing) ? next.editing : null,
        applying: kept.some((item) => item.id === next.applying?.id) ? next.applying : null,
      };
    });
  };
  const pause = (reason: PauseReason) => {
    const q = store.getState();
    if (messagesWaiting(q.items) === 0) return;
    // The first reason stands, except that a chela that has ended is what matters from then on.
    if (q.paused !== null && reason !== "ended") return;
    store.setState({ paused: reason, said: say(`queue.paused.${reason}`) });
  };

  task.subscribe((s, was) => {
    const q = store.getState();
    const prompt = [...s.messages].reverse().find((m) => m.role === "user");
    let owed = q.owed;
    if (prompt && s.messages !== was.messages && !was.messages.some((m) => m.id === prompt.id)) owed = true;
    const started = s.running && !was.running;
    const ended = !s.running && was.running;
    if (started || ended) owed = false;
    // Written, and no reply will come for it: not received, given back, or refused.
    let lost = false;
    if (owed && !s.running) {
      const status = prompt?.promptStatus;
      const gone = was.messages.some((m) => m.role === "user" && !s.messages.some((n) => n.id === m.id));
      if (status === "unknown" || gone || (s.error !== null && s.error !== was.error)) { owed = false; lost = true; }
    }
    const dropped = was.connection === "open" && s.connection !== "open";
    if (dropped) owed = false;
    if (owed !== q.owed) store.setState({ owed });
    // What was handed over may have been lost with the socket or the events: the row stays and is made again.
    if (dropped) store.setState({ applying: null });

    if (s.stopped !== null && was.stopped === null) pause("ended");
    else if (dropped) pause("lost");
    else if (s.stopSent && !was.stopSent) pause("stopped");
    else if (ended && (was.stopSent || s.lastEnd !== "clean")) pause(was.stopSent || s.stoppedByYou ? "stopped" : "failed");
    else if (lost || s.notSent.length > was.notSent.length || (s.error === "events_lost" && was.error !== "events_lost")) pause("failed");
    else if ((s.safety?.failed && !was.safety?.failed) || (s.switchFailure && !was.switchFailure)) pause("change");
  });

  const fail = (id: string) => {
    put(store.getState().items.map((item) => (item.id === id && item.kind !== "message" ? { ...item, failed: true as const } : item)), { applying: null });
    pause("change");
  };
  const drop = (id: string) => put(store.getState().items.filter((item) => item.id !== id), { applying: null });

  /** True while the handed-over change is still being made. */
  const settle = (s: State): boolean => {
    const q = store.getState();
    const row = q.items.find((item) => item.id === q.applying?.id);
    if (!q.applying || !row || row.kind === "message") return false;
    if (row.kind === "model") {
      if (s.switching.length > 0) return true;
      if (s.switchFailure) fail(row.id);
      else drop(row.id);
      return false;
    }
    const safety = s.safety;
    if (!safety) return true;
    if (safety.failed || (row.level.ask && s.taskInfo?.askUnmet) || (s.error !== null && !q.applying.seen)) { fail(row.id); return false; }
    if (safety.pending || safety.changing) {
      if (!q.applying.seen) store.setState({ applying: { id: row.id, seen: true } });
      return true;
    }
    // In force, or taken back with "Cancel change": either way the row is done.
    if (same(levelNow(s)!, row.level) || q.applying.seen) { drop(row.id); return false; }
    return true;
  };

  const hand = (row: ModelItem | SafetyItem, send: Sender) => {
    const s = task.getState();
    if (row.kind === "model") {
      if (s.taskInfo?.model === row.model) return drop(row.id);
      store.setState({ applying: { id: row.id, seen: true } });
      send.model(row.model);
      return;
    }
    const level = levelNow(s);
    if (level && same(level, row.level)) return drop(row.id);
    store.setState({ applying: { id: row.id, seen: false } });
    if (!send.safety(row.level, row.confirmed)) fail(row.id);
  };

  let stepping = false;
  const step = (send: Sender) => {
    if (stepping) return;
    stepping = true;
    try {
      const s = task.getState();
      if (s.connection !== "open" || s.stopped !== null) return;
      if (settle(s)) return;
      const q = store.getState();
      // A paused line sends nothing, but a tighter Safety level is not left waiting behind it: a message typed now is sent
      // at once, and must not run at the looser level. The bridge itself holds it until the reply is over.
      if (q.paused !== null) {
        const tighter = q.items.find((item): item is SafetyItem => item.kind === "safety" && item.stricter && !item.failed);
        if (tighter && !s.safety?.pending && !s.safety?.changing) hand(tighter, send);
        return;
      }
      const head = q.items[0];
      if (!head || head.id === q.editing) return;
      if (s.running || q.owed || s.switching.length > 0 || s.safety?.pending || s.safety?.changing) return;
      if (s.approvalStatus === true && s.pendingApprovals.length > 0) return;
      if (s.messages.some((m) => m.promptStatus === "pending" || m.promptStatus === "held")) return;
      if (head.kind !== "message") return hand(head, send);
      put(q.items.slice(1), { owed: true, said: say("queue.said.sending") });
      if (send.message(head)) return;
      put([head, ...store.getState().items], { owed: false });
      pause("failed");
    } finally {
      stepping = false;
    }
  };

  /** What would be in force for a message added at the end of the line. */
  const safetyAtEnd = (items: readonly QueueItem[]): SafetyLevel | null => {
    const row = [...items].reverse().find((item): item is SafetyItem => item.kind === "safety");
    const safety = task.getState().safety;
    return row?.level ?? safety?.pending ?? safety?.changing ?? safety?.level ?? null;
  };

  /** Puts a change row at the end; two changes of one thing with no message between are one, or none. */
  const change = <T extends ModelItem | SafetyItem>(row: T, isBack: (before: readonly QueueItem[]) => boolean) => {
    const { items, applying } = store.getState();
    let at = items.length;
    while (at > 0 && !isMessage(items[at - 1]!)) at--;
    const trailing = items.slice(at).filter((item) => item.kind !== row.kind || item.id === applying?.id);
    const before = [...items.slice(0, at), ...trailing];
    const back = isBack(before);
    put(back ? before : [...before, row], { said: say(back ? "queue.said.change_removed" : "queue.said.change_added") });
  };

  return {
    store,
    step,
    pause,
    add: (text, files) => {
      const { items } = store.getState();
      const count = messagesWaiting(items);
      if (count >= MAX_QUEUED) return "full";
      put([...items, { kind: "message", id: `q${++ids}`, text, files }], { said: say("queue.said.added", count + 1) });
      return "ok";
    },
    edit: (id) => store.setState({ editing: id }),
    save: (id, text) => put(store.getState().items.map((item) => (item.id === id && item.kind === "message" ? { ...item, text } : item)), { editing: null, said: say("queue.said.saved") }),
    remove: (id) => {
      const { items } = store.getState();
      const row = items.find((item) => item.id === id);
      if (!row) return;
      put(items.filter((item) => item.id !== id), { said: say(row.kind === "message" ? "queue.said.removed" : "queue.said.change_removed") });
    },
    clear: () => put([], { said: say("queue.said.cleared") }),
    resume: () => {
      if (task.getState().stopped !== null) return;
      // A change that failed is tried again, before anything behind it.
      put(store.getState().items.map((item) => (item.kind === "message" ? item : { ...item, failed: undefined })), { paused: null, said: say("queue.said.resumed") });
    },
    takeModel: (model) => {
      const { items } = store.getState();
      if (messagesWaiting(items) === 0) return false;
      change<ModelItem>({ kind: "model", id: `q${++ids}`, model }, (before) => {
        const row = [...before].reverse().find((item): item is ModelItem => item.kind === "model");
        const s = task.getState();
        return model === (row?.model ?? s.switching.at(-1)?.model ?? s.taskInfo?.model);
      });
      return true;
    },
    takeSafety: (level, confirmed) => {
      const { items } = store.getState();
      if (messagesWaiting(items) === 0) return false;
      change<SafetyItem>({ kind: "safety", id: `q${++ids}`, level, confirmed, stricter: false }, (before) => {
        const from = safetyAtEnd(before);
        return from !== null && same(from, level);
      });
      // Judged against what was in force before the row, once the line is settled.
      const after = store.getState().items;
      const last = after.at(-1);
      if (last?.kind === "safety") {
        const from = safetyAtEnd(after.slice(0, -1));
        put([...after.slice(0, -1), { ...last, stricter: from !== null && stricterThan(last.level, from) }]);
      }
      return true;
    },
  };
}

const queues = new WeakMap<TaskStore, Queue>();

/** The task's queue. The first call starts following the task, so it must come before the task's first event. */
export function queueOf(task: TaskStore): Queue {
  let queue = queues.get(task);
  if (!queue) {
    queue = createQueue(task);
    queues.set(task, queue);
  }
  return queue;
}

/**
 * The messages still waiting, as a saved chat keeps them when the task closes or the app quits: after the conversation,
 * each marked as not known to be sent (the shape a message chela gave back already has, so older builds read it).
 */
export function queuedAsMessages(task: TaskStore): ClosedMessage[] {
  return (queues.get(task)?.store.getState().items ?? []).filter(isMessage)
    .map((item) => ({ id: `waiting-${item.id}`, role: "user" as const, text: composeWithFiles(item.text, item.files), promptStatus: "unknown" as const }));
}
