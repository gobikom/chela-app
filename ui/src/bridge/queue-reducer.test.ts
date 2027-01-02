/**
 * The waiting line, walked exhaustively: every sequence of what a person, another window and chela can do, up to a depth,
 * against a small model of the bridge. The oracle below never reads the line's `limit`, `base` or `wanted`: it works out
 * what each message may run at from what the person did and what the page had been told.
 */
import { describe, expect, it } from "vitest";
import { buildContinue, CONTINUE_OMITTED, CONTINUE_PROMPT_BYTES } from "../chat/continue-prompt";
import { promptWireBytes } from "./prompt-limit";
import { editedMessage, initial, nextStep, safetyLine, reduce, shownText, steerable, type Event, type Level, type MessageItem, type State } from "./queue-reducer";

const RO: Level = { sandbox: "read-only", ask: false };
const WW: Level = { sandbox: "workspace-write", ask: false };
const WWA: Level = { sandbox: "workspace-write", ask: true };
const ALL: Level = { sandbox: "allow-all", ask: false };
const LEVELS = [RO, WW, WWA, ALL];

const RANK: Record<string, number> = { "read-only": 0, "workspace-write": 1, "allow-all": 3 };
const equal = (a: Level | null, b: Level | null) => a?.sandbox === b?.sandbox && a?.ask === b?.ask;
const within = (run: Level, allowed: Level) => RANK[run.sandbox]! <= RANK[allowed.sandbox]! && (run.ask || !allowed.ask);
const tighten = (a: Level, b: Level): Level => {
  const sandbox = RANK[b.sandbox]! < RANK[a.sandbox]! ? b.sandbox : a.sandbox;
  return { sandbox, ask: sandbox !== "allow-all" && (a.ask || b.ask) };
};
const unasked = (level: Level): Level => ({ sandbox: level.sandbox, ask: false });

type Command = { set: Level; confirm: boolean; tighten?: boolean; heard: number; other?: true } | { cancel: true; heard: number } | { prompt: string; limit: Level | null };
type Frame =
  | { report: { level: Level; pending: Level | null; changing: Level | null; failed: { level: Level; outcome: "kept" | "cannot_ask" } | null; heard: number | null } }
  | { started: string } | { ended: true } | { held: string } | { back: string } | { given: string } | { refused: true };

type World = {
  page: State;
  /** Page facts the reducer is told as `busy`. */
  out: string | null;
  replying: boolean;
  toBridge: Command[];
  toPage: Frame[];
  bridge: { level: Level; pending: Level | null; changing: Level | null; failed: { level: Level; outcome: "kept" | "cannot_ask" } | null; replying: boolean; held: { id: string; limit: Level | null }[]; heard: number | null };
  /** The oracle: what the person did and saw, never what the line made of it. */
  o: {
    allowed: Record<string, Level>;
    base: Record<string, Level>;
    /** The pick not made yet. */
    pick: Level | null;
    shown: Level;
    shownChanging: boolean;
    reported: boolean;
    /** Where the level should end up; null when nothing says. */
    goal: Level | null;
    undo: { pick: Level | null; goal: Level | null; level: Level; allowed: Record<string, Level> } | null;
    fate: Record<string, "ran" | "given" | "removed" | "reload" | "lost">;
    other: boolean;
    failures: number;
    /** The command number in the last report read. */
    heard: number | null;
  };
  typed: number;
  others: number;
  /** The page's next command number. */
  next: number;
};

const report = (w: World): void => { const { level, pending, changing, failed, heard } = w.bridge; if (w.page.open) w.toPage.push({ report: { level, pending, changing, failed, heard } }); };

function dispatch(w: World, event: Event): void {
  w.page = reduce(w.page, event);
}

/** The runner: what `queue.ts` does after every event. */
function run(w: World): void {
  for (let i = 0; ; i++) {
    if (i > 8) throw new Error("the page did not come to rest");
    const busy = w.out !== null || w.replying;
    const holding = w.out !== null || w.bridge.held.length > 0;
    if (w.page.busy !== busy || w.page.holding !== holding) dispatch(w, { type: "busy", busy, holding });
    const step = nextStep(w.page);
    if (!step) return;
    if (step.do === "ask") {
      const heard = w.next++;
      dispatch(w, { type: "asked", level: step.level, id: heard });
      w.toBridge.push({ set: step.level, confirm: step.confirm, tighten: !!step.tighten, heard });
    } else if (step.do === "cancel") {
      const heard = w.next++;
      dispatch(w, { type: "asked", level: null, id: heard });
      w.toBridge.push({ cancel: true, heard });
    } else if (step.do === "send") {
      expect(w.o.fate[step.item.id], `${step.item.id} sent again`).toBeUndefined();
      expect(w.toBridge.some((c) => "prompt" in c && c.prompt === step.item.id), "sent twice").toBe(false);
      dispatch(w, { type: "sent", id: step.item.id, ref: step.item.id });
      w.out = step.item.id;
      w.toBridge.push({ prompt: step.item.id, limit: step.item.limit });
    }
  }
}

/** chela starts a turn with this prompt, at the level it runs at now. */
function write(w: World, id: string, limit: Level | null): void {
  const b = w.bridge;
  if (limit && !within(b.level, limit)) {
    w.toPage.push({ back: id });
    report(w);
    return;
  }
  expect(w.o.fate[id], `${id} ran twice`).toBeUndefined();
  const allowed = w.o.allowed[id]!;
  expect(within(b.level, allowed), `${id} ran at ${JSON.stringify(b.level)}, allowed ${JSON.stringify(allowed)}`).toBe(true);
  w.o.fate[id] = "ran";
  b.replying = true;
  w.toPage.push({ started: id });
}

const release = (w: World) => {
  const b = w.bridge;
  while (!b.pending && !b.changing && !b.replying && b.held.length > 0) {
    const next = b.held.shift()!;
    write(w, next.id, next.limit);
  }
};

function bridgeReads(w: World): void {
  const b = w.bridge;
  const command = w.toBridge.shift()!;
  if ("heard" in command) b.heard = command.heard;
  if ("set" in command) {
    // A command that may only tighten is held to where chela is heading.
    if (command.tighten) command.set = tighten(b.pending ?? b.changing ?? b.level, command.set);
    if (command.set.sandbox === "allow-all" && !command.confirm && b.level.sandbox !== "allow-all") {
      w.toPage.push({ refused: true });
      return;
    }
    b.failed = null;
    b.pending = equal(command.set, b.level) && !b.changing ? null : command.set;
    // A stricter pick reaches a held prompt; nothing ever raises its limit.
    if (!command.other && w.o.pick && equal(w.o.pick, command.set)) for (const { id } of b.held) w.o.allowed[id] = tighten(w.o.allowed[id]!, command.set);
    b.held = b.held.map((h) => ({ ...h, limit: h.limit && tighten(h.limit, command.set) }));
    report(w);
  } else if ("cancel" in command) {
    b.pending = null;
    b.failed = null;
    report(w);
  } else if (b.pending || b.changing) {
    b.held.push({ id: command.prompt, limit: command.limit });
    w.toPage.push({ held: command.prompt });
  } else write(w, command.prompt, command.limit);
  release(w);
}

function start(w: World): void {
  const b = w.bridge;
  b.changing = b.pending;
  b.pending = null;
  report(w);
}

function settle(w: World, outcome: "ok" | "kept" | "cannot_ask"): void {
  const b = w.bridge;
  const to = b.changing!;
  b.changing = null;
  if (outcome === "ok") b.level = to;
  else {
    b.failed = { level: to, outcome };
    w.o.failures++;
    // A message held for a stricter level never goes at the looser one that stayed.
    if (!within(b.level, to)) {
      for (const h of b.held) w.toPage.push({ given: h.id });
      b.held = [];
    }
  }
  report(w);
  release(w);
}

const waiting = (w: World): string[] => [...w.page.items.map((i) => i.id), ...w.bridge.held.map((h) => h.id)];

function made(w: World): void {
  const o = w.o;
  if (o.pick && w.page.items.length === 0 && equal(o.shown, o.pick) && !o.shownChanging) o.pick = null;
}

function pageReads(w: World): void {
  const frame = w.toPage.shift()!;
  const o = w.o;
  if ("report" in frame) {
    const r = frame.report;
    // Another window's change is the truth from here: the person is told, and their own pick is over.
    // Unless this page's own command is still to be read, or its report still to come: that one is the newer.
    const later = w.toBridge.some((c) => !("prompt" in c) && !("other" in c && c.other)) || w.toPage.some((f) => "report" in f && f.report.heard !== 1 && f.report.heard !== o.heard);
    if (r.heard === 1 && o.heard !== 1 && !later) { o.pick = null; o.undo = null; o.goal = null; }
    o.heard = r.heard;
    o.shown = r.level;
    o.shownChanging = r.changing !== null;
    if (!o.reported) o.pick ??= r.pending ?? r.changing;
    o.reported = true;
    if (o.undo && (equal(r.pending, o.pick) || equal(r.changing, o.pick) || equal(r.level, o.pick))) o.undo = null;
    dispatch(w, { type: "report", report: { ...r, unmet: false } });
    made(w);
  } else if ("started" in frame) {
    w.replying = true;
    if (w.out === frame.started) w.out = null;
  } else if ("ended" in frame) w.replying = false;
  else if ("back" in frame) {
    if (w.out === frame.back) w.out = null;
    dispatch(w, { type: "returned", refs: [frame.back] });
    if (w.page.items.some((i) => i.id === frame.back)) {
      if (o.pick) o.allowed[frame.back] = tighten(o.allowed[frame.back]!, o.pick);
    } else o.fate[frame.back] ??= "reload";
  } else if ("given" in frame) {
    if (w.out === frame.given) w.out = null;
    o.fate[frame.given] = "given";
    dispatch(w, { type: "pause", reason: "failed" });
  } else if ("refused" in frame) {
    // The refused pick never happened.
    if (o.undo) { o.pick = o.undo.pick; o.goal = o.undo.goal; for (const id of waiting(w)) o.allowed[id] = o.undo.allowed[id] ?? tighten(o.base[id]!, o.pick ?? o.shown); o.undo = null; }
    o.failures++;
    dispatch(w, { type: "refused" });
  }
}

type Move = [name: string, can: (w: World) => boolean, make: (w: World) => void];

const person: Move[] = [
  ["type", (w) => w.typed < 3, (w) => {
    const id = `m${++w.typed}`;
    w.o.base[id] = w.o.shown;
    w.o.allowed[id] = w.o.pick ?? w.o.shown;
    // Typed against a screen that had not heard of a change already made: it takes the level down again.
    if (w.o.goal && !equal(w.o.allowed[id]!, w.o.goal)) w.o.goal = null;
    dispatch(w, { type: "add", id, promptId: id, text: id, files: [] });
  }],
  ...LEVELS.map((level): Move => [`pick ${level.sandbox}${level.ask ? "+ask" : ""}`, () => true, (w) => {
    const o = w.o;
    if (equal(level, o.shown) && !o.shownChanging && w.page.asked === null) return cancel(w);
    o.undo = { pick: o.pick, goal: o.goal, level, allowed: { ...o.allowed } };
    o.pick = level;
    o.goal = level;
    // One chela already holds is covered once chela hears of the pick (bridgeReads).
    for (const { id } of w.page.items) o.allowed[id] = tighten(o.allowed[id]!, level);
    dispatch(w, { type: "pick", level });
    made(w);
  }]),
  ["cancel", (w) => w.page.wanted !== null, cancel],
  ["clear", (w) => w.page.paused !== null, (w) => {
    const o = w.o;
    for (const item of w.page.items) o.fate[item.id] = "removed";
    if (o.pick && !within(o.pick, o.shown)) {
      o.pick = null;
      o.undo = null;
      o.goal = w.bridge.pending || w.bridge.changing || w.toBridge.some((c) => "set" in c) ? null : w.bridge.level;
    }
    dispatch(w, { type: "clear" });
  }],
  // "Try again" asks for the pick anew: picked, as the first time.
  ["retry", (w) => w.page.failed && w.page.wanted !== null, (w) => MOVES.find((m) => m[0] === `pick ${w.page.wanted!.sandbox}${w.page.wanted!.ask ? "+ask" : ""}`)![2](w)],
  ["without asking", (w) => w.page.failed && w.page.wanted?.ask === true, (w) => {
    const o = w.o;
    o.pick = o.pick && unasked(o.pick);
    o.goal = o.goal && unasked(o.goal);
    o.undo = null;
    for (const id of Object.keys(o.allowed)) { o.allowed[id] = unasked(o.allowed[id]!); o.base[id] = unasked(o.base[id]!); }
    dispatch(w, { type: "without_asking" });
  }],
  ["remove", (w) => w.page.items.length > 0, (w) => {
    const id = w.page.items[0]!.id;
    w.o.fate[id] = "removed";
    dispatch(w, { type: "remove", id });
    made(w);
  }],
  ["edit", (w) => w.page.items.length > 0 && w.page.editing === null, (w) => dispatch(w, { type: "edit", id: w.page.items[0]!.id })],
  ["save", (w) => w.page.editing !== null, (w) => dispatch(w, { type: "save", id: w.page.editing!, text: "new" })],
  ["stop", (w) => w.page.items.length > 0 && w.page.paused === null, (w) => dispatch(w, { type: "pause", reason: "stopped" })],
  ["resume", (w) => w.page.paused !== null || w.page.elsewhere, (w) => dispatch(w, { type: "resume" })],
  ["link lost", (w) => w.page.open, (w) => {
    // What was written and not read is gone, and so is what was on its way here.
    for (const c of w.toBridge) {
      if ("prompt" in c) w.o.fate[c.prompt] = "lost";
      // A lost pick may never happen: nothing says where the level ends.
      else w.o.goal = null;
    }
    for (const f of w.toPage) if ("back" in f || "given" in f) w.o.fate["back" in f ? f.back : f.given] ??= "lost";
    w.toBridge = [];
    w.toPage = [];
    w.out = null;
    dispatch(w, { type: "link", open: false, dropped: true });
  }],
  ["reconnect", (w) => !w.page.open, (w) => {
    w.replying = w.bridge.replying;
    dispatch(w, { type: "link", open: true });
    report(w);
  }],
  ["close notice", (w) => w.page.open && w.bridge.failed !== null, (w) => {
    // With nothing waiting, the pick the notice was about goes with it.
    if (w.page.items.length === 0 && w.o.pick && equal(w.o.pick, w.bridge.failed!.level)) { w.o.pick = null; w.o.undo = null; w.o.goal = null; }
    dispatch(w, { type: "dismiss" });
    w.bridge.failed = null;
    report(w);
  }],
  ["reload", () => true, (w) => {
    for (const item of w.page.items) w.o.fate[item.id] = "reload";
    for (const c of w.toBridge) if ("prompt" in c) w.o.fate[c.prompt] = "reload";
    for (const f of w.toPage) if ("back" in f || "given" in f) w.o.fate["back" in f ? f.back : f.given] ??= "reload";
    w.page = initial;
    // A new page counts from somewhere else.
    w.next += 100;
    w.out = null;
    w.replying = w.bridge.replying;
    w.toBridge = [];
    w.toPage = [];
    w.o.pick = null;
    w.o.undo = null;
    w.o.reported = false;
    w.o.goal = null;
    // The bridge says where it stands as soon as the new socket opens.
    report(w);
    pageReads(w);
  }],
  ["other window", (w) => w.others < 1, (w) => {
    w.others++;
    w.o.other = true;
    const set = w.bridge.level.sandbox === "read-only" ? ALL : RO;
    w.toBridge.push({ set, confirm: true, heard: 1, other: true });
  }],
];

function cancel(w: World): void {
  const o = w.o;
  o.pick = null;
  o.undo = null;
  const changing = w.bridge.pending !== null || w.bridge.changing !== null || w.toBridge.some((c) => "set" in c);
  // A change already made is too late to cancel: the level stays as it is, even before the page has heard.
  o.goal = changing || waiting(w).some((id) => !equal(o.base[id]!, o.shown) || !equal(o.base[id]!, w.bridge.level)) ? null : w.bridge.level;
  for (const id of waiting(w)) o.allowed[id] = tighten(o.base[id]!, o.shown);
  dispatch(w, { type: "cancel" });
}

const chela: Move[] = [
  ["bridge reads", (w) => w.toBridge.length > 0, bridgeReads],
  ["change starts", (w) => w.bridge.pending !== null && w.bridge.changing === null && !w.bridge.replying, start],
  ["change made", (w) => w.bridge.changing !== null, (w) => settle(w, "ok")],
  ["change fails", (w) => w.bridge.changing !== null, (w) => settle(w, "kept")],
  ["cannot ask", (w) => w.bridge.changing?.ask === true, (w) => settle(w, "cannot_ask")],
  ["reply ends", (w) => w.bridge.replying, (w) => { w.bridge.replying = false; w.toPage.push({ ended: true }); release(w); }],
  ["page reads", (w) => w.toPage.length > 0, pageReads],
];

const MOVES = [...person, ...chela];

/** Nothing is lost without a reason the person can see. */
function accounted(w: World): void {
  for (let n = 1; n <= w.typed; n++) {
    const id = `m${n}`;
    const places = [
      w.page.items.some((i) => i.id === id),
      w.toBridge.some((c) => "prompt" in c && c.prompt === id) || w.bridge.held.some((h) => h.id === id),
      w.o.fate[id] !== undefined,
      w.toPage.some((f) => ("back" in f && f.back === id) || ("given" in f && f.given === id)),
    ].filter(Boolean).length;
    expect(places, `${id} is nowhere, or twice`).toBeGreaterThan(0);
  }
}

/** A line that does not send says why, and the word comes with a way on: Resume, or the Safety line's own buttons. */
function explained(w: World): void {
  const s = w.page;
  const moving = !s.open || s.busy || s.stale || s.asked !== null || s.editing !== null || s.holding || w.bridge.replying
    || w.bridge.pending !== null || w.bridge.changing !== null || w.toPage.length > 0 || w.toBridge.length > 0;
  if (s.items.length === 0 || moving || nextStep(s) !== null) return;
  expect(s.paused !== null || safetyLine(s)?.note != null, `waits without a word: ${JSON.stringify({ wanted: s.wanted, items: s.items, line: safetyLine(s) })}`).toBe(true);
}

/** With no failure and every report in, everything goes and the level ends where the person last put it. */
function finishes(start_: World): void {
  const w = structuredClone(start_);
  if (w.page.failed || w.o.failures > 0) return;
  if (!w.page.open) MOVES.find((m) => m[0] === "reconnect")![2](w);
  if (w.page.editing !== null) dispatch(w, { type: "edit", id: null });
  // After another window's change the person chooses: here, to send.
  // A message held to something stricter than that takes the level down after it.
  const limits = [...w.page.items.map((i) => (i.kind === "message" ? i.limit : null)), ...w.bridge.held.map((h) => h.limit), ...w.toBridge.map((c) => ("prompt" in c ? c.limit : null))];
  const stricter = !!w.o.goal && limits.some((limit) => limit && !within(w.o.goal!, limit));
  const choose = () => { if (w.page.paused !== null || w.page.elsewhere) dispatch(w, { type: "resume" }); };
  choose();
  for (let i = 0; i < 80; i++) {
    run(w);
    const move = chela.find(([name, can]) => name !== "change fails" && name !== "cannot ask" && can(w));
    if (!move) break;
    move[2](w);
    choose();
  }
  if (w.o.failures > 0 || w.page.failed) return;
  expect(w.page.items.map((i) => i.id), "left waiting").toEqual([]);
  expect(w.bridge.held, "left held").toEqual([]);
  if (w.o.goal && !w.o.other && !stricter) expect(w.bridge.level, "did not end at the latest pick").toEqual(w.o.goal);
}

function world(level: Level): World {
  const w: World = {
    page: initial, out: null, replying: false, toBridge: [], toPage: [],
    bridge: { level, pending: null, changing: null, failed: null, replying: false, held: [], heard: null },
    o: { allowed: {}, base: {}, pick: null, shown: level, shownChanging: false, reported: true, goal: level, undo: null, fate: {}, other: false, failures: 0, heard: null },
    typed: 0, others: 0, next: 100,
  };
  report(w);
  pageReads(w);
  return w;
}

function walk(starts: World[], depth: number): { states: number; reached: number } {
  const seen = new Set(starts.map((w) => JSON.stringify(w)));
  let frontier: { w: World; path: string[] }[] = starts.map((w) => ({ w, path: [] }));
  let reached = 0;
  for (let at = 1; at <= depth && frontier.length > 0; at++) {
    const next: typeof frontier = [];
    for (const { w, path } of frontier) {
      for (const [name, can, make] of MOVES) {
        if (!can(w)) continue;
        const copy = structuredClone(w);
        try {
          make(copy);
          run(copy);
          const key = JSON.stringify(copy);
          if (seen.has(key)) continue;
          seen.add(key);
          accounted(copy);
          explained(copy);
          finishes(copy);
        } catch (error) {
          throw new Error(`${(error as Error).message}\nfrom ${w.o.shown.sandbox}: ${[...path, name].join(", ")}`, { cause: error });
        }
        next.push({ w: copy, path: [...path, name] });
      }
    }
    frontier = next;
    reached = at;
  }
  return { states: seen.size, reached };
}

const DEPTH = Number(process.env.QUEUE_DEPTH ?? 6);

it("every sequence: never looser than allowed, never twice, never lost, and it finishes", () => {
  const starts = [world(WW), world(ALL), world(RO)];
  const { states, reached } = walk(starts, DEPTH);
  process.stdout.write(`queue walk: depth ${reached}, ${states} states\n`);
  expect(states).toBeGreaterThan(1000);
}, 300_000);

// Deeper where it matters: a message waits behind a running reply, so every order of picks and reports is reached sooner.
it("every sequence after the message Home started a task with", () => {
  // Read only was chosen at Home and the task runs looser: the second start.
  const starts = ([[WW, WW], [WW, RO], [ALL, ALL]] as const).map(([level, first]) => {
    const w = world(level);
    w.typed = 1;
    w.o.base.m1 = first;
    w.o.allowed.m1 = first;
    w.o.goal = null;
    dispatch(w, { type: "add", id: "m1", promptId: "p1", text: "m1", files: [], first: { level: first } });
    run(w);
    return w;
  });
  const { states, reached } = walk(starts, DEPTH);
  process.stdout.write(`queue walk from Home's first message: depth ${reached}, ${states} states\n`);
  expect(states).toBeGreaterThan(1000);
}, 300_000);

it("every sequence after a message is waiting behind a reply", () => {
  const starts = [WW, ALL].map((level) => {
    const w = world(level);
    for (const name of ["type", "bridge reads", "page reads", "type"]) { MOVES.find((m) => m[0] === name)![2](w); run(w); }
    return w;
  });
  const { states, reached } = walk(starts, DEPTH);
  process.stdout.write(`queue walk from a waiting message: depth ${reached}, ${states} states\n`);
  expect(states).toBeGreaterThan(1000);
}, 300_000);

const at = (level: Level): Event => ({ type: "report", report: { level, pending: null, changing: null, failed: null, unmet: false, heard: null } });
const after = (...events: Event[]): State => events.reduce(reduce, initial);
const typed: Event = { type: "add", id: "m1", promptId: "p1", text: "m1", files: [] };

// The walk does not get this far: another window loosens after the message was typed.
it("cancel goes back to what the message was typed at, not to what chela has since been loosened to", () => {
  const s = after(at(RO), { type: "pause", reason: "stopped" }, typed, at(ALL), { type: "pick", level: WW }, { type: "cancel" });
  expect(s.items).toMatchObject([{ limit: RO }]);
});

it("several messages given back at once all return, in the order they were written", () => {
  const state = after(
    at(WW),
    typed, { type: "sent", id: "m1", ref: "r1" },
    { type: "add", id: "m2", promptId: "p2", text: "m2", files: [] }, { type: "sent", id: "m2", ref: "r2" },
    { type: "add", id: "m3", promptId: "p3", text: "m3", files: [] },
    { type: "returned", refs: ["r2", "r1"] },
  );
  expect(state.items.map((item) => item.id)).toEqual(["m1", "m2", "m3"]);
});

it("a message given back comes back once, however often chela says so", () => {
  const back: Event = { type: "returned", refs: ["r1"] };
  const s = after(at(WW), typed, { type: "sent", id: "m1", ref: "r1" }, back, back, { type: "unsent" });
  expect(s.items.map((item) => item.id)).toEqual(["m1"]);
});

describe("Send now from the waiting list", () => {
  const message = (id: string, text = id): Event => ({ type: "add", id, promptId: `p-${id}`, text, files: [] });
  const two = (): State => after(at(WW), message("m1"), message("m2"));

  it("lets a plain waiting message go when nothing stands before it", () => {
    expect(steerable(two(), "m2")?.id).toBe("m2");
    expect(steerable(two(), "m1")?.id).toBe("m1");
  });

  it("withholds Send now for a message whose limit is danger-full-access", () => {
    const full: Level = { sandbox: "danger-full-access", ask: false };
    expect(steerable(after(at(full), message("m1")), "m1")).toBeUndefined();
    expect(steerable(two(), "m2")).toBeDefined();
  });

  it("withholds Send now for files, editing that row, a pause, a model row or a Safety change before it", () => {
    const files: Event = { type: "add", id: "m3", promptId: "p-m3", text: "file", files: [{ name: "a.txt", nameOnly: false } as never] };
    expect(steerable(after(at(WW), files), "m3")).toBeUndefined();

    const editing = reduce(two(), { type: "edit", id: "m2" });
    expect(steerable(editing, "m2")).toBeUndefined();
    expect(steerable(editing, "m1")?.id).toBe("m1");

    expect(steerable(reduce(two(), { type: "pause", reason: "stopped" }), "m2")).toBeUndefined();
    expect(steerable(reduce(two(), { type: "pick", level: RO }), "m2")).toBeUndefined();

    const withModel = reduce(two(), { type: "items", items: [{ kind: "model", id: "q9", model: "gpt" }, ...two().items] });
    expect(steerable(withModel, "m2")).toBeUndefined();

    const looser = after(at(RO), message("m1"), message("m2"), at(WW));
    expect(steerable(looser, "m2")).toBeUndefined();
    expect(steerable(two(), "m2")).toBeDefined();
  });

  it("keeps the pending row in place, blocks it, and settles applied, returned or uncertain once", () => {
    const steer: Event = { type: "steer", rowId: "m2", request: "r1", replyId: "r" };
    const pending = reduce(two(), steer);
    expect(pending.steer).toEqual({ rowId: "m2", request: "r1", replyId: "r" });
    expect(nextStep(pending)).toBeNull();
    expect(steerable(pending, "m1")).toBeUndefined();
    expect(reduce(pending, steer).steer?.request).toBe("r1");

    // While the outcome is open the row cannot be edited, saved, removed or cleared away.
    expect(reduce(pending, { type: "edit", id: "m2" }).editing).toBeNull();
    expect(reduce(pending, { type: "save", id: "m2", text: "changed" }).items[1]).toMatchObject({ text: "m2" });
    expect(reduce(pending, { type: "remove", id: "m2" }).items.map((item) => item.id)).toEqual(["m1", "m2"]);
    expect(reduce(pending, { type: "clear" }).items.map((item) => item.id)).toEqual(["m2"]);
    expect(reduce(pending, { type: "settle_steer", request: "other", outcome: "applied" }).steer?.request).toBe("r1");

    const applied = reduce(pending, { type: "settle_steer", request: "r1", outcome: "applied" });
    expect(applied.steer).toBeNull();
    expect(applied.items.map((item) => item.id)).toEqual(["m1"]);

    const returned = reduce(pending, { type: "settle_steer", request: "r1", outcome: "returned" });
    expect(returned.steer).toBeNull();
    expect(returned.items.map((item) => item.id)).toEqual(["m2", "m1"]);
    expect(nextStep(returned)?.do).toBe("send");

    const uncertain = reduce(pending, { type: "settle_steer", request: "r1", outcome: "uncertain" });
    expect(uncertain.steer).toBeNull();
    expect(uncertain.paused).toBe("lost");
    expect(uncertain.items[1]).toMatchObject({ id: "m2", uncertainSteer: "r1" });
    expect(steerable(uncertain, "m2")).toBeUndefined();
    // Going on sends it in its turn, but never into a running reply a second time.
    const resumed = reduce(uncertain, { type: "resume" });
    expect(steerable(resumed, "m1")?.id).toBe("m1");
    expect(steerable(resumed, "m2")).toBeUndefined();
  });

  it("never offers the task's first message", () => {
    const first: Event = { type: "add", id: "m1", promptId: "p-m1", text: "first", files: [], first: { level: WW } };
    expect(steerable(after(at(WW), first), "m1")).toBeUndefined();
  });

  it("promises a message written before the first Safety report the level that report names", () => {
    const early = after(message("m1"), at(RO));
    expect(early.items[0]).toMatchObject({ limit: RO, base: RO });
    // Another window loosens: the message may not go in under that.
    expect(steerable(reduce(early, at(WW)), "m1")).toBeUndefined();
    // A pick of the person's own is the promise from then on, and only the first report fills one in.
    const picked = after(message("m1"), { type: "pick", level: RO }, at(WW));
    expect(picked.items[0]).toMatchObject({ limit: RO });
    // Two picks: the message keeps the promise it already has.
    const twice = after(message("m1"), { type: "pick", level: RO }, { type: "pick", level: WW });
    expect(reduce(twice, at(ALL)).items[0]).toMatchObject({ limit: RO });
    const first: Event = { type: "add", id: "m2", promptId: "p-m2", text: "first", files: [], first: { level: null } };
    expect(after(first, at(RO)).items[0]).toMatchObject({ limit: null });
  });

  it("ignores a steer on a row that is not eligible", () => {
    const paused = reduce(two(), { type: "pause", reason: "stopped" });
    expect(reduce(paused, { type: "steer", rowId: "m2", request: "r1", replyId: "r" }).steer).toBeNull();
  });

  it("moves a returned row to the front, keeps the others in order, and leaves an uncertain row in place", () => {
    const three = after(at(WW), message("m1"), message("m2"), message("m3"));
    const pending = reduce(three, { type: "steer", rowId: "m2", request: "r1", replyId: "r" });
    const returned = reduce(pending, { type: "settle_steer", request: "r1", outcome: "returned" });
    expect(returned.items.map((item) => item.id)).toEqual(["m2", "m1", "m3"]);
    const uncertain = reduce(pending, { type: "settle_steer", request: "r1", outcome: "uncertain" });
    expect(uncertain.items.map((item) => item.id)).toEqual(["m1", "m2", "m3"]);
  });
});

describe("saving a first message whose bubble is not its prompt (#601)", () => {
  const { prompt, sent, omitted } = buildContinue({ source: "closed", messages: [{ role: "user", text: "the code word is teal" }], text: "Book the hotel" });
  const display = { text: "Book the hotel", note: "closed" as const, earlier: { messages: sent, omitted }, titleSource: "automatic" as const };
  const saved = (text: string, shown: Extract<Event, { type: "add" }>["first"], words: string): MessageItem =>
    [{ type: "add" as const, id: "q1", promptId: "p1", text, files: [], first: shown }, { type: "save" as const, id: "q1", text: words }]
      .reduce(reduce, initial).items[0] as MessageItem;

  it("replaces only the request of a continued chat, in the prompt and in what is shown", () => {
    const item = saved(prompt, { display, level: null }, "Book a train");
    expect(item.text).toBe(prompt.replace(/Book the hotel$/, "Book a train"));
    expect(item.first!.display).toEqual({ ...display, text: "Book a train" });
    expect(shownText(item)).toBe("Book a train");
  });

  it("changes nothing where the prompt does not end with the request", () => {
    const item = saved("something else", { display, level: null }, "Book a train");
    expect(item.text).toBe("something else");
    expect(item.first!.display).toEqual(display);
    expect(editedMessage(item, "x")).toBeNull();
  });

  it("shows what is sent once a bot's setup prompt is changed, and keeps the short line while it is not", () => {
    const bubble = { text: "Setting up Nok…", titleSource: "automatic" as const };
    expect(saved("the setup prompt", { display: bubble, level: null }, "the setup prompt").first!.display).toEqual(bubble);
    const changed = saved("the setup prompt", { display: bubble, level: null }, "do this instead");
    expect(changed.text).toBe("do this instead");
    expect(changed.first!.display).toEqual({ ...bubble, text: "do this instead" });
  });
});

describe("a longer request beside an earlier chat that already fills the prompt (#601)", () => {
  // Enough turns to fill the prompt; a single turn over the limit is sent cut, starting with "… ".
  const long = Array.from({ length: 100 }, (_, i) => ({ role: "user" as const, text: `turn-${i} ${"x".repeat(1_000)}` }));
  const full = (messages: { role: "user"; text: string }[]) => {
    const built = buildContinue({ source: "closed", messages, text: "go" });
    const earlier = { messages: built.sent, omitted: built.omitted };
    return { kind: "message", id: "q1", promptId: "p1", text: built.prompt, files: [], limit: null, base: null,
      first: { display: { text: "go", note: "closed", earlier } } } satisfies MessageItem;
  };
  const words = `go ${"y".repeat(2_000)}`;

  it.each([["whole turns", long], ["a cut turn", [{ role: "user" as const, text: "z".repeat(80_000) }]]])("trims %s so the prompt stays within the limit", (_, messages) => {
    const item = full(messages);
    expect(promptWireBytes(item.text) + words.length).toBeGreaterThan(CONTINUE_PROMPT_BYTES);
    const edited = editedMessage(item, words)!;
    const { earlier, text } = edited.first!.display!;
    expect(promptWireBytes(edited.text)).toBeLessThanOrEqual(CONTINUE_PROMPT_BYTES);
    expect(text).toBe(words);
    expect(edited.text.endsWith(`\n\n${words}`)).toBe(true);
    expect(edited.text).toContain(CONTINUE_OMITTED);
    expect(earlier!.omitted).toBe(true);
    // What is shown as sent is exactly what the prompt holds, in its order.
    const body = earlier!.messages.map((m) => `User: ${m.text}`).join("\n\n");
    expect(earlier!.messages.length).toBeGreaterThan(0);
    expect(edited.text).toContain(`${CONTINUE_OMITTED}\n\n${body}\n<<<IMPORTED CHAT END>>>`);
    expect(edited.text).not.toContain("… … ");
  });

  it("leaves a request too big on its own over the limit, for the size check to refuse", () => {
    const edited = editedMessage(full(long), "y".repeat(CONTINUE_PROMPT_BYTES))!;
    expect(promptWireBytes(edited.text)).toBeGreaterThan(CONTINUE_PROMPT_BYTES);
  });

  it.each([["whole turns", long], ["a cut turn", [{ role: "user" as const, text: "z".repeat(80_000) }]]])("gives %s back when the request gets shorter again", (_, messages) => {
    const item = full(messages);
    const back = editedMessage(editedMessage(item, words)!, "go")!;
    expect(back.text).toBe(item.text);
    expect(back.first!.display!.earlier).toEqual(item.first.display.earlier);
    expect(back.first).toEqual({ display: item.first.display });
  });

  it("trims from the whole chat each time, not from what the last edit left", () => {
    const item = full(long);
    const longer = `go ${"y".repeat(9_000)}`;
    const twice = editedMessage(editedMessage(item, longer)!, words)!;
    const once = editedMessage(item, words)!;
    expect(twice.text).toBe(once.text);
    expect(twice.first!.display).toEqual(once.first!.display);
    expect(editedMessage(twice, "go")!.text).toBe(item.text);
  });

  it("does not drop the whole chat to make room: the prompt stays too long", () => {
    const item = full(long);
    // A request that leaves room for the framing alone.
    const frame = promptWireBytes(buildContinue({ source: "closed", messages: [], text: "" }).prompt);
    const request = "y".repeat(CONTINUE_PROMPT_BYTES - frame - CONTINUE_OMITTED.length - 10);
    const bare = buildContinue({ source: "closed", messages: item.first.display.earlier.messages, text: request });
    expect(bare.sent).toEqual([]);
    expect(promptWireBytes(bare.prompt)).toBeLessThanOrEqual(CONTINUE_PROMPT_BYTES);
    const edited = editedMessage(item, request)!;
    expect(promptWireBytes(edited.text)).toBeGreaterThan(CONTINUE_PROMPT_BYTES);
    expect(edited.first!.display!.earlier).toEqual(item.first.display.earlier);
  });

  it("keeps everything before the request byte for byte where the edit fits", () => {
    const item = full(long);
    const edited = editedMessage(item, "no")!;
    expect(edited.text).toBe(`${item.text.slice(0, -2)}no`);
    expect(edited.first!.display!.earlier).toBe(item.first.display.earlier);
  });
});
