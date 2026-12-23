import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAppearance } from "../appearance";
import i18n, { OFFERED } from "../i18n";
import en from "../i18n/en.json";
import { a11yViolations } from "../test/axe";
import { AppShell } from "./AppShell";
import { OffersHistory } from "../test/offers-history";
import { ChatHistoryContext, ChatImportContext, type ChatHistoryControl, type ChatImportControl } from "./chat-history";
import { Settings } from "./Settings";

beforeEach(async () => {
  applyAppearance({ theme: null, size: null });
  localStorage.clear();
  await i18n.changeLanguage("en");
});
afterEach(() => cleanup());

const noImport: ChatImportControl = { importFile: () => {}, busy: false, notice: null };
async function about(control: ChatHistoryControl | null, importer: ChatImportControl | null = noImport, tab = "history") {
  render(<ChatHistoryContext.Provider value={control}><ChatImportContext.Provider value={importer}><AppShell><OffersHistory /><Settings /></AppShell></ChatImportContext.Provider></ChatHistoryContext.Provider>);
  await userEvent.setup().click(screen.getByRole("tab", { name: i18n.t(`settings.tab.${tab}`) }));
}
const kept = (clear: ChatHistoryControl["clear"] = vi.fn(async () => "cleared" as const)): ChatHistoryControl => ({ kept: true, clear });
const opener = () => screen.getByRole("button", { name: i18n.t("settings.history_clear") });
const dialog = () => screen.getByRole("dialog");
const result = () => document.querySelector("[data-history-clear-result]") as HTMLElement;

describe("Settings › Chat history", () => {
  it("has no row where history is not kept (web, other systems, no provider)", async () => {
    await about(null);
    expect(screen.queryByText(en["settings.history"])).toBeNull();
    cleanup();
    await about({ kept: false, clear: vi.fn() });
    expect(screen.queryByText(en["settings.history"])).toBeNull();
    expect(screen.queryByRole("button", { name: en["settings.history_clear"] })).toBeNull();
  });

  it("shows Clear under its own heading, with a hint and one Clear button; About no longer has it", async () => {
    await about(kept());
    expect(screen.getByRole("heading", { level: 2, name: en["settings.history.clear_heading"] })).toBeVisible();
    const row = screen.getByText(en["settings.history"], { selector: "span" }).closest("[data-row]") as HTMLElement;
    expect(within(row).getByText(en["settings.history_hint"])).toBeVisible();
    expect(opener()).toHaveAttribute("aria-haspopup", "dialog");
    expect(opener()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("dialog")).toBeNull();
    cleanup();
    await about(kept(), noImport, "about");
    expect(screen.queryByRole("button", { name: en["settings.history_clear"] })).toBeNull();
    expect(document.querySelector("[data-history-clear-result]")).toBeNull();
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

  it("is the tab between Setup check and About, and shows only the file link where nothing is kept (web, other systems)", async () => {
    await about({ kept: false, clear: vi.fn() });
    const names = screen.getAllByRole("tab").map((tab) => tab.textContent);
    expect(names.indexOf(en["settings.tab.history"])).toBe(names.indexOf(en["settings.tab.about"]) - 1);
    expect(screen.getByRole("heading", { level: 2, name: en["settings.history.import_heading"] })).toBeVisible();
    expect(screen.getByText(en["settings.history.import_intro"])).toBeVisible();
    expect(screen.getByRole("button", { name: en["settings.history.import_file"] })).toBeVisible();
    expect(screen.queryByRole("heading", { name: en["settings.history.clear_heading"] })).toBeNull();
    expect(screen.getAllByRole("button").filter((b) => b.closest('[role="tabpanel"]'))).toHaveLength(1);
  });

  it("the file link starts the picker once; while one is open it does nothing", async () => {
    const importFile = vi.fn();
    await about(kept(), { importFile, busy: false, notice: null });
    await userEvent.setup().click(screen.getByRole("button", { name: en["settings.history.import_file"] }));
    expect(importFile).toHaveBeenCalledTimes(1);
    cleanup();
    const again = vi.fn();
    await about(kept(), { importFile: again, busy: true, notice: null });
    const link = screen.getByRole("button", { name: en["settings.history.import_file"] });
    expect(link).toHaveAttribute("aria-disabled", "true");
    await userEvent.setup().click(link);
    expect(again).not.toHaveBeenCalled();
  });

  it("shows no inline line for a Refresh failure (the deck keeps it)", async () => {
    await about(kept(), { importFile: () => {}, busy: false, notice: { kind: "refresh_failed", n: 1 } });
    expect(document.querySelector("[data-import-inline]")).toBeNull();
  });

  it("shows a failure inline, next to the button, as plain text (the deck's one live region announces it)", async () => {
    await about(kept(), { importFile: () => {}, busy: false, notice: { kind: "unrecognised", n: 1 } });
    const line = document.querySelector("[data-import-inline]") as HTMLElement;
    expect(line).toHaveTextContent(en["import.unrecognised"]);
    expect(line).not.toHaveAttribute("role");
    cleanup();
    await about(kept(), { importFile: () => {}, busy: false, notice: null });
    expect(document.querySelector("[data-import-inline]")).toBeNull();
  });

  it("has no tab where the workspace cannot import a chat (a bare shell registered nothing)", () => {
    render(<AppShell><Settings /></AppShell>);
    expect(screen.queryByRole("tab", { name: en["settings.tab.history"] })).toBeNull();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toContain(en["settings.tab.about"]);
  });

  it("the Recent link from another Settings tab opens Chat history and puts focus on the Settings heading", async () => {
    await about(kept(), noImport, "about");
    expect(screen.getByRole("tab", { name: en["settings.tab.about"] })).toHaveAttribute("aria-selected", "true");
    await userEvent.setup().click(screen.getByRole("button", { name: en["rail.recent_import"] }));
    expect(screen.getByRole("tab", { name: en["settings.tab.history"] })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toHaveFocus();
  });

  it("asking twice in a row still moves focus: About opened from the palette, then the Recent link by keyboard", async () => {
    const user = userEvent.setup();
    await about(kept(), noImport, "ai");
    await user.click(screen.getByRole("button", { name: "Search" }));
    await user.keyboard("Settings › About");
    await user.keyboard("{Enter}");
    expect(screen.getByRole("tab", { name: en["settings.tab.about"] })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toHaveFocus();
    // Focus is in the sidebar link now; the request flag is still on from the palette, so only a request number can tell this is a new ask.
    const link = screen.getByRole("button", { name: en["rail.recent_import"] });
    link.focus();
    expect(link).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("tab", { name: en["settings.tab.history"] })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toHaveFocus();
  });

  it("has no import section without an import provider (a bare Settings)", async () => {
    await about(kept(), null);
    expect(screen.queryByRole("button", { name: en["settings.history.import_file"] })).toBeNull();
    expect(opener()).toBeVisible();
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
