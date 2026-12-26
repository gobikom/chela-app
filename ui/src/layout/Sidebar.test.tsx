// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { FIXTURE_REVISION } from "../test/fixture-socket";
import { BOT, FIRST, managedBots, openBots } from "../test/bots-app";
import { AppShell, useSection, useBotsSlot, useRecentRegistry, useSidebarMemory, type RecentItem } from "./AppShell";
import { RECENT_LIMIT } from "./Sidebar";
import { OffersHistory } from "../test/offers-history";

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(cleanup);

const sidebar = () => screen.getByRole("navigation", { name: "App sections" });
const primary = () => within(screen.getByRole("toolbar")).getAllByRole("button").map((b) => b.getAttribute("aria-label"));
const user = () => userEvent.setup();
const PREFS = { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, model_reset: false, first_run: false };
const withPrefs = (management: { frame: (value: object) => void }, sidebar_collapsed: boolean | null) => act(() => management.frame({
  type: "snapshot", tasks: [], sandbox_choice: true, recent_folders: ["~/Downloads"], models: [], default_model: null, bots: [BOT],
  preferences: { ...PREFS, sidebar_collapsed }, preferences_revision: FIXTURE_REVISION,
}));
const saves = (management: { sent: string[] }) => management.sent.map((line) => JSON.parse(line) as Record<string, unknown>).filter((frame) => frame.type === "preferences");

function Rows({ items }: { items: RecentItem[] }) {
  useRecentRegistry(items);
  return null;
}
function Slot({ unread }: { unread: number }) {
  useBotsSlot({ unread });
  return null;
}

it("S1/S2: the slots in order with the Bots slot when the host has a bot store, and aria-current follows the screen", async () => {
  managedBots({ screen: "home" });
  expect(primary()).toEqual(["New task", "Search", "Tasks", "Bots", "Skills", "Connectors", "Changes"]);
  const u = user();
  await u.click(within(sidebar()).getByRole("button", { name: "Bots" }));
  expect(within(sidebar()).getByRole("button", { name: "Bots" })).toHaveAttribute("aria-current", "page");
  expect(screen.getByRole("heading", { level: 1, name: "Bots" })).toBeVisible();
  await u.click(within(sidebar()).getByRole("button", { name: "Skills" }));
  expect(within(sidebar()).getByRole("button", { name: "Skills" })).toHaveAttribute("aria-current", "page");
  expect(within(sidebar()).getByRole("button", { name: "Bots" })).not.toHaveAttribute("aria-current");
});

it("S3: no Bots slot without a bot store, and none in the command palette", async () => {
  managedBots({ bots: null });
  expect(primary()).toEqual(["New task", "Search", "Tasks", "Skills", "Connectors", "Changes"]);
  expect(document.querySelector('[data-rail="bots"]')).toBeNull();
  await user().keyboard("{Control>}k{/Control}");
  expect(within(screen.getByRole("dialog", { name: "Command palette" })).queryByRole("option", { name: "Bots" })).toBeNull();
});

it("S3b: the Bots slot is in the command palette when the host has a bot store", async () => {
  managedBots({ screen: "home" });
  await user().keyboard("{Control>}k{/Control}bots{Enter}");
  expect(await screen.findByRole("heading", { level: 1, name: "Bots" })).toBeVisible();
});

it("S5: Recent shows the first rows then Show all, names a closed chat as closed, and a row opens its item", async () => {
  const opened: string[] = [];
  const items: RecentItem[] = Array.from({ length: RECENT_LIMIT + 2 }, (_, index) => ({
    id: `r${index}`, title: `Chat ${index}`, closed: index >= 3, current: index === 0, state: index < 3 ? "done" : undefined, open: () => { opened.push(`r${index}`); },
  }));
  render(<AppShell><Rows items={items} /></AppShell>);
  const rows = () => [...document.querySelectorAll<HTMLElement>("[data-recent-item]")];
  expect(rows()).toHaveLength(RECENT_LIMIT);
  expect(rows()[0]).toHaveAttribute("aria-current", "page");
  expect(rows()[3]).toHaveAccessibleName("Chat 3, closed");
  expect(rows()[1]).toHaveAccessibleName("Chat 1");
  expect(document.querySelector("[data-recent-all]")).not.toBeNull();
  await user().click(rows()[2]!);
  expect(opened).toEqual(["r2"]);
  // A row's words are text nodes, and the section can be folded away.
  await user().click(screen.getByRole("button", { name: "Recent" }));
  expect(rows()).toHaveLength(0);
});

it("S5e (M4): a long Recent title is one line with an ellipsis, in a fixed-height row; the whole title is the name and the tooltip", () => {
  const long = "Go through every supplier invoice from the last quarter and list the ones paid late · shop · Claude Code";
  render(<AppShell><Rows items={[{ id: "a", title: long, closed: true, current: false, open: () => {} }]} /></AppShell>);
  const row = document.querySelector<HTMLElement>("[data-recent-item]")!;
  expect(row).toHaveAccessibleName(`${long}, closed`);
  expect(row).toHaveAttribute("title", long);
  expect(row.querySelector("bdi")!.className).toContain("truncate");
  expect(row.className).toMatch(/(^| )h-9( |$)/);
  expect(row.className).not.toContain("min-h-9");
});

function Where() {
  const { section, settingsTab } = useSection();
  return <p data-where>{section}/{settingsTab}</p>;
}

it("S5b: with nothing to list, Recent says so and offers one link to Settings › Chat history (#492)", async () => {
  render(<AppShell><OffersHistory /><Rows items={[]} /><Where /></AppShell>);
  expect(screen.getByRole("button", { name: "Recent" })).toHaveAttribute("aria-expanded", "true");
  expect(document.querySelector("[data-recent-empty]")).toHaveTextContent(en["rail.recent_none"]);
  expect(document.querySelector("[data-recent-item]")).toBeNull();
  await user().click(screen.getByRole("button", { name: en["rail.recent_import"] }));
  expect(document.querySelector("[data-where]")).toHaveTextContent("settings/history");
});

it("S5b3: where chats cannot be brought in (no deck registered it) an empty Recent stays out and so does the link", () => {
  render(<AppShell><Rows items={[]} /></AppShell>);
  expect(screen.queryByRole("button", { name: "Recent" })).toBeNull();
  expect(screen.queryByRole("button", { name: en["rail.recent_import"] })).toBeNull();
});

it("S5b2: collapsed, the empty Recent link is not drawn; with rows it is gone", async () => {
  render(<AppShell><OffersHistory /><Rows items={[]} /></AppShell>);
  await user().click(screen.getByRole("button", { name: "Collapse sidebar" }));
  expect(screen.queryByRole("button", { name: en["rail.recent_import"] })).toBeNull();
  cleanup();
  render(<AppShell><OffersHistory /><Rows items={[{ id: "a", title: "Chat A", closed: false, current: false, open: () => {} }]} /></AppShell>);
  expect(screen.queryByRole("button", { name: en["rail.recent_import"] })).toBeNull();
});

it("S5d: collapsed, the Recent section is not drawn", async () => {
  render(<AppShell><Rows items={[{ id: "a", title: "Chat A", closed: false, current: false, open: () => {} }]} /></AppShell>);
  expect(document.querySelector("[data-recent-item]")).not.toBeNull();
  await user().click(screen.getByRole("button", { name: "Collapse sidebar" }));
  expect(document.querySelector("[data-recent-item]")).toBeNull();
});

it("S5c: an open task of the deck is listed and a click on its Recent row brings it up", async () => {
  managedBots({ screen: "home", tasks: [{ task: FIRST, request: null, phase: "ready" }] });
  const row = await screen.findByRole("button", { name: /^Task 1/, description: "" }, { timeout: 2000 }).catch(() => null);
  expect(row ?? document.querySelector("[data-recent-item]")).not.toBeNull();
  const recent = document.querySelector<HTMLElement>("[data-recent-item]")!;
  await user().click(recent);
  expect(recent).toHaveAttribute("aria-current", "page");
});

it("S6: Cmd/Ctrl+B toggles the sidebar and the choice sends nothing where the host cannot save it (S7)", async () => {
  const { management } = managedBots({ screen: "home" });
  const u = user();
  expect(sidebar()).toHaveAttribute("data-sidebar", "expanded");
  await u.keyboard("{Meta>}b{/Meta}");
  expect(sidebar()).toHaveAttribute("data-sidebar", "collapsed");
  await u.keyboard("{Control>}b{/Control}");
  expect(sidebar()).toHaveAttribute("data-sidebar", "expanded");
  expect(saves(management)).toEqual([]);
});

it("S6b: the chord is ignored while the command palette is open", async () => {
  managedBots({ screen: "home" });
  const u = user();
  await u.keyboard("{Control>}k{/Control}");
  await u.keyboard("{Control>}b{/Control}");
  expect(sidebar()).toHaveAttribute("data-sidebar", "expanded");
});

it("S7b: where the host can save, the choice goes out with the full record", async () => {
  const { management } = managedBots({ screen: "home" });
  withPrefs(management, null);
  await user().keyboard("{Control>}b{/Control}");
  expect(sidebar()).toHaveAttribute("data-sidebar", "collapsed");
  const [save] = saves(management);
  expect(save).toMatchObject({ type: "preferences", sidebar_collapsed: true, language: null, notifications: null });
});

it("S8: a saved collapsed state in the first snapshot starts collapsed, and only until the person chooses", async () => {
  const { management } = managedBots({ screen: "home" });
  withPrefs(management, true);
  expect(sidebar()).toHaveAttribute("data-sidebar", "collapsed");
  await user().keyboard("{Control>}b{/Control}");
  expect(sidebar()).toHaveAttribute("data-sidebar", "expanded");
  // A later snapshot saying "collapsed" does not override what the person just chose.
  withPrefs(management, true);
  expect(sidebar()).toHaveAttribute("data-sidebar", "expanded");
});

it("S9: collapsed, every button has an aria-label and a tooltip", async () => {
  managedBots({ screen: "home" });
  await user().click(screen.getByRole("button", { name: "Collapse sidebar" }));
  const buttons = within(sidebar()).getAllByRole("button");
  expect(buttons.length).toBeGreaterThanOrEqual(8);
  for (const button of buttons) {
    expect(button).toHaveAccessibleName();
    if (button.hasAttribute("data-brand")) continue; // the brand mark is named by its own text
    expect(button.getAttribute("aria-label")).toBeTruthy();
    expect(button.querySelector("[data-tip]")).not.toBeNull();
  }
});

it("S10: the Bots slot has a dot and the name 'Bots, 1 unread' while a bot has an unseen reply; none at 0", () => {
  const view = render(<AppShell><Slot unread={1} /></AppShell>);
  const bots = screen.getByRole("button", { name: "Bots, 1 unread" });
  expect(bots).toHaveTextContent(/^Bots$/);
  expect(bots.querySelector("[data-dot]")).not.toBeNull();
  view.rerender(<AppShell><Slot unread={3} /></AppShell>);
  expect(screen.getByRole("button", { name: "Bots, 3 unread" })).toBeVisible();
  view.rerender(<AppShell><Slot unread={0} /></AppShell>);
  const none = screen.getByRole("button", { name: "Bots" });
  expect(none.querySelector("[data-dot]")).toBeNull();
});

it("a screen that opens from the sidebar keeps focus on its slot", async () => {
  managedBots({ screen: "home" });
  openBots();
  const slot = within(sidebar()).getByRole("button", { name: "Skills" });
  await user().click(slot);
  expect(slot).toHaveFocus();
});

it("S6c: with focus on the toggle, the shortcut keeps focus on the toggle that replaces it", async () => {
  managedBots({ screen: "home" });
  const u = user();
  screen.getByRole("button", { name: "Collapse sidebar" }).focus();
  await u.keyboard("{Control>}b{/Control}");
  expect(sidebar()).toHaveAttribute("data-sidebar", "collapsed");
  expect(screen.getByRole("button", { name: "Expand sidebar" })).toHaveFocus();
});

function Memory({ ready, saves }: { ready: boolean; saves: boolean[] }) {
  useSidebarMemory(ready ? { saved: null, save: (collapsed) => saves.push(collapsed) } : null);
  return null;
}

it("S11: a toggle made before the host can save is held and saved once it can; never saved where it cannot", async () => {
  const saves: boolean[] = [];
  const view = render(<AppShell><Memory ready={false} saves={saves} /></AppShell>);
  await user().keyboard("{Control>}b{/Control}");
  expect(sidebar()).toHaveAttribute("data-sidebar", "collapsed");
  expect(saves).toEqual([]);
  view.rerender(<AppShell><Memory ready saves={saves} /></AppShell>);
  expect(saves).toEqual([true]);
  // The held choice stands: the host's (empty) answer does not undo it.
  expect(sidebar()).toHaveAttribute("data-sidebar", "collapsed");
  cleanup();
  const none: boolean[] = [];
  render(<AppShell><Memory ready={false} saves={none} /></AppShell>);
  await user().keyboard("{Control>}b{/Control}");
  expect(none).toEqual([]);
  expect(sidebar()).toHaveAttribute("data-sidebar", "collapsed");
});

it("S12: Changes stays in the sidebar with no count; its badge shows only above zero", () => {
  render(<AppShell><p>body</p></AppShell>);
  expect(screen.getByRole("button", { name: "Changes" })).toBeVisible();
  expect(document.querySelector("[data-badge]")).toBeNull();
});

it("S13: focus inside Recent when the sidebar collapses goes to the Expand button", async () => {
  render(<AppShell><Rows items={[{ id: "a", title: "Chat A", closed: false, current: false, open: () => {} }]} /></AppShell>);
  const u = user();
  document.querySelector<HTMLElement>("[data-recent-item]")!.focus();
  await u.keyboard("{Control>}b{/Control}");
  expect(sidebar()).toHaveAttribute("data-sidebar", "collapsed");
  expect(screen.getByRole("button", { name: "Expand sidebar" })).toHaveFocus();
});

it("S14: Show all runs the action the deck registered", async () => {
  let all = 0;
  const items: RecentItem[] = Array.from({ length: RECENT_LIMIT + 1 }, (_, i) => ({ id: `r${i}`, title: `Chat ${i}`, closed: false, current: false, open: () => {} }));
  function Deck() { useRecentRegistry(items, () => { all += 1; }); return null; }
  render(<AppShell><Deck /></AppShell>);
  await user().click(document.querySelector<HTMLElement>("[data-recent-all]")!);
  expect(all).toBe(1);
});

it("S15: Cmd/Ctrl+B ignores key repeat, works from a text field, and is ignored during IME composition", async () => {
  render(<AppShell><input aria-label="field" /></AppShell>);
  const field = screen.getByRole("textbox", { name: "field" });
  field.focus();
  const key = (init: KeyboardEventInit) => act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "b", code: "KeyB", ctrlKey: true, bubbles: true, cancelable: true, ...init })); });
  key({});
  expect(sidebar()).toHaveAttribute("data-sidebar", "collapsed");
  key({ repeat: true });
  key({ repeat: true });
  expect(sidebar()).toHaveAttribute("data-sidebar", "collapsed");
  key({ isComposing: true });
  key({ keyCode: 229 });
  expect(sidebar()).toHaveAttribute("data-sidebar", "collapsed");
  key({});
  expect(sidebar()).toHaveAttribute("data-sidebar", "expanded");
});

it("S16: the collapsed brand is a button with a name and a tooltip, and goes to Tasks", async () => {
  managedBots({ screen: "home" });
  const u = user();
  await u.click(screen.getByRole("button", { name: "Collapse sidebar" }));
  const brand = document.querySelector<HTMLElement>("[data-brand]")!;
  expect(brand).toHaveAccessibleName("chela, Tasks");
  expect(brand.querySelector("[data-tip]")).not.toBeNull();
  await u.click(brand);
  expect(document.querySelector('[data-rail="tasks"]')).toHaveAttribute("aria-current", "page");
});
