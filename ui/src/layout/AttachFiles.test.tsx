import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import en from "../i18n/en.json";
import { FILE_DRAG } from "../bridge/attach";
import { AttachButton, AttachNotices, DropOverlay, FileChips, NO_ATTACHMENTS, useAttachments, type Attachments } from "./AttachFiles";

type Host = { __TAURI_INTERNALS__?: unknown };
const found = (...names: string[]) => ({ files: names.map((name) => ({ name, nameOnly: false })), pictures: 0, outside: 0, unusable: 0, over: 0 });
function host(invoke: () => Promise<unknown>) {
  const spy = vi.fn(invoke);
  (window as unknown as Host).__TAURI_INTERNALS__ = { invoke: spy };
  return spy;
}
afterEach(() => { delete (window as unknown as Host).__TAURI_INTERNALS__; });

function Harness({ folder, active = true, disabled = false }: { folder: string | null; active?: boolean; disabled?: boolean }) {
  const [value, setValue] = useState<Attachments>(NO_ATTACHMENTS);
  const attach = useAttachments({ folder, value, onChange: setValue, active, disabled });
  return <div data-composer><DropOverlay attach={attach} /><AttachNotices attach={attach} /><FileChips attach={attach} /><AttachButton attach={attach} />{attach.available && <button type="button" onClick={attach.clear}>Sent</button>}</div>;
}
const add = () => screen.getByRole("button", { name: "Add files" });
const drag = (detail: string) => act(() => { window.dispatchEvent(new CustomEvent(FILE_DRAG, { detail })); });

describe("Add files", () => {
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
