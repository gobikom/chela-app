import { beforeEach, describe, expect, it } from "vitest";
import type { SafetyLevel } from "../protocol";
import { MAX_QUEUED, messagesWaiting, queuedAsMessages, queueOf, steerCandidate, waitsItsTurn, type Queue, type Sender } from "./queue";
import { neverSent } from "./closed-tasks";
import { isMessage, nextStep } from "./queue-reducer";
import { createTaskStore, type TaskStore } from "./store";

const EDIT: SafetyLevel = { sandbox: "workspace-write", ask: false };
const READ: SafetyLevel = { sandbox: "read-only", ask: false };
const ALL: SafetyLevel = { sandbox: "allow-all", ask: false };

let task: TaskStore;
let queue: Queue;
let log: string[];
let asks: SafetyLevel[];
let heard: number | null;
let refuse: boolean;
let send: Sender;

const step = () => queue.step(send);
const items = () => queue.store.getState().items.map((i) => (i.kind === "message" ? i.text : `model:${i.model}`));
const messages = () => queue.store.getState().items.filter(isMessage);
const paused = () => queue.store.getState().paused;
const wanted = () => queue.store.getState().wanted;
const start = () => task.getState().apply({ type: "turn_started" });
const end = (stop_reason = "done") => task.getState().apply({ type: "turn_ended", stop_reason });
const receipt = () => task.getState().messages.forEach((m) => task.getState().settlePrompt(m.id, "queued"));
const reply = () => { receipt(); start(); end(); };
/** What the bridge reports: it names the last Safety command it has read. */
const safety = (level: SafetyLevel, more: { pending?: SafetyLevel | null; failed?: object | null } = {}) =>
  task.setState({ safety: { changeable: true, level, pending: more.pending ?? null, changing: null, failed: (more.failed ?? null) as never, on_command: false, command_left: false, ask_before: null, heard } });
const add = (...texts: string[]) => texts.forEach((text) => queue.add(text, []));
const pick = (level: SafetyLevel) => { queue.pick(level, send.safety); step(); };

beforeEach(() => {
  task = createTaskStore();
  queue = queueOf(task);
  log = [];
  asks = [];
  heard = null;
  refuse = false;
  task.getState().setConnection("open");
  send = {
    // What the real sender does: the prompt goes on the screen, waiting for its receipt.
    message: (item) => { if (refuse) return null; log.push(item.text); return task.getState().addUser(item.text, "pending", undefined, undefined, undefined, item.promptId); },
    model: (model) => { log.push(`model:${model}`); task.getState().noteSwitch("r1", model); },
    safety: (command) => {
      if (command.type === "set_safety") { asks.push({ sandbox: command.sandbox, ask: command.ask }); log.push(`safety:${command.sandbox}`); }
      else log.push(command.type);
      if ("id" in command) heard = command.id;
      return true;
    },
    online: true,
    blocked: false,
  };
  start();
});

describe("order", () => {
  it("keeps picture references when a waiting message is edited and marks only its display names in history", () => {
    const files = [{ id: "a".repeat(32), name: "image.png", nameOnly: false }];
    expect(queue.add("caption", files)).toBe("ok");
    const row = messages()[0]!;
    queue.edit(row.id);
    queue.save(row.id, "");
    expect(messages()[0]).toMatchObject({ text: "", files });
    const saved = queuedAsMessages(task);
    expect(saved[0]!.text).toContain("image.png");
    expect(JSON.stringify(saved)).not.toContain(files[0]!.id);
    const write = send.message;
    send = { ...send, message: (item) => { expect(item.files).toEqual(files); return write(item); } };
    end(); step(); step();
    expect(log).toEqual([""]);
  });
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

  it("a bot chat sends again after reconnect and Resume without a Safety report", () => {
    end();
    expect(queue.submit("before reconnect", [], send)).toBe("sent");
    receipt(); start();
    expect(queue.submit("after reconnect", [], send)).toBe("waits");

    task.getState().setConnection("closed");
    task.getState().setConnection("open");
    end(); step();
    expect(paused()).toBe("lost");
    expect(log).toEqual(["before reconnect"]);
    expect(queue.store.getState().report).toBeNull();

    queue.resume(); step(); step();
    expect(log).toEqual(["before reconnect", "after reconnect"]);
    expect(items()).toEqual([]);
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
  const none = { owed: false, items: [], paused: null };
  expect(waitsItsTurn(false, none)).toBe(false);
  expect(waitsItsTurn(true, none)).toBe(true);
  expect(waitsItsTurn(false, { ...none, owed: true })).toBe(true);
  const one = [{ kind: "message", id: "q", promptId: "fixture", text: "a", files: [], limit: null, base: null }] as const;
  expect(waitsItsTurn(false, { owed: false, items: one, paused: null })).toBe(true);
  expect(waitsItsTurn(false, { owed: false, items: one, paused: "stopped" })).toBe(false);
});

describe("a change picked while messages wait", () => {
  beforeEach(() => safety(EDIT));

  it("a model is left to the existing path when nothing waits", () => {
    expect(queue.takeModel("m-2")).toBe(false);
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

  it("two models picked with no message between are one", () => {
    add("a");
    queue.takeModel("m-2");
    queue.takeModel("m-3");
    expect(items()).toEqual(["a", "model:m-3"]);
  });
});

describe("a level picked while messages wait", () => {
  beforeEach(() => safety(EDIT));

  it("is made between replies, before the next message, and nothing goes until it is in force", () => {
    add("a", "b");
    pick(ALL);
    expect(messages().map((m) => m.limit)).toEqual([EDIT, EDIT]);
    // Looser: the messages typed before it run first, at the level they were typed under.
    end(); step(); reply(); step();
    expect(log).toEqual(["a", "b"]);
    reply(); step();
    expect(log).toEqual(["a", "b", "safety:allow-all"]);
    add("c");
    safety(EDIT, { pending: ALL });
    step();
    expect(log.at(-1)).toBe("safety:allow-all");
    safety(ALL); step();
    expect(log.at(-1)).toBe("c");
    expect(wanted()).toBeNull();
  });

  it("a stricter one is made before what already waits, once the reply has ended", () => {
    add("a");
    pick(READ);
    expect(log).toEqual([]);
    end(); step();
    expect(log).toEqual(["safety:read-only"]);
    safety(READ); step();
    expect(log).toEqual(["safety:read-only", "a"]);
    expect(wanted()).toBeNull();
  });

  it("there is one level: the latest pick, which raises no message's limit", () => {
    add("a");
    pick({ ...EDIT, ask: true });
    add("b");
    pick(ALL);
    add("c");
    expect(wanted()).toEqual(ALL);
    expect(messages().map((m) => m.limit)).toEqual([{ ...EDIT, ask: true }, { ...EDIT, ask: true }, ALL]);
  });

  it("cancelling takes the pick back, and what was typed meanwhile runs at the level in use", () => {
    pick(ALL);
    add("a");
    queue.cancel(send.safety); step();
    expect(wanted()).toBeNull();
    expect(messages().map((m) => m.limit)).toEqual([EDIT]);
  });

  it("a change that fails holds the line until the person chooses", () => {
    add("a");
    pick(READ);
    end(); step();
    safety(EDIT, { failed: { level: READ, outcome: "kept" } });
    expect(paused()).toBe("change");
    expect(queue.store.getState().failed).toBe(true);
    expect(items()).toEqual(["a"]);
    queue.resume(); step();
    expect(log).toEqual(["safety:read-only", "safety:read-only"]);
    safety(READ); step();
    expect(log.at(-1)).toBe("a");
  });

  it("a looser pick after a failed stricter one does not raise what waited for it", () => {
    add("a");
    pick(READ);
    safety(EDIT, { failed: { level: READ, outcome: "kept" } });
    pick(ALL);
    expect(messages()[0]!.limit).toEqual(READ);
  });

  it("keeping the level in use after a failure lets the messages go at it", () => {
    add("a");
    pick(READ);
    safety(EDIT, { failed: { level: READ, outcome: "kept" } });
    queue.cancel(send.safety);
    queue.resume(); end(); step();
    expect(log.at(-1)).toBe("a");
  });

  it("a stricter change of the bridge's that fails holds what waits", () => {
    safety(EDIT, { pending: READ });
    add("a");
    end();
    safety(EDIT, { failed: { level: READ, outcome: "kept" } });
    step();
    expect(paused()).toBe("change");
    expect(messages()[0]!.limit).toEqual(READ);
    queue.resume(); step();
    expect(log).toEqual(["safety:read-only"]);
  });

  it("a stricter level is not asked for in a paused line until Resume; the message keeps its limit", () => {
    add("a");
    task.getState().noteStop();
    end("interrupted");
    pick(READ);
    expect(log).toEqual([]);
    expect(messages()[0]!.limit).toEqual(READ);
    expect(paused()).toBe("stopped");
    queue.resume(); step();
    expect(log).toEqual(["safety:read-only"]);
  });

  it("clearing the messages keeps a pick that tightens", () => {
    add("a");
    pick(READ);
    queue.clear();
    expect(wanted()).toEqual(READ);
  });

  it("clearing the messages drops a pick that loosens", () => {
    add("a");
    pick(ALL);
    queue.clear();
    expect(wanted()).toBeNull();
  });

  it("clearing while the connection is lost drops a pick that loosens, so it is not made on the way back", () => {
    add("a");
    pick(ALL);
    end("interrupted");
    task.getState().setConnection("reconnecting" as never);
    task.setState({ safety: null, reportedSafety: null } as never);
    queue.clear();
    task.getState().setConnection("open");
    safety(EDIT); step(); step();
    expect(log.filter((line) => line.startsWith("safety:"))).toEqual([]);
  });

  it("asking for the level in use while chela could not ask is still told to the bridge", () => {
    task.setState({ taskInfo: { sandbox: "workspace-write", askCommands: true, askUnmet: true } as never });
    pick(EDIT);
    expect(asks).toEqual([EDIT]);
  });

  it("asking for the level in use while a refusal shows clears it", () => {
    safety(EDIT, { failed: { level: ALL, outcome: "refused" } });
    pick(EDIT);
    expect(log).toEqual(["dismiss_safety"]);
  });
});

describe("an error that was already there", () => {
  for (const code of ["unknown_skill", "safety_unavailable"]) {
    it(`does not make a new Safety change read as refused, and a newer refusal does (${code})`, () => {
      safety(EDIT);
      add("a");
      task.setState({ error: code });
      pick(READ);
      expect(wanted()).toEqual(READ);
      expect(queue.store.getState().failed).toBe(false);
      end(); step();
      task.getState().apply({ type: "error", code: "safety_unavailable" } as never);
      // A refused pick changes nothing.
      expect(wanted()).toBeNull();
      expect(messages()[0]!.limit).toEqual(EDIT);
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
  const held = () => task.setState({ messages: [{ id: "h", role: "user", text: "held", promptStatus: "held" }] as never });
  beforeEach(() => safety(EDIT));

  it("is not replaced by a looser one while a message is held there", () => {
    safety(EDIT, { pending: READ });
    held();
    pick(ALL);
    expect(asks).toEqual([]);
    expect(wanted()).toEqual(ALL);
  });

  it("is replaced by a stricter one at once", () => {
    safety(EDIT, { pending: { ...EDIT, ask: true } });
    held();
    pick(READ);
    // As picked. A held message keeps its own limit, asking included, and the bridge checks it where it is written.
    expect(asks).toEqual([READ]);
  });

  it("remembers what the choice it replaced said about asking, only for Allow all", () => {
    add("a");
    pick({ ...READ, ask: true });
    pick(ALL);
    expect(queue.store.getState().askWish).toBe(true);
    pick(ALL);
    expect(queue.store.getState().askWish).toBe(true);
    pick(READ);
    pick(ALL);
    expect(queue.store.getState().askWish).toBe(false);
  });
});

it("a waiting change taken back elsewhere drops its row", () => {
  safety(EDIT);
  add("a"); pick(ALL); add("b"); end(); step(); reply(); step();
  safety(EDIT, { pending: ALL }); step();
  // Another window cancels it: chela names that window's command.
  heard = 77;
  safety(EDIT); step();
  expect(wanted()).toBeNull();
  queue.resume(); step();
  expect(log).toEqual(["a", "safety:allow-all", "b"]);
});

it("announces a Safety change from another window once, even if the report repeats", () => {
  safety(EDIT);
  pick(READ);
  safety(EDIT, { pending: READ });
  expect(queue.store.getState().elsewhere).toBe(false);
  expect(queue.store.getState().said).toBeNull();

  heard = -1; // Not this window's command.
  safety(EDIT);
  expect(queue.store.getState().elsewhere).toBe(true);
  const announcement = queue.store.getState().said;
  expect(announcement).toEqual({ n: 1, key: "queue.said.elsewhere" });

  safety(EDIT);
  expect(queue.store.getState().said).toBe(announcement);
});

it("an immediate send from an empty queue clears the other window's Safety notice", () => {
  safety(EDIT);
  pick(READ);
  safety(EDIT, { pending: READ });
  heard = -1;
  safety(EDIT);
  end();
  expect(items()).toEqual([]);
  expect(queue.store.getState().elsewhere).toBe(true);

  expect(queue.submit("send now", [], send)).toBe("sent");
  expect(log).toEqual(["safety:read-only", "send now"]);
  expect(queue.store.getState().elsewhere).toBe(false);
});

it("another window's change that chela read before this pick does not replace it", () => {
  safety(EDIT);
  pick(READ);
  // The other window's command was read first: its report arrives while this one is still unread.
  heard = 77;
  safety(EDIT, { pending: ALL }); step();
  add("a");
  expect(wanted()).toEqual(READ);
  expect(messages()[0]!.limit).toEqual(READ);
  expect(queue.store.getState().elsewhere).toBe(false);
});

describe("a message written where it would run looser than its limit", () => {
  beforeEach(() => safety(EDIT));

  it("comes back to the front, its limit unchanged, once", () => {
    add("a", "b");
    end(); step();
    task.getState().promptFate(task.getState().messages.at(-1)!.id, "over_limit");
    expect(items()).toEqual(["a", "b"]);
    expect(messages()[0]!.limit).toEqual(EDIT);
    expect(task.getState().notSent).toEqual([]);
    step();
    expect(log).toEqual(["a"]);
    safety(EDIT); step();
    expect(log).toEqual(["a", "a"]);
  });

  it("keeps staged files through a Safety return until the returned row is explicitly discarded", () => {
    const files = [{ id: "a".repeat(32), name: "image.png", nameOnly: false }];
    send = { ...send, message: (item) => {
      expect(item.files).toEqual(files);
      return task.getState().addUser(item.text, "pending", undefined, undefined, { typed: item.text, list: item.files });
    } };
    queue.add("caption", files);
    end(); step();
    const first = task.getState().messages.at(-1)!;
    task.getState().promptFate(first.id, "over_limit");
    const row = messages()[0]!;
    expect(row).toMatchObject({ files, bounced: true });
    expect(queue.remove(row.id).fileIds).toEqual([files[0]!.id]);
  });

  it("keeps the prompt id through a Safety return and the second write", () => {
    add("original");
    const { id, promptId } = messages()[0]!;
    expect(promptId).toMatch(/^[a-f0-9]{32}$/);
    queue.edit(id);
    queue.save(id, "edited");
    queue.pause("stopped");
    expect(queuedAsMessages(task)).toEqual([
      { id: `waiting-${id}`, role: "user", text: "edited", promptId, incomplete: true, promptStatus: "pending" },
    ]);
    end();
    queue.resume(); step();
    const first = task.getState().messages.at(-1)!;
    expect(first.promptId).toBe(promptId);
    task.getState().promptFate(first.id, "over_limit");
    expect(messages()[0]).toMatchObject({ id, promptId, text: "edited" });
    safety(EDIT); step();
    const second = task.getState().messages.at(-1)!;
    expect(second.id).not.toBe(first.id);
    expect(second.promptId).toBe(promptId);
    expect(log).toEqual(["edited", "edited"]);
  });

  it("counts a handed-back first message as waiting", () => {
    queue.addFirst("first", { text: "first" }, EDIT);
    end(); step();
    const first = task.getState().messages.at(-1)!;
    task.getState().promptFate(first.id, "over_limit");
    expect(messagesWaiting(queue.store.getState().items)).toBe(1);
  });

  it("keeps a returned first prompt at close without saving its attached context", () => {
    queue.addFirst("attached context and typed message", { text: "typed message" }, EDIT);
    const { id, promptId } = messages()[0]!;
    expect(queuedAsMessages(task)).toEqual([]); // Home still has its unsent copy.
    queue.addFirst("attached context and typed message", { text: "typed message" }, EDIT);
    expect(messages().map((item) => item.promptId)).toEqual([promptId]);
    end(); step();
    const first = task.getState().messages.at(-1)!;
    expect(first.promptId).toBe(promptId);
    task.getState().promptFate(first.id, "over_limit");
    expect(queuedAsMessages(task)).toEqual([
      { id: `waiting-${id}`, role: "user", text: "typed message", promptId, incomplete: true, promptStatus: "pending" },
    ]);
  });

  it("comes back with every other one given back, in the order they were written", () => {
    add("a", "b", "c");
    end(); step();
    const a = task.getState().messages.at(-1)!.id;
    reply(); step();
    const b = task.getState().messages.at(-1)!.id;
    task.getState().promptFate(a, "over_limit");
    task.getState().promptFate(b, "over_limit");
    expect(items()).toEqual(["a", "b", "c"]);
    expect(task.getState().notSent).toEqual([]);
  });

  it("is never left waiting without a word where chela says nothing more", () => {
    add("a");
    end(); step();
    task.getState().promptFate(task.getState().messages.at(-1)!.id, "over_limit");
    expect(paused()).toBe("unsent");
    queue.resume(); step();
    expect(log).toEqual(["a", "a"]);
  });

  it("does not come back when what happened to it is not known", () => {
    add("a");
    end(); step();
    task.getState().promptFate(task.getState().messages.at(-1)!.id, "unsure" as never);
    safety(EDIT); step();
    expect(items()).toEqual([]);
  });
});

// The sequences a review found, where the promise was read from what happened to be left (#568).
describe("each message carries its own limit", () => {
  const ASKING = { ...EDIT, ask: true };
  /** Lets the line run out: each change asked for is made, each message answered. Returns what each was written at. */
  const drain = () => {
    const ran: Record<string, SafetyLevel> = {};
    const real = send.message;
    send = { ...send, message: (item) => { ran[item.text] = task.getState().safety!.level; return real(item); } };
    end();
    let made = 0;
    for (let i = 0; i < 12; i++) {
      step();
      if (asks.length > made) { made = asks.length; safety(asks.at(-1)!); } else reply();
    }
    return ran;
  };

  it("a looser pick after a stricter one does not loosen what was written under the stricter", () => {
    safety(READ);
    add("a");
    pick(ASKING);
    add("b");
    pick(ALL);
    expect(drain().b).toMatchObject({ ask: true });
  });

  it("a stricter pick, then a refused one, still holds what waited when it was made", () => {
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

it("the line saying the level changed stands before a message sent on the state that arrived first", () => {
  safety(EDIT);
  add("a");
  pick(ALL);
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

describe("Send now from the waiting list", () => {
  type SentSteer = { type: "steer"; request: string; text: string; limit?: SafetyLevel };
  const steering = (above?: string) => {
    safety(EDIT);
    task.setState({ steerReady: true, taskInfo: { sandbox: "workspace-write", askCommands: true, canSteer: true } as never });
    if (above !== undefined) queue.add(above, []);
    queue.add("only now", []);
    const sent: SentSteer[] = [];
    const id = queue.store.getState().items.at(-1)!.id;
    queue.steer(id, () => false, (command) => { sent.push(command); return true; });
    return { id, sent };
  };

  it("reserves the row, sends one request with its limit, and counts it as waiting while open", () => {
    const { id, sent } = steering();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.request).toMatch(/^[a-f0-9]{32}$/);
    expect(sent[0]!.text).toBe("only now");
    expect(sent[0]!.limit).toEqual(EDIT);
    const s = queue.store.getState();
    expect(s.steer).toMatchObject({ rowId: id, request: sent[0]!.request });
    expect(s.said?.key).toBe("queue.steerPending");
    expect(nextStep(s)).toBeNull();
    expect(queuedAsMessages(task)).toEqual([
      { id: `waiting-${id}`, role: "user", text: "only now", promptId: sent[0]!.request, promptStatus: "unknown" },
    ]);
    // A second click before the outcome is ignored.
    queue.steer(id, () => false, () => true);
    expect(sent).toHaveLength(1);
  });

  it("takes an applied row out of the list and places it before the running reply", () => {
    const { sent } = steering();
    const reply = task.getState().messages.at(-1)!;
    expect(reply.role).toBe("assistant");
    task.getState().apply({ type: "steer_result", request: sent[0]!.request, code: "applied" });
    expect(queue.store.getState().items).toEqual([]);
    expect(queue.store.getState().steer).toBeNull();
    const messages = task.getState().messages;
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(messages[0]).toMatchObject({ text: "only now", promptId: sent[0]!.request });
    expect(messages[1]!.id).toBe(reply.id);
    expect(messages.at(-1)).toBe(messages[1]);
  });

  it("returns a row after a clean reply and sends it before the row that stood above it, saying it is sent next", () => {
    const { sent } = steering("above");
    task.getState().apply({ type: "steer_result", request: sent[0]!.request, code: "returned" });
    expect(items()).toEqual(["only now", "above"]);
    expect(queue.store.getState().steer).toBeNull();
    step();
    expect(log).toEqual([]); // the reply still runs
    end("done");
    step();
    expect(log).toEqual(["only now"]);
    expect(queue.store.getState().said?.key).toBe("queue.steerReturned");
  });

  it("settles an unknown steer result as uncertain and pauses the list", () => {
    const { id, sent } = steering();
    task.getState().apply({ type: "steer_result", request: sent[0]!.request, code: "unknown" });
    const s = queue.store.getState();
    expect(s.steer).toBeNull();
    expect(s.paused).toBe("lost");
    expect(s.items[0]).toMatchObject({ id, uncertainSteer: sent[0]!.request });
    expect(s.said?.key).toBe("queue.steerUncertain");
  });

  const reconnect = (steer: { steer_request?: string }) => {
    task.getState().setConnection("closed");
    task.getState().setConnection("open");
    task.getState().apply({ type: "task_info", folder: "~/a", sandbox: "workspace-write", model: null, provider: "chatgpt", can_steer: true, ...steer } as never);
  };

  it("keeps the row as unsure when the bridge no longer knows its request after a reconnect", () => {
    const { id, sent } = steering();
    reconnect({});
    const s = queue.store.getState();
    expect(s.steer).toBeNull();
    expect(s.paused).toBe("lost");
    expect(s.items[0]).toMatchObject({ id, uncertainSteer: sent[0]!.request });
    expect(s.said?.key).toBe("queue.steerUncertain");
    step();
    expect(log).toEqual([]);
  });

  it("keeps the row as unsure when its result was among events the bridge dropped", () => {
    const { id, sent } = steering();
    task.getState().apply({ type: "error", code: "events_lost" });
    expect(task.getState().steerReady).toBe(false);
    expect(queue.store.getState().steer).toMatchObject({ rowId: id });
    task.getState().apply({ type: "task_info", folder: "~/a", sandbox: "workspace-write", model: null, provider: "chatgpt", can_steer: true } as never);
    const s = queue.store.getState();
    expect(s.steer).toBeNull();
    expect(s.items[0]).toMatchObject({ id, uncertainSteer: sent[0]!.request });
    expect(s.paused).toBe("failed");
  });

  it("keeps waiting for the outcome when the bridge still has its request after a reconnect", () => {
    const { id, sent } = steering();
    reconnect({ steer_request: sent[0]!.request });
    const s = queue.store.getState();
    expect(s.steer).toMatchObject({ rowId: id, request: sent[0]!.request });
    expect(s.items[0]).not.toHaveProperty("uncertainSteer");
  });

  const PENDING = { sandbox: "read-only", ask: false } as SafetyLevel;
  /** Each fact alone must stop "Send now"; without any of them it goes. */
  const guards: [string, () => void][] = [
    ["no reply is running", () => task.setState({ running: false })],
    ["Stop was pressed", () => task.setState({ stopSent: true })],
    ["the reply failed", () => task.setState({ failure: "unknown" })],
    ["chela has stopped", () => task.setState({ stopped: "ended" as never })],
    ["the connection is lost", () => task.setState({ connection: "closed" })],
    ["the task is not told yet", () => task.setState({ steerReady: false })],
    ["this chela cannot", () => task.setState({ taskInfo: { sandbox: "workspace-write", askCommands: true, canSteer: false } as never })],
    ["another one is open", () => task.setState({ steerRequest: "a".repeat(32) })],
    ["a Compact is open", () => task.setState({ compactRequest: "b".repeat(32) })],
    ["a model change is open", () => task.getState().noteSwitch("r1", "sonnet")],
    ["an approval waits", () => task.setState({ approvalStatus: true })],
    ["chela asks for approval", () => task.setState({ asks: [{ id: "a1" } as never] })],
    ["the asking cannot be kept", () => task.setState({ taskInfo: { sandbox: "workspace-write", askCommands: true, canSteer: true, askUnmet: true } as never })],
    ["a Safety change waits", () => safety(EDIT, { pending: PENDING })],
    ["a Safety change is being made", () => task.setState((s) => ({ safety: { ...s.safety!, changing: PENDING } as never }))],
    ["the bridge says a Safety change waits", () => task.setState((s) => ({ reportedSafety: { ...s.safety!, pending: PENDING } as never }))],
    ["the bridge says a Safety change is being made", () => task.setState((s) => ({ reportedSafety: { ...s.safety!, changing: PENDING } as never }))],
  ];
  const ready = () => {
    safety(EDIT);
    task.setState({ steerReady: true, taskInfo: { sandbox: "workspace-write", askCommands: true, canSteer: true } as never });
    queue.add("only now", []);
    return queue.store.getState().items.at(-1)!.id;
  };

  it("offers a plain waiting message, but not one that starts a skill, nor while a queued change is applied", () => {
    const id = ready();
    expect(steerCandidate(task.getState(), queue.store.getState(), id, () => false)?.text).toBe("only now");
    expect(steerCandidate(task.getState(), queue.store.getState(), id, (text) => text === "only now")).toBeUndefined();
    expect(steerCandidate(task.getState(), { ...queue.store.getState(), applying: "q0" as never }, id, () => false)).toBeUndefined();
  });

  it.each(guards)("does not offer or send it when %s", (_name, set) => {
    const id = ready();
    // The line as it stood before: it pauses for some of these by itself, which must not be the only guard.
    const before = queue.store.getState();
    set();
    expect(steerCandidate(task.getState(), before, id, () => false)).toBeUndefined();
    const sent: unknown[] = [];
    queue.steer(id, () => false, (command) => { sent.push(command); return true; });
    expect(sent).toEqual([]);
    expect(queue.store.getState().steer).toBeNull();
  });

  it("holds the line while the bridge still has a request this page did not make", () => {
    end();
    step();
    task.setState({ steerRequest: "c".repeat(32) });
    add("next");
    step();
    expect(log).toEqual([]);
    task.setState({ steerRequest: null });
    step();
    expect(log).toEqual(["next"]);
  });
});
