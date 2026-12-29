/**
 * Messages written while chela replies wait here, in the page, one queue per task. chela is never given a second prompt
 * early: it would start it at once after a Stop, and it cannot be edited or taken back there.
 *
 * A change of model or Safety picked while messages wait is a row in the same line. The row holds no setting of its own:
 * when it is its turn it is handed to the one path that already makes that change (`set_model`, `set_safety`), and the
 * line waits for what that path reports.
 *
 * The promise about Safety: every message carries the loosest level it may run at, stamped when the person sends it,
 * and it is looked at where the message is written (here, and again by the bridge). The stamp is the latest pick not
 * made yet, or the level in force. A later pick that is stricter in some part lowers it, a looser one never raises it.
 * Only an explicit take-back raises it: "Cancel change", picking the level in use, removing a change's row, or
 * "Try again without asking" (the asking alone).
 *
 * The rows carry no promise. They say what was picked and what comes next, at most two for Safety:
 * - the `first` row is made as soon as the running reply ends, before every message, also in a paused line. If it fails
 *   it stays, and holds the line.
 * - the other row is the latest pick, where it asks for more than that: it keeps its place, after the messages that waited
 *   when it was picked. A newer pick replaces it at the end of the line.
 * Either may stand with no message in the line (the bridge can hold one for the change).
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

/** `limit`: the loosest level this message may be written at; null where the chat has no level to judge by. */
export type MessageItem = { kind: "message"; id: string; text: string; files: readonly AttachedFile[]; limit: SafetyLevel | null };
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
  /** The latest Safety pick that is not made yet: the whole pick, not a row's part of it. */
  picked: SafetyLevel | null;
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
  | ({ type: "set_safety"; confirm_allow_all: false; drop_asking?: true } & SafetyLevel);

export type Sender = {
  /** True when the prompt was written. */
  message: (item: MessageItem) => boolean;
  model: (model: string) => void;
  safety: (level: SafetyLevel, confirmed: boolean) => boolean;
};

export type Queue = {
  store: StoreApi<QueueState>;
  add: (text: string, files: readonly AttachedFile[], limit?: SafetyLevel | null) => "ok" | "full";
  /** The limit of a message sent now. */
  stamp: () => SafetyLevel | null;
  /** Whether a message with `limit` may be written now: what it would run at is no looser. */
  may: (limit: SafetyLevel | null) => boolean;
  /** "Cancel change": no row is left, and waiting messages may go at the level in use. */
  cancelSafety: () => void;
  /** "Try again without asking": only the asking is taken back, from the messages and the change alike. */
  retryWithoutAsking: (level: SafetyLevel, tell: (command: BridgeSafety) => boolean) => void;
  /** A pick sent straight to the bridge was not written. */
  refused: () => void;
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
/** The loosest of both, in each part. */
function join(a: SafetyLevel, b: SafetyLevel): SafetyLevel {
  return { sandbox: RANK[b.sandbox] > RANK[a.sandbox] ? b.sandbox : a.sandbox, ask: a.ask && b.ask };
}
/**
 * The part of going from `from` to `to` that must not wait: the tighter sandbox of the two, asking when either asks. Null
 * when nothing tightens. It equals `to` when nothing loosens; otherwise (one tighter, one looser) the rest comes later.
 */
export function tightenFirst(to: SafetyLevel, from: SafetyLevel): SafetyLevel | null {
  const first = meet(to, from);
  return same(first, from) ? null : first;
}
/** Whether chela at `level` does nothing that `limit` does not allow. */
export const satisfies = (level: SafetyLevel, limit: SafetyLevel): boolean => RANK[level.sandbox] <= RANK[limit.sandbox] && (level.ask || !limit.ask);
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
 * What chela runs at, for judging a message's limit: the bridge's own report, which it checks again where it writes.
 * Asking that was wanted and is not in effect does not count.
 */
const runs = (s: State): SafetyLevel | null => {
  const level = levelNow(s);
  return level?.ask && s.taskInfo?.askUnmet === true ? { ...level, ask: false } : level;
};
/** A message the bridge holds for a change waits as much as one in the line. */
export const messagesHeld = (s: Pick<State, "messages">): number => s.messages.filter((m) => m.promptStatus === "held").length;

let ids = 0;

function createQueue(task: TaskStore): Queue {
  const store = createStore<QueueState>(() => ({ items: [], paused: null, editing: null, applying: null, owed: false, askWish: null, picked: null, said: null }));
  let spoken = 0;
  /** The level last known to be in force: a lost socket leaves the present one unknown until the bridge says it again. */
  let lastKnown = levelInForce(task.getState());
  /** The change the bridge was asked to drop, while its report may still name it. */
  let withdrawn: SafetyLevel | null = null;
  /** What was last sent to the bridge and no report has shown yet: until one does, a report may be behind. */
  let unheard: SafetyLevel | null = null;
  const say = (key: string, count?: number): Said => ({ n: ++spoken, key, ...(count !== undefined && { count }) });
  /** Every change of the line goes through here: with no message left there is nothing to pause, and a failed change goes. */
  const put = (items: readonly QueueItem[], more: Partial<QueueState> = {}) => {
    const messages = items.some(isMessage);
    const kept = messages ? items : items.filter((item) => item.kind === "message" || !item.failed);
    store.setState((q) => {
      const next = { ...q, ...more, items: kept };
      // With the last row, the pick is made or gone: what runs says the rest.
      const over = more.picked === undefined && q.items.some(isSafety) && !kept.some(isSafety);
      return {
        ...next,
        ...(over && { picked: null }),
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

  /** The change the bridge is shown to hold, unless it was asked to drop that one. */
  const holding = (s: State): SafetyLevel | null => {
    const reported = s.safety?.pending ?? null;
    return reported && !(withdrawn && same(reported, withdrawn)) ? reported : null;
  };
  const stamp = (): SafetyLevel | null => {
    const s = task.getState();
    return store.getState().picked ?? holding(s) ?? s.safety?.changing ?? runs(s) ?? lastKnown;
  };
  const may = (limit: SafetyLevel | null): boolean => {
    if (limit === null) return true;
    const s = task.getState();
    const now = runs(s);
    if (now === null) return false;
    // With no row, a pick may be on its way to the bridge: what is written after it runs under it. It never holds a
    // message back (it may be gone there without a word here); the bridge checks the limit again.
    const { items, picked } = store.getState();
    return (picked !== null && !items.some(isSafety) && satisfies(picked, limit)) || satisfies(s.safety?.pending ?? s.safety?.changing ?? now, limit);
  };
  const eachLimit = (items: readonly QueueItem[], change: (limit: SafetyLevel | null) => SafetyLevel | null): QueueItem[] =>
    items.map((item) => (item.kind === "message" ? { ...item, limit: change(item.limit) } : item));
  /**
   * A take-back: the strictest of the level in use (with what the bridge is still making) and the rows that stay. With
   * `latest` gone too, that is each waiting message's limit; an older row taken out only raises.
   */
  const takenFrom = (items: readonly QueueItem[], bridge: SafetyLevel | null, latest: boolean): QueueItem[] => {
    // A change chela is already making cannot be taken back: it is the level in use.
    const now = task.getState().safety?.changing ?? runs(task.getState()) ?? lastKnown;
    if (!now) return [...items];
    const target = [bridge, ...items.filter(isSafety).map((row) => row.level)].reduce<SafetyLevel>((all, other) => (other ? meet(all, other) : all), now);
    return eachLimit(items, (limit) => (latest || !limit ? target : join(limit, target)));
  };

  task.subscribe((s, was) => {
    if (unheard && s.safety && s.safety !== was.safety) {
      const shown = s.safety.pending ?? s.safety.changing ?? runs(s);
      if (shown && same(shown, unheard)) unheard = null;
    }
    if (withdrawn && s.safety !== was.safety && !(s.safety?.pending && same(s.safety.pending, withdrawn))) withdrawn = null;
    lastKnown = s.safety?.changing ?? runs(s) ?? lastKnown;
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

    // With no row, a pick sent straight to the bridge stands until it is made, fails, is refused or is taken back.
    const { picked, items } = store.getState();
    if (picked && !items.some(isSafety) && (s.safety !== was.safety || s.error !== was.error)) {
      const waits = s.safety?.pending ?? s.safety?.changing;
      // Not merely a report with nothing waiting: it can be older than the pick.
      const gone = !waits && s.safety !== null && (was.safety === null || same(runs(s)!, picked));
      // Only allow all can want a confirmation: such a refusal of an older pick says nothing of this one.
      if (gone || (failed && !was.safety?.failed)
        || (s.error !== null && s.error !== was.error && REFUSED.has(s.error) && (s.error !== "confirm_required" || picked.sandbox === "allow-all"))) store.setState({ picked: null });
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
    const now = runs(s);
    if (!now) return;
    // Asked for, and chela runs without it: asking again changes nothing.
    if (row.level.ask && s.taskInfo?.askUnmet === true && s.reportedSafety?.level.ask) return fail(row.id);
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
      // The one check before a message is written. What would meet its limit is asked for first.
      if (!may(head.limit)) {
        const now = runs(s);
        // Already met: a pick on its way to the bridge is what is waited for.
        if (!now || !head.limit || satisfies(now, head.limit)) return;
        if (q.items.some(isFirst)) return pause("change");
        put([{ kind: "safety", id: `q${++ids}`, level: meet(now, head.limit), confirmed: false, first: true }, ...q.items]);
        return;
      }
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
    stamp,
    may,
    refused: () => store.setState({ picked: null }),
    cancelSafety: () => {
      const { items } = store.getState();
      const s = task.getState();
      const changing = s.safety?.changing ?? null;
      const rest = items.filter((item) => !isSafety(item));
      // Until the bridge drops what it holds, its report still names the cancelled pick: this one stands before it.
      const picked = changing ?? (s.safety?.pending ? runs(s) : null);
      withdrawn = s.safety?.pending ?? null;
      put(takenFrom(rest, changing, true), { picked, askWish: null, ...(items.some(isSafety) && { said: say("queue.said.change_removed") }) });
    },
    retryWithoutAsking: (level, tell) => {
      const s = task.getState();
      const target: SafetyLevel = { sandbox: level.sandbox, ask: false };
      const now = runs(s) ?? lastKnown;
      const unasked = (of: SafetyLevel): SafetyLevel => ({ sandbox: of.sandbox, ask: false });
      const items = eachLimit(store.getState().items, (limit) => limit && unasked(limit))
        .map((item) => (item.kind === "safety" ? { ...item, level: unasked(item.level), failed: undefined } : item));
      const send = () => tell({ type: "set_safety", ...target, confirm_allow_all: false, drop_asking: true });
      // Nothing in the line waits for it: the bridge makes the change itself.
      if (messagesWaiting(items) === 0) {
        if (send()) put(items.filter((item) => !isSafety(item)), { picked: now && same(now, target) ? null : target });
        return;
      }
      // Held by the bridge too: they are told before they can be let go.
      if (s.safety?.pending || messagesHeld(s) > 0) send();
      else if (s.safety?.failed) tell({ type: "dismiss_safety" });
      const rows = items.filter(isSafety);
      const line: QueueItem[] = rows.length > 0 || (now && same(now, target)) ? items
        : [{ kind: "safety", id: `q${++ids}`, level: target, confirmed: false, first: true }, ...items];
      const left = line.filter(isSafety);
      const latest = left.find((row) => !row.first) ?? left[0];
      put(line, { picked: latest?.level ?? (s.safety?.pending ? target : null) });
    },
    add: (text, files, limit = stamp()) => {
      const { items } = store.getState();
      const count = messagesWaiting(items);
      if (count >= MAX_QUEUED) return "full";
      put([...items, { kind: "message", id: `q${++ids}`, text, files, limit }], { said: say("queue.said.added", count + 1) });
      return "ok";
    },
    edit: (id) => store.setState({ editing: id }),
    save: (id, text) => put(store.getState().items.map((item) => (item.id === id && item.kind === "message" ? { ...item, text } : item)), { editing: null, said: say("queue.said.saved") }),
    remove: (id) => {
      const { items } = store.getState();
      const row = items.find((item) => item.id === id);
      if (!row) return;
      const rest = items.filter((item) => item.id !== id);
      if (row.kind !== "safety") return put(rest, { said: say(row.kind === "message" ? "queue.said.removed" : "queue.said.change_removed") });
      // Removing a change takes it back. What the bridge holds still waits there.
      const bridge = task.getState().safety?.pending ?? task.getState().safety?.changing ?? null;
      const stays = rest.filter(isSafety);
      const newest = stays.find((other) => !other.first) ?? stays[0];
      // The latest pick is the row behind, or the only one.
      const wasLatest = !row.first || !stays.some((other) => !other.first);
      put(takenFrom(rest, bridge, wasLatest), { picked: newest?.level ?? bridge, said: say("queue.said.change_removed") });
    },
    // Clearing keeps a choice that tightens. One that loosens was for the messages, and goes with them.
    clear: () => {
      const { items } = store.getState();
      const floored = items.some(isFirst);
      const tightens = (item: SafetyItem) => lastKnown === null || tightenFirst(item.level, lastKnown) !== null;
      const kept = items.filter((item): item is SafetyItem => isSafety(item) && (item.first === true || !floored) && tightens(item));
      const dropped = kept.length < items.filter(isSafety).length;
      put(kept, { ...(dropped && { picked: (kept.find((row) => !row.first) ?? kept[0])?.level ?? null }), said: say("queue.said.cleared") });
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
      const reported = s.safety?.pending ?? null;
      const pending = holding(s) ?? (handed ? applying?.level ?? null : null);
      const inBridge = handed !== undefined || reported !== null;
      const inForce = levelInForce(s);
      if (level.sandbox === "allow-all" && inForce?.sandbox !== "allow-all" && !(latest?.failed && latest.level.sandbox === "allow-all")) {
        const waiting = (latest && !latest.failed ? latest.level : null) ?? pending;
        store.setState({ askWish: !waiting ? null : waiting.sandbox !== "allow-all" ? waiting.ask : askWish ?? s.safety?.ask_before ?? null });
      }
      const back = inForce !== null && same(inForce, level);
      // A message the bridge holds for a change waits as much as one in the line.
      const heldThere = s.messages.some((m) => m.promptStatus === "held" || m.promptStatus === "pending");
      const waits = messagesWaiting(items) > 0 || heldThere;
      // The level in use takes the change back; one being made counts as in use for the line, and raises nothing.
      const takenBack = back && !s.safety?.changing;
      // Every waiting message is lowered by a stricter pick; a looser one raises none.
      const lowered = takenBack ? eachLimit(others, () => level) : eachLimit(others, (limit) => (limit ? meet(limit, level) : level));
      // Taken back while the bridge still says it holds a change: the level in use stands before that report.
      const picked = takenBack && !inBridge ? null : level;
      const behind = heldThere && unheard !== null;
      // The level in use drops what the bridge holds; any other pick replaces it.
      withdrawn = back ? reported : null;
      // Taken back, or nothing waits: the bridge keeps the order itself (latest replaces), and the level in use cancels there.
      /** A message stamped stricter than the pick runs first at its own level: the pick is made again behind it. */
      const again = (): QueueItem[] =>
        lowered.some((item) => item.kind === "message" && item.limit !== null && !same(meet(item.limit, level), level))
          ? [...lowered, { kind: "safety", id: `q${++ids}`, level, confirmed }]
          : lowered;
      if (back || !waits) {
        unheard = level;
        put(again(), { picked, ...(rows.length > 0 && { said: say("queue.said.change_removed") }) });
        // The bridge is told as well when it holds a change, shows a refusal, or still owes a wish to ask.
        return back && rows.length > 0 && !inBridge && !s.safety?.failed && s.taskInfo?.askUnmet !== true;
      }
      const added = () => ({ said: say("queue.said.change_added") });
      // The line has the latest pick now, so an older refusal is over.
      const dismiss = () => { if (s.safety?.failed && s.safety.failed.outcome !== "lost") tell?.({ type: "dismiss_safety" }); };
      const row = (more: Partial<SafetyItem>): SafetyItem => ({ kind: "safety", id: `q${++ids}`, level, confirmed, ...more });
      // What the bridge's held messages wait for: its pending change, or while chela starts again, the one being made.
      const bridge = pending ?? (heldThere ? s.safety?.changing ?? runs(s) : null);
      if (bridge && s.connection === "open" && (pending || tightenFirst(level, bridge))) {
        // The bridge's change is only ever made stricter.
        const stricter = meet(first ? meet(bridge, first.level) : bridge, level);
        // All of the pick is at least that strict: the bridge takes it, as it would with no queue.
        if (same(stricter, level)) {
          unheard = level;
          put(again(), { picked, ...(rows.length > 0 && { said: say("queue.said.change_removed") }) });
          return false;
        }
        // With messages held and a report that may be behind, it is told even what it should have: they are checked there.
        const told = (behind || !same(stricter, bridge)) && tell?.({ type: "set_safety", ...stricter, confirm_allow_all: false }) === true;
        if (told) unheard = stricter;
        if (told || (!behind && same(stricter, bridge))) {
          dismiss();
          put([...lowered, row({})], { ...added(), picked });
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
      put([...(ahead ? [ahead] : []), ...lowered, ...(ahead && same(ahead.level, level) ? [] : [row({})])], { ...added(), picked });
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
