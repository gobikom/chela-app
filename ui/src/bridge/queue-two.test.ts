/**
 * Two windows on one chat: two real reducers and one small model of the bridge, walked by seeded random sequences of
 * what either person and chela can do, the link being lost included. The oracle reads nothing of the reducers' state:
 * it keeps what each person did and what each window had been sent.
 */
import { expect, it } from "vitest";
import { initial, nextStep, reduce, safetyLine, type Event, type Level, type State } from "./queue-reducer";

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

const either = (a: Level, b: Level): Level => ({ sandbox: RANK[b.sandbox]! > RANK[a.sandbox]! ? b.sandbox : a.sandbox, ask: a.ask && b.ask });

type Command = { set: Level; confirm: boolean; tighten: boolean; heard: number } | { cancel: true; heard: number } | { prompt: string; limit: Level | null };
type Report = { level: Level; pending: Level | null; changing: Level | null; failed: { level: Level; outcome: "kept" | "cannot_ask" } | null; heard: number | null };
type Frame = { report: Report } | { started: string } | { ended: true } | { back: string } | { given: string };

type Window = {
  page: State;
  toBridge: Command[];
  toPage: Frame[];
  next: number;
  out: string | null;
  replying: boolean;
  held: Set<string>;
  typed: number;
  /** The oracle's: the last report read, and the pick this person made that has not been sent. */
  shown: Report;
  pick: Level | null;
  unsent: Level | null;
  /** The last level this person picked and did not take back: on screen as coming, it is their own choice. */
  own: Level | null;
  /** The level of the last command this window sent that no report it read has answered. */
  onItsWay: { level: Level | null; heard: number } | null;
};

type World = {
  windows: Window[];
  bridge: Report & { replying: boolean; held: { id: string; limit: Level | null; from: number }[] };
  o: {
    allowed: Record<string, Level>;
    base: Record<string, Level>;
    fate: Record<string, "ran" | "given" | "removed" | "lost with the link">;
    actions: number;
    restarts: number;
    failures: number;
    /** The latest pick by a person that the bridge has read, until it fails or is cancelled. */
    heardPick: Level | null;
    /** The numbers of the commands that carried a pick. */
    picks: Set<number>;
    drops: number;
  };
};

const snapshot = ({ level, pending, changing, failed, heard }: Report): Report => ({ level, pending, changing, failed, heard });
const report = (w: World) => { for (const window of w.windows) if (window.page.open) window.toPage.push({ report: snapshot(w.bridge) }); };
const to = (window: Window, event: Event) => { window.page = reduce(window.page, event); };
const headed = (r: Report) => r.pending ?? r.changing ?? r.level;

function run(w: World, n: number): void {
  const window = w.windows[n]!;
  for (let i = 0; ; i++) {
    if (i > 8) throw new Error("the page did not come to rest");
    const busy = window.out !== null || window.replying;
    const holding = window.out !== null || window.held.size > 0;
    if (window.page.busy !== busy || window.page.holding !== holding) to(window, { type: "busy", busy, holding });
    const step = nextStep(window.page);
    if (!step) return;
    if (step.do === "ask") {
      const heard = step.id ?? window.next++;
      // Only a pick of this person's, once, may loosen: anything else is asked to tighten only.
      if (!step.tighten) expect(equal(step.level, window.unsent), `asked for ${JSON.stringify(step.level)}, free to loosen, with no pick of the person's`).toBe(true);
      if (step.confirm) expect(equal(step.level, ALL) && equal(window.unsent, ALL), "confirmed Allow all without a confirmation").toBe(true);
      if (equal(step.level, window.unsent)) {
        w.o.picks.add(heard);
        window.unsent = null;
      }
      window.onItsWay = { level: step.level, heard };
      to(window, { type: "asked", level: step.level, id: heard });
      window.toBridge.push({ set: step.level, confirm: step.confirm, tighten: !!step.tighten, heard });
    } else if (step.do === "cancel") {
      const heard = step.id ?? window.next++;
      window.onItsWay = { level: null, heard };
      to(window, { type: "asked", level: null, id: heard });
      window.toBridge.push({ cancel: true, heard });
    } else if (step.do === "send") {
      expect(w.o.fate[step.item.id], `${step.item.id} sent again`).toBeUndefined();
      to(window, { type: "sent", id: step.item.id, ref: step.item.id });
      window.out = step.item.id;
      window.toBridge.push({ prompt: step.item.id, limit: step.item.limit });
    }
  }
}

function write(w: World, id: string, limit: Level | null, from: number): void {
  const b = w.bridge;
  const window = w.windows[from]!;
  if (limit && !within(b.level, limit)) {
    if (window.page.open) window.toPage.push({ back: id });
    else w.o.fate[id] = "lost with the link";
    report(w);
    return;
  }
  expect(w.o.fate[id], `${id} ran twice`).toBeUndefined();
  expect(within(b.level, w.o.allowed[id]!), `${id} ran at ${JSON.stringify(b.level)}, allowed ${JSON.stringify(w.o.allowed[id])}`).toBe(true);
  w.o.fate[id] = "ran";
  b.replying = true;
  for (const other of w.windows) if (other.page.open) other.toPage.push({ started: id });
}

function release(w: World): void {
  const b = w.bridge;
  while (!b.pending && !b.changing && !b.replying && b.held.length > 0) {
    const next = b.held.shift()!;
    write(w, next.id, next.limit, next.from);
  }
}

function bridgeReads(w: World, n: number): void {
  const b = w.bridge;
  const command = w.windows[n]!.toBridge.shift()!;
  if ("heard" in command) b.heard = command.heard;
  if ("set" in command) {
    b.failed = null;
    const set = command.tighten ? tighten(b.pending ?? b.changing ?? b.level, command.set) : command.set;
    b.pending = equal(set, b.level) && !b.changing ? null : set;
    if (w.o.picks.has(command.heard)) w.o.heardPick = set;
    for (const h of b.held) {
      h.limit = h.limit && tighten(h.limit, set);
      // A pick already cancelled promises nothing more.
      if (h.from === n && w.o.picks.has(command.heard) && !w.windows[n]!.toBridge.some((c) => "cancel" in c)) w.o.allowed[h.id] = tighten(w.o.allowed[h.id]!, set);
    }
    report(w);
  } else if ("cancel" in command) {
    if (b.pending) w.o.heardPick = null;
    b.pending = null;
    b.failed = null;
    report(w);
  } else if (b.pending || b.changing) {
    b.held.push({ id: command.prompt, limit: command.limit, from: n });
    w.windows[n]!.held.add(command.prompt);
    if (w.windows[n]!.out === command.prompt) w.windows[n]!.out = null;
  } else write(w, command.prompt, command.limit, n);
  release(w);
}

function settle(w: World, outcome: "ok" | "kept" | "cannot_ask"): void {
  const b = w.bridge;
  const level = b.changing!;
  b.changing = null;
  if (outcome === "ok") b.level = level;
  else {
    w.o.failures++;
    b.failed = { level, outcome };
    // The pick itself, or a stricter change that had taken its place.
    if (w.o.heardPick && within(level, w.o.heardPick)) w.o.heardPick = null;
    if (!within(b.level, level)) {
      for (const h of b.held) w.windows[h.from]!.toPage.push({ given: h.id });
      b.held = [];
    }
  }
  report(w);
  release(w);
}

function pageReads(w: World, n: number): void {
  const window = w.windows[n]!;
  const frame = window.toPage.shift()!;
  if ("report" in frame) {
    const r = frame.report;
    // Another window's command: this person is told, and a pick not sent yet is over.
    if (r.heard !== null && r.heard !== window.shown.heard && Math.floor(r.heard / 1000) !== n + 1) {
      // Not where this window's own command is still to be read: that one is the newer.
      if (!window.onItsWay) window.pick = window.unsent = null;
    }
    window.shown = r;
    if (r.heard !== null && Math.floor(r.heard / 1000) === n + 1 && r.heard >= (window.onItsWay?.heard ?? Infinity)) window.onItsWay = null;
    to(window, { type: "report", report: { ...r, unmet: false } });
  } else if ("started" in frame) {
    window.replying = true;
    window.held.delete(frame.started);
    if (window.out === frame.started) window.out = null;
  } else if ("ended" in frame) window.replying = false;
  else if ("back" in frame) {
    if (window.out === frame.back) window.out = null;
    window.held.delete(frame.back);
    to(window, { type: "returned", refs: [frame.back] });
    if (!window.page.items.some((i) => i.id === frame.back)) w.o.fate[frame.back] ??= "removed";
  } else {
    if (window.out === frame.given) window.out = null;
    window.held.delete(frame.given);
    w.o.fate[frame.given] = "given";
    to(window, { type: "pause", reason: "failed" });
  }
}

function choose(w: World, n: number, level: Level): void {
  const window = w.windows[n]!;
  w.o.actions++;
  // Picking the level in use cancels, as the Safety menu does.
  if (equal(level, window.shown.level) && !window.shown.changing) return cancel(w, n);
  window.pick = window.unsent = window.own = level;
  for (const { id } of window.page.items) w.o.allowed[id] = tighten(w.o.allowed[id]!, level);
  to(window, { type: "pick", level });
}

function cancel(w: World, n: number): void {
  const window = w.windows[n]!;
  window.pick = window.unsent = window.own = null;
  for (const { id } of window.page.items) w.o.allowed[id] = tighten(w.o.base[id]!, window.shown.level);
  // What is written or held runs under what it was sent with, or, given back, under what cancelling leaves it.
  for (const id of new Set([...window.held, ...(window.out ? [window.out] : [])])) w.o.allowed[id] = either(w.o.allowed[id]!, tighten(w.o.base[id]!, window.shown.level));
  to(window, { type: "cancel" });
}

type Move = [name: string, can: (w: World) => boolean, make: (w: World) => void];

const person = (n: number): Move[] => {
  const me = (w: World) => w.windows[n]!;
  const tag = n === 0 ? "A" : "B";
  return [
    [`${tag} types`, (w) => me(w).typed < 2 && me(w).page.open, (w) => {
      const window = me(w);
      const id = `m${n}${++window.typed}`;
      w.o.actions++;
      w.o.base[id] = window.shown.level;
      const coming = window.shown.pending ?? window.shown.changing;
      // Behind messages already held to their own pick that failed, the line names that level: they join it.
      const failed = window.shown.failed && equal(window.shown.failed.level, window.own) && window.page.items.some((i) => i.kind === "message" && equal(i.limit, window.own)) ? window.own : null;
      w.o.allowed[id] = window.pick ?? failed ?? (coming && equal(coming, window.own) ? coming : window.shown.level);
      to(window, { type: "add", id, promptId: id, text: id, files: [] });
    }],
    ...LEVELS.map((level): Move => [`${tag} picks ${level.sandbox}${level.ask ? "+ask" : ""}`, () => true, (w) => choose(w, n, level)]),
    [`${tag} cancels`, (w) => safetyLine(me(w).page) !== null, (w) => { w.o.actions++; cancel(w, n); }],
    [`${tag} closes the notice`, (w) => me(w).shown.failed !== null, (w) => { w.o.actions++;
      // With nothing waiting, the pick the notice was about goes with it: not one still unsent or unanswered.
      if (me(w).page.items.length === 0 && !me(w).unsent && !me(w).onItsWay && equal(me(w).shown.failed!.level, me(w).own)) me(w).pick = me(w).unsent = me(w).own = null;
      to(me(w), { type: "dismiss" }); if (w.bridge.failed) { w.bridge.failed = null; report(w); } }],
    [`${tag} resumes`, (w) => me(w).page.paused !== null || safetyLine(me(w).page)?.note != null, (w) => {
      const window = me(w);
      w.o.actions++;
      // Going on may ask for this person's pick again where it only tightens: that is their choice made again.
      if (window.own && within(window.own, headed(window.shown))) window.unsent = window.own;
      to(window, { type: "resume" });
    }],
    [`${tag} removes`, (w) => me(w).page.items.length > 0, (w) => {
      const id = me(w).page.items[0]!.id;
      w.o.actions++;
      w.o.fate[id] = "removed";
      to(me(w), { type: "remove", id });
    }],
    [`${tag} loses the link`, (w) => me(w).page.open && w.o.drops < 2, (w) => {
      const window = me(w);
      w.o.drops++;
      // What was written and not read is gone, and so is what was on its way here.
      for (const c of window.toBridge) if ("prompt" in c) w.o.fate[c.prompt] = "lost with the link";
      for (const f of window.toPage) if ("back" in f || "given" in f) w.o.fate["back" in f ? f.back : f.given] ??= "lost with the link";
      window.toBridge = [];
      // Nothing of this window's is in flight any more: what it hears next is after it all.
      window.onItsWay = null;
      window.toPage = [];
      window.out = null;
      to(window, { type: "link", open: false, dropped: true });
    }],
    [`${tag} reconnects`, (w) => !me(w).page.open, (w) => {
      const window = me(w);
      window.replying = w.bridge.replying;
      // What chela started or gave back while the link was down is no longer held for this window.
      window.held = new Set(w.bridge.held.filter((h) => h.from === n).map((h) => h.id));
      to(window, { type: "link", open: true });
      window.toPage.push({ report: snapshot(w.bridge) });
    }],
    [`${tag} is read by chela`, (w) => me(w).toBridge.length > 0, (w) => bridgeReads(w, n)],
    [`${tag} reads`, (w) => me(w).toPage.length > 0, (w) => pageReads(w, n)],
  ];
};

const chela: Move[] = [
  ["change starts", (w) => w.bridge.pending !== null && w.bridge.changing === null && !w.bridge.replying, (w) => {
    w.o.restarts++;
    w.bridge.changing = w.bridge.pending;
    w.bridge.pending = null;
    report(w);
  }],
  ["change made", (w) => w.bridge.changing !== null, (w) => settle(w, "ok")],
  ["change fails", (w) => w.bridge.changing !== null, (w) => settle(w, "kept")],
  ["cannot ask", (w) => w.bridge.changing?.ask === true, (w) => settle(w, "cannot_ask")],
  ["reply ends", (w) => w.bridge.replying, (w) => { w.bridge.replying = false; for (const window of w.windows) if (window.page.open) window.toPage.push({ ended: true }); release(w); }],
];

const PEOPLE = [...person(0), ...person(1)];
const MOVES = [...PEOPLE, ...chela];

/** Where a window sends nothing and nothing is on its way to change that, it says why and offers a way on. */
function explained(w: World): void {
  w.windows.forEach((window, n) => {
    const s = window.page;
    const moving = !s.open || s.busy || s.stale || s.asked !== null || s.editing !== null || s.holding || s.report?.pending != null || s.report?.changing != null || window.toPage.length > 0 || window.toBridge.length > 0;
    if (s.items.length === 0 || moving || nextStep(s) !== null) return;
    const line = safetyLine(s);
    expect(s.paused !== null || line?.note != null, `window ${n} waits without a word: ${JSON.stringify({ wanted: s.wanted, items: s.items, line, report: s.report })}`).toBe(true);
  });
}

function accounted(w: World): void {
  w.windows.forEach((window, n) => {
    for (let k = 1; k <= window.typed; k++) {
      const id = `m${n}${k}`;
      const places = window.page.items.some((i) => i.id === id) || window.toBridge.some((c) => "prompt" in c && c.prompt === id)
        || w.bridge.held.some((h) => h.id === id) || w.o.fate[id] !== undefined || window.toPage.some((f) => ("back" in f && f.back === id) || ("given" in f && f.given === id));
      expect(places, `${id} is nowhere`).toBe(true);
    }
  });
}

function step(w: World, move: Move): void {
  move[2](w);
  run(w, 0);
  run(w, 1);
}

/** Nobody does anything but let what waits go. It comes to rest, at the latest pick. */
function finish(w: World): void {
  for (let i = 0; ; i++) {
    expect(i, "never comes to rest").toBeLessThan(200);
    const move = MOVES.find(([name, can]) => / (reconnects|is read by chela|reads)$|^(change starts|change made|reply ends)$/.test(name) && can(w));
    if (!move) break;
    step(w, move);
  }
  explained(w);
  // Then each person lets their own line go.
  for (let i = 0; i < 200; i++) {
    const move = MOVES.find(([name, can]) => / (reconnects|is read by chela|reads)$|^(change starts|change made|reply ends)$/.test(name) && can(w))
      ?? MOVES.find(([name, can]) => / resumes$/.test(name) && can(w) && w.windows[name.startsWith("A") ? 0 : 1]!.page.items.length > 0);
    if (!move) break;
    step(w, move);
  }
  accounted(w);
  expect(w.windows.flatMap((window) => window.page.items.map((i) => i.id)), "left waiting").toEqual([]);
  expect(w.bridge.held, "left held").toEqual([]);
  // A message's own stricter limit may have taken the level lower since; nothing takes it higher.
  if (w.o.heardPick) expect(within(w.bridge.level, w.o.heardPick), `ended at ${JSON.stringify(w.bridge.level)}, the latest pick was ${JSON.stringify(w.o.heardPick)}`).toBe(true);
  // A change chela could not make may be asked for once more, where the message waiting for it still needs it.
  expect(w.o.restarts, "more restarts than actions").toBeLessThanOrEqual(w.o.actions + w.o.failures);
}

function world(level: Level): World {
  const bridge = { level, pending: null, changing: null, failed: null, heard: null };
  const window = (n: number): Window => ({
    page: initial, toBridge: [], toPage: [{ report: snapshot(bridge) }], next: (n + 1) * 1000, out: null, replying: false, held: new Set(), typed: 0,
    shown: snapshot(bridge), pick: null, unsent: null, own: null, onItsWay: null,
  });
  const w: World = { windows: [window(0), window(1)], bridge: { ...bridge, replying: false, held: [] }, o: { allowed: {}, base: {}, fate: {}, actions: 0, restarts: 0, failures: 0, heardPick: null, picks: new Set(), drops: 0 } };
  pageReads(w, 0);
  pageReads(w, 1);
  return w;
}

const RUNS = Number(process.env.QUEUE_RUNS ?? 20_000);

it("two windows: nothing loosens without a person, restarts stay bounded, and the latest pick holds", () => {
  let seed = 1;
  const random = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  let steps = 0;
  for (let at = 0; at < RUNS; at++) {
    const w = world([WW, ALL, RO, WWA][at % 4]!);
    const path: string[] = [];
    try {
      const length = 6 + random(30);
      for (let k = 0; k < length; k++) {
        // chela and the sockets move more often than the people do.
        let can = (random(3) === 0 ? PEOPLE : MOVES.filter(([name]) => / (is read by chela|reads)$/.test(name) || chela.some(([c]) => c === name))).filter(([, ok]) => ok(w));
        if (can.length === 0) can = MOVES.filter(([, ok]) => ok(w));
        const move = can[random(can.length)]!;
        path.push(move[0]);
        step(w, move);
        steps++;
        accounted(w);
        explained(w);
      }
      finish(w);
    } catch (error) {
      throw new Error(`${(error as Error).message}\nrun ${at} from ${[WW, ALL, RO, WWA][at % 4]!.sandbox} (start ${at % 4}): ${path.join(", ")}`, { cause: error });
    }
  }
  process.stdout.write(`two windows: ${RUNS} runs, ${steps} steps\n`);
}, 300_000);
