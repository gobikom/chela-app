/**
 * Messages written while chela replies wait here, in the page, one queue per task. chela is never given a second prompt
 * early: it would start it at once after a Stop, and it cannot be edited or taken back there.
 *
 * A change of model or Safety picked while messages wait is a row in the same line. The row holds no setting of its own:
 * when it is its turn it is handed to the one path that already makes that change (`set_model`, `set_safety`), and the
 * line waits for what that path reports.
 *
 * The promise about Safety: a message never runs at a looser level than the strictest one that waited when it was
 * written; a looser pick counts only for messages written after it. Only taking the change back ("Cancel change", picking
 * the level in use, removing the change's row) lets waiting messages go at the level in use.
 *
 * So there are at most two waiting Safety rows:
 * - the `first` row is what every waiting message was promised: it is made as soon as the running reply ends, before them,
 *   also in a paused line, and a later pick can only make it stricter. If it fails it stays, and holds the line.
 * - the other row is the latest pick, where it asks for more than that: it keeps its place, after the messages that waited
 *   when it was picked. A newer pick replaces it at the end of the line.
 * Either may stand with no message in the line (the bridge can hold one for the change).
 *
 * A change the bridge itself holds stands for the `first` row: a pick never cancels it or replaces it with a looser one.
 *
 * Invariants: only the head is ever sent; it leaves the line before it is written (so it is sent at most once); nothing
 * is sent while a reply is owed or running or chela waits for an approval; anything but a clean end of a reply pauses the
 * line.
 */
import { createStore, type StoreApi } from "zustand/vanilla";
import { composeWithFiles } from "../chat/files-prompt";
import { approvalWaiting } from "./attention";
import type { SafetyLevel, SandboxPreset } from "../protocol";
import type { AttachedFile } from "./attach";
import { NEVER_SENT, type ClosedMessage } from "./closed-tasks";
import type { SafetyState, State, TaskStore } from "./store";

/** The most messages that wait in one task (chela itself holds 64; a saved chat holds 2 MiB of text). */
export const MAX_QUEUED = 20;

export type MessageItem = { kind: "message"; id: string; text: string; files: readonly AttachedFile[] };
export type ModelItem = { kind: "model"; id: string; model: string; failed?: true };
export type SafetyItem = { kind: "safety"; id: string; level: SafetyLevel; confirmed: boolean; first?: true; failed?: true };
export type QueueItem = MessageItem | ModelItem | SafetyItem;
export type PauseReason = "stopped" | "failed" | "unsent" | "ended" | "lost" | "closing" | "change";
/** One short line for a screen reader; `n` makes the same words said twice two announcements. */
export type Said = { n: number; key: string; count?: number };

export type QueueState = {
  items: readonly QueueItem[];
  paused: PauseReason | null;
  /** The message open for editing: it is not sent, and nothing behind it goes first. */
  editing: string | null;
  /** The change row handed over and not settled yet. */
  applying: Applying | null;
  /** A prompt was written and its reply has not started. */
  owed: boolean;
  /**
   * What a choice replaced by "Allow all" said about asking, which never asks itself: the bridge does the same for a
   * change it holds, and it cannot know of one that only waited here. Read only at, or with a wait for, "Allow all".
   */
  askWish: boolean | null;
  said: Said | null;
};

type Applying = {
  id: string;
  /** The Safety state has said it has the change. */
  seen: boolean;
  /** The level asked for: the row's own, or only the part of it that tightens. */
  level?: SafetyLevel;
  /** What the Safety state already said before the hand-over, so only something newer fails the row. */
  failed?: SafetyState["failed"];
  askUnmet?: boolean;
};

export type BridgeSafety =
  | { type: "cancel_safety" | "dismiss_safety" }
  | ({ type: "set_safety"; confirm_allow_all: false } & SafetyLevel);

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
  /** `tell` changes what the bridge still holds, when the line takes over the latest pick: true when it was written. */
  takeSafety: (level: SafetyLevel, confirmed: boolean, tell?: (command: BridgeSafety) => boolean) => boolean;
  /** Send what may be sent now: at most one message or one change. */
  step: (send: Sender) => void;
};

const RANK: Record<SandboxPreset, number> = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2, "allow-all": 3 };
const same = (a: SafetyLevel, b: SafetyLevel) => a.sandbox === b.sandbox && a.ask === b.ask;
/** The strictest of both: the tighter sandbox, and asking when either asks. */
function meet(a: SafetyLevel, b: SafetyLevel): SafetyLevel {
  const sandbox = RANK[b.sandbox] < RANK[a.sandbox] ? b.sandbox : a.sandbox;
  return { sandbox, ask: sandbox !== "allow-all" && (a.ask || b.ask) };
}
/**
 * The part of going from `from` to `to` that must not wait: the tighter sandbox of the two, asking when either asks. Null
 * when nothing tightens. It equals `to` when nothing loosens; otherwise (one tighter, one looser) the rest comes later.
 */
export function tightenFirst(to: SafetyLevel, from: SafetyLevel): SafetyLevel | null {
  const first = meet(to, from);
  return same(first, from) ? null : first;
}
/** Error codes that refuse a `set_safety`. */
const REFUSED = new Set(["safety_unavailable", "confirm_required"]);

const isMessage = (item: QueueItem): item is MessageItem => item.kind === "message";
const isSafety = (item: QueueItem): item is SafetyItem => item.kind === "safety";
const isFirst = (item: QueueItem): item is SafetyItem => isSafety(item) && item.first === true;
export const messagesWaiting = (items: readonly QueueItem[]): number => items.filter(isMessage).length;

/** Whether a message written now waits: a reply is running or owed, or others wait in a line that is moving. */
export const waitsItsTurn = (busy: boolean, queue: Pick<QueueState, "owed" | "items" | "paused">): boolean =>
  busy || queue.owed || (queue.items.length > 0 && queue.paused === null);

/** The level the Safety state itself reports. The one shown waits for `task_info` to agree and errs looser until then. */
const levelNow = (s: State): SafetyLevel | null => s.reportedSafety?.level ?? s.safety?.level ?? null;
/** The level a waiting choice is judged against: one being made now counts as made. */
export const levelInForce = (s: State): SafetyLevel | null => s.safety?.changing ?? levelNow(s);

/**
 * A Safety choice waits and the level in force is not known (a socket that has not been told yet): whether the choice
 * tightens cannot be judged, so nothing goes ahead of it.
 */
export const heldForSafety = (queue: Pick<QueueState, "items">, s: State): boolean =>
  levelInForce(s) === null && queue.items.some((item) => item.kind === "safety" && !item.failed);

let ids = 0;

function createQueue(task: TaskStore): Queue {
  const store = createStore<QueueState>(() => ({ items: [], paused: null, editing: null, applying: null, owed: false, askWish: null, said: null }));
  let spoken = 0;
  /** The level last known to be in force: a lost socket leaves the present one unknown until the bridge says it again. */
  let lastKnown = levelInForce(task.getState());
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
    lastKnown = levelInForce(s) ?? lastKnown;
    const q = store.getState();
    const prompt = [...s.messages].reverse().find((m) => m.role === "user");
    let owed = q.owed;
    if (prompt && s.messages !== was.messages && !was.messages.some((m) => m.id === prompt.id)) owed = true;
    const started = s.running && !was.running;
    const ended = !s.running && was.running;
    if (started || ended) owed = false;
    // Written, and no reply will come for it: not received, given back, or refused.
    let lost = false;
    // A turn's end with no turn: chela ended what it never started.
    if (owed && !s.running && s.strayEnds !== was.strayEnds) { owed = false; lost = true; }
    if (owed && !s.running) {
      const status = prompt?.promptStatus;
      const gone = was.messages.some((m) => m.role === "user" && !s.messages.some((n) => n.id === m.id));
      if (status === "unknown" || gone || (s.error !== null && s.error !== was.error)) { owed = false; lost = true; }
    }
    // Let go by the bridge after a change: written now, and its reply has not started.
    if (!s.running && s.messages !== was.messages && s.messages.some((m) => m.promptStatus === "queued" && was.messages.some((w) => w.id === m.id && w.promptStatus === "held"))) owed = true;
    const dropped = was.connection === "open" && s.connection !== "open";
    if (dropped) owed = false;
    // The wait for an approval ended with no turn shown (its events were lost): chela may still be replying.
    const unseen = !s.running && !was.running && was.approvalStatus === true && s.approvalStatus === false && s.lastEnd !== "clean";
    if (owed !== q.owed) store.setState({ owed });
    // What was handed over may have been lost with the socket or the events: the row stays and is made again.
    if (dropped) store.setState({ applying: null });

    // A stricter change of the bridge's that failed stays in the line, so that nothing runs looser after it.
    const failed = s.safety?.failed;
    if (failed && !was.safety?.failed && failed.outcome !== "lost") {
      const { items, applying } = store.getState();
      const now = levelNow(s);
      if (now && messagesWaiting(items) > 0 && tightenFirst(failed.level, now) && !items.some((item) => isSafety(item) && (item.first === true || item.id === applying?.id))) {
        put([{ kind: "safety", id: `q${++ids}`, level: meet(failed.level, now), confirmed: false, first: true, failed: true }, ...items]);
      }
    }

    if (s.stopped !== null && was.stopped === null) pause("ended");
    else if (dropped) pause("lost");
    else if (s.stopSent && !was.stopSent) pause("stopped");
    else if (ended && (was.stopSent || s.lastEnd !== "clean")) pause(was.stopSent || s.stoppedByYou ? "stopped" : "failed");
    else if (lost || unseen || s.notSent.length > was.notSent.length || (s.error === "events_lost" && was.error !== "events_lost")) pause("failed");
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
    const { level, seen, failed, askUnmet } = q.applying;
    if (!safety || !level) return true;
    if ((safety.failed && safety.failed !== failed) || (level.ask && s.taskInfo?.askUnmet && !askUnmet) || (!seen && s.error !== null && REFUSED.has(s.error))) {
      fail(row.id);
      return false;
    }
    if (safety.pending || safety.changing) {
      if (!seen) store.setState({ applying: { ...q.applying, seen: true } });
      return true;
    }
    const made = same(levelNow(s)!, level);
    // Only the tightening part was asked for: the row stays in its place for the rest.
    if (made && !row.first && !same(level, row.level)) { store.setState({ applying: null }); return false; }
    // In force, or taken back with "Cancel change": either way the row is done.
    if (made || seen) { drop(row.id); return false; }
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
    const now = levelNow(s);
    if (!now) return;
    // A `first` row is a floor: a level already that strict satisfies it.
    if (row.first ? !tightenFirst(row.level, now) : same(now, row.level)) return drop(row.id);
    const level = tightenFirst(row.level, now) ?? row.level;
    // An earlier refusal is over with this new try; left there, a second one could not be told from it.
    if (s.error !== null && REFUSED.has(s.error)) task.setState({ error: null });
    store.setState({ applying: { id: row.id, seen: false, level, failed: s.safety?.failed ?? null, askUnmet: s.taskInfo?.askUnmet === true } });
    if (!send.safety(level, row.confirmed && same(level, row.level))) fail(row.id);
  };

  let stepping = false;
  const step = (send: Sender) => {
    if (stepping) return;
    stepping = true;
    try {
      const s = task.getState();
      if (s.connection !== "open" || s.stopped !== null) return;
      if (settle(s)) return;
      if (approvalWaiting(s, true)) return;
      const q = store.getState();
      const inForce = levelInForce(s);
      const changing = s.switching.length > 0 || s.safety?.pending || s.safety?.changing;
      // What a choice tightens does not wait behind messages, nor for a paused line: a message typed then is sent at once.
      const floor = q.items.find((item): item is SafetyItem => isFirst(item) && !item.failed);
      if (heldForSafety(q, s)) return;
      if (floor && inForce) {
        if (!s.running && !q.owed && !changing) hand(floor, send);
        return;
      }
      if (q.paused !== null) return;
      const head = q.items[0];
      if (!head || head.id === q.editing) return;
      if (s.running || q.owed || changing) return;
      if (s.messages.some((m) => m.promptStatus === "pending" || m.promptStatus === "held")) return;
      if (head.kind !== "message") return hand(head, send);
      put(q.items.slice(1), { owed: true, said: say("queue.said.sending") });
      if (send.message(head)) return;
      const after = store.getState().items;
      put([...after.filter(isFirst), head, ...after.filter((item) => !isFirst(item))], { owed: false });
      const { paused } = store.getState();
      // Why it was not written, unless something larger (chela ended, the connection went) already says.
      if (paused === null || paused === "failed") store.setState({ paused: "unsent", said: say("queue.paused.unsent") });
    } finally {
      stepping = false;
    }
  };

  /** Puts a model row at the end; two changes with no message between are one, or none. */
  const lineUpModel = (row: ModelItem) => {
    const { items, applying } = store.getState();
    let at = items.length;
    while (at > 0 && !isMessage(items[at - 1]!)) at--;
    const trailing = items.slice(at).filter((item) => item.kind !== "model" || item.id === applying?.id);
    const before = [...items.slice(0, at), ...trailing];
    const prior = [...before].reverse().find((item): item is ModelItem => item.kind === "model");
    const s = task.getState();
    const back = row.model === (prior?.model ?? s.switching.at(-1)?.model ?? s.taskInfo?.model);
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
    // A choice that tightens stays: clearing messages must not leave the next one typed at the looser level. One that
    // loosens goes, also while the connection is lost: it must not come into force after the line was cleared.
    clear: () => {
      const { items } = store.getState();
      const floored = items.some(isFirst);
      const tightens = (item: SafetyItem) => lastKnown === null || tightenFirst(item.level, lastKnown) !== null;
      put(items.filter((item) => isSafety(item) && (item.first || !floored) && tightens(item)), { said: say("queue.said.cleared") });
    },
    resume: () => {
      if (task.getState().stopped !== null) return;
      // A change that failed is tried again, before anything behind it.
      put(store.getState().items.map((item) => (item.kind === "message" ? item : { ...item, failed: undefined })), { paused: null, said: say("queue.said.resumed") });
    },
    takeModel: (model) => {
      const { items, applying } = store.getState();
      if (messagesWaiting(items) === 0) {
        // It goes straight to chela: an older one not sent yet must not follow it.
        const kept = items.filter((item) => item.kind !== "model" || item.id === applying?.id);
        if (kept.length === items.length) return false;
        put(kept);
        const s = task.getState();
        return s.switching.length === 0 && model === s.taskInfo?.model;
      }
      lineUpModel({ kind: "model", id: `q${++ids}`, model });
      return true;
    },
    takeSafety: (level, confirmed, tell) => {
      const { items, applying, askWish } = store.getState();
      const others = items.filter((item) => !isSafety(item));
      const rows = items.filter(isSafety);
      const first = rows.find((row) => row.first);
      const latest = rows.find((row) => !row.first) ?? first;
      const handed = rows.find((row) => row.id === applying?.id);
      const s = task.getState();
      // What the bridge holds, also when it has not said so yet.
      const pending = s.safety?.pending ?? (handed ? applying?.level ?? null : null);
      const inBridge = handed !== undefined || s.safety?.pending != null;
      const inForce = levelInForce(s);
      if (level.sandbox === "allow-all" && inForce?.sandbox !== "allow-all" && !(latest?.failed && latest.level.sandbox === "allow-all")) {
        const waiting = (latest && !latest.failed ? latest.level : null) ?? pending;
        store.setState({ askWish: !waiting ? null : waiting.sandbox !== "allow-all" ? waiting.ask : askWish ?? s.safety?.ask_before ?? null });
      }
      const back = inForce !== null && same(inForce, level);
      // A message the bridge holds for a change waits as much as one in the line.
      const waits = messagesWaiting(items) > 0 || s.messages.some((m) => m.promptStatus === "held" || m.promptStatus === "pending");
      // Taken back, or nothing waits: the bridge keeps the order itself (latest replaces), and the level in use cancels there.
      if (back || !waits) {
        if (rows.length > 0) put(others, { said: say("queue.said.change_removed") });
        // The bridge is told as well when it holds a change, shows a refusal, or still owes a wish to ask.
        return back && rows.length > 0 && !inBridge && !s.safety?.failed && s.taskInfo?.askUnmet !== true;
      }
      const added = () => ({ said: say("queue.said.change_added") });
      // The line has the latest pick now, so an older refusal is over.
      const dismiss = () => { if (s.safety?.failed && s.safety.failed.outcome !== "lost") tell?.({ type: "dismiss_safety" }); };
      const row = (more: Partial<SafetyItem>): SafetyItem => ({ kind: "safety", id: `q${++ids}`, level, confirmed, ...more });
      if (pending && s.connection === "open") {
        // The bridge's change is only ever made stricter.
        const stricter = meet(first ? meet(pending, first.level) : pending, level);
        // All of the pick is at least that strict: the bridge takes it, as it would with no queue.
        if (same(stricter, level)) {
          if (rows.length > 0) put(others, { said: say("queue.said.change_removed") });
          return false;
        }
        if (same(stricter, pending) || tell?.({ type: "set_safety", ...stricter, confirm_allow_all: false }) === true) {
          dismiss();
          put([...others, row({})], added());
          return true;
        }
      }
      // The line holds it all.
      const base = inForce ?? lastKnown;
      const floor = [base, pending, first?.level].reduce<SafetyLevel>((strictest, other) => (other ? meet(strictest, other) : strictest), level);
      let ahead: SafetyItem | null = null;
      if (!base || !same(floor, base)) {
        const prior = first && same(first.level, floor) ? first : null;
        ahead = row({ level: floor, confirmed: confirmed && same(floor, level), first: true });
        if (prior) ahead.id = prior.id;
        // A refused one asked for again is tried again; a looser pick leaves it refused, and the line held.
        if (prior?.failed && !same(floor, level)) ahead.failed = true;
      }
      dismiss();
      put([...(ahead ? [ahead] : []), ...others, ...(ahead && same(ahead.level, level) ? [] : [row({})])], added());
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
 * each marked as never written (`neverSent` in closed-tasks).
 */
export function queuedAsMessages(task: TaskStore): ClosedMessage[] {
  return (queues.get(task)?.store.getState().items ?? []).filter(isMessage)
    .map((item) => ({ id: `waiting-${item.id}`, role: "user" as const, text: composeWithFiles(item.text, item.files), ...NEVER_SENT }));
}
