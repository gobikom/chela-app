import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MAX_TAB } from "./attention-notify";
import { hasNativePicker, NOTIFICATION_CLICK, notifyAttention, notifyLang, onNotificationClick, pickerWait, PICKER_COOLDOWN_MS, pickFolder, resetPickerWait, saveChat } from "./desktop";

const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
afterEach(() => { delete w.__TAURI_INTERNALS__; resetPickerWait(); });

describe("native picker bridge", () => {
  it("is absent without IPC and never pretends a pick", async () => {
    expect(hasNativePicker()).toBe(false);
    expect(await pickFolder()).toEqual({ kind: "failed" });
  });

  it("is absent when the IPC object has no invoke function", () => {
    w.__TAURI_INTERNALS__ = { invoke: "nope" };
    expect(hasNativePicker()).toBe(false);
  });

  it("invokes pick_folder and returns the path", async () => {
    const invoke = vi.fn().mockResolvedValue("/Users/a/shop");
    w.__TAURI_INTERNALS__ = { invoke };
    expect(hasNativePicker()).toBe(true);
    expect(await pickFolder()).toEqual({ kind: "picked", path: "/Users/a/shop" });
    expect(invoke).toHaveBeenCalledWith("pick_folder");
  });

  it("null is a cancel", async () => {
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(null) };
    expect(await pickFolder()).toEqual({ kind: "cancelled" });
  });

  it("odd values and errors are a failure, not a cancel", async () => {
    for (const result of [undefined, "", 7, {}]) {
      w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(result) };
      expect(await pickFolder()).toEqual({ kind: "failed" });
    }
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue("picker_failed") };
    expect(await pickFolder()).toEqual({ kind: "failed" });
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue(new Error("Command pick_folder not allowed by ACL")) };
    expect(await pickFolder()).toEqual({ kind: "failed" });
  });

  it("#242: the desktop's 'not now' codes are a wait, not a failure or a cancel", async () => {
    for (const code of ["picker_cooling", "picker_busy"]) {
      w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue(code) };
      expect(await pickFolder()).toEqual({ kind: "wait" });
    }
  });

  it("#242: every return starts the cooldown; nothing before the first pick", async () => {
    expect(pickerWait()).toBe(0);
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(null) };
    const before = Date.now();
    await pickFolder();
    expect(pickerWait(before)).toBeGreaterThan(0);
    expect(pickerWait(Date.now() + PICKER_COOLDOWN_MS)).toBe(0);
  });

  it("mirrors the desktop's picker cooldown and refusal codes", () => {
    const rust = readFileSync(resolve(process.cwd(), "..", "desktop/src-tauri/src/picker.rs"), "utf8");
    expect(rust).toContain(`COOLDOWN: Duration = Duration::from_millis(${PICKER_COOLDOWN_MS});`);
    expect(rust).toContain('pub const COOLING: &str = "picker_cooling";');
    expect(rust).toContain('pub const BUSY: &str = "picker_busy";');
  });
});

describe("background notifications (#277)", () => {
  it("sends only the kind, number and language, and returns the id", async () => {
    const invoke = vi.fn().mockResolvedValue(3);
    w.__TAURI_INTERNALS__ = { invoke };
    expect(await notifyAttention("approval", 2, "th")).toBe(3);
    expect(invoke).toHaveBeenCalledWith("notify_attention", { kind: "approval", number: 2, lang: "th" });
  });

  it("is null without IPC, on any refusal, and for anything but a positive integer id", async () => {
    expect(await notifyAttention("reply", 1, "en")).toBeNull();
    for (const result of [null, undefined, 0, -1, 1.5, "3", {}]) {
      w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(result) };
      expect(await notifyAttention("reply", 1, "en")).toBeNull();
    }
    for (const error of ["notify_not_shown", "notify_failed", new Error("not allowed by ACL")]) {
      w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue(error) };
      expect(await notifyAttention("reply", 1, "en")).toBeNull();
    }
  });

  it("picks Thai for a Thai page and English for every other language", () => {
    expect(notifyLang("th")).toBe("th");
    expect(notifyLang("th-TH")).toBe("th");
    expect(notifyLang("ja")).toBe("ja");
    expect(notifyLang("ja-JP")).toBe("ja");
    expect(notifyLang("zh-Hans")).toBe("zh_hans");
    for (const other of ["en", "tha", "jav", "zhx", "", undefined]) expect(notifyLang(other)).toBe("en");
  });

  it("passes a clicked notification's id on, and ignores any other detail", () => {
    const seen: number[] = [];
    const off = onNotificationClick((id) => seen.push(id));
    for (const detail of [7, "7", 0, -2, 1.5, null, { id: 7 }, Number.MAX_SAFE_INTEGER + 1]) {
      window.dispatchEvent(new CustomEvent(NOTIFICATION_CLICK, { detail }));
    }
    expect(seen).toEqual([7]);
    off();
    window.dispatchEvent(new CustomEvent(NOTIFICATION_CLICK, { detail: 8 }));
    expect(seen).toEqual([7]);
  });

  it("mirrors the desktop's click event and highest tab number", () => {
    const rust = readFileSync(resolve(process.cwd(), "..", "desktop/src-tauri/src/notify.rs"), "utf8");
    expect(rust).toContain(`CLICK_EVENT: &str = "${NOTIFICATION_CLICK}";`);
    expect(rust).toContain(`MAX_TAB: u8 = ${MAX_TAB};`);
  });
});

describe("saveChat (#346)", () => {
  it("asks the desktop with only the text and the number, and maps the closed outcomes", async () => {
    const invoke = vi.fn().mockResolvedValue("saved");
    w.__TAURI_INTERNALS__ = { invoke };
    expect(await saveChat("# Task 2", 2)).toBe("saved");
    expect(invoke).toHaveBeenCalledWith("save_chat", { markdown: "# Task 2", number: 2 });
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue("cancelled") };
    expect(await saveChat("x", 1)).toBe("cancelled");
    for (const odd of ["failed", "", 7, null, undefined, "/tmp/x.md"]) {
      w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(odd) };
      expect(await saveChat("x", 1)).toBe("failed");
    }
  });

  it("a refusal is a failure, never shown", async () => {
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue("save_chat_too_large") };
    expect(await saveChat("x", 1)).toBe("failed");
  });

  it("another dialog open or the cooldown is a quiet cancel, not a failure", async () => {
    for (const code of ["picker_busy", "picker_cooling"]) {
      w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue(code) };
      expect(await saveChat("x", 1)).toBe("cancelled");
    }
  });

  it("falls back to a Blob download with the same default name on plain web", async () => {
    const created: Blob[] = [];
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: (b: Blob) => { created.push(b); return "blob:x"; }, revokeObjectURL: revoke });
    let name = "";
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { name = this.download; });
    vi.useFakeTimers();
    expect(await saveChat("# Task 4\n", 4)).toBe("saved");
    expect(revoke).not.toHaveBeenCalled();
    vi.runAllTimers();
    vi.useRealTimers();
    expect(name).toMatch(/^chela-task-4-\d{4}-\d{2}-\d{2}\.md$/);
    expect(click).toHaveBeenCalledTimes(1);
    expect(await created[0]!.text()).toBe("# Task 4\n");
    expect(revoke).toHaveBeenCalledWith("blob:x");
    click.mockRestore();
  });
});
