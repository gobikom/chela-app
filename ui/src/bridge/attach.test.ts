import { afterEach, describe, expect, it, vi } from "vitest";
import { attachFiles, FILE_DRAG, onFileDrag } from "./attach";

type Host = { __TAURI_INTERNALS__?: unknown };
const host = (invoke: (command: string, args?: unknown) => Promise<unknown>) => { (window as unknown as Host).__TAURI_INTERNALS__ = { invoke }; };
afterEach(() => { delete (window as unknown as Host).__TAURI_INTERNALS__; });

describe("attachFiles", () => {
  it("asks the desktop with the folder and the source, never a path of its own", async () => {
    const invoke = vi.fn(async () => ({ files: [{ name: "a.txt", nameOnly: false }], pictures: 1, outside: 2, unusable: 3, over: 4 }));
    host(invoke);
    await expect(attachFiles("~/Work", "drop")).resolves.toEqual({ kind: "found", files: [{ name: "a.txt", nameOnly: false }], pictures: 1, outside: 2, unusable: 3, over: 4 });
    expect(invoke).toHaveBeenCalledWith("attach_files", { folder: "~/Work", source: "drop" });
  });

  it("reads a closed dialog, a busy dialog and anything else apart", async () => {
    host(async () => null);
    await expect(attachFiles("~/Work", "dialog")).resolves.toEqual({ kind: "cancelled" });
    for (const code of ["picker_busy", "picker_cooling"]) {
      host(async () => { throw code; });
      await expect(attachFiles("~/Work", "dialog")).resolves.toEqual({ kind: "wait" });
    }
    host(async () => { throw "attach_failed"; });
    await expect(attachFiles("~/Work", "dialog")).resolves.toEqual({ kind: "failed" });
  });

  it("keeps a folder refusal's own code", async () => {
    for (const code of ["folder_shared", "folder_missing", "folder_unavailable"]) {
      host(async () => { throw code; });
      await expect(attachFiles("~/Work", "dialog")).resolves.toEqual({ kind: "folder", code });
    }
  });

  it.each([undefined, {}, { files: "a", pictures: 0, outside: 0, unusable: 0 }, { files: [{ name: "" }], pictures: 0, outside: 0, unusable: 0 }, { files: [], pictures: -1, outside: 0, unusable: 0, over: 0 }, { files: [], pictures: 0, outside: 0, unusable: 0 }])(
    "refuses an answer of another shape: %j", async (answer) => {
      host(async () => answer);
      await expect(attachFiles("~/Work", "dialog")).resolves.toEqual({ kind: "failed" });
    });

  it("fails without a desktop", async () => {
    await expect(attachFiles("~/Work", "dialog")).resolves.toEqual({ kind: "failed" });
  });

  it("hears only the desktop's three drag words", () => {
    const heard: string[] = [];
    const stop = onFileDrag((what) => heard.push(what));
    for (const detail of ["enter", "other", 1, "drop", "leave"]) window.dispatchEvent(new CustomEvent(FILE_DRAG, { detail }));
    stop();
    window.dispatchEvent(new CustomEvent(FILE_DRAG, { detail: "enter" }));
    expect(heard).toEqual(["enter", "drop", "leave"]);
  });
});
