import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import { FILE_DRAG } from "../bridge/attach";
import { AttachButton, AttachNotices, DropOverlay, FileChips, NO_ATTACHMENTS, useAttachments, type Attachments } from "./AttachFiles";

type Host = { __TAURI_INTERNALS__?: unknown };
const found = (...names: string[]) => ({ files: names.map((name) => ({ name, nameOnly: false })), pictures: 0, outside: 0, unusable: 0 });
function host(invoke: () => Promise<unknown>) {
  const spy = vi.fn(invoke);
  (window as unknown as Host).__TAURI_INTERNALS__ = { invoke: spy };
  return spy;
}
afterEach(() => { delete (window as unknown as Host).__TAURI_INTERNALS__; });

function Harness({ folder, active = true, disabled = false }: { folder: string | null; active?: boolean; disabled?: boolean }) {
  const [value, setValue] = useState<Attachments>(NO_ATTACHMENTS);
  const attach = useAttachments({ folder, value, onChange: setValue, active, disabled });
  return <div data-composer><DropOverlay attach={attach} /><AttachNotices attach={attach} /><FileChips attach={attach} /><AttachButton attach={attach} /></div>;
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

  it("ignores a drag while a dialog is open", () => {
    const invoke = host(async () => found("a.txt"));
    render(<><div role="dialog" /><Harness folder="~/Work" /></>);
    drag("enter");
    expect(screen.queryByText("Drop files to add them")).toBeNull();
    drag("drop");
    expect(invoke).not.toHaveBeenCalled();
  });
});
