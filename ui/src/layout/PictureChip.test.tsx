import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import en from "../i18n/en.json";
import { FileChips, NO_ATTACHMENTS, SentFiles, useAttachments } from "./AttachFiles";

const id = "c".repeat(32);
const file = { id, name: "Example diagram.png", nameOnly: false, preview: true, width: 120, height: 80 };
const token = "launch-token";
const folder = "~/Work";
const previewLabel = "Preview Example diagram.png";

type Host = Window & { __TAURI_INTERNALS__?: unknown };
const host = window as Host;
afterEach(() => { vi.unstubAllGlobals(); delete host.__TAURI_INTERNALS__; });

function Chips({ onChange }: { onChange: () => void }) {
  const attach = useAttachments({ folder, value: { ...NO_ATTACHMENTS, folder, files: [file] }, onChange,
    active: true, disabled: false, previewToken: token });
  return <div data-composer><FileChips attach={attach} /></div>;
}

describe("picture chip visuals", () => {
  it("authenticates the thumbnail, falls back on decode failure, and previews from the name with a separate Remove button", async () => {
    host.__TAURI_INTERNALS__ = { invoke: vi.fn() };
    const fetch = vi.fn(async () => ({ status: 204 }));
    vi.stubGlobal("fetch", fetch);
    const onChange = vi.fn();
    render(<Chips onChange={onChange} />);
    const open = screen.getByRole("button", { name: previewLabel });
    const thumb = await within(open).findByAltText("");
    const name = open.querySelector("bdi")!;
    const dimensions = within(open).getByText("120×80");
    expect(name.parentElement?.nextElementSibling).toBe(dimensions);
    expect(dimensions).toHaveClass("whitespace-nowrap", "text-muted");
    expect(open).toHaveClass("items-center");
    expect(thumb).toHaveAttribute("src", `/prompt-picture/${id}`);
    expect(fetch).toHaveBeenCalledWith("/prompt-picture/session", expect.objectContaining({ headers: { Authorization: `Bearer ${token}` } }));
    fireEvent.error(thumb);
    expect(within(open).queryByAltText("")).toBeNull();

    fireEvent.click(open.querySelector("bdi")!);
    const dialog = screen.getByRole("dialog", { name: previewLabel });
    const stage = dialog.querySelector("[data-picture-stage]");
    expect(stage).toContainElement(within(dialog).getByText(en["attach.preview_loading"]));
    const image = await within(dialog).findByRole("img", { name: file.name });
    expect(stage).toContainElement(image);
    fireEvent.error(image);
    expect(stage).toContainElement(within(dialog).getByText(en["attach.preview_unavailable"]));
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(open).toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: `Remove ${file.name}` }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("reserves a dimensioned tile while loading a live picture and falls back to a named chip", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 204 })));
    render(<SentFiles files={[file]} previewToken={token} />);
    const tile = screen.getByRole("button", { name: previewLabel });
    expect(tile).toHaveStyle({ aspectRatio: `${file.width} / ${file.height}` });
    expect(within(tile).getByText(en["attach.preview_loading"])).toBeInTheDocument();
    fireEvent.error(await within(tile).findByAltText(""));
    const fallback = screen.getByRole("button", { name: previewLabel });
    expect(fallback.querySelector("bdi")).toHaveAttribute("title", file.name);
    expect(within(fallback).queryByAltText("")).toBeNull();
  });
});
