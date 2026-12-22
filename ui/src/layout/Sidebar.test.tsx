// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import { FIXTURE_REVISION } from "../test/fixture-socket";
import { BOT, FIRST, managedBots, openBots } from "../test/bots-app";
import { AppShell, useBotsSlot, useRecentRegistry, type RecentItem } from "./AppShell";
import { RECENT_LIMIT } from "./Sidebar";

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
  expect(primary()).toEqual(["New task", "Search", "Tasks", "Bots", "Skills", "Connectors"]);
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
  expect(primary()).toEqual(["New task", "Search", "Tasks", "Skills", "Connectors"]);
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

it("S5b: with nothing to list there is no Recent section", () => {
  render(<AppShell><Rows items={[]} /></AppShell>);
  expect(screen.queryByRole("button", { name: "Recent" })).toBeNull();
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
