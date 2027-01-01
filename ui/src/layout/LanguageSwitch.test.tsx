// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { createTaskStore } from "../bridge/store";
import { App } from "../App";
import { LanguageSwitch, rememberLanguage } from "./LanguageSwitch";
import { managedBots, FIRST } from "../test/bots-app";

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
  it("offers four native options named in their own language", () => {
    render(<LanguageSwitch />);
    const group = screen.getByRole("radiogroup", { name: "Language" });
    const radios = within(group).getAllByRole<HTMLInputElement>("radio");
    expect(radios.map((radio) => [radio.closest("label")?.textContent, radio.value, radio.closest("label")?.lang])).toEqual([
      ["English", "en", "en"], ["ภาษาไทย", "th", "th"], ["日本語", "ja", "ja"], ["简体中文", "zh-Hans", "zh-Hans"],
    ]);
    expect(radios[0]).toBeChecked();
  });

  it("switches both ways at once: language, <html lang>, accessible name and the saved choice", async () => {
    render(<LanguageSwitch />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: "ภาษาไทย" }));
    expect(i18n.language).toBe("th");
    expect(document.documentElement.lang).toBe("th");
    expect(localStorage.getItem("lang")).toBe("th");
    expect(screen.getByRole("radiogroup", { name: "ภาษา" })).toBeVisible();
    expect(screen.getByRole("radio", { name: "ภาษาไทย" })).toBeChecked();
    await user.click(screen.getByRole("radio", { name: "English" }));
    expect(i18n.language).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(localStorage.getItem("lang")).toBe("en");
    expect(screen.getByRole("radio", { name: "English" })).toBeChecked();
  });

  it.each([["ja", "言語"], ["zh-Hans", "语言"]] as const)("switches to %s with a localized accessible name and remembers the choice", async (lang, name) => {
    render(<LanguageSwitch />);
    await userEvent.setup().click(screen.getByRole("radio", { name: lang === "ja" ? "日本語" : "简体中文" }));
    expect(i18n.language).toBe(lang);
    expect(document.documentElement).toHaveAttribute("lang", lang);
    expect(localStorage.getItem("lang")).toBe(lang);
    expect(screen.getByRole("radiogroup", { name })).toBeVisible();
  });

  it("a failed language change logs a fixed line, never the rejection", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(i18n, "changeLanguage").mockRejectedValue(new Error("secret /Users/a/path"));
    render(<LanguageSwitch />);
    await userEvent.click(screen.getByRole("radio", { name: "ภาษาไทย" }));
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    for (const call of warn.mock.calls) expect(call).toEqual(["language change failed"]);
  });

  it("does not remember an unoffered language", () => {
    rememberLanguage("th");
    rememberLanguage("zh-hans" as Parameters<typeof rememberLanguage>[0]);
    expect(localStorage.getItem("lang")).toBe("th");
  });

  it("still switches in memory when storage throws", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    render(<LanguageSwitch />);
    await userEvent.click(screen.getByRole("radio", { name: "ภาษาไทย" }));
    expect(i18n.language).toBe("th");
    expect(screen.getByRole("radio", { name: "ภาษาไทย" })).toBeChecked();
  });

  it("keeps the onboarding card transition off backgrounds so axe never reads a mid-fade contrast (#322)", () => {
    render(<LanguageSwitch variant="cards" />);
    const labels = within(screen.getByRole("radiogroup", { name: "Language / ภาษา" })).getAllByRole<HTMLInputElement>("radio").map((radio) => radio.closest("label")!);
    expect(labels).toHaveLength(4);
    for (const label of labels) {
      expect(label.className.split(/\s+/)).toContain("motion-safe:transition-[border-color]");
      expect(label.className).not.toMatch(/transition-(all|colors)|transition-\[[^\]]*background/);
    }
  });

  it("offers four language-tagged onboarding radios and switches by keyboard without saving", async () => {
    render(<LanguageSwitch variant="cards" persist={false} />);
    const group = screen.getByRole("radiogroup", { name: "Language / ภาษา" });
    const radios = within(group).getAllByRole<HTMLInputElement>("radio");
    expect(radios.map((radio) => [radio.value, radio.closest("label")?.lang])).toEqual([["en", "en"], ["th", "th"], ["ja", "ja"], ["zh-Hans", "zh-Hans"]]);
    const [english, thai, japanese, chinese] = radios;
    const user = userEvent.setup();
    await user.tab();
    expect(english).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(thai).toBeChecked();
    await user.keyboard("{ArrowRight}");
    expect(japanese).toBeChecked();
    expect(japanese).toHaveAccessibleName(/日本語/);
    await user.keyboard("{ArrowRight}");
    expect(chinese).toBeChecked();
    expect(chinese).toHaveAccessibleName(/^简体中文\s*以简体中文使用 chela$/);
    expect(i18n.language).toBe("zh-Hans");
    expect(localStorage.getItem("lang")).toBeNull();
  });

  it("starts in the saved offered language, or in English for missing or unoffered values", async () => {
    for (const [saved, want] of [["th", "th"], [null, "en"], ["fr", "en"], ["zh", "en"], ["ja", "ja"], ["JA", "en"], ["zh-Hans", "zh-Hans"], ["zh-hans", "en"]] as const) {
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
    expect(screen.queryByRole("radiogroup", { name: "Language" })).toBeNull();
    const composer = screen.getByRole("textbox", { name: "Message to chela" });
    await user.type(composer, "half-written draft");
    expect(composer).toHaveValue("half-written draft");
    act(() => useStore.getState().addUser("kept message"));
    expect(sockets).toHaveLength(1);
    const conversation = screen.getByRole("log", { name: "Conversation" });
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
    expect(within(conversation).getByText("kept message")).not.toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Language & display" }));
    await user.click(screen.getByRole("radio", { name: "ภาษาไทย" }));
    expect(screen.getByRole("tab", { name: /^งาน 1/ }).querySelector(".page-tab-label")).toHaveTextContent(/^kept message$/);
    await user.click(screen.getByRole("radio", { name: "English" }));
    await user.click(screen.getByRole("button", { name: "Search" }));
    const palette = screen.getByRole("dialog", { name: "Command palette" });
    await user.type(within(palette).getByRole("combobox"), "kept message");
    await user.click(within(palette).getByRole("option", { name: /^Task 1.*kept message/ }));
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.close).not.toHaveBeenCalled();
    expect(useStore.getState().messages.map((m) => m.text)).toEqual(["kept message"]);
    expect(within(screen.getByRole("log", { name: "Conversation" })).getByText("kept message")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Message to chela" })).toBe(composer);
    expect(composer).toHaveValue("half-written draft");
  });

  it("keeps the task title unchanged while switching Recent number and time metadata to Thai", async () => {
    const user = userEvent.setup();
    const ctx = managedBots({ bots: [] });
    ctx.snapshot({ tasks: [{ task: FIRST, request: null, phase: "ready" }] });
    await user.click(screen.getByRole("tab", { name: /^Task 1/ }));
    const time = new Date(2026, 0, 1, 3, 25);
    vi.spyOn(Date, "now").mockReturnValue(time.getTime());
    act(() => {
      const socket = ctx.task(FIRST);
      socket.onopen?.();
    });
    await user.type(screen.getByRole("textbox", { name: "Message to chela" }), "Plan my folder{Enter}");
    act(() => {
      const socket = ctx.task(FIRST);
      socket.frame({ type: "turn_started" });
      socket.frame({ type: "text", text: "Done." });
      socket.frame({ type: "turn_ended", stop_reason: "done" });
    });
    const recent = () => document.querySelector(`[data-recent-item="${FIRST}"]`)!;
    const format = (locale: string) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(time);
    expect(recent()).toHaveAccessibleName(`Plan my folder Task 1 · ${format("en")}`);
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(screen.getByRole("tab", { name: "Language & display" }));
    await user.click(screen.getByRole("radio", { name: "ภาษาไทย" }));
    expect(i18n.language).toBe("th");
    expect(screen.getByRole("tab", { name: /^งาน 1/ }).querySelector(".page-tab-label")).toHaveTextContent(/^Plan my folder$/);
    expect(recent().querySelector("bdi")).toHaveTextContent(/^Plan my folder$/);
    expect(recent()).toHaveAccessibleName(`Plan my folder งาน 1 · ${format("th")}`);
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
    expect(screen.getByText("English").closest("[lang]")).toHaveAttribute("lang", "en");
    expect(screen.getByText("ภาษาไทย").closest("[lang]")).toHaveAttribute("lang", "th");
    expect(screen.getByText("日本語").closest("[lang]")).toHaveAttribute("lang", "ja");
    expect(screen.getByText("简体中文").closest("[lang]")).toHaveAttribute("lang", "zh-Hans");
    expect(document.documentElement).toHaveAttribute("lang", "en");
    await userEvent.setup().click(screen.getByRole("radio", { name: "ภาษาไทย" }));
    expect(document.documentElement).toHaveAttribute("lang", "th");
  });
});
