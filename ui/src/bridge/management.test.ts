import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { REJECTED_REASONS, managementEvent, managementSocket, taskSocket } from "./management";

const initial = { task: "0000000000000001", request: null, phase: "ready" };
const next = { task: "0000000000000002", request: "001122aabbccddee", phase: "starting" };
const origin = { protocol: "http:", hostname: "127.0.0.1", port: "44125" };

describe("desktop management contract", () => {
  it("recognizes the server's bounded snapshot and rejection vocabulary", () => {
    const tasks = [initial, next];
    expect(managementEvent(JSON.stringify({ type: "snapshot", tasks }))).toEqual({
      type: "snapshot", tasks, startupFailures: [], recentFolders: [], sandboxChoice: false,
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
      type: "snapshot", tasks: event.tasks, startupFailures: [next.task], recentFolders: [], sandboxChoice: false,
    });
  });

  it("preserves two distinct failure IDs in producer order and rejects malformed histories", () => {
    const snapshot = { type: "snapshot", tasks: [] };
    const failed = [next.task, initial.task];
    expect(managementEvent(JSON.stringify({ ...snapshot, failed }))).toEqual({
      ...snapshot, startupFailures: failed, recentFolders: [], sandboxChoice: false,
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
    expect(managementEvent("x".repeat(16385))).toBeNull();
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

describe("task start options in the management contract", () => {
  const golden = (name: string) =>
    readFileSync(resolve(process.cwd(), `../contract/fixtures/management/${name}.json`), "utf8").trim();

  it("reads the shared snapshot and rejection fixtures", () => {
    expect(managementEvent(golden("snapshot_options"))).toEqual({
      type: "snapshot", tasks: [initial], startupFailures: [],
      recentFolders: ["~/Downloads", "~/Documents/shop"], sandboxChoice: true,
    });
    expect(managementEvent(golden("rejected_folder"))).toEqual({ type: "rejected", reason: "folder_missing" });
    expect(managementEvent(golden("rejected_confirm_required"))).toEqual({ type: "rejected", reason: "confirm_required" });
    expect(managementEvent(golden("rejected_sandbox_unavailable"))).toEqual({ type: "rejected", reason: "sandbox_unavailable" });
  });

  it("knows exactly the bridge's rejection reasons (shared list, drift guard)", () => {
    expect([...REJECTED_REASONS]).toEqual(JSON.parse(golden("rejected_reasons")));
  });

  it("accepts a snapshot with or without the new keys, alongside a startup failure", () => {
    const base = { type: "snapshot", tasks: [initial] };
    expect(managementEvent(JSON.stringify(base))).toMatchObject({ recentFolders: [], sandboxChoice: false });
    expect(managementEvent(JSON.stringify({ ...base, recent_folders: [] }))).toMatchObject({ recentFolders: [] });
    expect(managementEvent(JSON.stringify({ ...base, sandbox_choice: false }))).toMatchObject({ sandboxChoice: false });
    expect(managementEvent(JSON.stringify({ ...base, failed: initial.task, recent_folders: ["/w"], sandbox_choice: true })))
      .toEqual({ type: "snapshot", tasks: [initial], startupFailures: [initial.task], recentFolders: ["/w"], sandboxChoice: true });
  });

  it("rejects malformed recent folders or choice flags", () => {
    const base = { type: "snapshot", tasks: [] };
    for (const recent_folders of [
      ["1", "2", "3", "4", "5", "6"], [3], [""], ["x".repeat(1025)], ["/a\nb"], ["/\u202egpj"], ["/a\u200bb"],
      ["/\u061cx"], ["/\ufeffx"], ["/\u{e0041}x"], ["/\u0085x"], "~/a", null, {},
    ]) {
      expect(managementEvent(JSON.stringify({ ...base, recent_folders })), JSON.stringify(recent_folders)).toBeNull();
    }
    for (const sandbox_choice of ["true", 1, null]) {
      expect(managementEvent(JSON.stringify({ ...base, sandbox_choice }))).toBeNull();
    }
    expect(managementEvent(JSON.stringify({ ...base, recent_folders: [], extra: 1 }))).toBeNull();
  });

  it("accepts a worst-case snapshot up to the new size limit", () => {
    const recent_folders = Array.from({ length: 5 }, (_, i) => `/${i}${'\\"'.repeat(511)}`.slice(0, 1024));
    const raw = JSON.stringify({ type: "snapshot", tasks: [initial, next], recent_folders, sandbox_choice: true });
    expect(raw.length).toBeGreaterThan(10000);
    expect(managementEvent(raw)).toMatchObject({ recentFolders: recent_folders });
    const padded = `${JSON.stringify({ type: "snapshot", tasks: [] })}${" ".repeat(15000)}`;
    expect(managementEvent(padded)).not.toBeNull();
    expect(managementEvent(`${padded}${" ".repeat(16384 - padded.length + 1)}`)).toBeNull();
  });

  it("knows every rejection reason and no other", () => {
    for (const reason of REJECTED_REASONS) {
      expect(managementEvent(JSON.stringify({ type: "rejected", reason }))).toEqual({ type: "rejected", reason });
    }
    for (const reason of ["folder_gone", "ENOENT", "", null]) {
      expect(managementEvent(JSON.stringify({ type: "rejected", reason }))).toBeNull();
    }
  });
});
