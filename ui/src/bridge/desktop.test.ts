import { afterEach, describe, expect, it, vi } from "vitest";
import { hasNativePicker, pickFolder } from "./desktop";

const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
afterEach(() => { delete w.__TAURI_INTERNALS__; });

describe("native picker bridge", () => {
  it("is absent without IPC and returns null", async () => {
    expect(hasNativePicker()).toBe(false);
    expect(await pickFolder()).toBeNull();
  });

  it("invokes pick_folder and returns the path", async () => {
    const invoke = vi.fn().mockResolvedValue("/Users/a/shop");
    w.__TAURI_INTERNALS__ = { invoke };
    expect(hasNativePicker()).toBe(true);
    expect(await pickFolder()).toBe("/Users/a/shop");
    expect(invoke).toHaveBeenCalledWith("pick_folder");
  });

  it("maps cancel, odd values and errors to null", async () => {
    for (const result of [null, undefined, "", 7]) {
      w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(result) };
      expect(await pickFolder()).toBeNull();
    }
    w.__TAURI_INTERNALS__ = { invoke: vi.fn().mockRejectedValue(new Error("denied")) };
    expect(await pickFolder()).toBeNull();
  });
});
