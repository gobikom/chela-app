import { afterEach, describe, expect, it, vi } from "vitest";
import { hasNativePicker, pickFolder } from "./desktop";

const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
afterEach(() => { delete w.__TAURI_INTERNALS__; });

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
});
