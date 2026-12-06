import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { createTaskStore } from "../bridge/store";
import { App } from "../App";
import { LanguageSwitch } from "./LanguageSwitch";

const useStore = createTaskStore();

function stub() {
  const sockets: { close: ReturnType<typeof vi.fn> }[] = [];
  const open = () => {
    const ws = { close: vi.fn(), send: vi.fn(), readyState: 0 };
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
  it("is a named native control offering exactly English and Thai by autonym", () => {
    render(<LanguageSwitch />);
    const select = screen.getByRole("combobox", { name: "Language" });
    expect(select.tagName).toBe("SELECT");
    expect(Array.from((select as HTMLSelectElement).options).map((o) => [o.value, o.text])).toEqual([
      ["en", "English"],
      ["th", "ไทย"],
    ]);
    expect(select).toHaveValue("en");
  });

  it("switches both ways at once: language, <html lang>, accessible name and the saved choice", async () => {
    render(<LanguageSwitch />);
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Language" }), "th");
    expect(i18n.language).toBe("th");
    expect(document.documentElement.lang).toBe("th");
    expect(localStorage.getItem("lang")).toBe("th");
    const thai = screen.getByRole("combobox", { name: "ภาษา" });
    expect(thai).toHaveValue("th");
    await userEvent.selectOptions(thai, "en");
    expect(i18n.language).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(localStorage.getItem("lang")).toBe("en");
    expect(screen.getByRole("combobox", { name: "Language" })).toHaveValue("en");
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

  it("a saved choice is what the next load starts in; no or junk saved value is English", async () => {
    for (const [saved, want] of [["th", "th"], [null, "en"], ["fr", "en"]] as const) {
      vi.resetModules();
      localStorage.clear();
      if (saved) localStorage.setItem("lang", saved);
      const fresh = (await import("../i18n")).default;
      expect(fresh.language, String(saved)).toBe(want);
    }
  });

  it("sits in the app header outside the tablist, and switching keeps the live socket and the conversation", async () => {
    const { sockets, open } = stub();
    render(<App store={useStore} token="tok" open={open as unknown as (u: string, p: string[]) => WebSocket} />);
    act(() => useStore.getState().addUser("kept message"));
    const select = screen.getByRole("combobox", { name: "Language" });
    expect(screen.getByRole("tablist")).not.toContainElement(select);
    expect(sockets).toHaveLength(1);
    await userEvent.selectOptions(select, "th");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "ภาษา" }), "en");
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.close).not.toHaveBeenCalled();
    expect(useStore.getState().messages.map((m) => m.text)).toEqual(["kept message"]);
    expect(screen.getByText("kept message")).toBeInTheDocument();
  });
});
