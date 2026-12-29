/**
 * The Safety promise over random sequences (#568), judged apart from the queue: the model below records, for each
 * message and from the person's actions alone, the loosest level it may run at, and compares that with the level chela
 * is really running at when the message is written. It never reads the queue's rows. Seeded: a failing seed replays.
 */
import { describe, expect, it } from "vitest";
import type { SafetyLevel, UiEvent } from "../protocol";
import { queueOf, waitsItsTurn, type BridgeSafety, type Sender } from "./queue";
import { createTaskStore, type TaskStore } from "./store";

const RANK: Record<string, number> = { "read-only": 0, "workspace-write": 1, "allow-all": 2 };
const rank = (l: SafetyLevel) => RANK[l.sandbox]!;
const meet = (a: SafetyLevel, b: SafetyLevel): SafetyLevel => {
  const sandbox = rank(b) < rank(a) ? b.sandbox : a.sandbox;
  return { sandbox, ask: sandbox !== "allow-all" && (a.ask || b.ask) };
};
const join = (a: SafetyLevel, b: SafetyLevel): SafetyLevel => ({ sandbox: rank(b) > rank(a) ? b.sandbox : a.sandbox, ask: a.ask && b.ask });
const within = (runs: SafetyLevel, allowed: SafetyLevel) => rank(runs) <= rank(allowed) && (runs.ask || !allowed.ask);
const same = (a: SafetyLevel, b: SafetyLevel) => a.sandbox === b.sandbox && a.ask === b.ask;
const show = (l: SafetyLevel | null) => (l ? `${l.sandbox}${l.ask ? "+ask" : ""}` : "-");
const LEVELS: SafetyLevel[] = [
  { sandbox: "read-only", ask: false }, { sandbox: "read-only", ask: true },
  { sandbox: "workspace-write", ask: false }, { sandbox: "workspace-write", ask: true }, { sandbox: "allow-all", ask: false },
];

type Prompt = { t: "prompt"; text: string; id: string; sock: number; limit: SafetyLevel | null };
type Command = Prompt | BridgeSafety | { t: "model"; request: string } | { t: "stop" };
/** `late`: the person can pick again before the page has heard what came of the last pick. */
type Options = { fail: boolean; refuse: boolean; loss: boolean; cannotAsk: boolean; late: boolean };

const seen = { ran: 0, held: 0, givenBack: 0, failed: 0, refused: 0, lost: 0, cancelled: 0, removed: 0, unasked: 0, pausedTyped: 0, lowered: 0, calmEnd: 0 };

function run(seed: number, o: Options) {
  let x = (seed * 7919) % 2147483647 || 1;
  const roll = (n: number) => { x = (x * 48271) % 2147483647; return x % n; };
  for (let i = 0; i < 4; i++) roll(2);
  const task: TaskStore = createTaskStore();
  const queue = queueOf(task);
  const history: string[] = [];
  const about = () => `seed ${seed} ${JSON.stringify(o)}\n${history.join("\n")}`;
  const page = () => task.getState();

  // --- The bridge and its chela.
  let level = LEVELS[roll(LEVELS.length)]!;
  if (o.cannotAsk) level = { ...level, ask: false };
  let pending: SafetyLevel | null = null;
  let changing: SafetyLevel | null = null;
  let failed: { level: SafetyLevel; outcome: "kept" | "cannot_ask" } | null = null;
  const inbox: Command[] = [];
  const held: Prompt[] = [];
  const flying: string[] = [];
  const events: (() => void)[] = [];
  let online = true;
  let sock = 1;
  let turn = false;
  let calm = false;

  // --- The model: what the person did.
  /** The latest pick not made yet. */
  let latest: SafetyLevel | null = null;
  /** The level the person last asked for, while nothing they did makes that ambiguous. */
  let want: SafetyLevel | null = level;
  let troubled = false;
  const allowed = new Map<string, SafetyLevel>();
  const inLine = new Set<string>();
  const ran = new Map<string, number>();
  const givenBack = new Set<string>();
  const cleared = new Set<string>();
  const written: string[] = [];
  /** The level in force: what chela is making, else what it runs at, as last shown. */
  const known = () => page().safety?.changing ?? page().safety?.level ?? lastShown;
  let lastShown: SafetyLevel = level;

  const tellPage = (event: () => void) => { if (online) events.push(event); };
  const publish = (then?: () => void) => {
    const now = { type: "safety", changeable: true, level, pending, changing, failed, on_command: false, command_left: false, ask_before: null } as unknown as UiEvent;
    tellPage(() => {
      history.push(`  page told ${show(level)}`);
      page().apply(now);
      then?.();
    });
  };
  /** What waits to be written and the person can still see waiting: in the line, or said to be held. */
  const waiting = () => [...inLine, ...page().messages.filter((m) => m.promptStatus === "held").map((m) => m.text)];
  const fate = (prompt: Prompt, state: "held" | "sent" | "not_sent") => {
    history.push(`  bridge: ${prompt.text} ${state}`);
    if (prompt.sock === sock) tellPage(() => page().promptFate(prompt.id, state));
  };
  const write = (prompt: Prompt, wasHeld: boolean) => {
    if (prompt.limit && !within(level, prompt.limit)) {
      givenBack.add(prompt.text);
      seen.givenBack++;
      return fate(prompt, "not_sent");
    }
    history.push(`  RUNS ${prompt.text} at ${show(level)} (may ${show(allowed.get(prompt.text)!)})`);
    expect(within(level, allowed.get(prompt.text)!), `${prompt.text} ran looser than allowed\n${about()}`).toBe(true);
    ran.set(prompt.text, (ran.get(prompt.text) ?? 0) + 1);
    seen.ran++;
    if (wasHeld) fate(prompt, "sent");
    flying.push(prompt.id);
  };
  const read = (command: Command) => {
    if ("t" in command) {
      if (command.t === "prompt") {
        if (prompt_sock_open(command)) tellPage(() => page().settlePrompt(command.id, "queued"));
        if (pending || held.length > 0) { held.push(command); seen.held++; fate(command, "held"); } else write(command, false);
      } else if (command.t === "model") {
        tellPage(() => page().apply({ type: "model_switch_result", request: command.request, code: "switched" } as never));
      } else if (turn) {
        turn = false;
        tellPage(() => page().apply({ type: "turn_ended", stop_reason: "interrupted" } as never));
      }
      return;
    }
    if (command.type === "set_safety") {
      const picked = { sandbox: command.sandbox, ask: command.ask };
      // Refused as not confirmed, which only Allow all can be.
      if (o.refuse && !calm && picked.sandbox === "allow-all" && roll(4) === 0) {
        history.push(`  bridge refuses ${show(picked)}`);
        seen.refused++;
        troubled = true;
        tellPage(() => {
          page().apply({ type: "error", code: "confirm_required" } as never);
          if (latest && same(latest, picked)) latest = null;
        });
        return;
      }
      history.push(`  bridge takes ${show(picked)}${command.drop_asking ? " without asking" : ""}`);
      const takenBack = !command.drop_asking && same(picked, level);
      for (const prompt of held) {
        if (command.drop_asking && prompt.limit) prompt.limit = { ...prompt.limit, ask: false };
        if (prompt.limit) prompt.limit = takenBack ? level : meet(prompt.limit, picked);
        if (takenBack) allowed.set(prompt.text, join(allowed.get(prompt.text)!, level));
      }
      pending = same(picked, level) ? null : picked;
      failed = null;
      publish();
    } else if (command.type === "cancel_safety") {
      pending = null;
      for (const prompt of held) {
        prompt.limit &&= level;
        allowed.set(prompt.text, join(allowed.get(prompt.text)!, level));
      }
      publish();
    } else {
      failed = null;
      publish();
    }
  };
  const prompt_sock_open = (prompt: Prompt) => prompt.sock === sock;
  /** One move of the bridge's own. */
  const move = () => {
    if (changing) {
      // While chela starts again nothing is read.
      const to: SafetyLevel = changing;
      changing = null;
      const unable = o.cannotAsk && to.ask;
      if (unable || (o.fail && !calm && roll(5) === 0)) {
        history.push(`  change to ${show(to)} fails`);
        seen.failed++;
        troubled = true;
        failed = { level: to, outcome: unable ? "cannot_ask" : "kept" };
        // A stricter one that failed: what was held for it goes back.
        if (!within(level, to)) for (const prompt of held.splice(0)) { givenBack.add(prompt.text); fate(prompt, "not_sent"); }
        // A pick that failed with nothing waiting is over, once the person is shown that.
        publish(() => { if (latest && same(latest, to) && waiting().length === 0) latest = null; });
      } else {
        level = to;
        history.push(`  chela runs ${show(level)}`);
        publish();
      }
      return;
    }
    if (inbox.length > 0) return read(inbox.shift()!);
    if (!pending && held.length > 0) return write(held.shift()!, true);
    if (pending && !turn && flying.length === 0) {
      history.push("  chela starts again");
      changing = pending;
      pending = null;
      publish();
      return;
    }
    if (flying.length > 0 && !turn) {
      flying.shift();
      turn = true;
      return tellPage(() => page().apply({ type: "turn_started" } as never));
    }
    if (turn) {
      turn = false;
      tellPage(() => page().apply({ type: "turn_ended", stop_reason: "done" } as never));
    }
  };

  // --- The page's senders, as Chat wires them.
  const post = (text: string, limit: SafetyLevel | null) => {
    const id = page().addUser(text, "pending");
    inbox.push({ t: "prompt", text, id, sock, limit });
    inLine.delete(text);
  };
  const sender: Sender = {
    message: (item) => { if (!online || !queue.may(item.limit)) return false; history.push(`page sends ${item.text}`); post(item.text, item.limit); return true; },
    model: (model) => { const request = `r${history.length}`; page().noteSwitch(request, model); inbox.push({ t: "model", request }); },
    safety: (to, confirmed) => { if (!online) return false; history.push(`page asks ${show(to)}`); inbox.push({ type: "set_safety", ...to, confirm_allow_all: confirmed as false }); return true; },
  };
  const tell = (command: BridgeSafety) => { if (!online) return false; inbox.push(command); return true; };
  const deliver = () => { events.shift()?.(); };

  // --- What the person does.
  const type = () => {
    const text = `m${written.length + 1}`;
    const stamp = queue.stamp();
    const holds = waitsItsTurn(turn && online, queue.store.getState()) || !queue.may(stamp);
    if (holds && queue.store.getState().items.filter((i) => i.kind === "message").length >= 20) return;
    if (!holds && !online) return;
    written.push(text);
    // With nothing waiting and only the notice that the old level was kept, a failed pick is over.
    const refusal = page().safety?.failed;
    if (latest && refusal && same(refusal.level, latest) && waiting().length === 0) latest = null;
    // The latest pick not made yet, else the level in force. With no such pick of theirs but a change still shown as
    // waiting, either of the two: the loosest the person can be said to have allowed.
    const shown = page().safety?.pending;
    allowed.set(text, latest ?? (shown ? join(shown, known()) : known()));
    if (queue.store.getState().paused !== null) seen.pausedTyped++;
    history.push(`${holds ? "queue" : "type"} ${text} (may ${show(allowed.get(text)!)})`);
    if (holds) { inLine.add(text); queue.add(text, [], stamp); } else post(text, stamp);
  };
  const lower = (to: SafetyLevel) => {
    for (const text of waiting()) {
      const next = meet(allowed.get(text)!, to);
      if (!same(next, allowed.get(text)!)) seen.lowered++;
      allowed.set(text, next);
    }
  };
  const raise = (to: (was: SafetyLevel) => SafetyLevel) => { for (const text of waiting()) allowed.set(text, to(allowed.get(text)!)); };
  /** Not late: what was sent has been read, and the page has heard what came of it, before the person acts again. */
  const flush = () => {
    while (!o.late && online && (events.length > 0 || (inbox.length > 0 && !changing))) {
      if (events.length > 0) deliver();
      else read(inbox.shift()!);
      step();
    }
  };
  const pick = (to: SafetyLevel) => {
    flush();
    const now = page().safety!;
    history.push(`pick ${show(to)}`);
    want = to;
    // Taken back while a change is shown waiting: the level in use is the pick until the change is shown gone.
    if (same(to, now.level) && !now.changing) { latest = now.pending ? to : null; raise(() => to); }
    else { latest = to; lower(to); }
    if (!queue.takeSafety(to, to.sandbox === "allow-all", tell) && !tell({ type: "set_safety", ...to, confirm_allow_all: false })) queue.refused();
  };
  const cancel = () => {
    history.push("Cancel change");
    seen.cancelled++;
    const now = page().safety;
    const use = known();
    latest = now?.changing ?? (now?.pending ? use : null);
    want = now?.changing ?? level;
    raise((was) => join(was, use));
    queue.cancelSafety();
    tell({ type: "cancel_safety" });
  };
  /** The person takes a change's row out: what waits may then go at the level in use, at the loosest. */
  const removeRow = (which: (failed: boolean) => boolean) => {
    const rows = queue.store.getState().items.filter((i) => i.kind === "safety" && which(i.failed === true));
    const row = rows[roll(Math.max(rows.length, 1))];
    if (!row || queue.store.getState().applying?.id === row.id) return false;
    history.push("remove a change");
    seen.removed++;
    // The person sees which of two changes they take out: with the older one gone, the newer pick still stands.
    const older = rows.length > 1 && row === queue.store.getState().items.find((i) => i.kind === "safety");
    // A change chela itself still shows as waiting stays picked: removing a row in the line does not take that back.
    if (!older) latest = page().safety?.pending ?? page().safety?.changing ?? null;
    want = null;
    raise((was) => join(was, known()));
    queue.remove(row.id);
    return true;
  };
  const withoutAsking = () => {
    const refusal = page().safety?.failed;
    if (!online || refusal?.outcome !== "cannot_ask") return false;
    history.push("Try again without asking");
    seen.unasked++;
    const off = (l: SafetyLevel) => ({ ...l, ask: false });
    raise(off);
    latest = latest && off(latest);
    want = off(refusal.level);
    queue.retryWithoutAsking(refusal.level, tell);
    return true;
  };
  const lose = () => {
    history.push("connection lost");
    seen.lost++;
    troubled = true;
    online = false;
    events.length = 0;
    // As the client does when its socket closes: a prompt with no receipt is not known to have arrived.
    for (const m of page().messages) if (m.promptStatus === "pending") page().settlePrompt(m.id, "unknown");
    page().setConnection("closed");
  };
  const back = () => {
    history.push("connection back");
    online = true;
    sock++;
    page().setConnection("open");
    if (turn) tellPage(() => page().apply({ type: "turn_started" } as never));
    publish();
  };
  const step = () => {
    queue.step(sender);
    const shown = page().safety;
    if (shown) {
      lastShown = shown.changing ?? shown.level;
      // The pick is made once the person is shown it in force with nothing waiting to change.
      if (latest && !shown.pending && !shown.changing && same(shown.level, latest)) latest = null;
    }
  };

  page().setConnection("open");
  publish();
  deliver();
  step();

  for (let i = 0; i < 70; i++) {
    switch (roll(22)) {
      case 0: case 1: case 2: type(); break;
      case 3: case 4: case 5: {
        if (!online || !page().safety) break;
        pick(LEVELS[roll(LEVELS.length)]!);
        break;
      }
      case 6: flush(); removeRow(() => true); break;
      case 7: flush(); if (online && page().safety?.pending) cancel(); break;
      case 8: if (turn && online) { history.push("stop"); page().noteStop(); inbox.push({ t: "stop" }); queue.pause("stopped"); } break;
      case 9: history.push("resume"); queue.resume(); break;
      case 10: {
        if (roll(3) !== 0) break;
        history.push("clear all");
        // Of what the person sees waiting in the line, a later or a looser change goes with the messages; a "first" one
        // that tightens stays, and is then what stands.
        const shown = queue.store.getState().items.flatMap((item) => (item.kind === "safety" ? [item] : []));
        const first = shown.find((row) => row.first);
        const goes = latest && shown.some((row) => same(row.level, latest!)) && !(first && same(first.level, latest))
          && (first !== undefined || (same(meet(latest, known()), known()) && !same(latest, known())));
        if (goes) { latest = first?.level ?? null; want = null; }
        queue.clear();
        for (const text of inLine) cleared.add(text);
        inLine.clear();
        break;
      }
      case 11:
        if (online) { if (o.loss && roll(3) === 0) lose(); }
        else back();
        break;
      case 12: {
        const item = queue.store.getState().items.find((m) => m.kind === "message");
        if (!item || item.kind !== "message") break;
        if (queue.store.getState().editing) queue.save(queue.store.getState().editing!, (queue.store.getState().items.find((m) => m.id === queue.store.getState().editing) as { text: string }).text);
        else queue.edit(item.id);
        break;
      }
      case 13:
        if (page().approvalStatus) task.setState({ approvalStatus: false, pendingApprovals: [] });
        else if (roll(3) === 0) task.setState({ approvalStatus: true, pendingApprovals: [{} as never] });
        break;
      case 14: flush(); withoutAsking(); break;
      case 15: if (online && !queue.takeModel(`m-${roll(3)}`)) sender.model("m-9"); break;
      case 16: case 17: case 18: deliver(); break;
      default: move(); break;
    }
    step();
  }

  // --- Then nothing more goes wrong, and the person only helps the line on: nothing may be left behind.
  calm = true;
  if (!online) back();
  task.setState({ approvalStatus: false, pendingApprovals: [] });
  queue.edit(null);
  for (let i = 0; i < 600; i++) {
    deliver();
    move();
    step();
    if (i % 12 === 11 && queue.store.getState().paused !== null) {
      // From every paused state there is a way on: retry without asking, else Resume, else take the change out.
      if (!withoutAsking()) {
        if (i % 48 === 47 && removeRow((isFailed) => isFailed)) history.push("(the failed change)");
        else { history.push("resume"); queue.resume(); }
      }
      step();
    }
  }
  const left = queue.store.getState().items.filter((i) => i.kind === "message");
  expect(left, `stuck in the line
${about()}`).toEqual([]);
  expect(held, `stuck in the bridge\n${about()}`).toEqual([]);
  for (const text of written) {
    const times = ran.get(text) ?? 0;
    const ends = times + (givenBack.has(text) ? 1 : 0) + (cleared.has(text) ? 1 : 0);
    expect(ends, `${text} was ${ends === 0 ? "lost" : "accounted for twice"}\n${about()}`).toBe(1);
  }
  // Where the reports are late, a pick is judged against an older one: what runs may end stricter, never looser (above).
  if (!o.late && !troubled && want) {
    seen.calmEnd++;
    expect(show(level), `chela did not end at the latest pick\n${about()}`).toBe(show(want));
  }
}

describe("a message never runs looser than the person allowed it (random sequences)", () => {
  const WORLDS: Options[] = [
    { fail: false, refuse: false, loss: false, cannotAsk: false, late: false },
    { fail: false, refuse: false, loss: false, cannotAsk: false, late: true },
    { fail: true, refuse: true, loss: false, cannotAsk: false, late: true },
    { fail: false, refuse: false, loss: false, cannotAsk: true, late: false },
    { fail: true, refuse: true, loss: true, cannotAsk: true, late: true },
  ];

  it("holds over 6000 sequences, and loses, repeats or strands no message", () => {
    for (let seed = 1; seed <= 6000; seed++) run(seed, WORLDS[seed % WORLDS.length]!);
    for (const [what, times] of Object.entries(seen)) expect(times, what).toBeGreaterThan(50);
  }, 60_000);
});
