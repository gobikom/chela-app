// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { plusButton } from "../test/header";
import { BOT, BOT_TWO, DEFAULT_MODEL, FIRST, managedBots, OTHER_MODEL } from "../test/bots-app";

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__; });

const section = () => document.querySelector<HTMLElement>("[data-home-bots]");
const card = (id: string) => document.querySelector<HTMLElement>(`[data-bot="${id}"]`)!;
const select = (id: string) => card(id).querySelector<HTMLButtonElement>("[data-bot-select]")!;
const box = () => screen.getByRole("textbox", { name: "Message to chela" });
const chip = () => document.querySelector<HTMLElement>('[data-chip="bot"]');
const creates = (sent: (type: string) => Record<string, unknown>[]) => sent("create");

it("H1: shows no Bots section on a host without a bot store", () => {
  managedBots({ bots: null });
  expect(section()).toBeNull();
  expect(document.body).not.toHaveTextContent(en["bots.title"]);
});

it("H1: a card shows emoji, name and the folder's name only; the full path is never text", () => {
  managedBots({ bots: [BOT, BOT_TWO] });
  expect(within(section()!).getByRole("heading", { level: 2, name: "Bots" })).toBeVisible();
  expect(card(BOT.id)).toHaveTextContent("🧾");
  expect(card(BOT.id)).toHaveTextContent("Accounting bot");
  expect(card(BOT.id)).toHaveTextContent("Accounts-2026");
  expect(section()!.textContent).not.toContain("/Users/somchai");
  expect(card(BOT.id).querySelector("[data-bot-folder]")!.parentElement).toHaveAttribute("title", BOT.folder);
  expect(section()!.querySelector("[data-bot-new-card]")).not.toBeNull();
});

it("H1: choosing a card binds the composer; the next send creates the task in the bot's folder with workspace-write", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots();
  await user.click(select(BOT.id));
  expect(chip()).toHaveTextContent("Accounting bot");
  expect(select(BOT.id)).toHaveAttribute("aria-pressed", "true");
  // The folder and model chips give way to the bot's.
  expect(document.querySelector('[data-chip="folder"]')).toBeNull();
  await user.type(box(), "Sort the receipts{Enter}");
  await waitFor(() => expect(creates(sent)).toHaveLength(1));
  expect(creates(sent)[0]).toMatchObject({ folder: BOT.folder, sandbox: "workspace-write" });
  expect(creates(sent)[0]).not.toHaveProperty("model");
  // A bot's choices never become the saved defaults.
  expect(sent("preferences")).toHaveLength(0);
});

it("U4: the bot's model is sent while offered and not the default; a model no longer offered falls back to the default", async () => {
  const user = userEvent.setup();
  const first = managedBots({ bots: [BOT_TWO] });
  await user.click(select(BOT_TWO.id));
  await user.type(box(), "Post it{Enter}");
  await waitFor(() => expect(creates(first.sent)).toHaveLength(1));
  expect(creates(first.sent)[0]).toMatchObject({ folder: BOT_TWO.folder, sandbox: "workspace-write", model: OTHER_MODEL.id });
  cleanup();
  const second = managedBots({ bots: [BOT_TWO], models: [DEFAULT_MODEL] });
  await user.click(select(BOT_TWO.id));
  await user.type(box(), "Post it{Enter}");
  await waitFor(() => expect(creates(second.sent)).toHaveLength(1));
  expect(creates(second.sent)[0]).not.toHaveProperty("model");
  // The profile itself is untouched: nothing was saved.
  expect(second.sent("bots")).toHaveLength(0);
});

it("the chip's × returns to the folder chip and a plain send uses the Home folder", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots();
  await user.click(select(BOT.id));
  await user.click(document.querySelector<HTMLElement>("[data-bot-clear]")!);
  expect(chip()).toBeNull();
  expect(document.querySelector('[data-chip="folder"]')).not.toBeNull();
  await user.type(box(), "Hello{Enter}");
  await waitFor(() => expect(creates(sent)).toHaveLength(1));
  expect(creates(sent)[0]).toMatchObject({ folder: "~/Downloads" });
});

it("removing the selected bot (another window) clears the chip", async () => {
  const user = userEvent.setup();
  const { snapshot } = managedBots({ bots: [BOT, BOT_TWO] });
  await user.click(select(BOT.id));
  expect(chip()).not.toBeNull();
  snapshot({ bots: [BOT_TWO] });
  expect(chip()).toBeNull();
  expect(card(BOT.id)).toBeNull();
});

it("H2: Remove asks first, says the folder stays, then sends the list without the bot", async () => {
  const user = userEvent.setup();
  const { sent, accept, snapshot } = managedBots({ bots: [BOT, BOT_TWO] });
  await user.click(card(BOT.id).querySelector<HTMLElement>("[data-bot-menu]")!);
  expect(screen.getByRole("menuitem", { name: "Edit…" })).toBeVisible();
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Its folder and files stay.");
  expect(sent("bots")).toHaveLength(0);
  await user.click(screen.getByRole("button", { name: "Remove bot" }));
  expect(sent("bots")).toHaveLength(1);
  expect(sent("bots")[0]!.bots).toEqual([BOT_TWO]);
  accept("bots", sent("bots")[0]!.request);
  snapshot({ bots: [BOT_TWO] });
  expect(card(BOT.id)).toBeNull();
});

it("H2: Cancel keeps the bot and sends nothing", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots();
  await user.click(card(BOT.id).querySelector<HTMLElement>("[data-bot-menu]")!);
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(sent("bots")).toHaveLength(0);
  expect(card(BOT.id)).not.toBeNull();
});

it("a refused removal is said on Home", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots();
  await user.click(card(BOT.id).querySelector<HTMLElement>("[data-bot-menu]")!);
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  await user.click(screen.getByRole("button", { name: "Remove bot" }));
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "denied" }));
  expect(await screen.findByText(en["bots.save_failed"])).toBeVisible();
});

it("H3: without the Safety choice the cards are disabled with the unavailable text and nothing binds", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots({ sandboxChoice: false });
  expect(screen.getByText(en["bots.unavailable"])).toBeVisible();
  expect(select(BOT.id)).toHaveAttribute("aria-disabled", "true");
  await user.click(select(BOT.id));
  expect(chip()).toBeNull();
  expect(section()!.querySelector("[data-bot-new]")).toHaveAttribute("aria-disabled", "true");
  expect(sent("create")).toHaveLength(0);
});

it("an open task row names its bot, and the name goes when the task closes", async () => {
  const user = userEvent.setup();
  const { snapshot, task, sent, accept } = managedBots();
  await user.click(select(BOT.id));
  await user.type(box(), "Sort{Enter}");
  await waitFor(() => expect(sent("create")).toHaveLength(1));
  const request = sent("create")[0]!.request;
  accept("create", request);
  snapshot({ tasks: [{ task: FIRST, request, phase: "ready" }] });
  act(() => task(FIRST).onopen?.());
  // #366: the tab names the bot, not the folder.
  const botTab = screen.getByRole("tab", { name: /^Task 1 · .*🧾 Accounting bot/ });
  expect(botTab).not.toHaveTextContent(BOT.folder);
  await user.click(plusButton());
  const row = document.querySelector<HTMLElement>(`[data-open-task="${FIRST}"]`)!;
  expect(row).toHaveTextContent("🧾 Accounting bot");
  expect(row.querySelector("[data-task-bot]")).not.toBeNull();
  snapshot({ tasks: [] });
  expect(document.querySelector(`[data-open-task="${FIRST}"]`)).toBeNull();
});

it("Thai: the Bots section uses บอท", async () => {
  await i18n.changeLanguage("th");
  managedBots();
  expect(within(section()!).getByRole("heading", { level: 2, name: th["bots.title"] })).toBeVisible();
  expect(th["bots.title"]).toBe("บอท");
});

it("at 6 bots the New buttons are hidden and the limit is said", () => {
  const bots = Array.from({ length: 6 }, (_, i) => ({ ...BOT, id: `b0000000-0000-4000-8000-00000000000${i + 1}`, name: `Bot ${i + 1}` }));
  managedBots({ bots });
  expect(document.querySelector("[data-bot-new]")).toBeNull();
  expect(document.querySelector("[data-bot-new-card]")).toBeNull();
  expect(screen.getByText(en["bots.limit"])).toBeVisible();
});

it("the ⋯ menu moves with the arrow keys, Home and End, and Escape returns focus to its button", async () => {
  const user = userEvent.setup();
  managedBots();
  const menu = card(BOT.id).querySelector<HTMLElement>("[data-bot-menu]")!;
  await user.click(menu);
  const edit = screen.getByRole("menuitem", { name: "Edit…" });
  const remove = screen.getByRole("menuitem", { name: "Remove…" });
  expect(edit).toHaveFocus();
  await user.keyboard("{ArrowDown}");
  expect(remove).toHaveFocus();
  await user.keyboard("{ArrowDown}");
  expect(edit).toHaveFocus();
  await user.keyboard("{ArrowUp}");
  expect(remove).toHaveFocus();
  await user.keyboard("{Home}");
  expect(edit).toHaveFocus();
  await user.keyboard("{End}");
  expect(remove).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("menu")).toBeNull();
  expect(menu).toHaveFocus();
});

it("the bot stays selected after a send", async () => {
  const user = userEvent.setup();
  const { snapshot, task, sent, accept } = managedBots();
  await user.click(select(BOT.id));
  await user.type(box(), "Sort{Enter}");
  await waitFor(() => expect(sent("create")).toHaveLength(1));
  const request = sent("create")[0]!.request;
  accept("create", request);
  snapshot({ tasks: [{ task: FIRST, request, phase: "ready" }] });
  act(() => task(FIRST).onopen?.());
  await user.click(plusButton());
  expect(chip()).toHaveTextContent("Accounting bot");
  expect(select(BOT.id)).toHaveAttribute("aria-pressed", "true");
});

it("H2: Remove is held (disabled with the busy reason) while a Restore replaces the saved settings, and works again when it fails", async () => {
  const user = userEvent.setup();
  let answer!: (value: string) => void;
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
    invoke: vi.fn((_command: string, args?: { action?: string }) => args?.action === "get" ? Promise.resolve("restorable") : new Promise<string>((resolve) => { answer = resolve; })),
  };
  const { sent, accept } = managedBots({ bots: [BOT, BOT_TWO] });
  await user.click(await screen.findByRole("button", { name: en["prefs_reset.restore"] }));
  await user.click(card(BOT.id).querySelector<HTMLElement>("[data-bot-menu]")!);
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  // The Restore is running: the confirmation was built from the old list and must not send it.
  const yes = screen.getByRole("button", { name: "Remove bot" });
  expect(yes).toHaveAttribute("aria-disabled", "true");
  await user.click(yes);
  expect(sent("bots")).toHaveLength(0);
  await act(async () => { answer("restore_failed"); });
  await waitFor(() => expect(screen.getByRole("button", { name: "Remove bot" })).not.toHaveAttribute("aria-disabled"));
  await user.click(screen.getByRole("button", { name: "Remove bot" }));
  expect(sent("bots")).toHaveLength(1);
  expect(sent("bots")[0]!.bots).toEqual([BOT_TWO]);
  accept("bots", sent("bots")[0]!.request);
});
