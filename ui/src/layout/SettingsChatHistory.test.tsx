import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAppearance } from "../appearance";
import i18n, { OFFERED } from "../i18n";
import en from "../i18n/en.json";
import { a11yViolations } from "../test/axe";
import { AppShell } from "./AppShell";
import { ChatHistoryContext, type ChatHistoryControl } from "./chat-history";
import { Settings } from "./Settings";

beforeEach(async () => {
  applyAppearance({ theme: null, size: null });
  localStorage.clear();
  await i18n.changeLanguage("en");
});
afterEach(() => cleanup());

async function about(control: ChatHistoryControl | null) {
  render(<ChatHistoryContext.Provider value={control}><AppShell><Settings /></AppShell></ChatHistoryContext.Provider>);
  await userEvent.setup().click(screen.getByRole("tab", { name: i18n.t("settings.tab.about") }));
}
const kept = (clear: ChatHistoryControl["clear"] = vi.fn(async () => "cleared" as const)): ChatHistoryControl => ({ kept: true, clear });
const opener = () => screen.getByRole("button", { name: i18n.t("settings.history_clear") });
const dialog = () => screen.getByRole("dialog");
const result = () => document.querySelector("[data-history-clear-result]") as HTMLElement;

describe("Settings › About › Chat history", () => {
  it("has no row where history is not kept (web, other systems, no provider)", async () => {
    await about(null);
    expect(screen.queryByText(en["settings.history"])).toBeNull();
    cleanup();
    await about({ kept: false, clear: vi.fn() });
    expect(screen.queryByText(en["settings.history"])).toBeNull();
    expect(screen.queryByRole("button", { name: en["settings.history_clear"] })).toBeNull();
  });

  it("shows the row after Replay setup's place in the card, with a hint and one Clear button", async () => {
    await about(kept());
    const row = screen.getByText(en["settings.history"], { selector: "span" }).closest("[data-row]") as HTMLElement;
    expect(within(row).getByText(en["settings.history_hint"])).toBeVisible();
    expect(opener()).toHaveAttribute("aria-haspopup", "dialog");
    expect(opener()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens a dialog named by its title and described by its text, with focus on Keep", async () => {
    await about(kept());
    await userEvent.setup().click(opener());
    expect(dialog()).toHaveAccessibleName(en["settings.history_clear_title"]);
    expect(dialog()).toHaveAccessibleDescription(en["settings.history_clear_confirm"]);
    expect(en["settings.history_clear_confirm"]).toMatch(/Open tasks stay open/);
    expect(within(dialog()).queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: en["settings.history_clear_no"] })).toHaveFocus();
    expect(within(dialog()).getAllByRole("button").map((b) => b.textContent)).toEqual([en["settings.history_clear_no"], en["settings.history_clear_yes"]]);
    expect(opener()).toHaveAttribute("aria-expanded", "true");
  });

  it("Keep, Escape, an outside press and Tab out of the dialog all keep the history and give focus back", async () => {
    const clear = vi.fn(async () => "cleared" as const);
    await about(kept(clear));
    const user = userEvent.setup();
    await user.click(opener());
    await user.click(screen.getByRole("button", { name: en["settings.history_clear_no"] }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener()).toHaveFocus();
    await user.click(opener());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener()).toHaveFocus();
    await user.click(opener());
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(opener());
    await user.tab();
    expect(screen.getByRole("button", { name: en["settings.history_clear_yes"] })).toHaveFocus();
    await user.tab();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener()).toHaveFocus();
    await user.click(opener());
    await user.tab({ shift: true });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener()).toHaveFocus();
    expect(clear).not.toHaveBeenCalled();
    expect(result()).toHaveTextContent("");
  });

  it("Delete clears, closes the dialog, returns focus and announces one fixed line", async () => {
    const clear = vi.fn(async () => "cleared" as const);
    await about(kept(clear));
    const user = userEvent.setup();
    await user.click(opener());
    await user.click(screen.getByRole("button", { name: en["settings.history_clear_yes"] }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(clear).toHaveBeenCalledTimes(1);
    expect(opener()).toHaveFocus();
    expect(result()).toHaveTextContent(en["settings.history_cleared"]);
    expect(result()).toHaveAttribute("role", "status");
    await user.click(opener());
    expect(result()).toHaveTextContent("");
  });

  it("a failed Clear says so, keeps the button and lets the person try again", async () => {
    const clear = vi.fn<ChatHistoryControl["clear"]>().mockResolvedValueOnce("failed").mockResolvedValueOnce("cleared");
    await about(kept(clear));
    const user = userEvent.setup();
    await user.click(opener());
    await user.click(screen.getByRole("button", { name: en["settings.history_clear_yes"] }));
    await waitFor(() => expect(result()).toHaveTextContent(en["settings.history_clear_failed"]));
    expect(result()).toHaveClass("text-warn");
    await user.click(opener());
    await user.click(screen.getByRole("button", { name: en["settings.history_clear_yes"] }));
    await waitFor(() => expect(result()).toHaveTextContent(en["settings.history_cleared"]));
  });

  it("a second press on Delete while the first is working does nothing", async () => {
    let finish: (value: "cleared") => void = () => {};
    const clear = vi.fn(() => new Promise<"cleared">((resolve) => { finish = resolve; }));
    await about(kept(clear));
    const user = userEvent.setup();
    await user.click(opener());
    const yes = screen.getByRole("button", { name: en["settings.history_clear_yes"] });
    await user.click(yes);
    await user.click(yes);
    expect(clear).toHaveBeenCalledTimes(1);
    finish("cleared");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it.each(OFFERED)("has the row, dialog and result line in %s with no accessibility violations", async (lang) => {
    await i18n.changeLanguage(lang);
    await about(kept());
    const user = userEvent.setup();
    expect(screen.getByRole("button", { name: i18n.t("settings.history_clear") })).toBeVisible();
    await user.click(opener());
    expect(dialog()).toHaveAccessibleName(i18n.t("settings.history_clear_title"));
    expect(dialog()).toHaveAccessibleDescription(i18n.t("settings.history_clear_confirm"));
    const { failing } = await a11yViolations(document.body);
    expect(failing).toEqual([]);
    await user.click(screen.getByRole("button", { name: i18n.t("settings.history_clear_yes") }));
    await waitFor(() => expect(result()).toHaveTextContent(i18n.t("settings.history_cleared")));
    expect((await a11yViolations(document.body)).failing).toEqual([]);
  });
});
