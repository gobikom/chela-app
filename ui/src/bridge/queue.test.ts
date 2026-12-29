import { beforeEach, describe, expect, it } from "vitest";
import type { SafetyLevel } from "../protocol";
import { heldForSafety, MAX_QUEUED, queuedAsMessages, queueOf, tightenFirst, waitsItsTurn, type Queue, type Sender } from "./queue";
import { createTaskStore, type TaskStore } from "./store";

const EDIT: SafetyLevel = { sandbox: "workspace-write", ask: false };
const READ: SafetyLevel = { sandbox: "read-only", ask: false };
const ALL: SafetyLevel = { sandbox: "allow-all", ask: false };

let task: TaskStore;
let queue: Queue;
let log: string[];
let refuse: boolean;
let send: Sender;

const same = (a: SafetyLevel, b: SafetyLevel) => a.sandbox === b.sandbox && a.ask === b.ask;
const step = () => queue.step(send);
const items = () => queue.store.getState().items.map((i) => (i.kind === "message" ? i.text : i.kind === "model" ? `model:${i.model}` : `safety:${i.level.sandbox}`));
const paused = () => queue.store.getState().paused;
const start = () => task.getState().apply({ type: "turn_started" });
const end = (stop_reason = "done") => task.getState().apply({ type: "turn_ended", stop_reason });
const receipt = () => task.getState().messages.forEach((m) => task.getState().settlePrompt(m.id, "queued"));
const reply = () => { receipt(); start(); end(); };
const safety = (level: SafetyLevel, more: { pending?: SafetyLevel | null; failed?: object | null } = {}) =>
  task.setState({ safety: { changeable: true, level, pending: more.pending ?? null, changing: null, failed: (more.failed ?? null) as never, on_command: false, command_left: false, ask_before: null } });
const add = (...texts: string[]) => texts.forEach((text) => queue.add(text, []));

beforeEach(() => {
  task = createTaskStore();
  queue = queueOf(task);
  log = [];
  refuse = false;
  task.getState().setConnection("open");
  send = {
    // What the real sender does: the prompt goes on the screen, waiting for its receipt.
    message: (item) => { if (refuse) return false; log.push(item.text); task.getState().addUser(item.text, "pending"); return true; },
    model: (model) => { log.push(`model:${model}`); task.getState().noteSwitch("r1", model); },
    safety: (level) => { log.push(`safety:${level.sandbox}`); return true; },
  };
  start();
});

describe("order", () => {
  it("sends one at a time, in order, each once, only after a reply has ended", () => {
    add("a", "b");
    step();
    expect(log).toEqual([]);
    end();
    step(); step();
    expect(log).toEqual(["a"]);
    // Written and not started yet: still not the next one.
    task.getState().settlePrompt(task.getState().messages.at(-1)!.id, "queued");
    step();
    expect(log).toEqual(["a"]);
    start(); step();
    expect(log).toEqual(["a"]);
    end(); step(); step();
    expect(log).toEqual(["a", "b"]);
    reply(); step();
    expect(log).toEqual(["a", "b"]);
    expect(items()).toEqual([]);
  });

  it("leaves the line before it is written, so a send that looks again sends it once", () => {
    add("a", "b");
    const real = send.message;
    send = { ...send, message: (item) => { step(); return real(item); } };
    end(); step();
    expect(log).toEqual(["a"]);
  });

  it("does not send a message being edited, and nothing behind it goes first", () => {
    add("a", "b");
    const [a] = queue.store.getState().items;
    queue.edit(a!.id);
    end(); step();
    expect(log).toEqual([]);
    queue.save(a!.id, "a, changed");
    step();
    expect(log).toEqual(["a, changed"]);
  });

  it("a later message being edited does not hold the ones before it", () => {
    add("a", "b");
    queue.edit(queue.store.getState().items[1]!.id);
    end(); step();
    reply(); step();
    expect(log).toEqual(["a"]);
    queue.edit(null);
    step();
    expect(log).toEqual(["a", "b"]);
  });

  it("waits while an approval is open", () => {
    add("a");
    end();
    task.setState({ approvalStatus: true, pendingApprovals: [{} as never] });
    step();
    expect(log).toEqual([]);
  });
});

describe("pausing", () => {
  it("Stop pauses, whatever the reply's end says, and nothing goes until Resume", () => {
    add("a", "b");
    task.getState().noteStop();
    expect(paused()).toBe("stopped");
    end("done"); step();
    expect(log).toEqual([]);
    queue.resume();
    step();
    expect(log).toEqual(["a"]);
  });

  it("a reply that did not finish pauses", () => {
    add("a");
    end("max_tokens"); step();
    expect(paused()).toBe("failed");
    expect(log).toEqual([]);
  });

  it("chela ending pauses for good", () => {
    add("a");
    task.getState().apply({ type: "agent_stopped", reason: "exited" } as never);
    step();
    queue.resume();
    step();
    expect(paused()).toBe("ended");
    expect(items()).toEqual(["a"]);
    expect(log).toEqual([]);
  });

  it("a lost connection pauses, and coming back does not send by itself", () => {
    add("a");
    task.getState().setConnection("reconnecting" as never);
    task.getState().setConnection("open");
    step();
    expect(paused()).toBe("lost");
    expect(log).toEqual([]);
  });

  it("lost events pause", () => {
    add("a");
    task.getState().apply({ type: "error", code: "events_lost" } as never);
    step();
    expect(paused()).toBe("failed");
    expect(log).toEqual([]);
  });

  it("a sent message that is not received, given back or refused pauses the rest", () => {
    for (const fail of [
      (id: string) => task.getState().settlePrompt(id, "unknown"),
      (id: string) => task.getState().promptFate(id, "not_sent"),
      () => task.getState().apply({ type: "error", code: "unknown_skill" } as never),
    ]) {
      queue.clear();
      task.setState({ error: null });
      start();
      add("a", "b");
      end(); step();
      fail(task.getState().messages.at(-1)!.id);
      step();
      expect(paused()).toBe("failed");
      expect(items()).toEqual(["b"]);
      expect(queue.store.getState().owed).toBe(false);
    }
  });

  it("a send that could not be written keeps the message first and pauses", () => {
    add("a", "b");
    refuse = true;
    end(); step();
    expect(items()).toEqual(["a", "b"]);
    expect(paused()).toBe("unsent");
  });

  it("with no message left there is nothing paused", () => {
    add("a");
    task.getState().noteStop();
    queue.remove(queue.store.getState().items[0]!.id);
    expect(paused()).toBeNull();
  });
});

it("holds the limit", () => {
  for (let i = 0; i < MAX_QUEUED; i++) expect(queue.add(`m${i}`, [])).toBe("ok");
  expect(queue.add("one more", [])).toBe("full");
  expect(items()).toHaveLength(MAX_QUEUED);
});

it("keeps each task's queue to itself", () => {
  add("a");
  const other = createTaskStore();
  expect(queueOf(other).store.getState().items).toEqual([]);
  queueOf(other).add("b", []);
  expect(items()).toEqual(["a"]);
  expect(queueOf(task)).toBe(queue);
});

it("gives what waits to the saved chat as messages not known to be sent, in order, with their files named", () => {
  queue.add("a", []);
  queue.add("b", [{ name: "docs/notes.txt", nameOnly: false }]);
  queue.takeModel("m-2");
  const saved = queuedAsMessages(task);
  expect(saved.map((m) => [m.role, m.promptStatus])).toEqual([["user", "unknown"], ["user", "unknown"]]);
  expect(saved[0]!.text).toBe("a");
  expect(saved[1]!.text).toContain("docs/notes.txt");
});

it("says whether a new message waits", () => {
  const none = { owed: false, items: [], paused: null } as const;
  expect(waitsItsTurn(false, none)).toBe(false);
  expect(waitsItsTurn(true, none)).toBe(true);
  expect(waitsItsTurn(false, { ...none, owed: true })).toBe(true);
  const one = [{ kind: "message", id: "q", promptId: "fixture", text: "a", files: [] }] as const;
  expect(waitsItsTurn(false, { owed: false, items: one, paused: null })).toBe(true);
  expect(waitsItsTurn(false, { owed: false, items: one, paused: "stopped" })).toBe(false);
});

describe("a change picked while messages wait", () => {
  beforeEach(() => safety(EDIT));

  it("is left to the existing path when nothing waits", () => {
    expect(queue.takeModel("m-2")).toBe(false);
    expect(queue.takeSafety(READ, false)).toBe(false);
  });

  it("a model keeps its place: after the message before it, before the one after it", () => {
    add("a");
    expect(queue.takeModel("m-2")).toBe(true);
    add("b");
    end(); step();
    expect(log).toEqual(["a"]);
    reply(); step();
    expect(log).toEqual(["a", "model:m-2"]);
    step();
    expect(log).toEqual(["a", "model:m-2"]);
    task.getState().apply({ type: "model_switch_result", request: "r1", code: "switched" } as never);
    step(); step();
    expect(log).toEqual(["a", "model:m-2", "b"]);
  });

  it("a model that did not change holds what is behind it", () => {
    add("a");
    queue.takeModel("m-2");
    add("b");
    end(); step(); reply(); step(); step();
    expect(items()).toEqual(["model:m-2", "b"]);
    task.getState().apply({ type: "model_switch_result", request: "r1", code: "refused" } as never);
    step();
    expect(paused()).toBe("change");
    expect(items()).toEqual(["model:m-2", "b"]);
    expect(log).toEqual(["a", "model:m-2"]);
    queue.resume();
    step();
    expect(log).toEqual(["a", "model:m-2", "model:m-2"]);
  });

  it("a Safety level keeps its place, and nothing behind it goes before it is in force", () => {
    add("a");
    expect(queue.takeSafety(ALL, true)).toBe(true);
    add("b");
    end(); step(); reply(); step();
    expect(log).toEqual(["a", "safety:allow-all"]);
    step();
    safety(EDIT, { pending: ALL });
    step(); step();
    expect(log).toEqual(["a", "safety:allow-all"]);
    expect(items()).toEqual(["safety:allow-all", "b"]);
    safety(ALL);
    step();
    expect(log).toEqual(["a", "safety:allow-all", "b"]);
  });

  it("a Safety change that fails holds what is behind it", () => {
    add("a");
    queue.takeSafety(ALL, true);
    add("b");
    end(); step(); reply(); step();
    safety(EDIT, { failed: { level: ALL, outcome: "refused" } });
    step();
    expect(paused()).toBe("change");
    expect(items()).toEqual(["safety:allow-all", "b"]);
    expect(log).toEqual(["a", "safety:allow-all"]);
  });

  it("a waiting change taken back elsewhere drops its row", () => {
    add("a");
    queue.takeSafety(ALL, true);
    add("b");
    end(); step(); reply(); step();
    safety(EDIT, { pending: ALL });
    step();
    safety(EDIT);
    step();
    expect(log).toEqual(["a", "safety:allow-all", "b"]);
  });

  it("removing the row cancels the change", () => {
    add("a");
    queue.takeSafety(READ, false);
    queue.remove(queue.store.getState().items[1]!.id);
    add("b");
    end(); step(); reply(); step();
    expect(log).toEqual(["a", "b"]);
  });

  it("two picks with no message between are one, and picking what is in force again is none", () => {
    add("a");
    queue.takeSafety(ALL, true);
    queue.takeSafety(READ, false);
    expect(items()).toEqual(["a", "safety:read-only"]);
    queue.takeSafety(EDIT, false);
    expect(items()).toEqual(["a"]);
    queue.takeModel("m-2");
    queue.takeModel("m-3");
    expect(items()).toEqual(["a", "model:m-3"]);
  });

  it("a stricter level does not wait in a paused line: a message typed now must not run looser", () => {
    add("a");
    queue.takeSafety(READ, false);
    task.getState().noteStop();
    end("interrupted");
    step(); step();
    expect(log).toEqual(["safety:read-only"]);
    safety(EDIT, { pending: READ });
    step();
    safety(READ);
    step();
    expect(items()).toEqual(["a"]);
    expect(paused()).toBe("stopped");
  });

  it("a looser level stays in its place in a paused line", () => {
    add("a");
    queue.takeSafety(ALL, true);
    task.getState().noteStop();
    end("interrupted");
    step();
    expect(log).toEqual([]);
    expect(items()).toEqual(["a", "safety:allow-all"]);
  });

  it("a level still waiting in chela is taken back when the line takes a newer pick", () => {
    safety(EDIT, { pending: ALL });
    add("a");
    let cancelled = 0;
    expect(queue.takeSafety({ ...EDIT, ask: true }, false, () => cancelled++)).toBe(true);
    expect(cancelled).toBe(1);
  });

  it("one choice that tightens one thing and loosens another: the tighter part first, the rest after what waited", () => {
    const from = READ;
    const to = { ...EDIT, ask: true };
    safety(from);
    const asked: SafetyLevel[] = [];
    send = { ...send, safety: (level) => { asked.push(level); return true; } };
    add("a");
    queue.takeSafety(to, false);
    add("b");
    end(); step();
    expect(asked).toEqual([{ ...READ, ask: true }]);
    expect(log).toEqual([]);
    safety(from, { pending: asked[0]! });
    step();
    safety(asked[0]!);
    step();
    expect(log).toEqual(["a"]);
    expect(items()).toEqual(["safety:workspace-write", "b"]);
    reply(); step();
    expect(asked).toEqual([{ ...READ, ask: true }, to]);
    safety(to);
    step();
    expect(log).toEqual(["a", "b"]);
  });

  it("clearing the messages keeps a choice that tightens, and drops one that loosens", () => {
    add("a");
    queue.takeSafety(READ, false);
    queue.clear();
    expect(items()).toEqual(["safety:read-only"]);
    queue.remove(queue.store.getState().items[0]!.id);
    add("a");
    queue.takeSafety(ALL, true);
    queue.clear();
    expect(items()).toEqual([]);
  });

  it("clearing while the connection is lost drops a choice that loosens, so it is not made on the way back", () => {
    safety(EDIT);
    add("a");
    queue.takeSafety(ALL, true);
    end("interrupted");
    task.getState().setConnection("reconnecting" as never);
    task.setState({ safety: null, reportedSafety: null } as never);
    queue.clear();
    expect(items()).toEqual([]);
    task.getState().setConnection("open");
    safety(EDIT);
    step(); step();
    expect(log).toEqual([]);
  });

  it("clearing while the connection is lost keeps a choice that tightens", () => {
    safety(EDIT);
    add("a");
    queue.takeSafety(READ, false);
    end("interrupted");
    task.getState().setConnection("reconnecting" as never);
    task.setState({ safety: null, reportedSafety: null } as never);
    queue.clear();
    expect(items()).toEqual(["safety:read-only"]);
  });

  it("knows what a choice tightens, to be made before the messages", () => {
    expect(tightenFirst(READ, EDIT)).toEqual(READ);
    expect(tightenFirst({ ...EDIT, ask: true }, EDIT)).toEqual({ ...EDIT, ask: true });
    expect(tightenFirst(EDIT, ALL)).toEqual(EDIT);
    expect(tightenFirst(ALL, EDIT)).toBeNull();
    expect(tightenFirst(EDIT, { ...EDIT, ask: true })).toBeNull();
    expect(tightenFirst(EDIT, EDIT)).toBeNull();
    // Looser sandbox, stricter asking: the asking first, in the sandbox in use.
    expect(tightenFirst({ ...EDIT, ask: true }, READ)).toEqual({ ...READ, ask: true });
    // Stricter sandbox, asking off: the sandbox first, still asking.
    expect(tightenFirst(READ, { ...EDIT, ask: true })).toEqual({ ...READ, ask: true });
  });
});

describe("an error that was already there", () => {
  for (const code of ["unknown_skill", "safety_unavailable"]) {
    it(`does not make a new Safety change read as refused, and a newer refusal does (${code})`, () => {
      safety(EDIT);
      add("a");
      queue.takeSafety(ALL, true);
      add("b");
      end(); step(); reply();
      task.setState({ error: code });
      step(); step();
      expect(log).toEqual(["a", "safety:allow-all"]);
      expect(items()).toEqual(["safety:allow-all", "b"]);
      expect(paused()).toBeNull();
      task.getState().apply({ type: "error", code: "safety_unavailable" } as never);
      step();
      expect(queue.store.getState().items[0]).toMatchObject({ kind: "safety", failed: true });
      expect(paused()).toBe("change");
    });
  }
});

it("a send that could not be written says so, not that the reply did not finish", () => {
  add("a", "b");
  refuse = true;
  end(); step();
  expect(paused()).toBe("unsent");
});

it("a turn that ends without having started frees the line, paused; the end of an earlier turn does not", () => {
  add("a", "b");
  end(); step();
  receipt();
  end(); // chela ends what it never started
  expect(queue.store.getState().owed).toBe(false);
  expect(paused()).toBe("failed");
  queue.resume(); step();
  expect(log).toEqual(["a", "b"]);
});

for (const how of ["events_lost", "a fatal error"] as const) {
  it(`the late turn_ended of a turn ended by ${how} is not taken for the next prompt's`, () => {
    add("a", "b");
    if (how === "events_lost") task.getState().apply({ type: "error", code: "events_lost" });
    else end("error");
    queue.resume(); step();
    expect(log).toEqual(["a"]);
    receipt();
    end(); // the old turn's
    expect(queue.store.getState().owed).toBe(true);
    step();
    expect(log).toEqual(["a"]);
  });
}

/**
 * Random sequences of what a person and chela do, against a stand-in bridge that keeps the real one's rules (latest pick
 * replaces, the level in use cancels, a change is made between replies, Allow all needs its confirmation, and what waits
 * in it outlives a lost connection). A new socket knows no level until its Safety frame arrives.
 */
describe("no message runs looser than what was picked (random sequences)", () => {
  const LEVELS: SafetyLevel[] = [];
  for (const sandbox of ["read-only", "workspace-write", "allow-all"] as const) {
    for (const ask of sandbox === "allow-all" ? [false] : [false, true]) LEVELS.push({ sandbox, ask });
  }
  const rank = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2, "allow-all": 3 };
  /** `a` lets chela do nothing that `b` would not. */
  const within = (a: SafetyLevel, b: SafetyLevel) => rank[a.sandbox] <= rank[b.sandbox] && (a.ask || !b.ask);

  function random(seed: number) {
    let x = seed;
    return (n: number) => { x = (x * 48271) % 2147483647; return x % n; };
  }

  it.each(Array.from({ length: 1500 }, (_, i) => i + 1))("sequence %i", (seed) => {
    const roll = random(seed * 7919);
    task = createTaskStore();
    queue = queueOf(task);
    task.getState().setConnection("open");
    let level = LEVELS[roll(LEVELS.length)]!;
    let pending: SafetyLevel | null = null;
    let running = false;
    /** A change was refused: the line holds, and Resume says "send at the level on screen". */
    let latest: { level: SafetyLevel; refused: boolean } | null = null;
    let online = true;
    /** The page has this socket's Safety state. */
    let told = true;
    /** Per message: the level in force and the level shown when it was queued. */
    const queuedAt = new Map<string, SafetyLevel[]>();
    const history: string[] = [];
    /** Whether `next` is the latest pick, or the part of it that only tightens what is in force: never an older pick. */
    const current = (next: SafetyLevel) => !latest || same(next, latest.level)
      || (rank[next.sandbox] === Math.min(rank[level.sandbox], rank[latest.level.sandbox]) && next.ask === (next.sandbox !== "allow-all" && (level.ask || latest.level.ask)));
    const publish = () => { if (online) { told = true; task.setState({ safety: { changeable: true, level, pending, changing: null, failed: null, on_command: false, command_left: false, ask_before: null } }); } };
    const bridgePick = (next: SafetyLevel, confirmed: boolean) => {
      history.push(`bridge ${next.sandbox}/${next.ask}`);
      expect(online && told, history.join("\n")).toBe(true);
      // The latest pick asked for again after a refusal is owed again.
      if (latest && current(next)) latest.refused = false;
      expect(current(next), history.join("\n")).toBe(true);
      if (same(next, level)) { pending = null; publish(); return; }
      expect(next.sandbox !== "allow-all" || confirmed, history.join("\n")).toBe(true);
      pending = next;
      publish();
    };
    publish();
    const sender: Sender = {
      message: (item) => {
        // A change the bridge holds that this socket has not been told of: the bridge holds the prompt until it is made.
        if (!told) make();
        history.push(`send ${item.text} at ${level.sandbox}/${level.ask}`);
        const about = history.join("\n");
        expect(pending, about).toBeNull();
        expect(queuedAt.get(item.text)!.some((then) => within(level, then)), about).toBe(true);
        if (latest && !latest.refused) expect(within(level, latest.level), about).toBe(true);
        task.getState().addUser(item.text, "pending");
        return true;
      },
      model: () => {},
      safety: (next, confirmed) => { bridgePick(next, confirmed); return true; },
    };
    /** What the bridge does once nothing runs. */
    const make = () => {
      if (running || !pending) return;
      if (roll(8) === 0) {
        history.push("refused");
        if (latest) latest.refused = true;
        pending = null;
        if (online) { told = true; task.setState({ safety: { changeable: true, level, pending: null, changing: null, failed: { level: LEVELS[0]!, outcome: "kept" }, on_command: false, command_left: false, ask_before: null } }); }
        return;
      }
      expect(current(pending), history.join("\n")).toBe(true);
      level = pending;
      pending = null;
      history.push(`made ${level.sandbox}/${level.ask}`);
      publish();
    };
    const begin = () => { running = true; task.getState().messages.forEach((m) => task.getState().settlePrompt(m.id, "queued")); if (online) start(); };
    const finish = (reason = "done") => { running = false; if (online) end(reason); };
    const prompted = () => task.getState().messages.some((m) => m.promptStatus === "pending");
    let written = 0;
    for (let turn = 0; turn < 80; turn++) {
      switch (roll(12)) {
        case 0: case 1: {
          // Typed while it waits its turn: it is shown the waiting choice, if any, or what is in force.
          if (!online) break;
          if (!running && !waitsItsTurn(false, queue.store.getState()) && !heldForSafety(queue.store.getState(), task.getState())) {
            if (prompted() || pending || !told) break;
            history.push(`direct at ${level.sandbox}/${level.ask}`);
            if (latest && !latest.refused) expect(within(level, latest.level), history.join("\n")).toBe(true);
            task.getState().addUser("direct", "pending");
            break;
          }
          const text = `m${++written}`;
          const row = queue.store.getState().items.find((i) => i.kind === "safety");
          queuedAt.set(text, [level, row?.kind === "safety" && !row.failed ? row.level : pending ?? level]);
          history.push(`queue ${text}`);
          queue.add(text, []);
          break;
        }
        case 2: case 3: {
          if (!online || !told) break; // no menu without the Safety state
          const next = LEVELS[roll(LEVELS.length)]!;
          latest = { level: next, refused: false };
          history.push(`pick ${next.sandbox}/${next.ask}`);
          if (!queue.takeSafety(next, next.sandbox === "allow-all", () => { history.push("cancel"); pending = null; publish(); })) bridgePick(next, next.sandbox === "allow-all");
          break;
        }
        case 4: if (running) { history.push("stop"); task.getState().noteStop(); finish("interrupted"); } break;
        case 5:
          history.push("resume");
          if (latest && queue.store.getState().items.some((i) => i.kind === "safety" && i.failed)) latest.refused = false;
          queue.resume();
          break;
        case 6: {
          if (roll(3) === 0) { history.push("clear"); queue.clear(); break; }
          const items = queue.store.getState().items.filter((i) => i.kind === "message");
          if (!items.length) break;
          const item = items[roll(items.length)]!;
          if (roll(2)) { history.push("remove"); queue.remove(item.id); } else { history.push("edit"); queue.edit(item.id); }
          break;
        }
        case 7: queue.edit(null); break;
        case 8:
          if (online) { history.push("lost"); online = false; told = false; task.getState().setConnection("closed"); }
          else { history.push("back"); online = true; task.getState().setConnection("open"); if (running) start(); }
          break;
        case 9: if (online && !told) { history.push("told"); publish(); } break;
        default: if (running) finish(); else if (prompted()) begin(); else make(); break;
      }
      queue.step(sender);
      if (!running && prompted() && roll(2)) begin();
    }
  });
});

describe("a change the bridge holds, when the line takes a newer pick", () => {
  const ASKING = { ...EDIT, ask: true };
  let told: unknown[];
  const tell = (command: unknown) => { told.push(command); };
  const held = () => task.setState({ messages: [{ id: "h", role: "user", text: "held", promptStatus: "held" }] as never });
  beforeEach(() => { told = []; safety(EDIT); add("a"); });

  it("is taken back when no message is held there", () => {
    safety(EDIT, { pending: READ });
    expect(queue.takeSafety(ALL, true, tell)).toBe(true);
    expect(told).toEqual([{ type: "cancel_safety" }]);
  });

  it("stays when a message is held and the pick is looser", () => {
    safety(EDIT, { pending: READ });
    held();
    expect(queue.takeSafety(ALL, true, tell)).toBe(true);
    expect(told).toEqual([]);
    expect(items()).toEqual(["a", "safety:allow-all"]);
  });

  it("is replaced there when a message is held and the pick is stricter", () => {
    safety(EDIT, { pending: ASKING });
    held();
    expect(queue.takeSafety(READ, false, tell)).toBe(true);
    // Stricter sandbox, asking off: the bridge gets the stricter of both now, the rest keeps its place.
    expect(told).toEqual([{ type: "set_safety", ...READ, ask: true, confirm_allow_all: false }]);
    told = [];
    expect(queue.takeSafety({ ...READ, ask: true }, false, tell)).toBe(false);
    expect(told).toEqual([]);
    expect(items()).toEqual(["a"]);
  });

  it("remembers what the choice it replaced said about asking, only for Allow all", () => {
    queue.takeSafety({ ...READ, ask: true }, false, tell);
    queue.takeSafety(ALL, true, tell);
    expect(queue.store.getState().askWish).toBe(true);
    queue.takeSafety(ALL, true, tell);
    expect(queue.store.getState().askWish).toBe(true);
    queue.takeSafety(READ, false, tell);
    queue.takeSafety(ALL, true, tell);
    expect(queue.store.getState().askWish).toBe(false);
  });

  it("asking for the level in use while a refusal shows is still told to the bridge", () => {
    queue.takeSafety(READ, false, tell);
    safety(EDIT, { failed: { level: ASKING, outcome: "cannot_ask" } });
    expect(queue.takeSafety(EDIT, false, tell)).toBe(false);
    expect(items()).toEqual(["a"]);
  });

  it("asking for the level in use while chela could not ask is still told to the bridge", () => {
    task.setState({ taskInfo: { sandbox: "workspace-write", askCommands: true, askUnmet: true } as never });
    queue.takeSafety(READ, false, tell);
    expect(queue.takeSafety(EDIT, false, tell)).toBe(false);
    expect(items()).toEqual(["a"]);
    task.setState({ taskInfo: { sandbox: "workspace-write" } as never });
    queue.takeSafety(READ, false, tell);
    expect(queue.takeSafety(EDIT, false, tell)).toBe(true);
  });
});

it("the line saying the level changed stands before a message sent on the state that arrived first", () => {
  safety(EDIT);
  add("a");
  queue.takeSafety(ALL, true);
  add("b");
  end(); step(); reply(); step();
  safety(ALL); step(); step();
  expect(log).toEqual(["a", "safety:allow-all", "b"]);
  task.getState().apply({ type: "safety_changed", level: ALL, left_allow_all: false, may_run: false });
  const { messages, safetyNotes } = task.getState();
  const prompts = messages.filter((m) => m.role === "user");
  const at = (id: string | null) => messages.findIndex((m) => m.id === id);
  expect(at(safetyNotes.at(-1)!.after)).toBeLessThan(at(prompts.at(-1)!.id));
});
