/**
 * The waiting line as a pure function: no React, no socket.
 *
 * Safety is one level: `wanted`, the person's latest pick that is not made yet. There are no change rows. Each message
 * carries `limit`, the loosest level it may run at, and `base`, the level in force when it was typed. A pick lowers
 * limits and never raises one; only the person takes a limit back up ("cancel", "without asking").
 *
 * What happens next is decided in one place, `nextStep`, and every message leaves through it.
 */
import type { SafetyFailure, SafetyLevel, SandboxPreset } from "../protocol";
import type { PromptDisplay } from "./store";
import type { AttachedFile } from "./attach";

export type Level = SafetyLevel;
/** `first`: the message Home started the task with, with what its bubble shows. */
export type MessageItem = { kind: "message"; id: string; text: string; files: readonly AttachedFile[]; limit: Level | null; base: Level | null; first?: { display?: PromptDisplay } };
export type ModelItem = { kind: "model"; id: string; model: string; failed?: true };
export type QueueItem = MessageItem | ModelItem;
export type PauseReason = "stopped" | "failed" | "unsent" | "ended" | "lost" | "closing" | "change";

/** What the bridge says of Safety. `unmet`: asking is wanted and not in effect; `heard`: the last Safety command it read. */
export type Report = { level: Level; pending: Level | null; changing: Level | null; failed: SafetyFailure | null; unmet: boolean; heard: number | null };

export type State = {
  items: readonly QueueItem[];
  /** The message written last, until the next one: the bridge may give it back. */
  last: { item: MessageItem; ref: string | null } | null;
  wanted: Level | null;
  /** The change did not happen: nothing is sent until the person chooses. */
  failed: boolean;
  /** The one Safety command sent and not yet answered; a null level is "cancel". */
  asked: { level: Level | null; id: number } | null;
  /** The number of this page's first Safety command: earlier and foreign ones are told apart by it. */
  since: number | null;
  /** The bridge is to drop the change it holds or was sent. */
  cancelling: boolean;
  /** The bridge's waiting change this page may replace with a looser one: its own. */
  told: Level | null;
  /** A pick was made after the last command: a failure that arrives now is an older one's. */
  superseded: boolean;
  /** What a refused pick goes back to. */
  undo: { wanted: Level | null; failed: boolean; limits: Record<string, Level | null> } | null;
  /** The last report; null until the first one. */
  report: Report | null;
  /** The socket was lost, or a message came back: nothing goes until chela says again where it stands. */
  stale: boolean;
  open: boolean;
  /** The socket went since the command: whatever the next report says answers it. */
  dropped: boolean;
  busy: boolean;
  /** A message is written or held by chela and has not started: a looser level would reach it. */
  holding: boolean;
  paused: PauseReason | null;
  editing: string | null;
};

export type Event =
  | { type: "add"; id: string; text: string; files: readonly AttachedFile[]; first?: { display?: PromptDisplay; level: Level | null } }
  | { type: "items"; items: readonly QueueItem[] }
  | { type: "pick"; level: Level }
  | { type: "cancel" | "retry" | "without_asking" | "refused" | "clear" | "resume" }
  | { type: "report"; report: Report }
  | { type: "link"; open: boolean; dropped?: boolean }
  | { type: "busy"; busy: boolean; holding: boolean }
  | { type: "remove"; id: string }
  | { type: "edit"; id: string | null }
  | { type: "save"; id: string; text: string }
  | { type: "pause"; reason: PauseReason }
  | { type: "asked"; level: Level | null; id: number }
  | { type: "sent"; id: string; ref: string | null }
  | { type: "unsent" }
  | { type: "returned"; ref: string };

export type Step = { do: "ask"; level: Level; confirm: boolean } | { do: "cancel" } | { do: "send"; item: MessageItem } | { do: "model"; item: ModelItem };

export const initial: State = {
  items: [], last: null, wanted: null, failed: false, asked: null, since: null, cancelling: false, told: null, superseded: false, undo: null, report: null,
  stale: false, open: true, dropped: false, busy: false, holding: false, paused: null, editing: null,
};

const RANK: Record<SandboxPreset, number> = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2, "allow-all": 3 };
export const same = (a: Level | null | undefined, b: Level | null | undefined): boolean =>
  a === b || (!!a && !!b && a.sandbox === b.sandbox && a.ask === b.ask);
/** Whether chela at `level` does nothing that `limit` does not allow. */
export const satisfies = (level: Level, limit: Level): boolean => RANK[level.sandbox] <= RANK[limit.sandbox] && (level.ask || !limit.ask);
export function strictest(a: Level | null, b: Level): Level {
  if (!a) return b;
  const sandbox = RANK[b.sandbox] < RANK[a.sandbox] ? b.sandbox : a.sandbox;
  return { sandbox, ask: sandbox !== "allow-all" && (a.ask || b.ask) };
}

export const isMessage = (item: QueueItem): item is MessageItem => item.kind === "message";
export const firstMessage = (s: State): MessageItem | undefined => s.items.find(isMessage);
/** What chela runs at, as last reported: asking that is wanted and not in effect does not count. */
export function inForce(s: State): Level | null {
  const r = s.report;
  return r && (r.unmet && r.level.ask ? { sandbox: r.level.sandbox, ask: false } : r.level);
}
/** The level a new message is promised: the pick not made yet, else the level in force. */
export const stamp = (s: State): Level | null => s.wanted ?? inForce(s);
/** The level chela is heading for, as far as this page knows. */
const heading = (s: State): Level | null =>
  s.asked ? s.asked.level ?? inForce(s) : s.report?.pending ?? s.report?.changing ?? inForce(s);
/** Whether chela has the pick: sent and not answered, or reported as waiting or being made. */
export const handed = (s: State): boolean => !!s.wanted && same(s.wanted, s.asked ? s.asked.level : s.report?.pending ?? s.report?.changing);
/** The level the next thing to happen needs. */
export const target = (s: State): Level | null => firstMessage(s)?.limit ?? s.wanted;
/**
 * Whether the level must be changed to reach `to`: chela is looser than it, or a pick waits and chela is not at it. With no
 * pick waiting, a stricter level (another window's) is left as it is.
 */
export function needsChange(s: State, to: Level | null): boolean {
  const at = heading(s);
  return !!to && !!at && !same(at, to) && (s.wanted !== null || !satisfies(at, to));
}

export function nextStep(s: State): Step | null {
  if (!s.open) return null;
  if (s.cancelling) return { do: "cancel" };
  const to = target(s);
  const changing = s.report?.changing ?? null;
  const pending = s.report?.pending ?? null;
  const change: Step | null = to && needsChange(s, to)
    ? { do: "ask", level: to, confirm: to.sandbox === "allow-all" && same(to, s.wanted) }
    : null;
  // A level stricter in any way than the one chela is on its way to goes at once, whatever else holds the line.
  // For a message's own limit that raises nothing: only what is stricter in either is asked for.
  if (to && change && (s.asked || changing || pending) && !satisfies(heading(s)!, to)) {
    return s.wanted ? change : { do: "ask", level: strictest(heading(s), to), confirm: false };
  }
  // Of the pauses only the person's Stop holds a change back; every one holds the messages.
  if (s.failed || s.stale || s.paused === "stopped") return null;
  const head = s.items[0];
  // Nothing goes over a command not answered, a change being made, or another window's waiting change. With something
  // in line, the change waits for the turn as well.
  if (change) return !s.asked && !changing && (!pending || same(pending, s.told)) && !(head && s.busy) && !(s.holding && !satisfies(to!, heading(s)!)) ? change : null;
  if (s.paused !== null) return null;
  if (!head || head.id === s.editing || s.busy || s.asked || changing || pending) return null;
  return head.kind === "model" ? { do: "model", item: head } : { do: "send", item: head };
}

type Change = (item: MessageItem) => MessageItem;
const each = (s: State, change: Change): Pick<State, "items" | "last"> => ({
  items: s.items.map((item) => (isMessage(item) ? change(item) : item)),
  last: s.last && { ...s.last, item: change(s.last.item) },
});
const lower = (level: Level): Change => (item) => ({ ...item, limit: strictest(item.limit, level) });

function cancel(s: State): State {
  const now = inForce(s);
  return { ...s, ...(now && each(s, (item) => ({ ...item, limit: strictest(item.base, now) }))), wanted: null, failed: false, undo: null, superseded: true, cancelling: s.asked !== null || !!s.report?.pending };
}

function report(s: State, r: Report): State {
  const before = s.report;
  const news = r.failed !== null && r.failed.outcome !== "lost" && !(before?.failed && same(before.failed.level, r.failed.level) && before.failed.outcome === r.failed.outcome);
  // Answered when the bridge says it has read it, or has since read another window's.
  const heard = r.heard;
  const answered = s.asked !== null && (s.dropped || heard === s.asked.id
    || (heard !== null && heard !== before?.heard && (heard < s.since! || heard > s.asked.id)));
  let next: State = { ...s, report: r, stale: false, dropped: false, ...(answered && { asked: null, undo: null }) };
  // A page that has just loaded takes over the change the bridge holds.
  if (!before && !next.wanted) next.wanted = r.pending ?? r.changing;
  const to = target(next);
  if (news) {
    const level = r.failed!.level;
    const now = inForce(next)!;
    // Ours, or anyone's stricter one with messages waiting: they were typed to be read under it.
    const theirs = !!firstMessage(s) && !satisfies(now, level);
    if (!s.superseded && (theirs || same(level, s.wanted) || same(level, firstMessage(s)?.limit))) {
      next = { ...next, ...(theirs && each(next, lower(level))), failed: true, wanted: s.wanted ?? level };
    }
    next.superseded = false;
  } else if (to?.ask && r.unmet && r.level.ask && r.level.sandbox === to.sandbox && !r.pending && !r.changing) {
    // Asked for, and chela runs without it: asking again changes nothing.
    next = { ...next, failed: true, wanted: next.wanted ?? to };
  }
  return next;
}

function apply(s: State, e: Event): State {
  switch (e.type) {
    case "add": {
      const level = e.first ? e.first.level : stamp(s);
      const item: MessageItem = { kind: "message", id: e.id, text: e.text, files: e.files, limit: level, base: e.first ? level : inForce(s), ...(e.first && { first: { display: e.first.display } }) };
      return { ...s, items: e.first ? [item, ...s.items] : [...s.items, item] };
    }
    case "items": return { ...s, items: e.items };
    case "pick": {
      if (same(e.level, inForce(s)) && !s.asked && !s.report?.changing) return cancel(s);
      const limits = Object.fromEntries(s.items.filter(isMessage).map((item) => [item.id, item.limit]));
      return { ...s, ...each(s, lower(e.level)), wanted: e.level, failed: false, superseded: true, cancelling: false, told: s.report?.pending ?? null, undo: { wanted: s.wanted, failed: s.failed, limits } };
    }
    case "cancel": return cancel(s);
    case "refused": {
      if (!s.asked && !s.undo) return s;
      const undo = s.undo;
      // A refused pick changes nothing. A refused change for a message is one that failed.
      if (!undo) return { ...s, asked: null, failed: true, wanted: s.wanted ?? s.asked?.level ?? null };
      const was = undo.wanted ?? inForce(s);
      return { ...s, ...each(s, (item) => ({ ...item, limit: item.id in undo.limits ? undo.limits[item.id]! : was && strictest(item.base, was) })), wanted: undo.wanted, failed: undo.failed, asked: null, undo: null };
    }
    case "retry": case "resume":
      return { ...s, failed: false, ...(e.type === "resume" && { paused: null }), items: s.items.map((item) => (item.kind === "model" ? { kind: item.kind, id: item.id, model: item.model } : item)) };
    case "without_asking": {
      const unask = (level: Level | null) => level && { sandbox: level.sandbox, ask: false };
      return { ...s, ...each(s, (item) => ({ ...item, limit: unask(item.limit), base: unask(item.base) })), wanted: unask(s.wanted), failed: false, superseded: true, told: s.report?.pending ?? null };
    }
    case "report": return report(s, e.report);
    // After a lost socket nothing is sent until chela says again where it stands.
    case "link": return { ...s, open: e.open, ...(e.dropped && { dropped: true, undo: null, stale: s.report !== null }) };
    case "busy": return { ...s, busy: e.busy, holding: e.holding };
    case "remove": return { ...s, items: s.items.filter((item) => item.id !== e.id) };
    // A looser pick was for the messages and goes with them; a stricter one stays.
    case "clear": {
      const now = inForce(s);
      const none = { ...s, items: [] };
      return s.wanted && now && !satisfies(s.wanted, now) ? cancel(none) : none;
    }
    case "edit": return { ...s, editing: e.id };
    case "save": return { ...s, editing: null, items: s.items.map((item) => (item.id === e.id && isMessage(item) ? { ...item, text: e.text } : item)) };
    // The first reason stands, except that a chela that has ended is what matters from then on.
    case "pause": return s.paused !== null && e.reason !== "ended" ? s : { ...s, paused: e.reason };
    case "asked": return { ...s, asked: { level: e.level, id: e.id }, since: s.since ?? e.id, told: e.level, cancelling: false, superseded: e.level === null && s.superseded };
    case "sent": {
      const item = s.items.find((other): other is MessageItem => other.id === e.id && isMessage(other));
      if (item) return { ...s, items: s.items.filter((other) => other !== item), last: { item, ref: e.ref }, busy: true };
      // Written: now its name in the conversation is known.
      return s.last?.item.id === e.id ? { ...s, last: { ...s.last, ref: e.ref } } : s;
    }
    case "unsent": return s.last ? { ...s, items: [s.last.item, ...s.items], last: null, busy: false } : s;
    // Over its limit where it was to be written: back to the front, the limit as it is. chela says where it stands next.
    case "returned": return s.last?.ref === e.ref ? { ...s, items: [s.last.item, ...s.items], last: null, busy: false, stale: true } : s;
  }
}

export function reduce(state: State, event: Event): State {
  const s = apply(state, event);
  const empty = !s.items.some(isMessage);
  const made = s.wanted && empty && same(inForce(s), s.wanted) && !s.asked && !s.report?.pending && !s.report?.changing;
  return {
    ...s,
    ...(made && { wanted: null, failed: false, undo: null }),
    // With no message left there is nothing to pause, and a failed model change goes.
    ...(empty && { items: s.items.filter((item) => !(item as ModelItem).failed) }),
    paused: empty ? null : s.paused,
    editing: s.items.some((item) => item.id === s.editing) ? s.editing : null,
  };
}
