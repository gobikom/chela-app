import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { hasNativePicker, pickerWait, PICKER_COOLDOWN_MS, pickFolder, resetPickerWait } from "./desktop";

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
