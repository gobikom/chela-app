import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MAX_TAB } from "./attention-notify";
import { dismissPreferencesNotice, hasNativePicker, NOTIFICATION_CLICK, notifyAttention, notifyLang, onNotificationClick, pickerWait, PICKER_COOLDOWN_MS, pickFolder, resetPickerWait, saveChat, importChat, rereadChat, canRereadChat, forgetChat, preferencesNotice, restorePreferences, notifyTest, openNotificationSettings, recheckSetup } from "./desktop";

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

  it("sends only the closed purpose and language, never a title", async () => {
    const invoke = vi.fn().mockResolvedValue("/Users/a/shop");
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };
    expect(await pickFolder("bot_folder", "th")).toEqual({ kind: "picked", path: "/Users/a/shop" });
    expect(invoke).toHaveBeenCalledWith("pick_folder", { purpose: "bot_folder", lang: "th" });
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

describe("importChat and rereadChat (#352)", () => {
  it("asks the desktop and returns the text and the id; no path is ever in the result", async () => {
    const invoke = vi.fn().mockResolvedValue({ outcome: "picked", id: 4, text: "{}" });
    w.__TAURI_INTERNALS__ = { invoke };
    expect(await importChat()).toEqual({ outcome: "picked", id: 4, text: "{}" });
    expect(invoke).toHaveBeenCalledWith("import_chat");
    expect(await rereadChat(4)).toEqual({ outcome: "picked", id: 4, text: "{}" });
    expect(invoke).toHaveBeenLastCalledWith("reread_chat", { id: 4 });
    expect(canRereadChat()).toBe(true);
  });

  it("passes the closed outcomes through and treats anything odd as a failure", async () => {
    for (const outcome of ["cancelled", "too_large", "failed"] as const) {
      w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue({ outcome }) };
      expect(await importChat()).toEqual({ outcome });
    }
    for (const odd of [undefined, null, "picked", { outcome: "picked" }, { outcome: "other" }, { outcome: "picked", text: 5 }]) {
      w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(odd) };
      expect(await importChat()).toEqual({ outcome: "failed" });
    }
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue({ outcome: "picked", text: "x", id: -1 }) };
    expect(await importChat()).toEqual({ outcome: "picked", text: "x" });
  });

  it("a busy or cooling dialog is a quiet cancel; any other refusal is a failure", async () => {
    for (const code of ["picker_busy", "picker_cooling"]) {
      w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue(code) };
      expect(await importChat()).toEqual({ outcome: "cancelled" });
    }
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue("import_chat_failed") };
    expect(await importChat()).toEqual({ outcome: "failed" });
    expect(await rereadChat(1)).toEqual({ outcome: "failed" });
  });

  describe("on plain web", () => {
    const chooseWith = (files: unknown[] | null) => {
      const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
        expect(this.type).toBe("file");
        expect(this.accept).toBe(".jsonl");
        Object.defineProperty(this, "files", { value: files });
        this.dispatchEvent(new Event(files === null ? "cancel" : "change"));
      });
      return click;
    };
    afterEach(() => vi.restoreAllMocks());

    it("reads the chosen file's text, and has no Refresh", async () => {
      chooseWith([{ size: 5, text: async () => "hello" }]);
      expect(await importChat()).toEqual({ outcome: "picked", text: "hello" });
      expect(canRereadChat()).toBe(false);
      expect(await rereadChat(1)).toEqual({ outcome: "failed" });
    });

    it("is too_large over 64 MiB by its size, without reading it", async () => {
      const text = vi.fn(async () => "x");
      chooseWith([{ size: 64 * 1024 * 1024 + 1, text }]);
      expect(await importChat()).toEqual({ outcome: "too_large" });
      expect(text).not.toHaveBeenCalled();
    });

    it("accepts exactly 64 MiB", async () => {
      chooseWith([{ size: 64 * 1024 * 1024, text: async () => "ok" }]);
      expect(await importChat()).toEqual({ outcome: "picked", text: "ok" });
    });

    it("a new pick supersedes a pending one, which ends as cancelled", async () => {
      const handlers: HTMLInputElement[] = [];
      vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) { handlers.push(this); });
      const older = importChat();
      const newer = importChat();
      expect(await older).toEqual({ outcome: "cancelled" });
      expect(handlers).toHaveLength(2);
      Object.defineProperty(handlers[1]!, "files", { value: [{ size: 2, text: async () => "ok" }] });
      handlers[1]!.dispatchEvent(new Event("change"));
      expect(await newer).toEqual({ outcome: "picked", text: "ok" });
      // A late event on the older input changes nothing.
      handlers[0]!.dispatchEvent(new Event("cancel"));
    });

    it("a cancel, no file, or an unreadable file", async () => {
      chooseWith(null);
      expect(await importChat()).toEqual({ outcome: "cancelled" });
      vi.restoreAllMocks();
      chooseWith([]);
      expect(await importChat()).toEqual({ outcome: "cancelled" });
      vi.restoreAllMocks();
      chooseWith([{ size: 1, text: async () => { throw new Error("secret/path"); } }]);
      expect(await importChat()).toEqual({ outcome: "failed" });
    });
  });
});

describe("forgetChat (#352)", () => {
  afterEach(() => { delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__; });
  it("calls forget_chat with the id only, and never throws", async () => {
    const invoke = vi.fn(async () => undefined);
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };
    await forgetChat(4);
    expect(invoke).toHaveBeenCalledWith("forget_chat", { id: 4 });
    invoke.mockRejectedValueOnce("save_chat_failed");
    await expect(forgetChat(5)).resolves.toBeUndefined();
  });
  it("does nothing on plain web", async () => {
    await expect(forgetChat(4)).resolves.toBeUndefined();
  });
});

describe("settings notice, test notice and recheck bridge (#366)", () => {
  it("every command is absent or a quiet failure without IPC", async () => {
    expect(await preferencesNotice("get")).toBeNull();
    expect(await restorePreferences()).toEqual({ result: "restore_failed", record: null });
    expect(await notifyTest("en")).toBeNull();
    expect(await openNotificationSettings()).toBe(false);
    expect(await recheckSetup()).toBe("failed");
  });

  it("accepts only the closed answers of preferences_notice", async () => {
    for (const answer of ["none", "restorable", "no_copy", "unprotected", "not_saved"]) {
      const invoke = vi.fn().mockResolvedValue(answer);
      w.__TAURI_INTERNALS__ = { invoke };
      expect(await preferencesNotice("get")).toBe(answer);
      expect(invoke).toHaveBeenCalledWith("preferences_notice", { action: "get" });
    }
    for (const odd of ["restored", "/Users/a", 7, null, undefined]) {
      w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(odd) };
      expect(await preferencesNotice("get")).toBeNull();
    }
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue("notice_failed") };
    expect(await preferencesNotice("get")).toBeNull();
  });

  it("dismiss is done only on the explicit word; anything else, or a refusal, is dismiss_failed", async () => {
    expect(await dismissPreferencesNotice()).toBe("dismiss_failed"); // no IPC
    const invoke = vi.fn().mockResolvedValue("dismissed");
    w.__TAURI_INTERNALS__ = { invoke };
    expect(await dismissPreferencesNotice()).toBe("dismissed");
    expect(invoke).toHaveBeenCalledWith("preferences_notice", { action: "dismiss" });
    for (const odd of ["dismiss_failed", "none", "/Users/a", 7, null]) {
      w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(odd) };
      expect(await dismissPreferencesNotice()).toBe("dismiss_failed");
    }
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue("notice_failed") };
    expect(await dismissPreferencesNotice()).toBe("dismiss_failed");
  });

  it("restore carries the restored record; a bare word, an unknown result or a malformed record is restore_failed", async () => {
    const reply = { result: "restored", preferences: { language: "th", sandbox: "read-only", model: null, theme: "light", text_size: null, notifications: true }, bots: [{ id: "one", name: "One", emoji: "🤖", folder: "/work/one", model: null }] };
    const invoke = vi.fn().mockResolvedValue(reply);
    w.__TAURI_INTERNALS__ = { invoke };
    expect(await restorePreferences()).toEqual({
      result: "restored",
      record: { language: "th", sandbox: "read-only", model: null, theme: "light", textSize: null, notifications: true, bots: reply.bots },
    });
    expect(invoke).toHaveBeenCalledWith("preferences_notice", { action: "restore" });
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue({ ...reply, result: "restored_not_saved" }) };
    expect((await restorePreferences()).result).toBe("restored_not_saved");
    const failed = { result: "restore_failed", record: null };
    for (const odd of ["restore_failed", "restored", "restorable", { ...reply, result: "restore_failed" }, { ...reply, result: "/Users/a" },
      { ...reply, preferences: { ...reply.preferences, language: "fr" } }, { ...reply, preferences: { language: "th" } }, { ...reply, bots: "x" }, { ...reply, bots: null }, null, 7]) {
      w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(odd) };
      expect(await restorePreferences()).toEqual(failed);
    }
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue("x") };
    expect(await restorePreferences()).toEqual(failed);
  });

  it("notify_test: only an explicit closed word counts; everything else shows nothing", async () => {
    const invoke = vi.fn().mockResolvedValue("attempted_settings");
    w.__TAURI_INTERNALS__ = { invoke };
    expect(await notifyTest("ja")).toEqual({ outcome: "attempted", settings: true });
    expect(invoke).toHaveBeenCalledWith("notify_test", { lang: "ja" });
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue("attempted") };
    expect(await notifyTest("en")).toEqual({ outcome: "attempted", settings: false });
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue("unavailable") };
    expect(await notifyTest("en")).toEqual({ outcome: "unavailable" });
    // A resolved value that is not one of the words (an old host's boolean, nothing, a stray string) is not a success.
    for (const odd of [true, false, undefined, null, "sent", "/Users/a", 1]) {
      w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(odd) };
      expect(await notifyTest("en")).toBeNull();
    }
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue("notify_failed") };
    expect(await notifyTest("en")).toBeNull();
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue("notify_not_shown") };
    expect(await notifyTest("en")).toBeNull();
  });

  it("open_notification_settings and recheck_setup report only closed results", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    w.__TAURI_INTERNALS__ = { invoke };
    expect(await openNotificationSettings()).toBe(true);
    expect(invoke).toHaveBeenCalledWith("open_notification_settings");
    expect(await recheckSetup()).toBe("ok");
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue("open_failed") };
    expect(await openNotificationSettings()).toBe(false);
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue("busy") };
    expect(await recheckSetup()).toBe("busy");
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue("failed") };
    expect(await recheckSetup()).toBe("failed");
  });
});
