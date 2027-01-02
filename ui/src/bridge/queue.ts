/**
 * Messages written while chela replies wait here, in the page, one queue per task. chela is never given a second prompt
 * early: it would start it at once after a Stop, and it cannot be edited or taken back there.
 *
 * What may happen next is decided in `queue-reducer`. This file feeds it what the task says (the bridge's reports, the
 * socket, the turn) and does what it answers: every message, also one that waits for nothing, leaves through it.
 *
 * Invariants: only the head is ever sent as a prompt; it leaves the line before it is written (so it is sent at most once).
 * An explicit reply-only send waits in place for its outcome and fences ordinary sending. A prompt is never sent while a
 * reply is owed or running or chela waits for approval; anything but a clean end of a reply pauses the line.
 */
import { createStore, type StoreApi } from "zustand/vanilla";
import { composeWithFiles } from "../chat/files-prompt";
import { approvalWaiting } from "./attention";
import { newHistoryId } from "./chat-history";
import { wellFormed } from "./prompt-limit";
import type { UiCommand } from "../protocol";
import type { AttachedFile } from "./attach";
import { NEVER_SENT, type ClosedMessage } from "./closed-tasks";
import * as line from "./queue-reducer";
import type { Event, Level, MessageItem, PauseReason } from "./queue-reducer";
import { activeCompact, activeGoal, type PromptDisplay, type State, type TaskStore } from "./store";

export type { Level, MessageItem, ModelItem, PauseReason, QueueItem } from "./queue-reducer";

/** The most messages that wait in one task (chela itself holds 64; a saved chat holds 2 MiB of text). */
export const MAX_QUEUED = 20;

/** One short line for a screen reader; `n` makes the same words said twice two announcements. */
export type Said = { n: number; key: string; count?: number };

export type QueueState = line.State & {
  /** A prompt was written and its reply has not started. */
  owed: boolean;
  /** The model row handed to chela and not settled yet. */
  applying: string | null;
  /**
   * What a choice replaced by "Allow all" said about asking, which never asks itself: the bridge does the same for a
   * change it holds, and it cannot know of one that only waited here. Read only at, or with a wait for, "Allow all".
   */
  askWish: boolean | null;
  said: Said | null;
};

export type BridgeSafety =
  | { type: "dismiss_safety" }
  | { type: "cancel_safety"; id: number }
  | ({ type: "set_safety"; confirm_allow_all: boolean; tighten?: true; id: number } & Level);

export type Sender = {
  /** The name the prompt has in the conversation; null when it was not written. */
  message: (item: MessageItem) => string | null;
  model: (model: string) => void;
  /** True when the command was written. */
  safety: (command: BridgeSafety) => boolean;
  online: boolean;
  /** No message may go (asking cannot be done); a Safety change still may, being the way out. */
  blocked: boolean;
};

export type Queue = {
  store: StoreApi<QueueState>;
  add: (text: string, files: readonly AttachedFile[]) => "ok" | "full";
  /** A message just written: sent at once when nothing stands in its way, else it waits in the line. */
  submit: (text: string, files: readonly AttachedFile[], sender: Sender) => "sent" | "waits" | "full" | "failed";
  /** Whether a message written now would meet no Safety change on its way. */
  goesNow: () => boolean;
  /** The message a task was started with from Home, at the level it was started with. Added once. */
  addFirst: (text: string, display: PromptDisplay | undefined, level: Level | null) => void;
  dropFirst: () => void;
  pick: (level: Level, tell: Sender["safety"]) => void;
  /** "Cancel change", or a change's row removed: waiting messages may go at the level in use. */
  cancel: (tell: Sender["safety"]) => void;
  /** "Try again without asking": only the asking is taken back, from the messages and the change alike. */
  withoutAsking: (level: Level, tell: Sender["safety"]) => void;
  /** The "change failed" notice is closed; true when chela was told. */
  dismiss: (tell: Sender["safety"]) => boolean;
  steer: (id: string, hasSkill: (text: string) => boolean, tell: (command: Extract<UiCommand, { type: "steer" }>) => boolean) => void;
  edit: (id: string | null) => void;
  /** What is typed in the open editor. It is not saved: nothing is sent from it. */
  typed: (item: MessageItem, text: string) => void;
  /** The first message with the words typed and not saved, for the "not sent" card; null when there is none to show. */
  unsavedFirst: () => MessageItem | null;
  save: (id: string, text: string) => MessageItem | undefined;
  remove: (id: string) => Discarded;
  clear: () => Discarded;
  resume: () => void;
  pause: (reason: PauseReason) => void;
  /** A model picked while messages wait: true when the line took it (the caller then sends nothing). */
  takeModel: (model: string) => boolean;
  /** Does the next thing that may be done now: at most one message or one change. */
  step: (sender: Sender) => void;
};

export type Discarded = { first: boolean; fileIds: string[] };

/** Error codes that refuse a `set_safety`. */
const REFUSED = new Set(["safety_unavailable", "confirm_required"]);
/** Messages the person can see waiting: the one a task was started with is on its way, not in the line; a handed-back first message waits like any other. */
export const messagesWaiting = (items: readonly line.QueueItem[]): number => items.filter((item) => line.isMessage(item) && (!item.first || item.bounced === true)).length;
/** A message the bridge holds for a change waits as much as one in the line. */
export const messagesHeld = (s: Pick<State, "messages">): number => s.messages.filter((m) => livePrompt(m) && m.promptStatus === "held").length;
/** Whether a message written now waits: a reply is running or owed, or others wait in a line that is moving. */
export const waitsItsTurn = (busy: boolean, queue: Pick<QueueState, "owed" | "items" | "paused">): boolean =>
  busy || queue.owed || (queue.items.length > 0 && queue.paused === null);
// Seeded messages are only shown above the live task; they are not this task's prompts.
const livePrompt = (m: State["messages"][number]) => m.role === "user" && !m.id.startsWith("m-") && !m.id.startsWith("steered-");

export function steerCandidate(s: State, q: QueueState, id: string, hasSkill: (text: string) => boolean): MessageItem | undefined {
  if (!s.running || s.stopSent || s.failure || s.stopped !== null || s.connection !== "open" || !s.steerReady || !s.taskInfo?.canSteer || s.steerRequest ||
      activeCompact(s) !== null || activeGoal(s) !== null || s.switching.length || q.applying || approvalWaiting(s, true) || s.asks.length || s.taskInfo?.askUnmet ||
      s.safety?.pending || s.safety?.changing || s.reportedSafety?.pending || s.reportedSafety?.changing) return;
  const item = line.steerable(q, id);
  return item && !hasSkill(item.text) ? item : undefined;
}
const onItsWay = (s: State) => s.messages.some((m) => livePrompt(m) && (m.promptStatus === "pending" || m.promptStatus === "held"));

let ids = 0;

function createQueue(task: TaskStore): Queue {
  const store = createStore<QueueState>(() => ({ ...line.initial, owed: false, applying: null, askWish: null, said: null }));
  const get = store.getState;
  // Another window's commands must not be taken for this one's.
  let command = Math.floor(Math.random() * 1e9);
  // Not in the store: nothing is drawn from it. It ends with Save, Cancel or another edit, not with the row.
  let draft: { item: MessageItem; text: string } | null = null;
  let spoken = 0;
  let returnedSteer: { rowId: string; replyId: string } | null = null;
  const say = (key: string, count?: number) => store.setState({ said: { n: ++spoken, key, ...(count !== undefined && { count }) } });
  const dispatch = (event: Event) => {
    const before = get();
    const after = { ...before, ...line.reduce(before, event) };
    store.setState({ ...after, applying: after.items.some((item) => item.id === after.applying) ? after.applying : null });
  };
  const pause = (reason: PauseReason) => {
    const q = get();
    // A lost socket before the first message was written only delays it.
    if (reason === "lost" && messagesWaiting(q.items) === 0) return;
    returnedSteer = null;
    dispatch({ type: "pause", reason });
    if (get().paused !== q.paused && messagesWaiting(q.items) > 0) say(`queue.paused.${reason}`);
  };
  const look = () => {
    const s = task.getState();
    const { owed, applying, busy, holding } = get();
    const now = {
      busy: s.running || activeCompact(s) !== null || activeGoal(s) !== null || s.steerRequest !== null || get().steer !== null || owed || applying !== null || s.switching.length > 0 || approvalWaiting(s, true) || onItsWay(s),
      holding: onItsWay(s),
    };
    if (now.busy !== busy || now.holding !== holding) dispatch({ type: "busy", ...now });
  };
  const report = (s: State) => {
    const safety = s.reportedSafety ?? s.safety;
    if (!safety) return;
    const { level, pending, changing, failed, heard } = safety;
    const before = get();
    dispatch({ type: "report", report: { level, pending, changing, failed, heard, unmet: s.taskInfo?.askUnmet === true } });
    const after = get();
    if (after.failed && !before.failed) pause("change");
    if (after.elsewhere && !before.elsewhere) say("queue.said.elsewhere");
  };

  task.subscribe((s, was) => {
    // Over its limit where it was to be written: it is this line's again, not a card to copy from.
    const refs = s.notSent.filter((p) => p.over && get().written.some((sent) => sent.ref === p.id)).map((p) => p.id);
    if (refs.length > 0) {
      store.setState({ owed: false });
      dispatch({ type: "returned", refs });
      // Each dismissal is an event of its own here, and by then the line has these.
      for (const id of refs) s.dismissNotSent(id);
      return;
    }
    const prompt = [...s.messages].reverse().find(livePrompt);
    let owed = get().owed;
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
      const gone = was.messages.some((m) => livePrompt(m) && !s.messages.some((n) => n.id === m.id));
      if (status === "unknown" || gone || (s.error !== null && s.error !== was.error)) { owed = false; lost = true; }
    }
    // Let go by the bridge after a change: written now, and its reply has not started.
    if (!s.running && s.messages !== was.messages && s.messages.some((m) => livePrompt(m) && m.promptStatus === "queued" && was.messages.some((w) => w.id === m.id && w.promptStatus === "held"))) owed = true;
    const dropped = was.connection === "open" && s.connection !== "open";
    if (dropped) owed = false;
    // The wait for an approval ended with no turn shown (its events were lost): chela may still be replying.
    const unseen = !s.running && !was.running && was.approvalStatus === true && s.approvalStatus === false && s.lastEnd !== "clean";
    if (owed !== get().owed) store.setState({ owed });
    // What was handed over may have been lost with the socket or the events: the row stays and is made again.
    if (dropped) { store.setState({ applying: null }); dispatch({ type: "link", open: false, dropped: true }); }
    if (get().applying !== null && s.switching.length === 0 && was.switching.length > 0) settleModel(s);
    if (s.safety !== was.safety || s.reportedSafety !== was.reportedSafety || s.taskInfo?.askUnmet !== was.taskInfo?.askUnmet) report(s);
    // Only allow all can want a confirmation: such a refusal of an older pick says nothing of this one.
    const asked = get().asked?.level;
    if (s.error !== null && s.error !== was.error && REFUSED.has(s.error) && asked && (s.error !== "confirm_required" || asked.sandbox === "allow-all")) {
      dispatch({ type: "refused" });
      if (get().failed) pause("change");
    }

    if (s.stopped !== null && was.stopped === null) pause("ended");
    else if (dropped) pause("lost");
    else if (s.stopSent && !was.stopSent) pause("stopped");
    else if (ended && (was.stopSent || s.lastEnd !== "clean")) pause(was.stopSent || s.stoppedByYou ? "stopped" : "failed");
    else if (lost || unseen || s.notSent.some((p) => !p.over && !was.notSent.includes(p)) || (s.error === "events_lost" && was.error !== "events_lost")) pause("failed");
    else if ((s.safety?.failed && !was.safety?.failed) || (s.switchFailure && !was.switchFailure)) pause("change");
    const steer = get().steer;
    if (steer && s.steerResult?.request === steer.request) {
      const { code } = s.steerResult;
      const outcome = code === "applied" || code === "returned" ? code : "uncertain";
      const item = get().items.find((item): item is MessageItem => line.isMessage(item) && item.id === steer.rowId);
      dispatch({ type: "settle_steer", request: steer.request, outcome });
      if (outcome === "applied" && item) s.addSteered(steer.replyId, steer.request, wellFormed(item.text));
      else if (outcome === "returned" && get().paused === null) returnedSteer = steer;
      else if (outcome === "uncertain") say("queue.steerUncertain");
    } else if (steer && s.steerReady && !was.steerReady && s.steerRequest !== steer.request) {
      // Missing from the only retained result is not proof it never entered. Keep the row, but do not resend it automatically.
      dispatch({ type: "settle_steer", request: steer.request, outcome: "uncertain" });
      say("queue.steerUncertain");
    }
    if (get().paused !== null || (started && returnedSteer?.replyId !== s.messages.at(-1)?.id)) returnedSteer = null;
    look();
  });

  const settleModel = (s: State) => {
    const { applying, items } = get();
    store.setState({ applying: null });
    dispatch({ type: "items", items: s.switchFailure ? items.map((item) => (item.id === applying && item.kind === "model" ? { ...item, failed: true as const } : item)) : items.filter((item) => item.id !== applying) });
  };

  /** The one place a message is written from. It leaves the line first. */
  const write = (item: MessageItem, sender: Sender): boolean => {
    dispatch({ type: "sent", id: item.id, ref: null });
    const ref = sender.message(item);
    if (ref !== null) dispatch({ type: "sent", id: item.id, ref });
    else { store.setState({ owed: false }); dispatch({ type: "unsent" }); }
    look();
    return ref !== null;
  };

  let stepping = false;
  const step = (sender: Sender) => {
    if (stepping) return;
    stepping = true;
    try {
      const s = task.getState();
      const open = s.connection === "open" && s.stopped === null && sender.online;
      if (open !== get().open) dispatch({ type: "link", open });
      look();
      const next = line.nextStep(get());
      if (next?.do === "ask") {
        // An earlier refusal is over with this new try; left there, a second one could not be told from it.
        if (s.error !== null && REFUSED.has(s.error)) task.setState({ error: null });
        const id = next.id ?? ++command;
        dispatch({ type: "asked", level: next.level, id });
        if (!sender.safety({ type: "set_safety", ...next.level, confirm_allow_all: next.confirm, ...(next.tighten && { tighten: true }), id })) dispatch({ type: "refused" });
      } else if (next?.do === "cancel") {
        const id = next.id ?? ++command;
        dispatch({ type: "asked", level: null, id });
        sender.safety({ type: "cancel_safety", id });
      } else if (next?.do === "model" && !sender.blocked && !next.item.failed) {
        if (s.taskInfo?.model === next.item.model) return dispatch({ type: "remove", id: next.item.id });
        store.setState({ applying: next.item.id });
        sender.model(next.item.model);
        if (task.getState().switching.length === 0) settleModel(task.getState());
      } else if (next?.do === "send" && !sender.blocked) {
        const messages = messagesWaiting(get().items);
        store.setState({ owed: true });
        const sentAfterReply = returnedSteer?.rowId === next.item.id && returnedSteer.replyId === s.turnOwner && s.lastEnd === "clean";
        returnedSteer = null;
        if (write(next.item, sender)) { if (messages > 0 && !next.item.first) say(sentAfterReply ? "queue.steerReturned" : "queue.said.sending"); }
        // Why it was not written, unless something larger (chela ended, the connection went) already says.
        else if (get().paused === null || get().paused === "failed") { store.setState({ paused: null }); pause("unsent"); }
      }
    } finally {
      stepping = false;
    }
  };

  const makeAdd = (text: string, files: readonly AttachedFile[]): Extract<Event, { type: "add" }> =>
    ({ type: "add", id: `q${++ids}`, promptId: newHistoryId(), text, files });
  const added = (event: Extract<Event, { type: "add" }>): MessageItem =>
    line.reduce(get(), event).items.at(-1) as MessageItem;
  /** Whether `item`, alone, would be written: the turn and a pause are the caller's to judge. */
  const meetsNothing = (item: MessageItem) =>
    line.nextStep({ ...get(), items: [item], paused: null, busy: false, open: true, editing: null, cancelling: false })?.do === "send";
  const full = () => messagesWaiting(get().items) >= MAX_QUEUED;
  const append = (item: MessageItem) => {
    dispatch({ type: "items", items: [...get().items, item] });
    say("queue.said.added", messagesWaiting(get().items));
  };

  /** A refusal chela still shows, or an asking it cannot do, is cleared by naming the level in use again. */
  const settleInUse = (tell: Sender["safety"], level: Level) => {
    const q = get();
    const s = task.getState();
    if (q.wanted !== null || q.cancelling || s.connection !== "open") return;
    // Not asking, after asking could not be done: chela records that, which a mere dismissal would not.
    if (s.taskInfo?.askUnmet === true || (s.safety?.failed?.level.ask === true && !level.ask)) tell({ type: "set_safety", ...level, confirm_allow_all: false, id: ++command });
    else if (s.safety?.failed && s.safety.failed.outcome !== "lost") tell({ type: "dismiss_safety" });
  };
  const pick = (level: Level, tell: Sender["safety"]) => {
    const s = task.getState();
    const q = get();
    if (level.sandbox === "allow-all" && line.inForce(q)?.sandbox !== "allow-all" && !(q.failed && q.wanted?.sandbox === "allow-all")) {
      const waiting = (q.failed ? null : q.wanted) ?? s.safety?.pending ?? null;
      store.setState({ askWish: !waiting ? null : waiting.sandbox !== "allow-all" ? waiting.ask : q.askWish ?? s.safety?.ask_before ?? null });
    }
    // The line has the latest pick now, so an older refusal is over.
    if (s.safety?.failed && s.safety.failed.outcome !== "lost" && messagesWaiting(q.items) > 0) tell({ type: "dismiss_safety" });
    dispatch({ type: "pick", level });
    if (messagesWaiting(q.items) > 0) say(get().wanted ? "queue.said.change_added" : "queue.said.change_removed");
    settleInUse(tell, level);
  };

  // Only explicit discards release files. The bridge can still need any written prompt,
  // and a refused prompt's card can put its files back into the composer.
  const discarded = (before: readonly line.QueueItem[]): Discarded => {
    const { items, written } = get();
    const gone = before.filter((item): item is MessageItem => line.isMessage(item) && !items.some((kept) => kept.id === item.id));
    const { messages, notSent } = task.getState();
    // A written row with a store id is represented by the bubble or a refusal card.
    // A write in progress does not have its store id yet.
    const keptFiles = [...items.filter(line.isMessage).map((item) => item.files),
      ...written.filter(({ ref }) => ref === null).map(({ item }) => item.files),
      ...messages.map((message) => message.files?.list ?? []), ...notSent.map((prompt) => prompt.files ?? [])];
    const keptIds = new Set(keptFiles.flatMap((files) => files.map((file) => file.id)));
    const fileIds = new Set(gone.flatMap((item) => item.files.flatMap((file) => file.id !== undefined && !file.gone && !keptIds.has(file.id) ? [file.id] : [])));
    return { first: gone.some((item) => !!item.first), fileIds: [...fileIds] };
  };

  report(task.getState());
  return {
    dismiss: (tell) => { dispatch({ type: "dismiss" }); return tell({ type: "dismiss_safety" }); },
    store,
    step,
    pause,
    pick,
    goesNow: () => meetsNothing(added({ type: "add", id: "", promptId: "", text: "", files: [] })),
    add: (text, files) => {
      if (full()) return "full";
      append(added(makeAdd(text, files)));
      return "ok";
    },
    submit: (text, files, sender) => {
      look();
      const event = makeAdd(text, files);
      const item = added(event);
      const q = get();
      // With nothing before it, or past a line that is held.
      if ((q.items.length === 0 || q.paused !== null) && !q.busy && sender.online && !sender.blocked && task.getState().connection === "open" && meetsNothing(item)) {
        dispatch({ ...event, front: true });
        if (write(item, sender)) return "sent";
        dispatch({ type: "remove", id: item.id });
        return "failed";
      }
      if (full()) return "full";
      append(item);
      step(sender);
      return "waits";
    },
    addFirst: (text, display, level) => {
      const q = get();
      if (q.items.some((item) => line.isMessage(item) && item.first) || q.written.some((sent) => sent.item.first)) return;
      const files = display?.files;
      dispatch({ ...makeAdd(files?.typed ?? text, files?.list ?? []), first: { display, level } });
    },
    dropFirst: () => dispatch({ type: "items", items: get().items.filter((item) => !(line.isMessage(item) && item.first)) }),
    cancel: (tell) => {
      const had = get().wanted !== null && messagesWaiting(get().items) > 0;
      dispatch({ type: "cancel" });
      store.setState({ askWish: null });
      if (had) say("queue.said.change_removed");
      const safety = task.getState().safety;
      if (!get().cancelling && safety?.failed && safety.failed.outcome !== "lost") tell({ type: "dismiss_safety" });
    },
    withoutAsking: (level, tell) => {
      const unasked = { sandbox: level.sandbox, ask: false };
      const had = get().wanted !== null;
      const failed = task.getState().safety?.failed;
      // With no pick here, the new one says for itself whether the old notice goes.
      if (had && failed && failed.outcome !== "lost") tell({ type: "dismiss_safety" });
      // The messages first: a level picked next must not give them their asking back.
      dispatch({ type: "without_asking" });
      if (had) settleInUse(tell, unasked);
      else pick(unasked, tell);
    },
    steer: (id, hasSkill, tell) => {
      const s = task.getState();
      const item = steerCandidate(s, get(), id, hasSkill);
      const reply = s.messages.at(-1);
      if (!item || reply?.role !== "assistant") return;
      const request = newHistoryId();
      returnedSteer = null;
      dispatch({ type: "steer", rowId: id, request, replyId: reply.id });
      if (tell({ type: "steer", request, text: wellFormed(item.text), ...(item.limit && { limit: item.limit }) })) {
        if (get().steer?.request === request) say("queue.steerPending");
      } else dispatch({ type: "settle_steer", request, outcome: "returned" });
    },
    edit: (id) => { draft = null; dispatch({ type: "edit", id }); },
    typed: (item, text) => { draft = { item, text }; },
    unsavedFirst: () => {
      const text = draft?.text.trim();
      return draft?.item.first && text ? line.editedMessage(draft.item, text) : null;
    },
    save: (id, text) => {
      if (get().steer?.rowId === id) return;
      draft = null;
      dispatch({ type: "save", id, text });
      say("queue.said.saved");
      return get().items.find((item): item is MessageItem => item.id === id && line.isMessage(item));
    },
    remove: (id) => {
      const item = get().items.find((other) => other.id === id);
      if (!item || get().steer?.rowId === id) return { first: false, fileIds: [] };
      dispatch({ type: "remove", id });
      say(item.kind === "message" ? "queue.said.removed" : "queue.said.change_removed");
      return discarded([item]);
    },
    clear: () => {
      const { items } = get();
      dispatch({ type: "clear" });
      say("queue.said.cleared");
      return discarded(items);
    },
    resume: () => {
      if (task.getState().stopped !== null) return;
      dispatch({ type: "resume" });
      say("queue.said.resumed");
    },
    takeModel: (model) => {
      const { items, applying } = get();
      if (messagesWaiting(items) === 0) {
        // It goes straight to chela: an older one not sent yet must not follow it.
        const kept = items.filter((item) => item.kind !== "model" || item.id === applying);
        if (kept.length === items.length) return false;
        dispatch({ type: "items", items: kept });
        const s = task.getState();
        return s.switching.length === 0 && model === s.taskInfo?.model;
      }
      // Two changes with no message between are one, or none.
      let at = items.length;
      while (at > 0 && !line.isMessage(items[at - 1]!)) at--;
      const before = [...items.slice(0, at), ...items.slice(at).filter((item) => item.id === applying)];
      const prior = [...before].reverse().find((item): item is line.ModelItem => item.kind === "model");
      const s = task.getState();
      const back = model === (prior?.model ?? s.switching.at(-1)?.model ?? s.taskInfo?.model);
      dispatch({ type: "items", items: back ? before : [...before, { kind: "model", id: `q${++ids}`, model }] });
      say(back ? "queue.said.change_removed" : "queue.said.change_added");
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
 * The messages still waiting, as a saved chat keeps them when the task closes or the app quits: after the conversation.
 * A write whose outcome is unknown identifies itself for journal reconciliation; ordinary waiting messages were never sent.
 */
export function queuedAsMessages(task: TaskStore): ClosedMessage[] {
  // Home keeps the original until its receipt. A returned first prompt may be back in line after Home let go of it.
  const queue = queues.get(task)?.store.getState();
  return (queue?.items ?? []).filter((item): item is MessageItem => line.isMessage(item) && (!item.first || item.bounced === true))
    .map((item) => {
      const request = (queue?.steer?.rowId === item.id ? queue.steer.request : null) ?? item.uncertainSteer;
      return { id: `waiting-${item.id}`, promptId: request ?? item.promptId, role: "user" as const,
        text: item.first?.display?.text ?? composeWithFiles(item.text, item.files), ...(request ? { promptStatus: "unknown" as const } : NEVER_SENT) };
    });
}
