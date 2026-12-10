import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { createTaskStore } from "../bridge/store";
import { App } from "../App";
import { LanguageSwitch } from "./LanguageSwitch";

const useStore = createTaskStore();

function stub() {
  const sockets: { close: ReturnType<typeof vi.fn>; onopen?: () => void }[] = [];
  const open = () => {
    const ws: { close: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; readyState: number; onopen?: () => void } = { close: vi.fn(), send: vi.fn(), readyState: 0 };
    sockets.push(ws);
    return ws as unknown as WebSocket;
  };
  return { sockets, open };
}

beforeEach(async () => {
  localStorage.clear();
  await i18n.changeLanguage("en");
  useStore.setState(useStore.getInitialState(), true);
});
afterEach(() => vi.restoreAllMocks());

describe("LanguageSwitch", () => {
  it("is a group named Language holding exactly English and Thai as native radios, by autonym", () => {
    render(<LanguageSwitch />);
    const group = screen.getByRole("radiogroup", { name: "Language" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((r) => [r.tagName, (r as HTMLInputElement).type, (r as HTMLInputElement).value])).toEqual([
      ["INPUT", "radio", "en"],
      ["INPUT", "radio", "th"],
    ]);
    expect(radios[0]).toHaveAccessibleName("English");
    expect(radios[1]).toHaveAccessibleName("ไทย");
    expect(screen.getByRole("radio", { name: "English" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "ไทย" })).not.toBeChecked();
  });

  it("switches both ways at once: language, <html lang>, accessible name and the saved choice", async () => {
    render(<LanguageSwitch />);
    await userEvent.click(screen.getByRole("radio", { name: "ไทย" }));
    expect(i18n.language).toBe("th");
    expect(document.documentElement.lang).toBe("th");
    expect(localStorage.getItem("lang")).toBe("th");
    const thai = screen.getByRole("radiogroup", { name: "ภาษา" });
    expect(within(thai).getByRole("radio", { name: "ไทย" })).toBeChecked();
    await userEvent.click(within(thai).getByRole("radio", { name: "English" }));
    expect(i18n.language).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(localStorage.getItem("lang")).toBe("en");
    expect(within(screen.getByRole("radiogroup", { name: "Language" })).getByRole("radio", { name: "English" })).toBeChecked();
  });

  it("still switches in memory when storage throws", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    render(<LanguageSwitch />);
    await userEvent.click(screen.getByRole("radio", { name: "ไทย" }));
    expect(i18n.language).toBe("th");
    expect(within(screen.getByRole("radiogroup", { name: "ภาษา" })).getByRole("radio", { name: "ไทย" })).toBeChecked();
  });

  it("moves with the arrow keys like any native radio group", async () => {
    render(<LanguageSwitch />);
    const user = userEvent.setup();
    await user.tab();
    expect(screen.getByRole("radio", { name: "English" })).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("radio", { name: "ไทย" })).toBeChecked();
    expect(i18n.language).toBe("th");
  });

  it("a saved choice is what the next load starts in; no or junk saved value is English", async () => {
    for (const [saved, want] of [["th", "th"], [null, "en"], ["fr", "en"]] as const) {
      vi.resetModules();
      localStorage.clear();
      if (saved) localStorage.setItem("lang", saved);
      const fresh = (await import("../i18n")).default;
      expect(fresh.language, String(saved)).toBe(want);
    }
  });

  it("lives in Settings: switching there and back to Tasks keeps the live socket, the conversation and the draft", async () => {
    const { sockets, open } = stub();
    const user = userEvent.setup();
    render(<App store={useStore} token="tok" open={open as unknown as (u: string, p: string[]) => WebSocket} />);
    act(() => sockets[0]!.onopen?.());
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("radio", { name: "English" })).toBeNull();
    const composer = screen.getByRole("textbox", { name: "Message to chela" });
    await user.type(composer, "half-written draft");
    expect(composer).toHaveValue("half-written draft");
    act(() => useStore.getState().addUser("kept message"));
    expect(sockets).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
    expect(screen.getByText("kept message")).not.toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Language & display" }));
    await user.click(screen.getByRole("radio", { name: "ไทย" }));
    await user.click(screen.getByRole("radio", { name: "English" }));
    await user.click(screen.getByRole("tab", { name: /^Task 1/ }));
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.close).not.toHaveBeenCalled();
    expect(useStore.getState().messages.map((m) => m.text)).toEqual(["kept message"]);
    expect(screen.getByText("kept message")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Message to chela" })).toBe(composer);
    expect(composer).toHaveValue("half-written draft");
  });

  it("returns from Settings to the task when its tab is activated, but not via the disabled New task button", async () => {
    const { open } = stub();
    const user = userEvent.setup();
    render(<App store={useStore} token="tok" open={open as unknown as (u: string, p: string[]) => WebSocket} />);
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(within(screen.getByRole("banner")).getByRole("button", { name: "New task" }));
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    await user.click(screen.getByRole("tab", { name: /^Task 1/ }));
    expect(screen.getByRole("heading", { level: 1, name: "Tasks" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /^Task 1/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("textbox", { name: "Message to chela" })).toBeVisible();
  });

  it("marks each option with its own language so a screen reader uses the right voice (F3)", async () => {
    render(<LanguageSwitch />);
    expect(screen.getByText("English")).toHaveAttribute("lang", "en");
    expect(screen.getByText("ไทย")).toHaveAttribute("lang", "th");
    expect(document.documentElement).toHaveAttribute("lang", "en");
    await userEvent.setup().click(screen.getByRole("radio", { name: "ไทย" }));
    expect(document.documentElement).toHaveAttribute("lang", "th");
  });
});
