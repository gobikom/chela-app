import { beforeEach, describe, expect, it } from "vitest";
import type { SafetyLevel } from "../protocol";
import { MAX_QUEUED, queuedAsMessages, queueOf, stricterThan, waitsItsTurn, type Queue, type Sender } from "./queue";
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
  task.setState({ safety: { changeable: true, level, pending: more.pending ?? null, changing: null, failed: (more.failed ?? null) as never } });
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
    expect(paused()).toBe("failed");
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
  const one = [{ kind: "message", id: "q", text: "a", files: [] }] as const;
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

  it("knows which levels are stricter", () => {
    expect(stricterThan(READ, EDIT)).toBe(true);
    expect(stricterThan({ ...EDIT, ask: true }, EDIT)).toBe(true);
    expect(stricterThan(EDIT, ALL)).toBe(true);
    expect(stricterThan(ALL, EDIT)).toBe(false);
    expect(stricterThan(EDIT, { ...EDIT, ask: true })).toBe(false);
    expect(stricterThan(EDIT, EDIT)).toBe(false);
  });
});
