import { describe, expect, it } from "vitest";
import { managementEvent, managementSocket, taskSocket } from "./management";

const initial = { task: "0000000000000001", request: null, phase: "ready" };
const next = { task: "0000000000000002", request: "001122aabbccddee", phase: "starting" };
const origin = { protocol: "http:", hostname: "127.0.0.1", port: "44125" };

describe("desktop management contract", () => {
  it("recognizes the server's bounded snapshot and rejection vocabulary", () => {
    const tasks = [initial, next];
    expect(managementEvent(JSON.stringify({ type: "snapshot", tasks }))).toEqual({
      type: "snapshot", tasks, startupFailures: [],
    });
    expect(managementEvent('{"type":"rejected","reason":"busy"}')).toEqual({
      type: "rejected", reason: "busy",
    });
    const unknown = { type: "result", operation: "close", id: initial.task, disposition: "unknown" };
    expect(managementEvent(JSON.stringify(unknown))).toEqual(unknown);
    expect(managementEvent(JSON.stringify({ ...unknown, disposition: "external-error" }))).toBeNull();
  });

  it("keeps the startup failure and unresolved exit on the same owned task", () => {
    const event = {
      type: "snapshot",
      tasks: [initial, { ...next, phase: "failed_unconfirmed" }],
      failed: next.task,
    };
    expect(managementEvent(JSON.stringify(event))).toEqual({
      type: "snapshot", tasks: event.tasks, startupFailures: [next.task],
    });
  });

  it("preserves two distinct failure IDs in producer order and rejects malformed histories", () => {
    const snapshot = { type: "snapshot", tasks: [] };
    const failed = [next.task, initial.task];
    expect(managementEvent(JSON.stringify({ ...snapshot, failed }))).toEqual({
      ...snapshot, startupFailures: failed,
    });
    for (const invalid of [[], [next.task], [next.task, next.task], [...failed, "0000000000000003"],
      [next.task, "bad-id"], null]) {
      expect(managementEvent(JSON.stringify({ ...snapshot, failed: invalid }))).toBeNull();
    }
  });

  it("rejects a foreign destination, duplicate ID, overflow or unknown state", () => {
    for (const tasks of [
      [{ ...initial, task: "ws://elsewhere.invalid/ws" }],
      [{ ...initial, url: "ws://elsewhere.invalid/ws" }],
      [initial, initial],
      [initial, next, { ...next, task: "0000000000000003" }],
      [{ ...initial, phase: "show-untrusted-text" }],
      [{ ...initial, request: "not-an-id" }],
    ]) {
      expect(managementEvent(JSON.stringify({ type: "snapshot", tasks }))).toBeNull();
    }
    expect(managementEvent("x".repeat(1025))).toBeNull();
  });

  it("builds URLs only from a loopback browser origin and validated selector", () => {
    expect(managementSocket(origin)).toBe("ws://127.0.0.1:44125/manage");
    expect(taskSocket(next.task, origin)).toBe("ws://127.0.0.1:44125/task/0000000000000002/ws");
    expect(taskSocket("0000000000000002\n", origin)).toBeNull();
    expect(taskSocket("ws://elsewhere.invalid", origin)).toBeNull();
    expect(managementSocket({ ...origin, hostname: "elsewhere.invalid" })).toBeNull();
    expect(managementSocket({ ...origin, port: "65536" })).toBeNull();
  });
});
