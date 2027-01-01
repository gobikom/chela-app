import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import en from "../i18n/en.json";
import { FILE_DRAG } from "../bridge/attach";
import { AttachButton, AttachNotices, DropOverlay, FileChips, NO_ATTACHMENTS, useAttachments, type Attachments } from "./AttachFiles";
import { FieldArea } from "../ui/Field";

const scope = `draft:${"a".repeat(32)}`;
const picture = { name: "diagram.png", nameOnly: false, id: "b".repeat(32), size: 4, width: 12, height: 10, preview: true };
const pendingText = { name: "outside.txt", nameOnly: false, size: 59, id: "pending-0000000000000001", preview: false };
type Host = { __TAURI_INTERNALS__?: unknown };
const found = (...names: string[]) => ({ files: names.map((name) => ({ name, nameOnly: false })), pending: [], pictures: 0, outside: 0, unusable: 0, over: 0 });
function host(invoke: (command: string, args: { scope: string; request: { op: string; id?: string } }) => Promise<unknown>) {
  const spy = vi.fn(invoke);
  (window as unknown as Host).__TAURI_INTERNALS__ = { invoke: spy };
  return spy;
}
afterEach(() => { delete (window as unknown as Host).__TAURI_INTERNALS__; vi.unstubAllGlobals(); });

function Harness({ folder, active = true, disabled = false, imageSupport, initial = NO_ATTACHMENTS }: {
  folder: string | null; active?: boolean; disabled?: boolean; imageSupport?: boolean; initial?: Attachments;
}) {
  const [value, setValue] = useState<Attachments>(initial);
  const attach = useAttachments({ folder, value, onChange: setValue, active, disabled, scope, imageSupport, previewToken: "launch-token" });
  return <div data-composer><DropOverlay attach={attach} /><AttachNotices attach={attach} /><FileChips attach={attach} /><AttachButton attach={attach} />
    {attach.available && <><FieldArea aria-label="Message" onPaste={attach.paste} /><button type="button" disabled={attach.blocked} onClick={() => { attach.forget(); setValue(NO_ATTACHMENTS); }}>Sent</button></>}
  </div>;
}
const add = () => screen.getByRole("button", { name: "Add files" });
const drag = (detail: string) => act(() => { window.dispatchEvent(new CustomEvent(FILE_DRAG, { detail })); });

describe("Add files", () => {
  it("adds an outside picture immediately without a dialog", async () => {
    const invoke = host(async () => ({ ...found(), files: [picture] }));
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    await screen.findByRole("button", { name: "Remove diagram.png" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("asks only for outside text and names the files (mixed: %s)", async (mixed) => {
    const outside = { name: pendingText.name, nameOnly: false, size: pendingText.size };
    const invoke = host(async (_command, { request }) => request.op === "dialog" ? { ...found(), files: mixed ? [picture] : [], pending: [pendingText] }
      : request.op === "confirm" ? { ...found(), files: [outside] } : found());
    render(<Harness folder="~/Work" />);
    const field = screen.getByRole("textbox", { name: "Message" });
    field.focus();
    fireEvent.click(add());
    const question = await screen.findByRole("region", { name: "Add outside.txt from outside this task's folder?" });
    const decline = within(question).getByRole("button", { name: "Cancel" });
    expect(field).toHaveFocus();
    expect(question).toHaveAccessibleDescription(en["attach.outside_confirm_body_one"]);
    expect(question.querySelector("bdi")).toHaveTextContent("outside.txt");
    expect(question).not.toHaveTextContent("diagram.png");
    expect(question.closest("[data-composer]")).toContainElement(field);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(question.closest("[data-composer]")?.querySelectorAll("[data-outside-announcement][role=status]")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Sent" })).toBeDisabled();
    expect(!!document.querySelector('[data-attached] [title="diagram.png"]')).toBe(mixed);
    expect(invoke).toHaveBeenCalledTimes(1);
    if (mixed) {
      decline.focus();
      fireEvent.keyDown(decline, { key: "Escape" });
    } else fireEvent.click(decline);
    expect(field).toHaveFocus();
    expect(question).not.toBeInTheDocument();
    expect(invoke).toHaveBeenLastCalledWith("attach_files", { scope, request: { op: "discard", id: pendingText.id } });
    expect(screen.queryByRole("button", { name: "Remove outside.txt" })).toBeNull();
    fireEvent.click(add());
    const accept = await screen.findByRole("button", { name: "Add file" });
    accept.focus();
    fireEvent.click(accept);
    expect(field).toHaveFocus();
    await screen.findByRole("button", { name: "Remove outside.txt" });
    expect(invoke).toHaveBeenLastCalledWith("attach_files", { scope, request: { op: "confirm", id: pendingText.id } });
  });

  it.each([false, true])("pastes the file even with HTML present, but plain text wins (picture: %s)", async (image) => {
    const invoke = host(async () => image ? { ...found(), files: [picture] } : { ...found(), pending: [pendingText] });
    render(<Harness folder="~/Work" />);
    const bytes = Uint8Array.of(1, 2, 3, 4).buffer;
    const file = { name: image ? "" : pendingText.name, size: 4, arrayBuffer: async () => bytes };
    const field = screen.getByRole("textbox", { name: "Message" });
    expect(fireEvent.paste(field, { clipboardData: { files: [file], getData: (type: string) => type === "text/plain" ? "caption" : "" } })).toBe(true);
    expect(invoke).not.toHaveBeenCalled();
    expect(fireEvent.paste(field, { clipboardData: { files: [file], getData: (type: string) => type === "text/html" ? "<img>" : "" } })).toBe(false);
    if (image) {
      await screen.findByRole("button", { name: "Remove diagram.png" });
      expect(screen.queryByRole("dialog")).toBeNull();
    } else {
      expect(await screen.findByRole("region", { name: "Add outside.txt from outside this task's folder?" })).toHaveTextContent(pendingText.name);
      expect(screen.queryByRole("button", { name: "Remove outside.txt" })).toBeNull();
    }
    expect(invoke).toHaveBeenCalledWith("attach_files", bytes, { headers: {
      "X-Chela-Attachment-Scope": scope, "X-Chela-Attachment-Folder": "~%2FWork",
      ...(!image && { "X-Chela-Attachment-Name": pendingText.name }),
    } });
  });

  it("asks once for an ordered paste, stages at most ten entries, and reports skipped files", async () => {
    const second = { ...pendingText, name: "second.txt", id: "pending-0000000000000002" };
    const pasted: number[] = [];
    const invoke = host(async (_command, args) => {
      if (args instanceof ArrayBuffer) {
        const index = new Uint8Array(args)[0]!;
        pasted.push(index);
        if (index === 0 || index === 2) return { ...found(), pending: [index === 0 ? pendingText : second] };
        if (index === 1) return { ...found(), files: [picture] };
        return found(`file-${index}.txt`);
      }
      return found(args.request.id === pendingText.id ? pendingText.name : second.name);
    });
    render(<Harness folder="~/Work" />);
    const field = screen.getByRole("textbox", { name: "Message" });
    const files = Array.from({ length: 12 }, (_, index) => ({ name: `file-${index}.txt`, size: index === 3 ? 0 : 1, arrayBuffer: async () => Uint8Array.of(index).buffer }));
    field.focus();
    expect(fireEvent.paste(field, { clipboardData: { files, getData: () => "" } })).toBe(false);
    const question = await screen.findByRole("region", { name: "Add 2 files from outside this task's folder?" });
    expect(field).toHaveFocus();
    expect(within(question).getAllByRole("listitem").map((item) => item.querySelector("bdi")?.getAttribute("title"))).toEqual([pendingText.name, second.name]);
    expect(pasted).toEqual([0, 1, 2, 4, 5, 6, 7, 8, 9]);
    expect(document.querySelector('[data-attach-notice="unsupported"]')).toBeInTheDocument();
    expect(document.querySelector('[data-attach-notice="limit"]')).toBeInTheDocument();
    fireEvent.click(within(question).getByRole("button", { name: "Add files" }));
    await screen.findByRole("button", { name: "Remove second.txt" });
    expect([...document.querySelectorAll("[data-attached] bdi")].map((node) => node.getAttribute("title"))).toEqual([
      pendingText.name, picture.name, second.name, ...[4, 5, 6, 7, 8, 9].map((index) => `file-${index}.txt`),
    ]);
    expect(invoke.mock.calls.at(-1)?.[1]).toEqual({ scope, request: { op: "confirm", id: second.id } });
  });

  it("tells the person to add the file again if the question expired", async () => {
    host(async (_command, { request }) => {
      if (request.op === "confirm") throw "attach_pending_expired";
      return { ...found(), pending: [pendingText] };
    });
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    fireEvent.click(await screen.findByRole("button", { name: "Add file" }));
    expect(await screen.findByText(en["attach.outside_expired"])).toBeInTheDocument();
    expect(screen.queryByText(en["attach.failed"])).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove outside.txt" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Sent" })).toBeEnabled();
  });

  it("blocks only known unsupported models, but always blocks restored gone chips", async () => {
    host(async () => found());
    const ready = { folder: "~/Work", files: [picture] };
    const view = render(<Harness folder="~/Work" initial={ready} />);
    expect(screen.getByRole("button", { name: "Sent" })).toBeEnabled();
    view.rerender(<Harness folder="~/Work" imageSupport={false} />);
    expect(screen.getByRole("status", { name: en["attach.image_unsupported"] })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sent" })).toBeDisabled();
    view.rerender(<Harness key="restored" folder="~/Work" initial={{ ...ready, files: [{ ...picture, gone: true }] }} />);
    expect(document.querySelector("[data-file-gone]")).toHaveTextContent(en["attach.gone"]);
    expect(screen.queryByRole("button", { name: "Preview diagram.png" })).toBeNull();
    expect(screen.getByRole("button", { name: "Sent" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Remove diagram.png" }));
    expect(screen.getByRole("button", { name: "Sent" })).toBeEnabled();
  });

  it("opens an authenticated picture preview and shows a fixed failure if the image cannot load", async () => {
    host(async () => found());
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 204 })));
    render(<Harness folder="~/Work" initial={{ folder: "~/Work", files: [picture] }} />);
    fireEvent.click(screen.getByRole("button", { name: "Preview diagram.png" }));
    const image = await screen.findByRole("img", { name: "diagram.png" });
    expect(image).toHaveAttribute("src", `/prompt-picture/${picture.id}`);
    fireEvent.error(image);
    expect(screen.getByText(en["attach.preview_unavailable"])).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("button", { name: "Sent" })).toBeEnabled();
  });

  it("is not drawn without a desktop", () => {
    render(<Harness folder="~/Work" />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says why it does nothing without a folder, and asks nothing", () => {
    const invoke = host(async () => found("a.txt"));
    render(<Harness folder={null} />);
    expect(add()).toHaveAttribute("aria-disabled", "true");
    expect(add()).toHaveAccessibleDescription("Choose a folder first.");
    fireEvent.click(add());
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does not show one folder's files under another", async () => {
    host(async () => found("a.txt", "a.txt"));
    const view = render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    await screen.findByRole("button", { name: "Remove a.txt" });
    view.rerender(<Harness folder="~/Other" />);
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("drops an answer that arrives after the folder changed", async () => {
    let answer: (value: unknown) => void = () => {};
    host(() => new Promise((resolve) => { answer = resolve; }));
    const view = render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    view.rerender(<Harness folder="~/Other" />);
    await act(async () => answer(found("a.txt")));
    view.rerender(<Harness folder="~/Work" />);
    expect(screen.queryByRole("list")).toBeNull();
  });

  const close = () => screen.getAllByRole("button", { name: "Close this message" });
  const notice = (key: string) => document.querySelector(`[data-attach-notice="${key}"]`);

  it("closes one notice at a time and keeps focus: the next notice, then \"Add files\"", async () => {
    host(async () => ({ ...found("a.txt"), pictures: 1, outside: 2, over: 4 }));
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    await screen.findByRole("button", { name: "Remove a.txt" });
    expect(close()).toHaveLength(3);
    fireEvent.click(close()[0]!);
    expect(notice("picture")).toBeNull();
    expect(notice("outside")).not.toBeNull();
    expect(notice("limit")).not.toBeNull();
    await waitFor(() => expect(close()[0]).toHaveFocus());
    // The last in the list: focus goes to the one before it.
    fireEvent.click(close()[1]!);
    await waitFor(() => expect(close()[0]).toHaveFocus());
    expect(notice("outside")).not.toBeNull();
    fireEvent.click(close()[0]!);
    await waitFor(() => expect(add()).toHaveFocus());
    expect(screen.queryByRole("button", { name: "Close this message" })).toBeNull();
  });

  it("says why an add was refused and what to do", async () => {
    const reasons = { too_large: 1, total_bytes: 1, outside_text_too_large: 1, unsupported: 1, convert_heic: 1 } as const;
    host(async () => ({ ...found(), reasons, pictures: 3, outside: 2 }));
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    for (const reason of Object.keys(reasons) as (keyof typeof reasons)[]) {
      expect(await screen.findByText(en[`attach.refusal_${reason}`])).toBeInTheDocument();
    }
    expect(notice("picture")).toBeNull();
    expect(notice("outside")).toBeNull();
  });

  it("reports no room when consent is given but the task's file quota is full", async () => {
    host(async (_command, { request }) => request.op === "dialog" ? { ...found(), pending: [pendingText] }
      : { ...found(), outside: 1, reasons: { no_room: 1 } });
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    const question = await screen.findByRole("region", { name: "Add outside.txt from outside this task's folder?" });
    fireEvent.click(within(question).getByRole("button", { name: "Add file" }));
    expect(await screen.findByText(en["attach.refusal_no_room"])).toBeVisible();
    expect(screen.queryByText(en["attach.failed"])).not.toBeInTheDocument();
  });

  it("keeps the notices when a chip is removed", async () => {
    host(async () => ({ ...found("a.txt", "b.txt"), pictures: 1 }));
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    fireEvent.click(await screen.findByRole("button", { name: "Remove a.txt" }));
    expect(notice("picture")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove b.txt" }));
    expect(notice("picture")).not.toBeNull();
  });

  it.each([["~/Work", "Work"], ["~/bad\u202Ename", en["attach.other_folder"]]])("shows that files of %j are held, and removes them", async (folder, shown) => {
    host(async () => found("a.txt"));
    const view = render(<Harness folder={folder} />);
    fireEvent.click(add());
    await screen.findByRole("button", { name: "Remove a.txt" });
    view.rerender(<Harness folder="~/Other" />);
    const held = document.querySelector("[data-held-elsewhere]")!;
    // Announced: the region was there before the folder changed, and now has the sentence.
    expect(held.querySelector('[role="status"]')).toHaveTextContent("Switch back to that folder to use it.");
    expect(held).toHaveTextContent(`1 file from ${shown} is not in this message.`);
    expect(held.textContent).not.toContain("\u202E");
    const remove = screen.getByRole("button", { name: en["attach.elsewhere_remove"] });
    expect(remove).toHaveAccessibleDescription(expect.stringContaining("is not in this message"));
    fireEvent.click(remove);
    await waitFor(() => expect(add()).toHaveFocus());
    view.rerender(<Harness folder={folder} />);
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("keeps the whole name of a chip whose middle is cut", async () => {
    const name = "reports/a very long name for the quarterly expenses.xlsx";
    host(async () => found(name));
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    await screen.findByRole("button", { name: `Remove ${name}` });
    const shown = document.querySelector("[data-file] bdi")!;
    expect(shown).toHaveAttribute("title", name);
    // Read once, whole; the two cut pieces are for sight only and are not copied.
    expect([...shown.children].filter((part) => !part.hasAttribute("aria-hidden")).map((part) => part.textContent)).toEqual([name]);
    for (const piece of shown.querySelectorAll("[aria-hidden]")) expect(piece).toHaveClass("select-none");
    // The end, with the extension, is its own piece: only what is before it shrinks.
    expect(shown.querySelector("[data-file-end]")).toHaveTextContent("nses.xlsx");
  });

  it.each([["notes.sketchpalette12", "otes.sketchpalette12"], ["notes.sketchpalette123", "e123"]])("keeps an extension of up to fifteen characters whole (%s)", async (name, end) => {
    host(async () => found(name));
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    await screen.findByRole("button", { name: `Remove ${name}` });
    expect(document.querySelector("[data-file-end]")!.textContent).toBe(end);
  });

  it("draws a name that starts right-to-left as one run", async () => {
    const name = "תקציב report 2026.xlsx";
    host(async () => found(name));
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    await screen.findByRole("list");
    const shown = document.querySelector("[data-file] bdi")!;
    expect(shown.children).toHaveLength(0);
    expect(shown.textContent).toBe(name);
  });

  it("keeps the extension of a long left-to-right name with a right-to-left word", async () => {
    const name = "reports/quarterly ملف summary for the team expenses.xlsx";
    host(async () => found(name));
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    await screen.findByRole("list");
    const shown = document.querySelector("[data-file] bdi")!;
    expect(shown).toHaveAttribute("title", name);
    // The end, with the extension, is still its own piece: only what is before it shrinks.
    expect(shown.querySelector("[data-file-end]")).toHaveTextContent("nses.xlsx");
    expect([...shown.children].filter((part) => !part.hasAttribute("aria-hidden")).map((part) => part.textContent)).toEqual([name]);
  });

  it.each([
    ["quarterly report for the team ملف.xlsx", ".xlsx"],
    ["quarterly report for the team ملف 26.xlsx", " 26.xlsx"],
  ])("never cuts a right-to-left word in two (%s)", async (name, end) => {
    host(async () => found(name));
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    await screen.findByRole("list");
    expect(document.querySelector("[data-file-end]")!.textContent).toBe(end);
  });

  it("draws a name that ends right-to-left as one run", async () => {
    host(async () => found("quarterly report ملف"));
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    await screen.findByRole("list");
    expect(document.querySelector("[data-file-end]")).toBeNull();
    expect(document.querySelector("[data-file] bdi")!.textContent).toBe("quarterly report ملف");
  });

  it.each(["data-palette", "role"])("adds nothing from a drop while something covers the box (%s)", (attribute) => {
    const invoke = host(async () => found("a.txt"));
    const cover = attribute === "role" ? { role: "dialog" } : { [attribute]: true };
    render(<><div {...cover} /><Harness folder="~/Work" /></>);
    drag("enter");
    expect(screen.queryByText("Drop files to add them")).toBeNull();
    drag("drop");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("counts what the desktop did not look at into the limit", async () => {
    host(async () => ({ ...found(...Array.from({ length: 12 }, (_, i) => `f${i}.txt`)), over: 150 }));
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    await screen.findByText(/^152 files were not added/);
    expect(notice("unusable")).toBeNull();
  });

  it("ignores an answer that arrives after the message was sent, and can ask again at once", async () => {
    let answer: (value: unknown) => void = () => {};
    const invoke = host(() => new Promise((resolve) => { answer = resolve; }));
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    const late = answer;
    fireEvent.click(screen.getByRole("button", { name: "Sent" }));
    fireEvent.click(add());
    expect(invoke).toHaveBeenCalledTimes(2);
    await act(async () => late({ ...found("old.txt"), pictures: 1 }));
    expect(screen.queryByRole("list")).toBeNull();
    expect(notice("picture")).toBeNull();
    // The old answer did not release the new request: a third press still asks nothing.
    fireEvent.click(add());
    expect(invoke).toHaveBeenCalledTimes(2);
    await act(async () => answer(found("new.txt")));
    expect(screen.getByRole("button", { name: "Remove new.txt" })).toBeInTheDocument();
  });

  it("can ask again after a failure", async () => {
    const invoke = host(async () => { throw "attach_failed"; });
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    await screen.findByText("The files couldn't be added. Try again.");
    fireEvent.click(add());
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    await screen.findByText("The files couldn't be added. Try again.");
  });

  it.each([["folder_shared", "folder.error.shared"], ["folder_missing", "folder.error.missing"], ["folder_unavailable", "folder.error.unavailable"], ["folder_busy", "folder.error.busy"]] as const)(
    "says why the folder cannot be used (%s), and the notice closes", async (code, key) => {
      host(async () => { throw code; });
      render(<Harness folder="~/Work" />);
      fireEvent.click(add());
      await screen.findByText(en[key]);
      expect(screen.queryByText(en["attach.failed"])).toBeNull();
      fireEvent.click(close()[0]!);
      await waitFor(() => expect(screen.queryByText(en[key])).toBeNull());
    });

  it("says when the dialog could not open", async () => {
    host(async () => { throw "attach_failed"; });
    render(<Harness folder="~/Work" />);
    fireEvent.click(add());
    await screen.findByText("The files couldn't be added. Try again.");
    fireEvent.click(screen.getByRole("button", { name: "Close this message" }));
    await waitFor(() => expect(screen.queryByText("The files couldn't be added. Try again.")).toBeNull());
  });

  it.each([{ active: false }, { disabled: true }])("ignores a drag when %j", (props) => {
    const invoke = host(async () => found("a.txt"));
    render(<Harness folder="~/Work" {...props} />);
    drag("enter");
    expect(screen.queryByText("Drop files to add them")).toBeNull();
    drag("drop");
    expect(invoke).not.toHaveBeenCalled();
  });
});
