/**
 * The waiting line as a pure function: no React, no socket.
 *
 * Safety is one level: `wanted`, the person's pick this page has not handed over. Once the bridge has heard it, the
 * bridge owns it: what it reports from then on is the truth, and the pick is never sent again by itself. Each message
 * carries `limit`, the loosest level it may run at, and `base`, the level in force when it was typed. A pick lowers
 * limits and never raises one; only the person takes a limit back up ("cancel", "without asking").
 *
 * What happens next is decided in one place, `nextStep`, and every message leaves through it.
 */
import type { SafetyFailure, SafetyLevel, SandboxPreset } from "../protocol";
import type { PromptDisplay } from "./store";
import type { AttachedFile } from "./attach";
import { composeWithFiles } from "../chat/files-prompt";
import { buildContinue, CONTINUE_PROMPT_BYTES, replaceRequest } from "../chat/continue-prompt";
import { promptWireBytes } from "./prompt-limit";

export type Level = SafetyLevel;
/** `first`: the message Home started the task with, with what its bubble shows. */
/** `bounced`: the bridge gave it back once already, so it does not go again by itself. */
/** A first message as it was before its earlier chat was first trimmed: every later save starts here. Memory only. */
type Untrimmed = { prompt: string; request: string; earlier: NonNullable<PromptDisplay["earlier"]> };
export type MessageItem = { kind: "message"; id: string; readonly promptId: string; text: string; files: readonly AttachedFile[]; limit: Level | null; base: Level | null; first?: { display?: PromptDisplay; untrimmed?: Untrimmed }; bounced?: true; uncertainSteer?: string };
export type ModelItem = { kind: "model"; id: string; model: string; failed?: true };
export type QueueItem = MessageItem | ModelItem;
export type PauseReason = "stopped" | "failed" | "unsent" | "ended" | "lost" | "closing" | "change";

/**
 * What the bridge says of Safety. `unmet`: asking is wanted and not in effect; `heard`: the last Safety command it read
 * (absent from a bridge older than the page, whose next report then answers).
 */
export type Report = { level: Level; pending: Level | null; changing: Level | null; failed: SafetyFailure | null; unmet: boolean; heard?: number | null };

export type State = {
  items: readonly QueueItem[];
  /** The messages written last, in order: the bridge may give any of them back. */
  written: readonly { item: MessageItem; ref: string | null }[];
  wanted: Level | null;
  /** The change did not happen: nothing is sent until the person chooses. */
  failed: boolean;
  /** It did not happen because the socket went before the bridge said it heard: no other notice says so. */
  lost: boolean;
  /** The one Safety command sent and not yet answered; a null level is "cancel". */
  asked: { level: Level | null; id: number } | null;
  /** The first and the latest number of this page's Safety commands: another window's are told apart by them. */
  since: number | null;
  latest: { level: Level | null; id: number } | null;
  /** The change the bridge holds for this page. */
  mine: Level | null;
  /** Another window changed what this page had asked for or counted on: it asks nothing more by itself. */
  elsewhere: boolean;
  /** A command the bridge never got and that only tightens: sent again under its number. */
  resend: { level: Level | null; id: number } | null;
  /** The bridge is to drop the change it holds or was sent. */
  cancelling: boolean;
  /** The bridge's waiting change this page may replace with a looser one: its own, or one a new pick replaces. */
  told: Level | null;
  /** A pick was made after the last command: a failure that arrives now is an older one's. */
  superseded: boolean;
  /** What a refused pick goes back to. */
  undo: { wanted: Level | null; failed: boolean; limits: Record<string, Level | null> } | null;
  /** The last report; null until the first one. */
  report: Report | null;
  /** The socket was lost: nothing goes until chela says again where it stands. */
  stale: boolean;
  open: boolean;
  /** The socket went since the command: whatever the next report says answers it. */
  dropped: boolean;
  busy: boolean;
  /** A message came back over its limit: the next report lets it go again. */
  returned: boolean;
  /** A message is written or held by chela and has not started: a looser level would reach it. */
  holding: boolean;
  paused: PauseReason | null;
  editing: string | null;
  /** A delivery that could not be confirmed after a gap uses its request id to match the journal on close. */
  steer: { rowId: string; request: string; replyId: string } | null;
};

export type Event =
  | { type: "add"; id: string; promptId: string; text: string; files: readonly AttachedFile[]; first?: { display?: PromptDisplay; level: Level | null }; front?: true }
  | { type: "items"; items: readonly QueueItem[] }
  | { type: "pick"; level: Level }
  | { type: "cancel" | "without_asking" | "refused" | "clear" | "resume" | "dismiss" }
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
  | { type: "returned"; refs: readonly string[] }
  | ({ type: "steer" } & NonNullable<State["steer"]>)
  | { type: "settle_steer"; request: string; outcome: "applied" | "returned" | "uncertain" };

export type Step = { do: "ask"; level: Level; confirm: boolean; tighten?: true; id?: number } | { do: "cancel"; id?: number } | { do: "send"; item: MessageItem } | { do: "model"; item: ModelItem };

export const initial: State = {
  items: [], written: [], wanted: null, failed: false, lost: false, asked: null, since: null, latest: null, mine: null, elsewhere: false,
  resend: null, cancelling: false, told: null, superseded: false, undo: null, report: null,
  stale: false, open: true, dropped: false, busy: false, returned: false, holding: false, paused: null, editing: null, steer: null,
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
/** What a waiting row shows and edits: of a prompt sent with an earlier chat, only the request. */
export const shownText = (item: MessageItem): string => (item.first?.display?.earlier ? item.first.display.text : item.text);
/** The message as it will be once the words of its row are saved as `text`; null where that cannot be done safely. */
export function editedMessage(item: MessageItem, text: string): MessageItem | null {
  const display = item.first?.display;
  if (!display) return { ...item, text };
  if (display.files) {
    const files = { ...display.files, typed: text, list: item.files };
    return { ...item, text, first: { display: { ...display, text: composeWithFiles(text, item.files), files } } };
  }
  if (display.earlier) {
    const whole = item.first?.untrimmed ?? { prompt: item.text, request: display.text, earlier: display.earlier };
    let prompt = replaceRequest(whole.prompt, whole.request, text);
    if (prompt === null) return null;
    let { earlier } = whole;
    let untrimmed: Untrimmed | undefined;
    // No room beside the chat: built again, so that its oldest messages give way to the longer request.
    if (display.note && promptWireBytes(prompt) > CONTINUE_PROMPT_BYTES) {
      const built = buildContinue({ source: display.note, messages: earlier.messages, text });
      // Where none of the chat would be left it stays too long, and is refused rather than sent without it.
      if (built.sent.length > 0 || earlier.messages.length === 0) {
        prompt = built.prompt;
        earlier = { messages: built.sent, omitted: built.omitted || earlier.omitted };
        untrimmed = whole;
      }
    }
    return { ...item, text: prompt, first: { display: { ...display, text, earlier }, ...(untrimmed && { untrimmed }) } };
  }
  // The bubble stood for the prompt (a bot's setup): once the words change, it shows what is sent.
  return text === item.text.trim() ? item : { ...item, text, first: { display: { ...display, text } } };
}
export const firstMessage = (s: State): MessageItem | undefined => s.items.find(isMessage);
/** What chela runs at, as last reported: asking that is wanted and not in effect does not count. */
export function inForce(s: State): Level | null {
  const r = s.report;
  return r && (r.unmet && r.level.ask ? { sandbox: r.level.sandbox, ask: false } : r.level);
}
/** The level chela is heading for, as far as this page knows. */
const heading = (s: State): Level | null =>
  s.asked ? s.asked.level ?? inForce(s) : s.report?.pending ?? s.report?.changing ?? inForce(s);
/**
 * The level a new message is promised: the pick not handed over, else this page's own change on its way, else the level
 * in force, tightened by whatever another's waiting change tightens.
 */
export function stamp(s: State): Level | null {
  // A command about to be cancelled promises nothing.
  const own = s.wanted ?? (s.cancelling ? null : s.asked?.level ?? s.mine);
  if (own) return own;
  const now = inForce(s);
  const next = s.report?.pending ?? s.report?.changing;
  return now && next ? strictest(next, now) : now;
}
/** Whether the pick is on the socket and not yet answered. */
export const handed = (s: State): boolean => !!s.wanted && !s.superseded && !!s.asked && same(s.wanted, s.asked.level);
/** The level the next thing to happen needs. */
export const target = (s: State): Level | null => firstMessage(s)?.limit ?? s.wanted;
/**
 * Whether the level must be changed to reach `to`: chela is looser than it, or it is the person's own pick and chela is
 * not at it. A stricter level is otherwise left as it is: nothing is ever loosened but by a pick.
 */
export function needsChange(s: State, to: Level | null): boolean {
  const at = heading(s);
  return !!to && !!at && !same(at, to) && (same(to, s.wanted) || !satisfies(at, to));
}

/** What is asked to reach `to`: the pick itself, else never looser in any way than where chela is heading. */
const asking = (s: State, to: Level): Level => (same(to, s.wanted) ? to : strictest(heading(s)!, to));

/** No message may cross an earlier model row or a Safety change needed by it or any preceding row. */
export function steerable(s: State, id: string): MessageItem | undefined {
  if (!s.open || s.steer || s.paused || s.stale || s.failed || s.wanted || s.resend || s.asked || s.cancelling || s.report?.pending || s.report?.changing || s.editing === id) return;
  for (const item of s.items) {
    if (!isMessage(item) || needsChange(s, item.limit)) return;
    if (item.id === id) return !item.first && item.files.length === 0 && item.text.trim() && !item.uncertainSteer && item.limit?.sandbox !== "danger-full-access" ? item : undefined;
  }
}

export function nextStep(s: State): Step | null {
  if (!s.open) return null;
  const again = (level: Level | null) => (s.resend && same(s.resend.level, level) ? { id: s.resend.id } : {});
  if (s.cancelling) return { do: "cancel", ...again(null) };
  // Only a pick not yet sent may loosen. Anything else is asked to tighten only: chela holds it to where it is heading
  // by then, which another window may have changed since this page last heard.
  const ask = (to: Level): Step => {
    const level = asking(s, to);
    const own = same(to, s.wanted);
    const sent = again(level);
    return { do: "ask", level, confirm: to.sandbox === "allow-all" && own, ...((!own || "id" in sent) && { tighten: true as const }), ...sent };
  };
  const to = target(s);
  const changing = s.report?.changing ?? null;
  const pending = s.report?.pending ?? null;
  const change: Step | null = to && needsChange(s, to) ? ask(to) : null;
  // A level stricter in any way than the one chela is on its way to goes at once, whatever else holds the line.
  // Only for a pick of the person's: another window's change waits its turn, and the message with it.
  // Nothing goes over the pick while it is unanswered: it would have to be sent twice.
  if (s.wanted && !handed(s) && !s.failed && !s.stale && change && (s.asked || changing || pending) && !satisfies(heading(s)!, to!)) return change;
  // Of the pauses only the person's Stop holds a change back; every one holds the messages.
  if (s.failed || s.stale || s.paused === "stopped") return null;
  const head = s.items[0];
  // Nothing goes over a command not answered, a change being made, or another window's waiting change. With something
  // in line, the change waits for the turn as well. After another window's change the person chooses first.
  if (change) return !s.elsewhere && !s.asked && !changing && (!pending || same(pending, s.told)) && !(head && s.busy) && !(s.holding && !satisfies(to!, heading(s)!)) ? change : null;
  if (s.paused !== null) return null;
  if (!head || head.id === s.editing || s.steer || s.busy || s.asked || changing || pending) return null;
  return head.kind === "model" ? { do: "model", item: head } : { do: "send", item: head };
}

/** The one Safety line: before the waiting messages when the first of them needs it, else what else there is to say. */
export type Line = { ahead: boolean; level: Level | null; next: Level | null; note: "failed" | "elsewhere" | null };
export function safetyLine(s: State): Line | null {
  const head = firstMessage(s)?.limit ?? null;
  const waits = s.items.some(isMessage);
  const note = s.failed ? "failed" : s.elsewhere ? "elsewhere" : null;
  const other = s.wanted && !same(s.wanted, head) ? s.wanted : null;
  if (waits && head && needsChange(s, head)) return { ahead: true, level: asking(s, head), next: other, note };
  // With no message here: a pick chela does not have, or one that failed where nothing else says so.
  if (other && (waits || (s.failed ? s.lost : !handed(s)))) return { ahead: false, level: other, next: null, note };
  if (waits && s.failed) return { ahead: false, level: s.wanted, next: null, note };
  return s.elsewhere && !waits ? { ahead: false, level: null, next: null, note } : null;
}

type Change = (item: MessageItem) => MessageItem;
const each = (s: State, change: Change): Pick<State, "items" | "written"> => ({
  items: s.items.map((item) => (isMessage(item) ? change(item) : item)),
  written: s.written.map((sent) => ({ ...sent, item: change(sent.item) })),
});
const lower = (level: Level): Change => (item) => ({ ...item, limit: strictest(item.limit, level) });

/** The person has chosen: what held the line for them is over. */
const chosen = { failed: false, lost: false, elsewhere: false } as const;

function cancel(s: State): State {
  const now = inForce(s);
  return { ...s, ...chosen, ...(now && each(s, (item) => ({ ...item, limit: strictest(item.base, now) }))), wanted: null, mine: null, resend: null, undo: null, superseded: true, cancelling: s.asked !== null || !!s.report?.pending };
}

/** What a report says of the command this page is waiting to hear about, and of another window's doings. */
function hear(s: State, r: Report): State {
  const before = s.report;
  const { heard } = r;
  const now = inForce({ ...s, report: r })!;
  const next: State = { ...s, report: r, stale: false, dropped: false };
  const ours = (id: number) => s.since !== null && id >= s.since && id <= s.latest!.id;
  const foreign = !!before && heard != null && heard !== before.heard && !ours(heard);
  const asked = s.asked;
  if (asked) {
    if (heard === asked.id || heard === undefined) {
      // Heard: the bridge owns it now.
      Object.assign(next, { asked: null, undo: null, mine: same(r.pending ?? r.changing, asked.level) ? asked.level : null }, !s.superseded && same(asked.level, s.wanted) && { wanted: null });
    } else if (foreign && s.dropped) Object.assign(next, { asked: null, undo: null });
    else if (s.dropped) {
      // The socket went first and it never arrived. Again only where it can only tighten; a newer pick goes by itself.
      next.asked = null;
      if (asked.level === null) Object.assign(next, { cancelling: !!r.pending, resend: asked });
      // A pick made since is a new one, even of the same level: it is not that command again.
      else if (s.superseded && same(asked.level, s.wanted)) { /* it goes by itself */ }
      else if (satisfies(asked.level, now)) next.resend = asked;
      else if (same(asked.level, s.wanted)) Object.assign(next, { failed: true, lost: true });
    }
  } else if (s.elsewhere && s.latest?.level && heard === s.latest.id && heard !== before?.heard && same(r.pending ?? r.changing, s.latest.level)) {
    // Read after the other window's: it is this page's change that waits.
    Object.assign(next, { elsewhere: false, mine: s.latest.level });
  }
  const held = next.mine;
  const waits = r.pending ?? r.changing;
  // What this page asked for is gone: replaced, or taken back, and not made.
  // Not where an earlier command of this page's own has just been read.
  const own = heard != null && heard !== before?.heard && ours(heard);
  const taken = !!held && !same(waits, held) && !same(r.level, held) && !r.failed && !own;
  if (held && !waits) next.mine = null;
  const head = firstMessage(next)?.limit;
  // The level in force got looser than a waiting message may run at, and not by this page's doing: the last Safety
  // command chela read is not one of this page's.
  const loosened = !!before && !!head && !asked && !s.failed && !same(now, s.wanted) && !(heard != null && ours(heard)) && satisfies(inForce(s)!, head) && !satisfies(now, head);
  const theirs = foreign && (!!asked || !!s.wanted || (!!head && !satisfies(waits ?? now, head)));
  // With this page's own command still to be read, another window's is the older one: chela reads them in order.
  if (!next.asked && (taken || loosened || theirs)) Object.assign(next, { elsewhere: true, wanted: null, failed: false, lost: false, mine: null, told: null, resend: null, undo: null, cancelling: false });
  return next;
}

function report(s: State, r: Report): State {
  const before = s.report;
  const news = r.failed !== null && r.failed.outcome !== "lost" && !(before?.failed && same(before.failed.level, r.failed.level) && before.failed.outcome === r.failed.outcome);
  let next = hear(s, r);
  // Written before chela first said where it stands: promised that level, as a message written now would be.
  const now = inForce(next)!;
  if (!before) next = { ...next, ...each(next, (item) => (item.limit || item.first ? item : { ...item, limit: stamp(next), base: now })) };
  const to = target(next);
  if (news) {
    const level = r.failed!.level;
    // Ours, or anyone's stricter one with messages waiting: they were typed to be read under it.
    const theirs = !!firstMessage(s) && !satisfies(now, level);
    if (!s.superseded && (theirs || [s.wanted, s.mine, s.asked?.level, firstMessage(s)?.limit].some((ours) => same(level, ours)))) {
      next = { ...next, ...(theirs && each(next, lower(level))), failed: true, wanted: next.wanted ?? level, mine: null };
    }
    next.superseded = false;
  } else if (to?.ask && r.unmet && r.level.ask && r.level.sandbox === to.sandbox && !r.pending && !r.changing) {
    // Asked for, and chela runs without it: asking again changes nothing.
    next = { ...next, failed: true, wanted: next.wanted ?? to };
  }
  // Given back over its limit: chela has said where it stands, so it may go again.
  if (s.returned) next = { ...next, returned: false, paused: next.paused === "unsent" ? null : next.paused };
  return next;
}

/** A message's place in the line: they are numbered as they are written. */
const number = (item: QueueItem): number => Number(item.id.replace(/\D/g, ""));

function apply(s: State, e: Event): State {
  switch (e.type) {
    case "add": {
      const level = e.first ? e.first.level : stamp(s);
      const item: MessageItem = { kind: "message", id: e.id, promptId: e.promptId, text: e.text, files: e.files, limit: level, base: e.first ? level : inForce(s), ...(e.first && { first: { display: e.first.display } }) };
      return { ...s, ...(!s.items.some(isMessage) && { elsewhere: false }), items: e.first || e.front ? [item, ...s.items] : [...s.items, item] };
    }
    case "items": return { ...s, items: e.items };
    case "pick": {
      if (same(e.level, inForce(s)) && !s.asked && !s.report?.changing) return cancel(s);
      const limits = Object.fromEntries(s.items.filter(isMessage).map((item) => [item.id, item.limit]));
      return { ...s, ...chosen, ...each(s, lower(e.level)), wanted: e.level, resend: null, superseded: true, cancelling: false, told: s.asked?.level ?? s.report?.pending ?? null, undo: { wanted: s.wanted, failed: s.failed, limits } };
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
    case "resume": {
      // Going on never asks for a pick that did not happen: what waits goes under its own limit. Trying again is a pick.
      const drop = s.failed && !!s.wanted;
      return { ...s, ...chosen, ...(drop && { wanted: null }), returned: false, paused: null, items: s.items.map((item) => (item.kind === "model" ? { kind: item.kind, id: item.id, model: item.model } : item)) };
    }
    case "without_asking": {
      const unask = (level: Level | null) => level && { sandbox: level.sandbox, ask: false };
      return { ...s, ...each(s, (item) => ({ ...item, limit: unask(item.limit), base: unask(item.base) })), wanted: unask(s.wanted), ...chosen, resend: null, superseded: true, told: s.asked?.level ?? s.report?.pending ?? null };
    }
    // Closing the notice: with nothing waiting, the pick it was about goes with it.
    case "dismiss": return s.items.some(isMessage) ? s : { ...s, ...chosen, ...(s.failed && { wanted: null }) };
    case "report": return report(s, e.report);
    // After a lost socket nothing is sent until chela says again where it stands.
    case "link": return { ...s, open: e.open, ...(e.dropped && { dropped: true, undo: null, stale: s.report !== null }) };
    case "busy": return { ...s, busy: e.busy, holding: e.holding };
    case "steer": return steerable(s, e.rowId) ? { ...s, steer: { rowId: e.rowId, request: e.request, replyId: e.replyId } } : s;
    case "settle_steer": {
      if (s.steer?.request !== e.request) return s;
      const id = s.steer.rowId;
      if (e.outcome === "applied") return { ...s, steer: null, items: s.items.filter((item) => item.id !== id) };
      if (e.outcome === "uncertain") return { ...s, steer: null, paused: s.paused ?? "lost",
        items: s.items.map((item) => item.id === id && isMessage(item) ? { ...item, uncertainSteer: e.request } : item) };
      if (e.outcome === "returned") {
        const at = s.items.findIndex((item) => item.id === id);
        const items = at > 0 ? [s.items[at]!, ...s.items.slice(0, at), ...s.items.slice(at + 1)] : s.items;
        return { ...s, steer: null, items };
      }
      return { ...s, steer: null };
    }
    case "remove": return s.steer?.rowId === e.id ? s : { ...s, items: s.items.filter((item) => item.id !== e.id) };
    // A looser pick was for the messages and goes with them; a stricter one stays.
    case "clear": {
      const now = inForce(s);
      const none = { ...s, items: s.items.filter((item) => item.id === s.steer?.rowId) };
      return s.wanted && now && !satisfies(s.wanted, now) ? cancel(none) : { ...none, elsewhere: false };
    }
    case "edit": return e.id !== null && s.steer?.rowId === e.id ? s : { ...s, editing: e.id };
    case "save": return s.steer?.rowId === e.id ? s : { ...s, editing: null,
      items: s.items.map((item) => (item.id === e.id && isMessage(item) ? editedMessage(item, e.text) ?? item : item)) };
    // The first reason stands, except that a chela that has ended is what matters from then on.
    case "pause": return s.paused !== null && e.reason !== "ended" ? s : { ...s, paused: e.reason };
    case "asked": {
      const asked = { level: e.level, id: e.id };
      return { ...s, asked, since: s.since ?? e.id, latest: s.latest && s.latest.id > e.id ? s.latest : asked, told: e.level, resend: null, cancelling: false, superseded: e.level === null && s.superseded };
    }
    case "sent": {
      if (s.steer) return s;
      const item = s.items.find((other): other is MessageItem => other.id === e.id && isMessage(other));
      if (item) return { ...s, items: s.items.filter((other) => other !== item), written: [...s.written, { item, ref: e.ref }].slice(-KEPT), busy: true };
      // Written: now its name in the conversation is known.
      return { ...s, written: s.written.map((sent) => (sent.item.id === e.id ? { ...sent, ref: e.ref } : sent)) };
    }
    case "unsent": {
      const back = s.written.at(-1);
      return back ? { ...s, items: [back.item, ...s.items], written: s.written.slice(0, -1), busy: false } : s;
    }
    // Over its limit where it was to be written: each back to its place, the limit as it is.
    case "returned": {
      const back = s.written.filter((sent) => sent.ref !== null && e.refs.includes(sent.ref)).map((sent) => sent.item);
      if (back.length === 0) return s;
      const items = [...s.items];
      for (const item of back) {
        const at = items.findIndex((other) => number(other) > number(item));
        items.splice(at < 0 ? items.length : at, 0, { ...item, bounced: true });
      }
      // It goes by itself once, when chela has said where it stands; a second time the person says.
      return { ...s, items, written: s.written.filter((sent) => !back.includes(sent.item)), busy: false, returned: s.paused === null && !back.some((item) => item.bounced), paused: s.paused ?? "unsent" };
    }
  }
}

/** As many written messages are remembered as can be given back. */
const KEPT = 20;

export function reduce(state: State, event: Event): State {
  const s = apply(state, event);
  const empty = !s.items.some(isMessage);
  const made = s.wanted && empty && same(inForce(s), s.wanted) && !s.asked && !s.report?.pending && !s.report?.changing;
  return {
    ...s,
    ...(made && { wanted: null, failed: false, lost: false, undo: null }),
    // With no message left there is nothing to pause, and a failed model change goes.
    ...(empty && { items: s.items.filter((item) => !(item as ModelItem).failed) }),
    paused: empty ? null : s.paused,
    editing: s.items.some((item) => item.id === s.editing) ? s.editing : null,
  };
}
