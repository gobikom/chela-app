import { useMemo } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { AppShell, TaskView, useChangesRegistry, useNewTaskAction } from "./AppShell";

const NAMES = ["New task", "Search", "Tasks", "Skills", "Connectors", "Changes"];
const nav = () => within(screen.getByRole("navigation", { name: "App sections" }));
/** The sidebar's own buttons (the primary group, Settings, brand, collapse), without the Recent rows. */
/** Folds the sidebar into the icon rail, where every button is named by a tooltip. */
const collapse = async (user: ReturnType<typeof userEvent.setup>) => { await user.click(screen.getByRole("button", { name: "Collapse sidebar" })); };

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

/** Registers one open task with `count` changed files (nothing listed), as the deck does for each task. */
function Badge({ count }: { count: number }) {
  useChangesRegistry(useMemo(() => [{
    id: "t", number: 1, folder: "shop", state: "done" as const, readOnly: false, preview: null, openPreview: () => {},
    changes: { files: [], more: count, outside: 0, unshown: 0, unlisted: false },
  }], [count]));
  return null;
}
function Action({ reason, open }: { reason: string | null; open: () => void }) {
  useNewTaskAction({ reason, open, openWithModel: open, startingReason: null });
  return null;
}

it("shows the chela brand in the sidebar, the header beside it and the body inside main", () => {
  render(<AppShell><p>body</p></AppShell>);
  const banner = screen.getByRole("banner");
  const main = screen.getByRole("main");
  expect(nav().getByRole("button", { name: /^chela/ })).toBeVisible();
  expect(main).toHaveTextContent("body");
  expect(banner.parentElement).toBe(main.parentElement);
  expect(screen.getByRole("navigation", { name: "App sections" }).parentElement).toBe(main.parentElement);
});

it("lists the primary slots in order with their words, and Settings last; Bots and Changes only when they apply", () => {
  render(<AppShell><p>body</p></AppShell>);
  const group = within(screen.getByRole("toolbar"));
  expect(group.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(NAMES);
  for (const name of NAMES) expect(group.getByRole("button", { name })).toHaveTextContent(name === "Search" ? /^Search/ : name);
  expect(nav().getByRole("button", { name: "Settings" })).toBeVisible();
  // No bot store: no Bots slot. Changes is always there; its badge only shows with files.
  expect(document.querySelector('[data-rail="bots"]')).toBeNull();
  expect(document.querySelector('[data-rail="changes"]')).not.toBeNull();
  expect(document.querySelector("[data-badge]")).toBeNull();
  const buttons = group.getAllByRole("button");
  // No task owner on this page: New task does nothing yet and says so.
  expect(buttons[0]).toHaveAttribute("aria-disabled", "true");
  expect(buttons[0]).toHaveAccessibleDescription("Coming soon");
  for (const button of buttons.slice(1)) expect(button).not.toHaveAttribute("aria-disabled");
  // Tasks is the screen on show; its words are visible, so there is no tooltip.
  expect(buttons[2]).toHaveAttribute("aria-current", "page");
  for (const button of buttons.slice(1)) expect(button.querySelector("[data-tip]")).toBeNull();
});

it("shows the Changes count in its name and a badge, only when files changed", () => {
  const view = render(<AppShell><Badge count={0} /></AppShell>);
  expect(screen.getByRole("button", { name: "Changes" })).toBeInTheDocument();
  expect(document.querySelector("[data-badge]")).toBeNull();
  view.rerender(<AppShell><Badge count={14} /></AppShell>);
  const changes = screen.getByRole("button", { name: "Changes, 14 files" });
  expect(changes.querySelector("[data-badge]")).toHaveAttribute("data-count", "14");
  view.rerender(<AppShell><Badge count={1} /></AppShell>);
  expect(screen.getByRole("button", { name: "Changes, 1 file" })).toBeInTheDocument();
});

it("on the collapsed rail every button has a tooltip label, shown on hover and on keyboard focus", async () => {
  render(<AppShell><p>body</p></AppShell>);
  const user = userEvent.setup();
  await collapse(user);
  const settings = screen.getByRole("button", { name: "Settings" });
  const tip = settings.querySelector<HTMLElement>("[data-tip]")!;
  expect(tip).toHaveAttribute("data-label", "Settings");
  expect(tip).toHaveAttribute("aria-hidden", "true");
  expect(tip).toHaveAttribute("data-shown", "false");
  await user.hover(settings);
  expect(tip).toHaveAttribute("data-shown", "true");
  await user.unhover(settings);
  expect(tip).toHaveAttribute("data-shown", "false");
  const connectors = screen.getByRole("button", { name: "Connectors" });
  connectors.focus();
  await user.keyboard("{ArrowUp}");
  expect(screen.getByRole("button", { name: "Skills" })).toHaveFocus();
  expect(screen.getByRole("button", { name: "Skills" }).querySelector("[data-tip]")).toHaveAttribute("data-shown", "true");
});

it("WCAG 1.4.13: the tooltip is hoverable via its bridge, stays while the pointer is over it, and Escape anywhere dismisses it until re-entry", async () => {
  render(<AppShell><button type="button">elsewhere</button></AppShell>);
  const user = userEvent.setup();
  await collapse(user);
  const changes = screen.getByRole("button", { name: "Settings" });
  const tip = changes.querySelector<HTMLElement>("[data-tip]")!;
  const bridge = tip.querySelector<HTMLElement>("[data-tip-bridge]")!;
  await user.hover(changes);
  expect(tip).toHaveAttribute("data-shown", "true");
  expect(tip.className).toMatch(/(^|\s)visible(\s|$)/);
  // Not in the way until the pointer has travelled onto it through the bridge: it then takes the pointer and stays.
  expect(tip.className).toContain("pointer-events-none");
  await user.hover(bridge);
  expect(tip.className).toContain("pointer-events-auto");
  await user.hover(tip);
  expect(tip).toHaveAttribute("data-shown", "true");
  // Escape from a different focused element (the control itself is not focused): a document listener hears it.
  screen.getByRole("button", { name: "elsewhere" }).focus();
  await user.keyboard("{Escape}");
  expect(tip).toHaveAttribute("data-shown", "false");
  expect(tip.className).toMatch(/(^|\s)invisible(\s|$)/);
  await user.unhover(tip);
  await user.hover(changes);
  expect(tip).toHaveAttribute("data-shown", "true");
});

it("the tooltip never blocks other content: gone when the pointer leaves, and on a press anywhere else", async () => {
  render(<AppShell><button type="button">elsewhere</button></AppShell>);
  const user = userEvent.setup();
  await collapse(user);
  const customize = screen.getByRole("button", { name: "Skills" });
  const tip = customize.querySelector<HTMLElement>("[data-tip]")!;
  await user.hover(customize);
  await user.hover(tip.querySelector("[data-tip-bridge]")!);
  expect(tip.className).toContain("pointer-events-auto");
  await user.unhover(customize);
  expect(tip).toHaveAttribute("data-shown", "false");
  expect(tip.className).toContain("pointer-events-none");
  // A press somewhere else dismisses it even while the pointer is still counted as over the control.
  await user.hover(customize);
  expect(tip).toHaveAttribute("data-shown", "true");
  await user.pointer({ keys: "[MouseLeft>]", target: screen.getByRole("button", { name: "elsewhere" }) });
  expect(tip).toHaveAttribute("data-shown", "false");
});

it("activating the control (click, Enter, Space) puts its tooltip away until the pointer leaves and re-enters", async () => {
  render(<AppShell><button type="button">elsewhere</button></AppShell>);
  const user = userEvent.setup();
  await collapse(user);
  const customize = screen.getByRole("button", { name: "Skills" });
  const tip = customize.querySelector<HTMLElement>("[data-tip]")!;
  await user.hover(customize);
  await user.hover(tip.querySelector("[data-tip-bridge]")!);
  expect(tip.className).toContain("pointer-events-auto");
  await user.click(tip);
  expect(tip).toHaveAttribute("data-shown", "false");
  expect(tip.className).toContain("pointer-events-none");
  expect(tip.className).toMatch(/(^|\s)invisible(\s|$)/);
  // Leaving and entering again brings it back (the e2e test covers staying over the control without re-entering).
  await user.unhover(customize);
  await user.hover(customize);
  expect(tip).toHaveAttribute("data-shown", "true");
  expect(tip.className).toContain("pointer-events-none");
  for (const key of ["{Enter}", " "]) {
    await user.unhover(customize);
    customize.blur();
    customize.focus();
    await user.keyboard("{ArrowDown}{ArrowUp}");
    expect(tip).toHaveAttribute("data-shown", "true");
    await user.keyboard(key);
    expect(tip).toHaveAttribute("data-shown", "false");
  }
});

it("the visible label text equals the name: the tooltip words and the badge number are drawn by CSS, not DOM text", async () => {
  render(<AppShell><Badge count={14} /></AppShell>);
  await collapse(userEvent.setup());
  const changes = screen.getByRole("button", { name: "Changes, 14 files" });
  expect(changes).toHaveTextContent(/^$/);
  expect(changes.querySelector("[data-tip]")).toHaveAttribute("data-label", "Changes, 14 files");
  expect(changes.querySelector("[data-badge]")).toHaveAttribute("data-count", "14");
});

it("Escape is only listened for while a tooltip is shown", async () => {
  render(<AppShell><p>body</p></AppShell>);
  const user = userEvent.setup();
  await collapse(user);
  const added = vi.spyOn(document, "addEventListener");
  expect(added).not.toHaveBeenCalledWith("keydown", expect.anything());
  await user.hover(screen.getByRole("button", { name: "Settings" }));
  expect(added).toHaveBeenCalledWith("keydown", expect.anything());
  added.mockRestore();
});

it("runs New task only while the deck says it can, and marks the rest as not current", async () => {
  const user = userEvent.setup();
  let opened = 0;
  const view = render(<AppShell><Action reason="Two tasks are open." open={() => { opened++; }} /></AppShell>);
  const item = screen.getByRole("button", { name: "New task" });
  expect(item).toHaveAttribute("aria-disabled", "true");
  expect(item).toHaveAccessibleDescription("Two tasks are open.");
  await user.click(item);
  expect(opened).toBe(0);
  view.rerender(<AppShell><Action reason={null} open={() => { opened++; }} /></AppShell>);
  expect(screen.getByRole("button", { name: "New task" })).not.toHaveAttribute("aria-disabled");
  await user.click(screen.getByRole("button", { name: "New task" }));
  expect(opened).toBe(1);
});

it("is one tab stop with vertical arrow, Home and End navigation through the primary slots", async () => {
  render(<AppShell><Badge count={2} /><button type="button">after</button></AppShell>);
  const user = userEvent.setup();
  const byName = (name: string) => screen.getByRole("button", { name });
  await user.tab();
  expect(screen.getByRole("button", { name: /^chela/ })).toHaveFocus();
  await user.tab(); // the collapse button
  await user.tab();
  expect(byName("New task")).toHaveFocus();
  for (const [key, name] of [
    ["{ArrowDown}", "Search"], ["{End}", "Changes, 2 files"], ["{Home}", "New task"],
    ["{ArrowUp}", "Changes, 2 files"], ["{ArrowDown}", "New task"],
  ] as const) {
    await user.keyboard(key);
    expect(byName(name)).toHaveFocus();
    expect(within(screen.getByRole("toolbar")).getAllByRole("button").filter((b) => b.getAttribute("tabindex") === "0")).toEqual([byName(name)]);
  }
  await user.tab(); // past the toolbar: the empty Recent's header and its link (#492), then Settings, then the page
  expect(byName("Recent")).toHaveFocus();
  await user.tab();
  expect(byName("Import chats from other apps")).toHaveFocus();
  await user.tab();
  expect(byName("Settings")).toHaveFocus();
  await user.tab();
  expect(byName("after")).toHaveFocus();
});

it("the collapse button names its state, reports aria-expanded and keeps focus when it flips, with and without the chord", async () => {
  render(<AppShell><p>body</p></AppShell>);
  const user = userEvent.setup();
  const grid = () => document.querySelector("[data-sidebar-grid]")!;
  const sidebar = () => screen.getByRole("navigation", { name: "App sections" });
  expect(sidebar()).toHaveAttribute("data-sidebar", "expanded");
  const fold = screen.getByRole("button", { name: "Collapse sidebar" });
  expect(fold).toHaveAttribute("aria-expanded", "true");
  expect(fold).toHaveAttribute("aria-controls", sidebar().id);
  fold.focus();
  await user.keyboard("{Enter}");
  expect(sidebar()).toHaveAttribute("data-sidebar", "collapsed");
  expect(grid().className).toContain("grid-cols-[56px_minmax(0,1fr)]");
  const unfold = screen.getByRole("button", { name: "Expand sidebar" });
  expect(unfold).toHaveAttribute("aria-expanded", "false");
  expect(unfold).toHaveFocus();
  await user.keyboard("{Meta>}b{/Meta}");
  expect(sidebar()).toHaveAttribute("data-sidebar", "expanded");
  expect(grid().className).toContain("grid-cols-[232px_minmax(0,1fr)]");
  await user.keyboard("{Control>}b{/Control}");
  expect(sidebar()).toHaveAttribute("data-sidebar", "collapsed");
});

it("is localized in Thai", async () => {
  render(<AppShell><Badge count={3} /></AppShell>);
  await act(() => i18n.changeLanguage("th"));
  const nav = screen.getByRole("navigation", { name: "เมนูของแอป" });
  const buttons = within(nav).getAllByRole("button").filter((b) => b.hasAttribute("aria-label"));
  expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([expect.stringMatching(/^chela/), "ย่อแถบด้านข้าง", "งานใหม่", "ค้นหา", "งาน", "สกิล", "การเชื่อมต่อ", "การเปลี่ยนแปลง 3 ไฟล์", "ตั้งค่า"]);
  expect(buttons[2]).toHaveAccessibleDescription("เร็ว ๆ นี้");
});

it("names the rail once, on the navigation landmark only", () => {
  render(<AppShell><p>body</p></AppShell>);
  expect(screen.getByRole("navigation", { name: "App sections" })).toBeInTheDocument();
  expect(screen.getByRole("toolbar")).not.toHaveAccessibleName();
});

it("leaves modified arrow keys to the browser", async () => {
  render(<AppShell><p>body</p></AppShell>);
  const user = userEvent.setup();
  screen.getByRole("button", { name: "New task" }).focus();
  for (const modifier of ["Alt", "Control", "Meta"]) {
    await user.keyboard(`{${modifier}>}{ArrowDown}{/${modifier}}`);
    expect(screen.getByRole("button", { name: "New task" })).toHaveFocus();
  }
});

it("shows an enabled Search slot with its shortcut that opens the command palette", async () => {
  render(<AppShell><p>body</p></AppShell>);
  const search = nav().getByRole("button", { name: "Search" });
  expect(search).not.toHaveAttribute("aria-disabled");
  expect(search).toHaveAttribute("aria-haspopup", "dialog");
  expect(search).toHaveAttribute("aria-keyshortcuts", "Control+K Meta+K");
  expect(within(screen.getByRole("banner")).queryByRole("button", { name: /Search/ })).toBeNull();
  await userEvent.setup().click(search);
  expect(screen.getByRole("dialog", { name: "Command palette" })).toBeInTheDocument();
});

const current = () => nav().getAllByRole("button").filter((b) => b.getAttribute("aria-current") === "page");

it.each(["click", "{Enter}", "{ }"])("opens Settings with %s and the task view returns without unmounting", async (how) => {
  render(<AppShell><TaskView><input aria-label="draft" /></TaskView></AppShell>);
  const user = userEvent.setup();
  const settings = screen.getByRole("button", { name: "Settings" });
  const draft = screen.getByRole("textbox", { name: "draft" });
  await user.type(draft, "kept");
  if (how === "click") await user.click(settings);
  else { settings.focus(); await user.keyboard(how); }
  expect(current()).toEqual([settings]);
  expect(settings).toHaveFocus();
  expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  expect(draft).toBeInTheDocument();
  expect(draft).not.toBeVisible();
  // Toggling the current screen is not a way back; the header tab is. Here, Skills replaces Settings.
  await user.click(screen.getByRole("button", { name: "Skills" }));
  expect(current()).toEqual([screen.getByRole("button", { name: "Skills" })]);
  expect(screen.getByRole("heading", { level: 1, name: "Skills" })).toBeVisible();
  expect(draft).toHaveValue("kept");
});

it("Changes opens its page with the count, and Undo is a disabled button with its reason", async () => {
  render(<AppShell><TaskView><p>body</p></TaskView><Badge count={14} /></AppShell>);
  await userEvent.click(screen.getByRole("button", { name: "Changes, 14 files" }));
  expect(screen.getByRole("heading", { level: 1, name: "Changes" })).toBeVisible();
  expect(screen.getByText("14 files changed in your open tasks.", { selector: '[role="status"]' })).toBeVisible();
  const undo = screen.getByRole("button", { name: "Undo all from this task" });
  expect(undo).toHaveAttribute("aria-disabled", "true");
  expect(undo).toHaveAccessibleDescription("Undo needs a chela update");
});

it("navigates without touching the URL, history or storage", async () => {
  const before = { href: location.href, length: history.length, storage: localStorage.length };
  render(<AppShell><TaskView><p>body</p></TaskView></AppShell>);
  await userEvent.click(screen.getByRole("button", { name: "Settings" }));
  expect({ href: location.href, length: history.length, storage: localStorage.length }).toEqual(before);
});

it("one Tab from the rail on Settings reaches the selected page tab, and Language & display holds the Language radio", async () => {
  render(<AppShell><TaskView><button type="button">hidden task control</button></TaskView></AppShell>);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await user.tab();
  expect(screen.getByRole("tab", { name: "AI services" })).toHaveFocus();
  await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
  expect(screen.getByRole("tab", { name: "Language & display" })).toHaveAttribute("aria-selected", "true");
  await user.tab();
  expect(screen.getByRole("radio", { name: "English" })).toHaveFocus();
  expect(screen.getByRole("radio", { name: "English" })).toBeChecked();
});
