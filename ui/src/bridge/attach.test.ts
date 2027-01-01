import { afterEach, describe, expect, it, vi } from "vitest";
import { attachFiles, clipboardFiles, FILE_DRAG, onFileDrag, picturePreview, type AttachRequest } from "./attach";

type Host = { __TAURI_INTERNALS__?: unknown };
const host = (invoke: (command: string, args?: unknown) => Promise<unknown>) => { (window as unknown as Host).__TAURI_INTERNALS__ = { invoke }; };
const draft = `draft:${"a".repeat(32)}`;
const task = `task:${"b".repeat(16)}`;
const id = "c".repeat(32);
const pendingId = "pending-0000000000000001";
const picture = { name: "diagram.png", nameOnly: false, id, size: 200, preview: true, width: 12, height: 18 };
const found = { files: [], pending: [], pictures: 0, outside: 0, unusable: 0, over: 0 };
const dialog = { op: "dialog", folder: "~/Work" } as const;
afterEach(() => { delete (window as unknown as Host).__TAURI_INTERNALS__; vi.unstubAllGlobals(); });

describe("clipboardFiles", () => {
  const image = new File(["image"], "screen.png", { type: "image/png" });
  const document = new File(["notes"], "notes.md", { type: "text/markdown" });
  const clipboard = (text: string, file = image, items = false) => ({
    files: items ? [] : [file], items: items ? [{ kind: "file", type: file.type, getAsFile: () => file }] : [],
    getData: (type: string) => type === "text/plain" ? text : type === "text/html" ? "<img>" : "",
  }) as unknown as DataTransfer;

  it("leaves non-empty plain text (including whitespace) native", () => {
    expect(clipboardFiles(clipboard("caption"))).toEqual([]);
    expect(clipboardFiles(clipboard(" "))).toEqual([]);
  });

  it("accepts HTML plus a picture, and a non-picture in clipboard items", () => {
    expect(clipboardFiles(clipboard(""))).toEqual([image]);
    expect(clipboardFiles(clipboard("", document, true))).toEqual([document]);
  });

  it("reads all files in order and falls back to file items without adding duplicates", () => {
    const fileItems = [document, image].map((file) => ({ kind: "file", getAsFile: () => file }));
    const data = { ...clipboard(""), files: [image, document], items: fileItems } as unknown as DataTransfer;
    expect(clipboardFiles(data)).toEqual([image, document]);
    expect(clipboardFiles({ ...data, files: [] } as unknown as DataTransfer)).toEqual([document, image]);
  });
});

describe("attachFiles", () => {
  it("sends the exact nested desktop command, without paths or extra fields", async () => {
    const invoke = vi.fn(async () => found);
    host(invoke);
    const requests: [string, AttachRequest][] = [[draft, dialog], [task, { op: "drop" }],
      [draft, { op: "confirm", id: pendingId }], [task, { op: "discard", id: pendingId }],
      [task, { op: "remove", id }], [draft, { op: "clear" }]];
    for (const [scope, request] of requests) {
      await expect(attachFiles(scope, request)).resolves.toEqual({ kind: "found", ...found });
      expect(invoke).toHaveBeenLastCalledWith("attach_files", { scope, request });
    }
  });

  it("sends paste as a raw ArrayBuffer with scoped headers", async () => {
    const invoke = vi.fn(async () => found);
    host(invoke);
    const bytes = Uint8Array.of(1, 255).buffer;
    await expect(attachFiles(draft, { op: "paste", bytes, folder: "~/My Work", name: "a#.txt" })).resolves.toEqual({ kind: "found", ...found });
    expect(invoke).toHaveBeenLastCalledWith("attach_files", bytes, { headers: {
      "X-Chela-Attachment-Scope": draft, "X-Chela-Attachment-Folder": "~%2FMy%20Work", "X-Chela-Attachment-Name": "a%23.txt",
    } });
    await attachFiles(task, { op: "paste", bytes });
    expect(invoke).toHaveBeenLastCalledWith("attach_files", bytes, { headers: { "X-Chela-Attachment-Scope": task } });
  });

  it("keeps only display metadata and does not treat pending snapshots as finalized", async () => {
    const name = { name: "notes.txt", nameOnly: false, size: 3072 };
    const pending = { ...name, id: pendingId, preview: false };
    host(async () => ({ ...found, files: [name, { ...picture, path: "/private/file.png", bytes: "not UI metadata", gone: true }], pending: [pending] }));
    await expect(attachFiles(draft, dialog)).resolves.toEqual({ kind: "found", ...found, files: [name, picture], pending: [pending] });
  });

  it.each([{ id: "/local/path" }, { id: pendingId }, { width: 0 }, { height: 1.2 }, { size: -1 }, { preview: null }])("rejects invalid image metadata (%j)", async (extra) => {
    host(async () => ({ ...found, files: [{ ...picture, ...extra }] }));
    await expect(attachFiles(draft, dialog)).resolves.toEqual({ kind: "failed" });
  });

  it.each([undefined, {}, { ...found, files: "a" }, { ...found, files: [{ name: "" }] },
    { ...found, pictures: -1 }, { ...found, pending: undefined }, { ...found, pending: [picture] },
    { ...found, pending: [{ ...picture, id: pendingId }] }])("refuses an answer of another shape: %j", async (answer) => {
    host(async () => answer);
    await expect(attachFiles(draft, dialog)).resolves.toEqual({ kind: "failed" });
  });

  it("distinguishes cancellations, busy dialogs, folder refusals, and failures", async () => {
    host(async () => null);
    await expect(attachFiles(draft, dialog)).resolves.toEqual({ kind: "cancelled" });
    for (const code of ["picker_busy", "picker_cooling"]) {
      host(async () => { throw code; });
      await expect(attachFiles(draft, dialog)).resolves.toEqual({ kind: "wait" });
    }
    for (const code of ["folder_shared", "folder_missing", "folder_unavailable"]) {
      host(async () => { throw code; });
      await expect(attachFiles(draft, dialog)).resolves.toEqual({ kind: "folder", code });
    }
    host(async () => { throw "attach_failed"; });
    await expect(attachFiles(draft, dialog)).resolves.toEqual({ kind: "failed" });
  });

  it("only maps the exact host expiry code on pending operations", async () => {
    host(async () => { throw "attach_pending_expired"; });
    await expect(attachFiles(draft, { op: "confirm", id: pendingId })).resolves.toEqual({ kind: "pending_expired" });
    await expect(attachFiles(draft, { op: "discard", id: pendingId })).resolves.toEqual({ kind: "pending_expired" });
    await expect(attachFiles(draft, { op: "remove", id })).resolves.toEqual({ kind: "failed" });

    for (const error of ["attach_failed", new Error("attach_pending_expired")]) {
      host(async () => { throw error; });
      await expect(attachFiles(draft, { op: "confirm", id: pendingId })).resolves.toEqual({ kind: "failed" });
    }
  });

  it("fails without a desktop", async () => {
    await expect(attachFiles(draft, dialog)).resolves.toEqual({ kind: "failed" });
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

describe("picturePreview", () => {
  it("uses the bearer only in the session request, then returns a relative image route", async () => {
    const fetch = vi.fn(async () => ({ status: 204 }));
    vi.stubGlobal("fetch", fetch);
    await expect(picturePreview(id, "launch-token")).resolves.toBe(`/prompt-picture/${id}`);
    expect(fetch).toHaveBeenCalledWith("/prompt-picture/session", expect.objectContaining({ method: "POST", headers: { Authorization: "Bearer launch-token" }, credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store" }));
  });

  it("rejects unsafe IDs and does not open a preview on a rejected session", async () => {
    const fetch = vi.fn(async () => ({ status: 401 }));
    vi.stubGlobal("fetch", fetch);
    await expect(picturePreview(pendingId, "token")).resolves.toBeNull();
    await expect(picturePreview("../session", "token")).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    await expect(picturePreview(id, "token")).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
