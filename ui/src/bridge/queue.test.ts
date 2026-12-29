import { beforeEach, describe, expect, it } from "vitest";
import type { SafetyLevel } from "../protocol";
import { MAX_QUEUED, queuedAsMessages, queueOf, tightenFirst, waitsItsTurn, type Queue, type Sender } from "./queue";
import { neverSent } from "./closed-tasks";
import { createTaskStore, type TaskStore } from "./store";

const EDIT: SafetyLevel = { sandbox: "workspace-write", ask: false };
const READ: SafetyLevel = { sandbox: "read-only", ask: false };
const ALL: SafetyLevel = { sandbox: "allow-all", ask: false };

let task: TaskStore;
let queue: Queue;
let log: string[];
let refuse: boolean;
let send: Sender;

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

it("gives what waits to the saved chat as messages never sent, in order, with their files named", () => {
  queue.add("a", []);
  queue.add("b", [{ name: "docs/notes.txt", nameOnly: false }]);
  queue.takeModel("m-2");
  const saved = queuedAsMessages(task);
  expect(saved.map((m) => [m.role, m.promptStatus, m.incomplete])).toEqual([["user", "pending", true], ["user", "pending", true]]);
  expect(saved.every(neverSent)).toBe(true);
  expect(saved[0]!.text).toBe("a");
  expect(saved[1]!.text).toContain("docs/notes.txt");
});

it("says whether a new message waits", () => {
  const none = { owed: false, items: [], paused: null } as const;
  expect(waitsItsTurn(false, none)).toBe(false);
  expect(waitsItsTurn(true, none)).toBe(true);
  expect(waitsItsTurn(false, { ...none, owed: true })).toBe(true);
  const one = [{ kind: "message", id: "q", text: "a", files: [], limit: null }] as const;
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
    queue.remove(queue.store.getState().items.find((i) => i.kind === "safety")!.id);
    add("b");
    end(); step(); reply(); step();
    expect(log).toEqual(["a", "b"]);
  });

  it("two picks with no message between are one, and picking what is in force again is none", () => {
    add("a");
    queue.takeSafety(ALL, true);
    queue.takeSafety(READ, false);
    // Stricter than what is in use: it goes before the message.
    expect(items()).toEqual(["safety:read-only", "a"]);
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

  it("a stricter pick over a level still waiting in chela is left to chela, also with a message in the line", () => {
    safety(EDIT, { pending: ALL });
    add("a");
    const told: unknown[] = [];
    expect(queue.takeSafety({ ...EDIT, ask: true }, false, (command) => told.push(command) > 0)).toBe(false);
    expect(told).toEqual([]);
    expect(items()).toEqual(["a"]);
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

describe("a change the bridge holds, when the line takes a newer pick", () => {
  const ASKING = { ...EDIT, ask: true };
  let told: unknown[];
  const tell = (command: unknown) => told.push(command) > 0;
  const held = () => task.setState({ messages: [{ id: "h", role: "user", text: "held", promptStatus: "held" }] as never });
  beforeEach(() => { told = []; safety(EDIT); add("a"); });

  it("stays when a message waits in the line and the pick is looser", () => {
    safety(EDIT, { pending: READ });
    expect(queue.takeSafety(ALL, true, tell)).toBe(true);
    expect(told).toEqual([]);
    expect(items()).toEqual(["a", "safety:allow-all"]);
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

describe("what waiting messages were promised", () => {
  const ASKING = { ...EDIT, ask: true };
  let told: unknown[];
  const tell = (command: unknown) => told.push(command) > 0;
  const pick = (level: SafetyLevel) => queue.takeSafety(level, level.sandbox === "allow-all", tell);
  const rows = () => queue.store.getState().items.flatMap((i) => (i.kind === "safety" ? [i] : []));
  const heldMessage = () => task.setState({ messages: [{ id: "h", role: "user", text: "held", promptStatus: "held" }] as never });
  const letGo = () => task.getState().promptFate("h", "sent");
  /** The reply that runs ends, and the line hands over what is next. */
  const next = () => { end(); step(); };
  beforeEach(() => { told = []; safety(EDIT); });

  it("with a message held and the line empty, a looser pick waits in the line and follows the held reply", () => {
    safety(EDIT, { pending: READ });
    heldMessage();
    expect(pick(ALL)).toBe(true);
    expect(told).toEqual([]);
    expect(items()).toEqual(["safety:allow-all"]);
    end(); step();
    expect(log).toEqual([]);
    safety(READ);
    letGo();
    // Written, its reply not started: the line still waits.
    step();
    expect(log).toEqual([]);
    start(); step(); next();
    expect(log).toEqual(["safety:allow-all"]);
  });

  it("that row can be taken out, and nothing is left to pause", () => {
    safety(EDIT, { pending: READ });
    heldMessage();
    pick(ALL);
    queue.pause("stopped");
    expect(paused()).toBeNull();
    queue.remove(rows()[0]!.id);
    expect(items()).toEqual([]);
    expect(told).toEqual([]);
  });

  it("a stricter row not yet made stays when a looser one is picked, and is made first", () => {
    add("a");
    pick(READ);
    add("b");
    expect(pick(EDIT)).toBe(true); // the level in use: taken back
    expect(items()).toEqual(["a", "b"]);
    pick(READ);
    add("c");
    pick(ALL);
    add("d");
    expect(items()).toEqual(["safety:read-only", "a", "b", "c", "safety:allow-all", "d"]);
    next();
    expect(log).toEqual(["safety:read-only"]);
    safety(READ);
    step();
    for (let i = 0; i < 3; i++) { reply(); step(); }
    expect(log).toEqual(["safety:read-only", "a", "b", "c", "safety:allow-all"]);
  });

  it("several picks keep the strictest of them ahead, and the latest behind", () => {
    add("a");
    pick(ASKING);
    pick(READ);
    pick(ALL);
    expect(rows().map((row) => [row.first === true, row.level])).toEqual([[true, { ...READ, ask: true }], [false, ALL]]);
    expect(items()).toEqual(["safety:read-only", "a", "safety:allow-all"]);
    pick({ ...READ, ask: true });
    expect(items()).toEqual(["safety:read-only", "a"]);
  });

  it("a stricter change that failed holds the line, also after a looser pick, until it is taken out", () => {
    add("a");
    pick(READ);
    next();
    safety(EDIT, { failed: { level: READ, outcome: "kept" } });
    step();
    expect(paused()).toBe("change");
    pick(ALL);
    queue.resume();
    step();
    expect(log).toEqual(["safety:read-only", "safety:read-only"]);
    safety(EDIT, { failed: { level: READ, outcome: "kept" } });
    step();
    expect(paused()).toBe("change");
    expect(items()).toEqual(["safety:read-only", "a", "safety:allow-all"]);
    queue.remove(rows()[0]!.id);
    queue.resume();
    step();
    expect(log.at(-1)).toBe("a");
  });

  it("a stricter change of the bridge's that fails is kept in the line, so Resume tries it again first", () => {
    safety(EDIT, { pending: READ });
    add("a");
    end();
    safety(EDIT, { failed: { level: READ, outcome: "kept" } });
    step();
    expect(paused()).toBe("change");
    expect(items()).toEqual(["safety:read-only", "a"]);
    expect(rows()[0]!.failed).toBe(true);
    queue.resume();
    step();
    expect(log).toEqual(["safety:read-only"]);
  });

  it("with the connection lost, the line holds the stricter part itself", () => {
    add("a");
    safety(EDIT, { pending: READ });
    task.getState().setConnection("closed");
    safety(EDIT, { pending: READ });
    expect(pick(ALL)).toBe(true);
    expect(told).toEqual([]);
    expect(items()).toEqual(["safety:read-only", "a", "safety:allow-all"]);
  });
});

// The sequences a review found, where the promise was read from the rows that happened to be left (#568).
describe("each message carries its own limit, whatever becomes of the rows", () => {
  const ASKING = { ...EDIT, ask: true };
  const tell = () => true;
  const pick = (level: SafetyLevel) => queue.takeSafety(level, level.sandbox === "allow-all", tell);
  const removeFirst = () => queue.remove(queue.store.getState().items[0]!.id);
  /** Lets the line run out: each change asked for is made, each message answered. Returns what each was written at. */
  const drain = () => {
    const ran: Record<string, SafetyLevel> = {};
    let asked: SafetyLevel | null = null;
    send = {
      ...send,
      message: (item) => { ran[item.text] = task.getState().safety!.level; task.getState().addUser(item.text, "pending"); return true; },
      safety: (level) => { asked = level; return true; },
    };
    end();
    for (let i = 0; i < 12; i++) {
      step();
      if (asked) { safety(asked); asked = null; } else reply();
    }
    return ran;
  };

  it("a row taken out and a looser pick after it do not loosen what was written under the pick that stayed", () => {
    safety(READ);
    add("a");
    pick(ASKING);
    removeFirst();
    add("b");
    pick(ALL);
    expect(drain().b).toMatchObject({ ask: true });
  });

  it("the same where the row that stays is stricter than the one taken out", () => {
    safety(ASKING);
    add("a");
    pick(READ);
    removeFirst();
    add("b");
    pick(ALL);
    expect(drain().b).toMatchObject({ sandbox: "read-only" });
  });

  it("a stricter pick handed straight on, then refused, still holds what waited when it was made", () => {
    safety(ALL);
    add("a");
    pick(READ);
    safety(ALL, { pending: EDIT });
    pick(READ);
    task.setState({ error: "safety_unavailable" });
    safety(EDIT);
    expect(drain().a).toMatchObject({ sandbox: "read-only" });
  });
});
