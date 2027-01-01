// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { connectManager } from "./manager-client";
import { REJECTED_REASONS, type Revision, type TaskId } from "./management";

class Socket {
  readyState = 1;
  sent: string[] = [];
  closes = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  frame(value: object) { this.onmessage?.({ data: JSON.stringify(value) }); }
  send(value: string) { this.sent.push(value); }
  close() { this.closes++; this.onclose?.(); }
}

afterEach(() => vi.useRealTimers());

/** The `base` a save carries is the revision of the snapshot its values were built from; the caller passes it. */
const at = (n: number) => n.toString(16).padStart(16, "0") as Revision;

it("waits for a valid snapshot, matches a receipt, and reconnects without replay", () => {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  const open = vi.fn(() => {
    const socket = new Socket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  });
  const update = vi.fn();
  const manager = connectManager({ token: "fixture", update, open });
  expect(open).toHaveBeenCalledWith("ws://127.0.0.1:44125/manage", ["chela.v1.fixture"]);
  const first = sockets[0]!;
  expect(manager.create()).toBe(false);
  first.frame({ type: "snapshot", tasks: [{ task: "https://elsewhere.invalid", request: null, phase: "ready" }] });
  expect(manager.create()).toBe(false);
  first.frame({ type: "snapshot", tasks: [] });
  expect(manager.create()).toBe(true);
  expect(manager.create()).toBe(false);
  const command = JSON.parse(first.sent[0]!);
  expect(command.request).toMatch(/^[a-f0-9]{16}$/);
  first.frame({ type: "result", operation: "close", id: command.request, disposition: "accepted" });
  expect(manager.create()).toBe(false);
  first.frame({ type: "result", operation: "create", id: command.request, disposition: "denied" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ inFlight: false, outcome: "denied" }));
  expect(manager.create()).toBe(true);
  first.close();
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: "closed", outcome: "unknown" }));
  vi.advanceTimersByTime(500);
  const second = sockets[1]!;
  expect(second.sent).toEqual([]);
  first.frame({ type: "snapshot", tasks: [] });
  expect(manager.create()).toBe(false);
  second.frame({ type: "snapshot", tasks: [] });
  expect(second.sent).toEqual([]);
  manager.close();
});

it("binds only a new task to its opaque attachment draft", () => {
  const socket = new Socket();
  const manager = connectManager({ token: "fixture", update: vi.fn(), open: () => socket as unknown as WebSocket });
  socket.frame({ type: "snapshot", tasks: [] });
  const attachmentDraft = `draft:${"a".repeat(32)}`;
  expect(manager.create({ folder: "~/work", attachmentDraft })).toBe(true);
  const command = JSON.parse(socket.sent[0]!);
  expect(command).toEqual({ type: "create", request: expect.any(String), folder: "~/work", attachment_draft: attachmentDraft });
  socket.frame({ type: "result", operation: "create", id: command.request, disposition: "denied" });
  expect(manager.create({ continueChat: "b".repeat(32), attachmentDraft })).toBe(true);
  expect(JSON.parse(socket.sent[1]!)).not.toHaveProperty("attachment_draft");
  manager.close();
});

it("retires silent sockets and never replays a command with an unknown outcome", () => {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  const update = vi.fn();
  const manager = connectManager({
    token: "fixture",
    update,
    delay: () => 1,
    open: () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const first = sockets[0]!;
  vi.advanceTimersByTime(6100);
  const second = sockets[1]!;
  expect(second).toBeDefined();
  expect(first.closes).toBe(1);
  first.frame({ type: "snapshot", tasks: [] });
  expect(manager.create()).toBe(false);
  second.frame({ type: "snapshot", tasks: [] });
  expect(manager.create()).toBe(true);
  const command = JSON.parse(second.sent[0]!);
  vi.advanceTimersByTime(6100);
  expect(second.closes).toBe(1);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "unknown", inFlight: false }));
  second.frame({ type: "result", operation: "create", id: command.request, disposition: "accepted" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "unknown" }));
  const third = sockets[2]!;
  expect(third.sent).toEqual([]);
  expect(manager.create()).toBe(false);
  third.frame({ type: "snapshot", tasks: [] });
  expect(manager.create()).toBe(true);
  manager.close();
  vi.advanceTimersByTime(20_000);
  expect(sockets).toHaveLength(3);
});

function managerFixture() {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  const update = vi.fn();
  const manager = connectManager({
    token: "fixture", update, delay: () => 1,
    open: () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  return { manager, sockets, update };
}

const task = "0000000000000001" as TaskId;
const other = "0000000000000002" as TaskId;
function snapshot(id: TaskId) {
  return { type: "snapshot", tasks: [{ task: id, request: null, phase: "ready" }] };
}

it.each(["update", "initial"])("accepts setup diagnostics in the %s snapshot without losing readiness", (delivery) => {
  const { manager, sockets, update } = managerFixture();
  const socket = sockets[0]!;
  const base = {
    ...snapshot(task),
    preferences: { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: false },
    preferences_revision: "0000000000000001",
  };
  const setup_check = {
    chela: { state: "ok", code: "works", version: { major: 1, minor: 51, patch: 0 } },
    config: { state: "ok", code: "complete" },
    sign_in: { state: "ok", code: "no_problem_seen" },
    folder: { state: "ok", code: "ok" },
  };
  const { sign_in, ...rows } = setup_check;
  try {
    if (delivery === "update") {
      socket.frame(base);
      expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: "ready" }));
    }
    socket.frame({ ...base, setup_check });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      status: "ready", fault: null, setupCheck: { ...rows, signIn: sign_in },
    }));
    expect(socket.closes).toBe(0);
    expect(manager.savePreferences({ language: "th", sandbox: null, model: null, theme: null, textSize: null, notifications: null, sidebarCollapsed: null }, at(1))).toBe("sent");
  } finally {
    manager.close();
  }
});

it.each([false, true])("resyncs an unreadable ready frame, pending=%s", (pending) => {
  const { manager, sockets, update } = managerFixture();
  const first = sockets[0]!;
  first.frame(snapshot(task));
  if (pending) expect(manager.closeTask(task)).toBe(true);
  first.frame({ type: "snapshot", tasks: "unreadable" });
  expect(first.closes).toBe(1);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    status: "closed", fault: "protocol", inFlight: false, outcome: pending ? "unknown" : null,
    tasks: snapshot(task).tasks,
  }));
  expect(manager.closeTask(task)).toBe(false);
  vi.advanceTimersByTime(1);
  const second = sockets[1]!;
  expect(second.sent).toEqual([]);
  first.frame(snapshot(other));
  expect(manager.closeTask(task)).toBe(false);
  second.frame(snapshot(other));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    status: "ready", fault: null, tasks: snapshot(other).tasks,
  }));
  manager.close();
});

it("reports unsent when the ready socket is already closing", () => {
  const { manager, sockets, update } = managerFixture();
  const first = sockets[0]!;
  first.frame(snapshot(task));
  first.readyState = WebSocket.CLOSING;
  expect(manager.closeTask(task)).toBe(false);
  expect(first.sent).toEqual([]);
  expect(first.closes).toBe(1);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    status: "closed", inFlight: false, outcome: "not_sent",
  }));
  vi.advanceTimersByTime(1);
  expect(sockets[1]!.sent).toEqual([]);
  manager.close();
});

it("ignores wrong IDs and retired receipts while the current Close remains pending", () => {
  const { manager, sockets, update } = managerFixture();
  const first = sockets[0]!;
  first.frame(snapshot(task));
  expect(manager.closeTask(task)).toBe(true);
  expect(first.sent.map((value) => JSON.parse(value))).toEqual([{ type: "close", task }]);
  first.frame({ type: "result", operation: "close", id: other, disposition: "accepted" });
  first.frame(snapshot(task));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ inFlight: true, outcome: null }));
  first.close();
  vi.advanceTimersByTime(1);
  const second = sockets[1]!;
  expect(second.sent).toEqual([]);
  second.frame(snapshot(task));
  expect(manager.closeTask(task)).toBe(true);
  first.frame({ type: "result", operation: "close", id: task, disposition: "accepted" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ inFlight: true, outcome: null }));
  second.frame({ type: "result", operation: "close", id: task, disposition: "unknown" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    inFlight: false, outcome: "unknown", tasks: snapshot(task).tasks,
  }));
  manager.close();
});

it("cannot open a replacement after close from the connecting update callback", () => {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  const holder: { manager?: ReturnType<typeof connectManager> } = {};
  holder.manager = connectManager({
    token: "fixture", delay: () => 1,
    update: (state) => { if (state.status === "connecting") holder.manager?.close(); },
    open: () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  sockets[0]!.frame(snapshot(task));
  sockets[0]!.onclose?.();
  vi.advanceTimersByTime(20_000);
  expect(sockets).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("retires a throwing send as unknown and does not replay", () => {
  const { manager, sockets, update } = managerFixture();
  const first = sockets[0]!;
  first.frame(snapshot(task));
  vi.spyOn(first, "send").mockImplementationOnce(() => { throw new Error("fixture"); });
  expect(manager.closeTask(task)).toBe(false);
  expect(first.closes).toBe(1);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: "closed", outcome: "unknown" }));
  vi.advanceTimersByTime(1);
  const second = sockets[1]!;
  second.frame(snapshot(task));
  expect(second.sent).toEqual([]);
  manager.close();
});

it("only authoritative snapshots retire a task after Close", () => {
  const { manager, sockets, update } = managerFixture();
  const first = sockets[0]!;
  const [a] = snapshot(task).tasks;
  const b = { ...snapshot(other).tasks[0]!, request: "0000000000000003" };
  const tasks = [a!, b];
  first.frame({ type: "snapshot", tasks });
  expect(manager.closeTask(other)).toBe(true);
  expect(first.sent.map((value) => JSON.parse(value))).toEqual([{ type: "close", task: other }]);
  first.frame({ type: "result", operation: "close", id: other, disposition: "accepted" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ tasks }));
  for (const phase of ["closing", "unconfirmed"]) {
    const retained = [a!, { ...b!, phase }];
    first.frame({ type: "snapshot", tasks: retained });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ tasks: retained }));
  }
  first.frame({ type: "snapshot", tasks: [a!] });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ tasks: [a!] }));
  manager.close();
});

it("sends the folder and Safety level, and gives every folder refusal its own outcome", () => {
  const sockets: Socket[] = [];
  const update = vi.fn();
  const manager = connectManager({
    token: "fixture",
    update,
    open: () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const socket = sockets[0]!;
  socket.frame({ type: "snapshot", tasks: [], recent_folders: ["~/a"], sandbox_choice: true });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    status: "ready", fault: null, recentFolders: ["~/a"], sandboxChoice: true,
  }));
  const fixture = (name: string) =>
    JSON.parse(readFileSync(resolve(process.cwd(), `../contract/fixtures/management/${name}.json`), "utf8")) as Record<string, string>;
  // The bare create and the one with options both match the shared golden frames (the request id differs).
  expect(manager.create()).toBe(true);
  const withoutRequest = ({ request, ...rest }: Record<string, string>) => (request ? rest : rest);
  expect(withoutRequest(JSON.parse(socket.sent[0]!) as Record<string, string>)).toEqual(withoutRequest(fixture("create_minimal")));
  socket.frame({ type: "rejected", reason: "invalid" });
  expect(manager.create({ folder: "~/Downloads", sandbox: "workspace-write" })).toBe(true);
  const sentOptions = JSON.parse(socket.sent[1]!) as Record<string, string>;
  expect(sentOptions.request).toMatch(/^[0-9a-f]{16}$/);
  expect(withoutRequest(sentOptions)).toEqual(withoutRequest(fixture("create_options")));
  // A model choice goes out exactly as the shared golden frame; the snapshot's catalog lands in the state.
  socket.frame(JSON.parse(readFileSync(resolve(process.cwd(), "../contract/fixtures/management/snapshot_models.json"), "utf8")) as object);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    defaultModel: "agent/claude-sonnet-5",
    models: [{ id: "agent/claude-sonnet-5", provider: "claude_code" }, { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" }],
  }));
  socket.frame({ type: "rejected", reason: "invalid" });
  expect(manager.create({ folder: "~/shop", sandbox: "workspace-write", model: "chatgpt-codex/gpt-6.2" })).toBe(true);
  expect(withoutRequest(JSON.parse(socket.sent.at(-1)!) as Record<string, string>)).toEqual(withoutRequest(fixture("create_model")));
  socket.frame({ type: "rejected", reason: "model_not_offered" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ inFlight: false, outcome: "model_not_offered", code: undefined }));
  expect(manager.create({ folder: "~/x" })).toBe(true);
  const expected: Record<string, string> = {
    folder_missing: "folder_missing", folder_not_a_folder: "folder_not_a_folder",
    folder_not_allowed: "folder_not_allowed", folder_unavailable: "folder_unavailable",
    folder_busy: "folder_busy", folder_shared: "folder_shared", folder_not_ordinary: "folder_not_ordinary", sandbox_unavailable: "invalid", confirm_required: "invalid", invalid: "invalid", busy: "busy",
    model_not_offered: "model_not_offered",
  };
  // Every closed-set reason has a deliberate outcome.
  expect(Object.keys(expected).sort()).toEqual([...REJECTED_REASONS].sort());
  for (const [reason, outcome] of Object.entries(expected)) {
    socket.frame({ type: "rejected", reason });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ inFlight: false, outcome }));
    // The mapped codes stay debuggable; nothing else carries one.
    const mapped = reason === "sandbox_unavailable" || reason === "confirm_required";
    expect(update.mock.lastCall?.[0].code).toBe(mapped ? reason : undefined);
    expect(manager.create({ folder: "~/x" })).toBe(true);
    // Without a Safety level (the host offers no choice) no sandbox key is sent.
    expect(Object.keys(JSON.parse(socket.sent.at(-1)!)).sort()).toEqual(["folder", "request", "type"]);
  }
  manager.close();
});

it("saves preferences exactly as the shared golden frame, only on a host that shows them", () => {
  const sockets: Socket[] = [];
  const update = vi.fn();
  const manager = connectManager({
    token: "fixture",
    update,
    open: () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const socket = sockets[0]!;
  const golden = (name: string) =>
    readFileSync(resolve(process.cwd(), `../contract/fixtures/management/${name}.json`), "utf8").trim();
  const choice = { language: "th", sandbox: "read-only", model: null, theme: "light", textSize: "l", notifications: true, sidebarCollapsed: true } as const;
  // Before any snapshot (offline), and on a host without preferences (unsupported), nothing is sent.
  expect(manager.savePreferences(choice, at(1))).toBe("offline");
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: "connecting", preferenceOutcome: "not_sent" }));
  socket.frame({ type: "snapshot", tasks: [] });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ preferences: null }));
  expect(manager.savePreferences(choice, at(1))).toBe("unsupported");
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ preferences: null, preferenceOutcome: "not_sent" }));
  expect(socket.sent).toEqual([]);
  socket.frame(JSON.parse(golden("snapshot_preferences")) as object);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    status: "ready", fault: null,
    preferences: { language: "th", sandbox: "read-only", model: "chatgpt-codex/gpt-6.2", theme: "light", textSize: "l", notifications: true, sidebarCollapsed: true, modelReset: false, firstRun: false },
  }));
  expect(manager.savePreferences(choice, at(3))).toBe("sent");
  const sent = socket.sent[0]!;
  const request = (JSON.parse(sent) as { request: string }).request;
  expect(request).toMatch(/^[0-9a-f]{16}$/);
  // Byte for byte, key order included, apart from the random request id.
  expect(sent).toBe(golden("preferences_command").replace("00112233aabbccdd", request));
  // One command at a time: neither another save nor a create goes out while the save is in flight.
  // The save is `saving`, never `inFlight`, so it cannot read as a create result.
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ inFlight: false, saving: true, preferenceOutcome: null }));
  const calls = update.mock.calls.length;
  expect(manager.savePreferences(choice, at(1))).toBe("busy");
  // Busy publishes nothing: the caller queues the latest save (D7).
  expect(update).toHaveBeenCalledTimes(calls);
  expect(manager.create()).toBe(false);
  expect(socket.sent).toHaveLength(1);
  manager.close();
});

it("accepts notifications in the first snapshot of a fresh connection", () => {
  const socket = new Socket();
  const update = vi.fn();
  const manager = connectManager({ token: "fixture", update, open: () => socket as unknown as WebSocket });
  const raw = readFileSync(resolve(process.cwd(), "../contract/fixtures/management/snapshot_preferences.json"), "utf8");
  socket.frame(JSON.parse(raw) as object);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    status: "ready", fault: null, preferences: expect.objectContaining({ notifications: true, sidebarCollapsed: true }),
  }));
  manager.close();
});

it("keeps preference outcomes apart from the task outcome", () => {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  const update = vi.fn();
  const manager = connectManager({
    token: "fixture",
    update,
    delay: () => 1,
    open: () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const snapshot = { type: "snapshot", tasks: [], preferences: { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: false }, preferences_revision: "0000000000000001" };
  const first = sockets[0]!;
  first.frame(snapshot);
  const choice = { language: "en", sandbox: null, model: null, theme: null, textSize: null, notifications: null, sidebarCollapsed: null } as const;
  // A task outcome stays put while saves come and go.
  expect(manager.create()).toBe(true);
  first.frame({ type: "rejected", reason: "busy" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "busy" }));
  expect(manager.savePreferences(choice, at(1))).toBe("sent");
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: true, inFlight: false, outcome: "busy", preferenceOutcome: null }));
  const request = (JSON.parse(first.sent.at(-1)!) as { request: string }).request;
  // A create receipt with the same id does not answer a save.
  first.frame({ type: "result", operation: "create", id: request, disposition: "accepted" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: true }));
  first.frame({ type: "result", operation: "preferences", id: request, disposition: "denied" });
  // The save is settled by the snapshot that follows its result (#369).
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: true, preferenceOutcome: null }));
  first.frame(snapshot);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: false, outcome: "busy", preferenceOutcome: "denied" }));
  const expected: Record<string, string> = {
    busy: "busy", invalid: "invalid", model_not_offered: "model_not_offered", sandbox_unavailable: "invalid",
    confirm_required: "invalid", folder_missing: "invalid",
  };
  for (const [reason, preferenceOutcome] of Object.entries(expected)) {
    expect(manager.savePreferences(choice, at(1))).toBe("sent");
    first.frame({ type: "rejected", reason });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: false, outcome: "busy", preferenceOutcome }));
    expect(update.mock.lastCall?.[0].code).toBeUndefined();
  }
  // A save cut off by a disconnect is unknown; the task outcome is untouched and nothing is replayed.
  expect(manager.savePreferences(choice, at(1))).toBe("sent");
  first.close();
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: "closed", saving: false, outcome: "busy", preferenceOutcome: "unknown" }));
  vi.advanceTimersByTime(5);
  const second = sockets[1]!;
  second.frame(snapshot);
  expect(second.sent).toEqual([]);
  // A task result never clears the last preference outcome.
  expect(manager.create()).toBe(true);
  const create = (JSON.parse(second.sent[0]!) as { request: string }).request;
  second.frame({ type: "result", operation: "create", id: create, disposition: "accepted" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "accepted", preferenceOutcome: "unknown" }));
  manager.close();
});

const SAVING_SNAPSHOT = { type: "snapshot", tasks: [], preferences: { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: false }, preferences_revision: "0000000000000001" };

/** A ready manager on a host that can save, with fake timers. */
function savingFixture() {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  const update = vi.fn();
  const manager = connectManager({
    token: "fixture",
    update,
    delay: () => 1,
    open: () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  sockets[0]!.frame(SAVING_SNAPSHOT);
  return { manager, sockets, update };
}
const CHOICE = { language: "en", sandbox: null, model: null, theme: null, textSize: null, notifications: null, sidebarCollapsed: null } as const;

it("sends the exact Japanese language tag when saving preferences", () => {
  const { manager, sockets } = savingFixture();
  try {
    expect(manager.savePreferences({ ...CHOICE, language: "ja" }, at(1))).toBe("sent");
    expect(JSON.parse(sockets[0]!.sent[0]!)).toMatchObject({ type: "preferences", language: "ja" });
  } finally {
    manager.close();
  }
});

it("reports an offline save as not_sent, after a disconnect and on a closing socket", () => {
  const { manager, sockets, update } = savingFixture();
  const first = sockets[0]!;
  first.close();
  expect(manager.savePreferences(CHOICE, at(1))).toBe("offline");
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: "closed", saving: false, preferenceOutcome: "not_sent" }));
  vi.advanceTimersByTime(1);
  const second = sockets[1]!;
  second.frame(SAVING_SNAPSHOT);
  second.readyState = WebSocket.CLOSING;
  expect(manager.savePreferences(CHOICE, at(1))).toBe("offline");
  expect(second.sent).toEqual([]);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: "closed", saving: false, outcome: null, preferenceOutcome: "not_sent" }));
  manager.close();
  // After close nothing is published at all.
  const calls = update.mock.calls.length;
  expect(manager.savePreferences(CHOICE, at(1))).toBe("offline");
  expect(update).toHaveBeenCalledTimes(calls);
});

it("reports a save the socket throws on as unknown, and leaves the task outcome alone", () => {
  const { manager, sockets, update } = savingFixture();
  const first = sockets[0]!;
  first.send = () => { throw new Error("send failed"); };
  expect(manager.savePreferences(CHOICE, at(1))).toBe("offline");
  expect(first.closes).toBe(1);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    status: "closed", inFlight: false, saving: false, outcome: null, preferenceOutcome: "unknown",
  }));
  manager.close();
});

it("reports a save with no response as unknown, and leaves the task outcome alone", () => {
  const { manager, sockets, update } = savingFixture();
  const first = sockets[0]!;
  expect(manager.create()).toBe(true);
  first.frame({ type: "rejected", reason: "model_not_offered" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "model_not_offered" }));
  expect(manager.savePreferences(CHOICE, at(1))).toBe("sent");
  vi.advanceTimersByTime(5999);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: true }));
  vi.advanceTimersByTime(1);
  expect(first.closes).toBe(1);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    status: "closed", inFlight: false, saving: false, outcome: "model_not_offered", preferenceOutcome: "unknown",
  }));
  manager.close();
});

it("saves bots only on a host with a bot store, one command at a time, and reports the result", () => {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  const update = vi.fn();
  const manager = connectManager({
    token: "fixture", update,
    open: () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const socket = sockets[0]!;
  const bot = { id: "a-1", name: "Accounting bot", emoji: "🧾", folder: "~/Accounts", model: null };
  // Offline, then a host without a store (no `bots` key): nothing goes out (U2).
  expect(manager.saveBots([bot], at(2))).toBe("offline");
  socket.frame({ type: "snapshot", tasks: [] });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ bots: null }));
  expect(manager.saveBots([bot], at(2))).toBe("unsupported");
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ botsOutcome: "not_sent" }));
  expect(socket.sent).toEqual([]);
  socket.frame({ type: "snapshot", tasks: [], bots: [], bots_revision: "0000000000000002" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ bots: [], botsRevision: "0000000000000002" }));
  expect(manager.saveBots([bot], at(2))).toBe("sent");
  const command = JSON.parse(socket.sent[0]!) as { type: string; request: string; bots: unknown[] };
  expect(command).toEqual({ type: "bots", request: expect.stringMatching(/^[0-9a-f]{16}$/), base: "0000000000000002", bots: [bot] });
  // A bots save is its own state: never a create's `inFlight`, never a preferences `saving`.
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ inFlight: false, saving: false, savingBots: true, botsOutcome: null }));
  expect(manager.saveBots([], at(2))).toBe("busy");
  expect(manager.create()).toBe(false);
  socket.frame({ type: "result", operation: "bots", id: command.request, disposition: "accepted" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ savingBots: true, botsOutcome: null }));
  socket.frame({ type: "snapshot", tasks: [], bots: [bot], bots_revision: "0000000000000003" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ savingBots: false, botsOutcome: "accepted", outcome: null }));
  // The refusal reads as `invalid`, and a link drop while saving is `unknown`.
  expect(manager.saveBots([bot], at(2))).toBe("sent");
  socket.frame({ type: "rejected", reason: "invalid" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ savingBots: false, botsOutcome: "invalid" }));
  expect(manager.saveBots([bot], at(2))).toBe("sent");
  socket.close();
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ savingBots: false, botsOutcome: "unknown", outcome: null }));
  manager.close();
});

// ---- #369: the revision fence, client side ----

const REV = (n: number) => n.toString(16).padStart(16, "0");
const saved = (revision: number, language: string | null = null) => ({
  type: "snapshot", tasks: [],
  preferences: { language, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: false },
  preferences_revision: REV(revision), bots: [], bots_revision: REV(revision + 100),
});
const sentOf = (socket: Socket, index: number) => JSON.parse(socket.sent[index]!) as { type: string; request: string; base: string };

/** A ready manager on a host that saves preferences and bots, snapshot at revision 1 (bots 101). */
function fenced() {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  const update = vi.fn();
  const manager = connectManager({
    token: "fixture", update, delay: () => 1,
    open: () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket; },
  });
  sockets[0]!.frame(saved(1));
  return { manager, socket: sockets[0]!, sockets, update };
}

it("T-U1: after a save's result the next save waits for the snapshot and carries its revision (reply before snapshot)", () => {
  const { manager, socket, update } = fenced();
  expect(manager.savePreferences(CHOICE, at(1))).toBe("sent");
  expect(sentOf(socket, 0).base).toBe(REV(1));
  socket.frame({ type: "result", operation: "preferences", id: sentOf(socket, 0).request, disposition: "accepted" });
  // The result is in, the snapshot after it is not: the save is not settled and a second write would be built from
  // the revision before the write (and refused as stale).
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: true, preferenceOutcome: null }));
  expect(manager.savePreferences({ ...CHOICE, language: "th" }, at(1))).toBe("busy");
  expect(socket.sent).toHaveLength(1);
  socket.frame(saved(2, "en"));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: false, preferenceOutcome: "accepted", preferencesRevision: REV(2) }));
  expect(manager.savePreferences({ ...CHOICE, language: "th" }, at(2))).toBe("sent");
  expect(sentOf(socket, 1).base).toBe(REV(2));
  manager.close();
});

it("T-U2: a snapshot that arrived before the result does not release; the resent one does", () => {
  const { manager, socket, update } = fenced();
  expect(manager.savePreferences(CHOICE, at(1))).toBe("sent");
  socket.frame(saved(2, "en")); // the host's publish, ahead of the result
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: true, preferencesRevision: REV(2) }));
  socket.frame({ type: "result", operation: "preferences", id: sentOf(socket, 0).request, disposition: "accepted" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: true }));
  expect(manager.savePreferences(CHOICE, at(1))).toBe("busy");
  socket.frame(saved(2, "en")); // the carrier resends after every result
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: false, preferenceOutcome: "accepted" }));
  expect(manager.savePreferences(CHOICE, at(2))).toBe("sent");
  expect(sentOf(socket, 1).base).toBe(REV(2));
  manager.close();
});

it("a stale result is its own outcome, reaches the caller with the snapshot, and the next write carries the new base", () => {
  const { manager, socket, update } = fenced();
  expect(manager.savePreferences(CHOICE, at(1))).toBe("sent");
  socket.frame({ type: "result", operation: "preferences", id: sentOf(socket, 0).request, disposition: "stale" });
  socket.frame(saved(5, "ja"));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: false, preferenceOutcome: "stale", preferencesRevision: REV(5) }));
  expect(manager.savePreferences(CHOICE, at(5))).toBe("sent");
  expect(sentOf(socket, 1).base).toBe(REV(5));
  manager.close();
});

it("the two kinds are independent: a bots write waits only for bots, and carries the bots revision", () => {
  const { manager, socket, update } = fenced();
  expect(manager.savePreferences(CHOICE, at(1))).toBe("sent");
  socket.frame({ type: "result", operation: "preferences", id: sentOf(socket, 0).request, disposition: "accepted" });
  // Preferences still wait for their snapshot; a bots write is a different kind and goes out with its own base.
  expect(manager.saveBots([], at(101))).toBe("sent");
  expect(sentOf(socket, 1)).toMatchObject({ type: "bots", base: REV(101) });
  socket.frame(saved(2, "en")); // releases preferences; the bots write is still pending
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: false, savingBots: true }));
  socket.frame({ type: "result", operation: "bots", id: sentOf(socket, 1).request, disposition: "stale" });
  socket.frame(saved(2, "en"));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ savingBots: false, botsOutcome: "stale" }));
  manager.close();
});

it("a rejection releases at once (no snapshot follows it), and a create result does not wait", () => {
  const { manager, socket, update } = fenced();
  expect(manager.savePreferences(CHOICE, at(1))).toBe("sent");
  socket.frame({ type: "rejected", reason: "busy" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: false, preferenceOutcome: "busy" }));
  expect(manager.create()).toBe(true);
  socket.frame({ type: "result", operation: "create", id: sentOf(socket, 1).request, disposition: "accepted" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ inFlight: false, outcome: "accepted" }));
  manager.close();
});

it("a link drop after the result keeps the result; a missing snapshot retires the socket", () => {
  const { manager, socket, update } = fenced();
  expect(manager.savePreferences(CHOICE, at(1))).toBe("sent");
  socket.frame({ type: "result", operation: "preferences", id: sentOf(socket, 0).request, disposition: "stale" });
  socket.close();
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: "closed", saving: false, preferenceOutcome: "stale" }));
  manager.close();

  const next = fenced();
  expect(next.manager.savePreferences(CHOICE, at(1))).toBe("sent");
  next.socket.frame({ type: "result", operation: "preferences", id: sentOf(next.socket, 0).request, disposition: "accepted" });
  vi.advanceTimersByTime(5999);
  expect(next.socket.closes).toBe(0);
  vi.advanceTimersByTime(1);
  expect(next.socket.closes).toBe(1);
  expect(next.update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: false, preferenceOutcome: "accepted" }));
  next.manager.close();
});

it("T-U3: a save carries the revision of the snapshot it was built from, even when a newer one has arrived", () => {
  const { manager, socket, update } = fenced();
  // Revision 2 reaches the client, but the UI has not committed it: its handler still holds revision 1.
  socket.frame(saved(2, "en"));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ preferencesRevision: REV(2), botsRevision: REV(102) }));
  expect(manager.savePreferences(CHOICE, at(1))).toBe("sent");
  expect(sentOf(socket, 0).base).toBe(REV(1)); // never REV(2): the host answers stale instead of overwriting
  socket.frame({ type: "result", operation: "preferences", id: sentOf(socket, 0).request, disposition: "stale" });
  socket.frame(saved(2, "en"));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: false, preferenceOutcome: "stale" }));
  expect(manager.saveBots([], at(101))).toBe("sent");
  expect(sentOf(socket, 1)).toMatchObject({ type: "bots", base: REV(101) }); // never REV(102)
  manager.close();
});

it("a save built before a reconnect keeps its own base on the new socket", () => {
  const { manager, socket, sockets, update } = fenced();
  socket.close();
  vi.advanceTimersByTime(1);
  const second = sockets[1]!;
  second.frame(saved(7, "th"));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: "ready", preferencesRevision: REV(7), botsRevision: REV(107) }));
  // The payloads were rendered from the revision-1 snapshot of the dropped socket.
  expect(manager.savePreferences(CHOICE, at(1))).toBe("sent");
  expect(sentOf(second, 0).base).toBe(REV(1));
  second.frame({ type: "result", operation: "preferences", id: sentOf(second, 0).request, disposition: "stale" });
  second.frame(saved(7, "th"));
  expect(manager.saveBots([], at(101))).toBe("sent");
  expect(sentOf(second, 1)).toMatchObject({ type: "bots", base: REV(101) });
  manager.close();
});

it("two results before their snapshot are tracked apart: both outcomes survive and both writes release", () => {
  const { manager, socket, update } = fenced();
  expect(manager.savePreferences(CHOICE, at(1))).toBe("sent");
  socket.frame({ type: "result", operation: "preferences", id: sentOf(socket, 0).request, disposition: "accepted" });
  expect(manager.saveBots([], at(101))).toBe("sent");
  socket.frame({ type: "result", operation: "bots", id: sentOf(socket, 1).request, disposition: "denied" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: true, savingBots: true }));
  socket.frame(saved(2, "en"));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    saving: false, savingBots: false, preferenceOutcome: "accepted", botsOutcome: "denied",
  }));
  manager.close();
});

it("two results before their snapshot, then a drop: neither result is lost", () => {
  const { manager, socket, update } = fenced();
  expect(manager.savePreferences(CHOICE, at(1))).toBe("sent");
  socket.frame({ type: "result", operation: "preferences", id: sentOf(socket, 0).request, disposition: "stale" });
  expect(manager.saveBots([], at(101))).toBe("sent");
  socket.frame({ type: "result", operation: "bots", id: sentOf(socket, 1).request, disposition: "accepted" });
  socket.close();
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: false, savingBots: false, preferenceOutcome: "stale", botsOutcome: "accepted" }));
  manager.close();
});

it("another command's rejection does not disarm a save's snapshot watchdog", () => {
  const { manager, socket } = fenced();
  expect(manager.savePreferences(CHOICE, at(1))).toBe("sent");
  socket.frame({ type: "result", operation: "preferences", id: sentOf(socket, 0).request, disposition: "accepted" });
  vi.advanceTimersByTime(3000);
  expect(manager.saveBots([], at(101))).toBe("sent");
  socket.frame({ type: "rejected", reason: "busy" }); // the second command is refused; it must not clear the first deadline
  vi.advanceTimersByTime(2999);
  expect(socket.closes).toBe(0);
  vi.advanceTimersByTime(1);
  expect(socket.closes).toBe(1); // the first save's snapshot never came: 6 s after its own result
  manager.close();
});

it("another command's result does not extend a save's snapshot watchdog", () => {
  const { manager, socket } = fenced();
  expect(manager.savePreferences(CHOICE, at(1))).toBe("sent");
  socket.frame({ type: "result", operation: "preferences", id: sentOf(socket, 0).request, disposition: "accepted" });
  vi.advanceTimersByTime(3000);
  expect(manager.saveBots([], at(101))).toBe("sent");
  socket.frame({ type: "result", operation: "bots", id: sentOf(socket, 1).request, disposition: "accepted" });
  vi.advanceTimersByTime(3000);
  expect(socket.closes).toBe(1); // 6 s after the first result, not 6 s after the latest one
  manager.close();
});

// ---- #393: an unknown bots outcome carries the snapshot count it was reached at ----

it("#393: a link drop while a bots save is unanswered records the snapshot count it happened at", () => {
  const { manager, socket, update } = fenced();
  const bot = { id: "a-1", name: "Accounting bot", emoji: "🧾", folder: "~/Accounts", model: null };
  expect(manager.saveBots([bot], REV(101) as never)).toBe("sent");
  socket.close();
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ botsOutcome: "unknown", snapshotSeq: 1, botsUnknownAt: 1 }));
  manager.close();
});

it("#393: a wire `unknown` result is published with the snapshot that follows it, which is already after the unknown", () => {
  const { manager, socket, update } = fenced();
  const bot = { id: "a-1", name: "Accounting bot", emoji: "🧾", folder: "~/Accounts", model: null };
  manager.saveBots([bot], REV(101) as never);
  const { request } = sentOf(socket, 0);
  socket.frame({ type: "result", operation: "bots", id: request, disposition: "unknown" });
  socket.frame(saved(2));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ botsOutcome: "unknown", snapshotSeq: 2, botsUnknownAt: 1 }));
  manager.close();
});

it("#393: a wire `unknown` followed by a drop keeps its marker through the reconnect snapshot, and later bot writes go out", () => {
  const { manager, socket, sockets, update } = fenced();
  const bot = { id: "a-1", name: "Accounting bot", emoji: "🧾", folder: "~/Accounts", model: null };
  manager.saveBots([bot], REV(101) as never);
  socket.frame({ type: "result", operation: "bots", id: sentOf(socket, 0).request, disposition: "unknown" });
  socket.close();
  vi.advanceTimersByTime(1);
  sockets[1]!.frame(saved(2));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: "ready", botsOutcome: "unknown", snapshotSeq: 2, botsUnknownAt: 1 }));
  expect(manager.saveBots([bot], REV(102) as never)).toBe("sent");
  manager.close();
});

it("#393: sending a new bots write clears the previous write's unknown marker", () => {
  const { manager, socket, sockets, update } = fenced();
  const bot = { id: "a-1", name: "Accounting bot", emoji: "🧾", folder: "~/Accounts", model: null };
  manager.saveBots([bot], REV(101) as never);
  socket.close();
  vi.advanceTimersByTime(1);
  sockets[1]!.frame(saved(2));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ botsUnknownAt: 1 }));
  expect(manager.saveBots([bot], REV(102) as never)).toBe("sent");
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ savingBots: true, botsOutcome: null, botsUnknownAt: undefined }));
  manager.close();
});

// ---- #393: the same marker for a preferences save ----

it("#393: a link drop while a preferences save is unanswered records the snapshot count it happened at", () => {
  const { manager, socket, update } = fenced();
  expect(manager.savePreferences(CHOICE, at(1))).toBe("sent");
  socket.close();
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ preferenceOutcome: "unknown", snapshotSeq: 1, preferencesUnknownAt: 1 }));
  manager.close();
});

it("#393: a wire `unknown` preferences result is published with the snapshot after it, and says it was reached before that snapshot", () => {
  const { manager, socket, update } = fenced();
  manager.savePreferences(CHOICE, at(1));
  socket.frame({ type: "result", operation: "preferences", id: sentOf(socket, 0).request, disposition: "unknown" });
  socket.frame(saved(2));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ preferenceOutcome: "unknown", snapshotSeq: 2, preferencesUnknownAt: 1 }));
  manager.close();
});

it("#393: sending a new preferences write clears the previous unknown marker", () => {
  const { manager, socket, sockets, update } = fenced();
  manager.savePreferences(CHOICE, at(1));
  socket.close();
  vi.advanceTimersByTime(1);
  sockets[1]!.frame(saved(2));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ preferencesUnknownAt: 1 }));
  expect(manager.savePreferences(CHOICE, at(2))).toBe("sent");
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ saving: true, preferenceOutcome: null, preferencesUnknownAt: undefined }));
  manager.close();
});

// ---- #400: an accepted result says which snapshot count it was reached at ----

it("#400: an accepted preferences result whose snapshot never came is published as of the snapshot count it was reached at", () => {
  const { manager, socket, update } = fenced();
  manager.savePreferences(CHOICE, at(1));
  socket.frame({ type: "result", operation: "preferences", id: sentOf(socket, 0).request, disposition: "accepted" });
  socket.close(); // the link drops between the result and its snapshot
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ preferenceOutcome: "accepted", snapshotSeq: 1, preferencesResultAt: 1 }));
  manager.close();
});

it("#400: an accepted preferences result is published with the snapshot after it, and says it was reached before that snapshot", () => {
  const { manager, socket, update } = fenced();
  manager.savePreferences(CHOICE, at(1));
  socket.frame({ type: "result", operation: "preferences", id: sentOf(socket, 0).request, disposition: "accepted" });
  socket.frame(saved(2));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ preferenceOutcome: "accepted", snapshotSeq: 2, preferencesResultAt: 1 }));
  manager.close();
});
