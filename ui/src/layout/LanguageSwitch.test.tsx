import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { createTaskStore } from "../bridge/store";
import { App } from "../App";
import { LanguageSwitch, rememberLanguage } from "./LanguageSwitch";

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
  it("offers just English, Thai and Japanese as native options named in their own language", () => {
    render(<LanguageSwitch />);
    const select = screen.getByRole("combobox", { name: "Language" });
    expect(select.tagName).toBe("SELECT");
    expect(select).toHaveValue("en");
    expect(within(select).getAllByRole("option").map((option) => [option.textContent, (option as HTMLOptionElement).value])).toEqual([
      ["English", "en"], ["ไทย", "th"], ["日本語", "ja"],
    ]);
  });

  it("switches both ways at once: language, <html lang>, accessible name and the saved choice", async () => {
    render(<LanguageSwitch />);
    const user = userEvent.setup();
    await user.selectOptions(screen.getByRole("combobox", { name: "Language" }), "th");
    expect(i18n.language).toBe("th");
    expect(document.documentElement.lang).toBe("th");
    expect(localStorage.getItem("lang")).toBe("th");
    const thai = screen.getByRole("combobox", { name: "ภาษา" });
    expect(thai).toHaveValue("th");
    await user.selectOptions(thai, "en");
    expect(i18n.language).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(localStorage.getItem("lang")).toBe("en");
    expect(screen.getByRole("combobox", { name: "Language" })).toHaveValue("en");
  });

  it("switches to Japanese with a Japanese accessible name and remembers the choice", async () => {
    render(<LanguageSwitch />);
    await userEvent.setup().selectOptions(screen.getByRole("combobox", { name: "Language" }), "ja");
    expect(i18n.language).toBe("ja");
    expect(document.documentElement).toHaveAttribute("lang", "ja");
    expect(localStorage.getItem("lang")).toBe("ja");
    expect(screen.getByRole("combobox", { name: "言語" })).toHaveValue("ja");
  });

  it("does not remember an unoffered language", () => {
    rememberLanguage("th");
    rememberLanguage("zh-Hans");
    expect(localStorage.getItem("lang")).toBe("th");
  });

  it("still switches in memory when storage throws", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    render(<LanguageSwitch />);
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Language" }), "th");
    expect(i18n.language).toBe("th");
    expect(screen.getByRole("combobox", { name: "ภาษา" })).toHaveValue("th");
  });

  it("offers three language-tagged onboarding radios and switches by keyboard without saving", async () => {
    render(<LanguageSwitch variant="cards" persist={false} />);
    const group = screen.getByRole("radiogroup", { name: "Language / ภาษา" });
    const radios = within(group).getAllByRole<HTMLInputElement>("radio");
    expect(radios.map((radio) => [radio.value, radio.closest("label")?.lang])).toEqual([["en", "en"], ["th", "th"], ["ja", "ja"]]);
    const [english, thai, japanese] = radios;
    const user = userEvent.setup();
    await user.tab();
    expect(english).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(thai).toBeChecked();
    await user.keyboard("{ArrowRight}");
    expect(japanese).toBeChecked();
    expect(japanese).toHaveAccessibleName(/日本語/);
    expect(i18n.language).toBe("ja");
    expect(localStorage.getItem("lang")).toBeNull();
  });

  it("starts in the saved offered language, or in English for missing or unoffered values", async () => {
    for (const [saved, want] of [["th", "th"], [null, "en"], ["fr", "en"], ["zh", "en"], ["ja", "ja"], ["JA", "en"], ["zh-Hans", "en"]] as const) {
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
    const composer = screen.getByRole("textbox", { name: "Message to chela" });
    await user.type(composer, "half-written draft");
    expect(composer).toHaveValue("half-written draft");
    act(() => useStore.getState().addUser("kept message"));
    expect(sockets).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
    expect(screen.getByText("kept message")).not.toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Language & display" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Language" }), "th");
    await user.selectOptions(screen.getByRole("combobox", { name: "ภาษา" }), "en");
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
    expect(screen.getByText("日本語")).toHaveAttribute("lang", "ja");
    expect(document.documentElement).toHaveAttribute("lang", "en");
    await userEvent.setup().selectOptions(screen.getByRole("combobox", { name: "Language" }), "th");
    expect(document.documentElement).toHaveAttribute("lang", "th");
  });
});
