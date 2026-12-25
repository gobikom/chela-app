import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAppearance } from "../appearance";
import i18n from "../i18n";
import { expectNoA11yViolations } from "../test/axe";
import { AppShell, TaskView, useNewTaskAction } from "./AppShell";
import { usePaletteTasks } from "./Palette";
import { PreferencesContext } from "./preferences";
import { useTabTitle } from "./TaskStatus";
import { OffersHistory } from "../test/offers-history";

const select = vi.fn();
const openNew = vi.fn();

function Registry({ tasks = ["Downloads", "Shop"], reason = null }: { tasks?: string[]; reason?: string | null }) {
  const tabTitle = useTabTitle();
  usePaletteTasks(tasks.map((titleDetail, index) => ({ id: `t${index}`, title: tabTitle(index + 1, titleDetail), titleDetail,
    state: index === 0 ? "Working" : "Done", select: () => select(index) })));
  useNewTaskAction({ reason, open: openNew, openWithModel: openNew, startingReason: null });
  return null;
}
const shell = (children = <Registry />, offers = true) => render(<AppShell>{offers && <OffersHistory />}<TaskView>{children}<button type="button">task button</button></TaskView></AppShell>);
const searchButton = () => document.querySelector<HTMLButtonElement>('[data-rail="search"]')!;
const dialog = () => screen.queryByRole("dialog", { name: /Command palette|ค้นหาคำสั่ง/ });
const combo = () => screen.getByRole("combobox");
const options = () => screen.getAllByRole("option");
const names = () => options().map((o) => o.textContent);

beforeEach(async () => {
  await i18n.changeLanguage("en");
  localStorage.clear();
  select.mockClear();
  openNew.mockClear();
});
afterEach(() => { vi.restoreAllMocks(); applyAppearance({ theme: null }); });

describe("opening and closing", () => {
  it("opens from the sidebar Search slot and from Ctrl+K / Cmd+K, and toggles closed with the same key", async () => {
    shell();
    const user = userEvent.setup();
    expect(dialog()).toBeNull();
    await user.click(searchButton());
    expect(dialog()).toHaveAttribute("aria-modal", "true");
    expect(combo()).toHaveFocus();
    await user.keyboard("{Control>}k{/Control}");
    expect(dialog()).toBeNull();
    await user.keyboard("{Control>}k{/Control}");
    expect(dialog()).not.toBeNull();
    await user.keyboard("{Escape}{Meta>}k{/Meta}");
    expect(dialog()).not.toBeNull();
  });

  it("the sidebar Search slot is a real, enabled control that announces the dialog and shortcut", () => {
    shell();
    const button = searchButton();
    expect(button).not.toHaveAttribute("aria-disabled");
    expect(button).toHaveAttribute("aria-haspopup", "dialog");
    expect(button).toHaveAttribute("aria-keyshortcuts", "Control+K Meta+K");
  });

  it("Esc closes and focus returns to where it was", async () => {
    shell();
    const user = userEvent.setup();
    const before = screen.getByRole("button", { name: "task button" });
    before.focus();
    await user.keyboard("{Control>}k{/Control}");
    expect(combo()).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(dialog()).toBeNull();
    await vi.waitFor(() => expect(before).toHaveFocus());
  });

  it("clicking the Search button and pressing Esc returns focus to the button even if the click did not focus it", async () => {
    shell();
    const user = userEvent.setup();
    await user.click(searchButton());
    searchButton().blur();
    await user.keyboard("{Escape}");
    await vi.waitFor(() => expect(searchButton()).toHaveFocus());
  });

  it("clicking the scrim closes it", async () => {
    shell();
    const user = userEvent.setup();
    await user.click(searchButton());
    await user.click(document.querySelector("[data-palette-scrim]")!);
    expect(dialog()).toBeNull();
  });

  it("keeps focus in the input on Tab (a modal)", async () => {
    shell();
    const user = userEvent.setup();
    await user.click(searchButton());
    await user.tab();
    expect(combo()).toHaveFocus();
  });
});

describe("shortcut guards", () => {
  it.each([{ isComposing: true }, { isComposing: false, keyCode: 229 }])("ignores Cmd+K during IME composition (%o)", (ime) => {
    shell();
    const event = new KeyboardEvent("keydown", { key: "k", code: "KeyK", metaKey: true, cancelable: true, ...ime });
    act(() => { document.dispatchEvent(event); });
    expect(dialog()).toBeNull();
    expect(event.defaultPrevented).toBe(false);
  });
  it("opens on a Thai layout, where Ctrl+K reports key 'า' but the physical key is KeyK", async () => {
    shell();
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "า", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true })); });
    expect(dialog()).not.toBeNull();
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "า", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true })); });
    expect(dialog()).toBeNull();
  });

  it("ignores other modified K chords and plain K", async () => {
    shell();
    const user = userEvent.setup();
    await user.keyboard("k{Control>}{Shift>}k{/Shift}{/Control}{Alt>}{Control>}k{/Control}{/Alt}");
    expect(dialog()).toBeNull();
  });

  it("does not open on top of another modal dialog, and does once it is gone", async () => {
    function Modal({ on }: { on: boolean }) {
      return on ? <div role="dialog" aria-modal="true" aria-label="Other"><button type="button">inside</button></div> : null;
    }
    const view = render(<AppShell><Modal on /></AppShell>);
    const user = userEvent.setup();
    screen.getByRole("button", { name: "inside" }).focus();
    await user.keyboard("{Control>}k{/Control}");
    expect(dialog()).toBeNull();
    expect(screen.getByRole("button", { name: "inside" })).toHaveFocus();
    view.rerender(<AppShell><Modal on={false} /></AppShell>);
    await user.keyboard("{Control>}k{/Control}");
    expect(dialog()).not.toBeNull();
  });

  it("does not open over an open chip popover (a non-modal dialog layer)", async () => {
    render(<AppShell><div role="dialog" aria-label="Folder"><button type="button">chip</button></div></AppShell>);
    await userEvent.setup().keyboard("{Control>}k{/Control}");
    expect(dialog()).toBeNull();
  });
});

describe("modal background", () => {
  it("makes everything outside the palette inert while open, and restores it on close", async () => {
    shell();
    const user = userEvent.setup();
    const app = screen.getByRole("main").closest("body > div")!;
    await user.click(searchButton());
    expect(app).toHaveAttribute("inert");
    expect(dialog()!.closest("[inert]")).toBeNull();
    await user.keyboard("{Escape}");
    expect(app).not.toHaveAttribute("inert");
    expect(document.querySelectorAll("[inert]")).toHaveLength(0);
  });
});

describe("combobox + listbox pattern", () => {
  it("wires combobox, listbox, options and aria-activedescendant", async () => {
    shell();
    await userEvent.setup().click(searchButton());
    const input = combo();
    const list = screen.getByRole("listbox");
    expect(input).toHaveAttribute("aria-expanded", "true");
    expect(input).toHaveAttribute("aria-controls", list.id);
    expect(input).toHaveAccessibleName("Search tasks, screens and actions…");
    expect(input).toHaveAttribute("aria-activedescendant", options()[0]!.id);
    expect(options()[0]).toHaveAttribute("aria-selected", "true");
    expect(options()[1]).toHaveAttribute("aria-selected", "false");
  });

  it("groups results with headings: Tasks, Go to, Actions", async () => {
    shell();
    await userEvent.setup().click(searchButton());
    const groups = within(screen.getByRole("listbox")).getAllByRole("group");
    expect(groups.map((g) => g.getAttribute("aria-label") ?? document.getElementById(g.getAttribute("aria-labelledby")!)?.textContent)).toEqual(["Tasks", "Go to", "Actions"]);
    expect(within(groups[0]!).getAllByRole("option").map((o) => o.textContent)).toEqual(["Task 1 · DownloadsWorking", "Task 2 · ShopDone"]);
  });

  it("ArrowDown/ArrowUp move (wrapping) and Enter runs the active option", async () => {
    shell();
    const user = userEvent.setup();
    await user.click(searchButton());
    await user.keyboard("{ArrowDown}");
    expect(options()[1]).toHaveAttribute("aria-selected", "true");
    expect(combo()).toHaveAttribute("aria-activedescendant", options()[1]!.id);
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(options().at(-1)).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(select).toHaveBeenCalledWith(1);
    expect(dialog()).toBeNull();
  });

  it("does not run on Enter while an IME is composing", async () => {
    shell();
    await userEvent.setup().click(searchButton());
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true });
    act(() => { combo().dispatchEvent(event); });
    expect(dialog()).not.toBeNull();
    expect(select).not.toHaveBeenCalled();
  });

  it("clicking an option runs it", async () => {
    shell();
    const user = userEvent.setup();
    await user.click(searchButton());
    await user.click(screen.getByRole("option", { name: /Task 2/ }));
    expect(select).toHaveBeenCalledWith(1);
  });
});

describe("content", () => {
  it("lists tasks by their tab titles only, then Go to, then Actions", async () => {
    shell();
    await userEvent.setup().click(searchButton());
    expect(names()).toEqual([
      "Task 1 · DownloadsWorking", "Task 2 · ShopDone",
      "New task", "Changes", "Skills and agents", "Connectors",
      "Settings › AI services", "Settings › Instructions", "Settings", "Settings › Safety", "Settings › Language & display", "Settings › Chat history", "Settings › About",
      "New task in another folder…", "เปลี่ยนภาษาเป็นไทย", "Theme: Dark", "Theme: Light", "Theme: SystemCurrent", expect.stringMatching(/^Keyboard shortcuts/),
    ]);
  });

  it("has no Settings › Chat history entry where the workspace cannot import a chat (#492)", async () => {
    shell(<Registry />, false);
    await userEvent.setup().click(searchButton());
    expect(names().some((name) => name.includes("Chat history"))).toBe(false);
    expect(names()).toContain("Settings › About");
  });

  it("omits Attach, Agents, MCP and technical details, and omits Model while there is no choice to make", async () => {
    shell();
    await userEvent.setup().click(searchButton());
    // The "Skills and agents" screen is the one place agents are named; no other entry is about agents.
    const all = names().filter((name) => name !== "Skills and agents").join("|");
    for (const word of [/attach/i, /agent/i, /mcp/i, /technical/i, /model/i]) expect(all).not.toMatch(word);
  });

  it("filters by every typed word, case-insensitively, and shows the empty state", async () => {
    shell();
    const user = userEvent.setup();
    await user.click(searchButton());
    await user.keyboard("SETTINGS safety");
    expect(names()).toEqual(["Settings › Safety"]);
    await user.clear(combo());
    await user.keyboard("shop");
    expect(names()).toEqual(["Task 2 · ShopDone"]);
    await user.clear(combo());
    await user.keyboard("zzzz");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText("Nothing found.")).toBeVisible();
    expect(combo()).not.toHaveAttribute("aria-activedescendant");
    expect(within(dialog()!).getByRole("status")).toHaveTextContent("0 results");
    await user.keyboard("{Enter}");
    expect(dialog()).not.toBeNull();
  });

  it("ranks title starts, then word starts, while preserving matching rules and stable ties (OD5)", async () => {
    shell(<Registry tasks={["Bookshop Café", "A Shop Café", "Shop Café", "B Shop Café", "Shop"]} />);
    const user = userEvent.setup();
    await user.click(searchButton());
    await user.keyboard("FE\u0301 shop");
    expect(names()).toEqual(["Task 3 · Shop CaféDone", "Task 2 · A Shop CaféDone", "Task 4 · B Shop CaféDone", "Task 1 · Bookshop CaféWorking"]);
    await user.clear(combo());
    await user.keyboard("done");
    expect(names()).toEqual(["Task 2 · A Shop CaféDone", "Task 3 · Shop CaféDone", "Task 4 · B Shop CaféDone", "Task 5 · ShopDone"]);
  });

  it("resets to the first result when the query changes", async () => {
    shell();
    const user = userEvent.setup();
    await user.click(searchButton());
    await user.keyboard("{ArrowDown}{ArrowDown}");
    await user.keyboard("s");
    expect(options()[0]).toHaveAttribute("aria-selected", "true");
  });

  it("shows the key hints in the footer", async () => {
    shell();
    await userEvent.setup().click(searchButton());
    const footer = screen.getByText("move").parentElement!.parentElement!;
    expect(footer).toHaveTextContent("move");
    expect(footer).toHaveTextContent("open");
    expect(footer).toHaveTextContent("close");
    expect(footer).toHaveTextContent(/(?:⌘\/|Ctrl \/) Keyboard shortcuts/);
  });
});

describe("running", () => {
  it("Go to opens the screen and its tab, and moves focus to the screen heading", async () => {
    shell();
    const user = userEvent.setup();
    await user.click(searchButton());
    await user.keyboard("connectors{Enter}");
    expect(await screen.findByRole("heading", { level: 1, name: "Connectors" })).toHaveFocus();
    await user.click(searchButton());
    await user.keyboard("language{Enter}");
    expect(await screen.findByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Language & display" })).toHaveAttribute("aria-selected", "true");
  });

  it.each([["en", "settings", "Safety"], ["th", "ตั้งค่า", "ความปลอดภัย"]])("opens the exact Settings command on the last tab in %s", async (lang, query, safety) => {
    await i18n.changeLanguage(lang);
    shell();
    const user = userEvent.setup();
    await user.click(searchButton());
    await user.keyboard("safety{Enter}");
    const tab = screen.getByRole("tab", { name: safety });
    expect(tab).toHaveAttribute("aria-selected", "true");
    const heading = screen.getByRole("heading", { level: 1, name: i18n.t("settings.title") });
    await user.click(searchButton());
    const focused = new Promise<void>((resolve) => heading.addEventListener("focus", () => resolve(), { once: true }));
    await user.keyboard(`${query}{Enter}`);
    expect(dialog()).toBeNull();
    expect(tab).toHaveAttribute("aria-selected", "true");
    await focused;
    expect(heading).toHaveFocus();
  });

  it("P4: opens Keyboard shortcuts and returns focus to the original opener", async () => {
    shell();
    const user = userEvent.setup();
    const search = searchButton();
    await user.click(search);
    await user.keyboard("shortcuts{Enter}");
    expect(dialog()).toBeNull();
    const help = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    expect(within(help).getByRole("button", { name: "Close" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(help).not.toBeInTheDocument();
    expect(search).toHaveFocus();
  });

  it("P1/P2: marks the host theme, leaves it runnable without saving, and sends only the chosen theme", async () => {
    const change = vi.fn();
    render(<PreferencesContext.Provider value={{ theme: "dark", change, textSize: "m", notifications: false, sidebarCollapsed: null, available: true,
      notSavedSettings: false, notSavedModel: false, modelGone: false, firstRun: false, markSeen: () => {},
      replaying: false, replay: () => {}, opener: null }}><AppShell><TaskView><Registry /></TaskView></AppShell></PreferencesContext.Provider>);
    const user = userEvent.setup();
    await user.click(searchButton());
    await user.keyboard("theme");
    expect(names()).toEqual(["Theme: DarkCurrent", "Theme: Light", "Theme: System"]);
    expect(options()[0]).not.toHaveAttribute("aria-disabled");
    await user.keyboard("{Enter}");
    expect(dialog()).toBeNull();
    expect(change).not.toHaveBeenCalled();
    await user.click(searchButton());
    await user.keyboard("theme light{Enter}");
    expect(dialog()).toBeNull();
    expect(change).toHaveBeenCalledExactlyOnceWith({ theme: "light" });
  });

  it("P3: changes local appearance, synchronizes an open Settings screen, and restores focus", async () => {
    shell();
    const user = userEvent.setup();
    await user.click(searchButton());
    await user.keyboard("display{Enter}");
    expect(screen.getByRole("radio", { name: "System" })).toBeChecked();
    await user.click(searchButton());
    await user.keyboard("theme light");
    expect(within(dialog()!).getAllByRole("option")).toEqual([screen.getByRole("option", { name: "Theme: Light" })]);
    await user.keyboard("{Enter}");
    expect(dialog()).toBeNull();
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
    await vi.waitFor(() => expect(screen.getByRole("radio", { name: "Light" })).toBeChecked());
    await vi.waitFor(() => expect(searchButton()).toHaveFocus());
  });

  it("New task and New task in another folder run the New task action", async () => {
    shell();
    const user = userEvent.setup();
    await user.click(searchButton());
    await user.keyboard("another{Enter}");
    expect(openNew).toHaveBeenCalledTimes(1);
    await user.click(searchButton());
    await user.click(screen.getByRole("option", { name: "New task" }));
    expect(openNew).toHaveBeenCalledTimes(2);
  });

  it("a New task that cannot run stays listed with its reason, and does nothing", async () => {
    shell(<Registry reason="Two tasks are open. Close one to start another." />);
    const user = userEvent.setup();
    await user.click(searchButton());
    const option = screen.getByRole("option", { name: /New task in another folder/ });
    expect(option).toHaveAttribute("aria-disabled", "true");
    expect(option).toHaveTextContent("Two tasks are open. Close one to start another.");
    await user.click(option);
    await user.keyboard("another{Enter}");
    expect(openNew).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
  });

  it("with no task owner (single-task page) the New task options say why", async () => {
    render(<AppShell><p>body</p></AppShell>);
    await userEvent.setup().click(searchButton());
    expect(screen.getByRole("option", { name: /New task in another folder/ })).toHaveTextContent("This window runs one task.");
    expect(screen.queryAllByRole("group")[0]).toBeDefined();
  });

  it("switches the language both ways, remembering it", async () => {
    shell();
    const user = userEvent.setup();
    await user.click(searchButton());
    await user.keyboard("thai{Enter}");
    await vi.waitFor(() => expect(i18n.language).toBe("th"));
    expect(localStorage.getItem("lang")).toBe("th");
    await user.keyboard("{Control>}k{/Control}");
    const back = await screen.findByRole("option", { name: "Switch language to English" });
    expect(back).toHaveTextContent("Switch language to English");
    expect(dialog()).toHaveAccessibleName("ค้นหาคำสั่ง");
    await user.keyboard("english{Enter}");
    await vi.waitFor(() => expect(i18n.language).toBe("en"));
    expect(localStorage.getItem("lang")).toBe("en");
  });

  it.each(["ja", "zh-Hans"])("switches from %s to the English option tagged for an English voice", async (lang) => {
    await i18n.changeLanguage(lang);
    shell();
    const user = userEvent.setup();
    await user.click(searchButton());
    const option = screen.getByRole("option", { name: "Switch language to English" });
    expect(within(option).getByText("Switch language to English")).toHaveAttribute("lang", "en");
    await user.click(option);
    expect(document.documentElement).toHaveAttribute("lang", "en");
    expect(localStorage.getItem("lang")).toBe("en");
  });

  it("marks the language option with the language of its own words", async () => {
    shell();
    await userEvent.setup().click(searchButton());
    expect(screen.getByText("เปลี่ยนภาษาเป็นไทย")).toHaveAttribute("lang", "th");
  });
});

describe("Thai", () => {
  it("shows the Thai labels", async () => {
    await i18n.changeLanguage("th");
    shell();
    await userEvent.setup().click(searchButton());
    expect(combo()).toHaveAttribute("placeholder", "ค้นหางาน หน้าจอ และคำสั่ง…");
    const headings = [...document.querySelectorAll("[data-palette-heading]")].map((h) => h.textContent);
    expect(headings).toEqual(["งาน", "ไปที่", "คำสั่ง"]);
    expect(names()).toContain("ตั้งค่า › ความปลอดภัย");
    expect(names()).toContain("Switch language to English");
    await userEvent.setup().keyboard("ความปลอดภัย");
    expect(names()).toEqual(["ตั้งค่า › ความปลอดภัย"]);
    await userEvent.setup().clear(combo());
    await userEvent.setup().keyboard("ธีม");
    expect(names()).toEqual(["ธีม: มืด", "ธีม: สว่าง", "ธีม: ตามเครื่องใช้อยู่"]);
  });
});

describe("a11y (axe)", () => {
  it.each(["en", "th"])("is clean with no query, a query and no result (%s)", async (lang) => {
    await i18n.changeLanguage(lang);
    shell();
    const user = userEvent.setup();
    await user.click(searchButton());
    await expectNoA11yViolations(document.body);
    await user.keyboard("set");
    await expectNoA11yViolations(document.body);
    await user.keyboard("zzzz");
    await expectNoA11yViolations(document.body);
  });
});
