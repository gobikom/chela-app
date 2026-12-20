// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HomeBots } from "./HomeBots";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { plainText } from "../i18n/plain";
import { plusButton } from "../test/header";
import { BOT, BOT_TWO, DEFAULT_MODEL, FIRST, managedBots, OTHER_MODEL, SECOND } from "../test/bots-app";

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); });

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
  expect(sent("bots")[0]!.base).toBe(FIRST);
  accept("bots", sent("bots")[0]!.request);
  snapshot({ bots: [BOT_TWO] });
  expect(card(BOT.id)).toBeNull();
});

it("#369: a removal carries the revision of the snapshot whose list it was built from", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT, BOT_TWO] });
  act(() => management.frame({
    type: "snapshot", tasks: [], sandbox_choice: true, recent_folders: ["~/Downloads"], models: [], default_model: null,
    bots: [BOT, BOT_TWO], bots_revision: "00000000000000a7",
  }));
  await user.click(card(BOT.id).querySelector<HTMLElement>("[data-bot-menu]")!);
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  await user.click(screen.getByRole("button", { name: "Remove bot" }));
  expect(sent("bots")).toHaveLength(1);
  expect(sent("bots")[0]).toMatchObject({ base: "00000000000000a7", bots: [BOT_TWO] });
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

it("#369: a stale removal says the list changed, keeps the card, and sends nothing again", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT, BOT_TWO] });
  await user.click(card(BOT.id).querySelector<HTMLElement>("[data-bot-menu]")!);
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  await user.click(screen.getByRole("button", { name: "Remove bot" }));
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "stale" }));
  expect(await screen.findByText(en["bots.stale"])).toBeVisible();
  expect(screen.queryByText(en["bots.save_failed"])).toBeNull();
  expect(card(BOT.id)).not.toBeNull();
  expect(sent("bots")).toHaveLength(1);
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
  // #368: one name everywhere, bot first so a clipped tab still shows which bot it is: Task N · bot · folder.
  const botTab = screen.getByRole("tab", { name: /^Task 1 · 🧾 Accounting bot · Accounts-2026/ });
  expect(botTab).not.toHaveTextContent(BOT.folder);
  await user.click(plusButton());
  const row = document.querySelector<HTMLElement>(`[data-open-task="${FIRST}"]`)!;
  expect(row).toHaveTextContent("Task 1 · 🧾 Accounting bot · Accounts-2026");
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

it("Thai: the Remove confirm sits under lang=th and breaks only at <wbr> hints (#407)", async () => {
  const user = userEvent.setup();
  await i18n.changeLanguage("th");
  managedBots();
  expect(document.documentElement.lang).toBe("th");
  await user.click(card(BOT.id).querySelector<HTMLElement>("[data-bot-menu]")!);
  await user.click(screen.getByRole("menuitem", { name: plainText(th["bots.remove"]) }));
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toBe(plainText(th["bots.remove_confirm"])); // no U+200B in the DOM text: the hints are <wbr>
  expect(alert.querySelectorAll("wbr").length).toBeGreaterThan(0);
});

it("Thai: bot controls have plain accessible names, without U+200B (#407)", async () => {
  const user = userEvent.setup();
  await i18n.changeLanguage("th");
  managedBots();
  expect(screen.getByRole("button", { name: plainText(th["bots.new"]) })).toBeVisible();
  expect(screen.getByRole("button", { name: `+ ${plainText(th["bots.new_card"])}` })).toBeVisible();
  await user.click(card(BOT.id).querySelector<HTMLElement>("[data-bot-menu]")!);
  await user.click(screen.getByRole("menuitem", { name: plainText(th["bots.remove"]) }));
  expect(screen.getByRole("button", { name: plainText(th["bots.remove_yes"]) })).toBeVisible();
  expect(plainText(th["bots.remove_yes"])).not.toContain("\u200b");
});

it("Thai: the clear-bot button is named without U+200B (#407)", async () => {
  const user = userEvent.setup();
  await i18n.changeLanguage("th");
  managedBots();
  await user.click(select(BOT.id));
  expect(document.querySelector("[data-bot-clear]")).toHaveAccessibleName(plainText(th["bots.unselect"]));
  expect(screen.getByRole("button", { name: "เลิกใช้บอทนี้" })).toBeVisible();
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

const openRemove = async (user: ReturnType<typeof userEvent.setup>, id = BOT.id) => {
  await user.click(card(id).querySelector<HTMLElement>("[data-bot-menu]")!);
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
};

it("#391: while offline the Remove confirmation is disabled with the offline reason and sends nothing", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT, BOT_TWO] });
  await openRemove(user);
  act(() => management.close());
  const yes = screen.getByRole("button", { name: "Remove bot" });
  expect(yes).toHaveAttribute("aria-disabled", "true");
  expect(document.getElementById(yes.getAttribute("aria-describedby")!)).toHaveTextContent(en["tabs.reason.offline"]);
  await user.click(yes);
  expect(sent("bots")).toHaveLength(0);
  expect(screen.queryByText(en["bots.save_failed"])).toBeNull();
});

it("#391: a wire busy answer to Remove says busy, never that the save failed", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT, BOT_TWO] });
  await openRemove(user);
  await user.click(screen.getByRole("button", { name: "Remove bot" }));
  expect(sent("bots")).toHaveLength(1);
  act(() => management.frame({ type: "rejected", reason: "busy" }));
  expect(await screen.findByText(en["tabs.reason.busy"])).toBeVisible();
  expect(screen.queryByText(en["bots.save_failed"])).toBeNull();
});

it("#397: Remove writes against the revision the confirmation opened on, so a list that moved meanwhile is refused as stale", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT, BOT_TWO] });
  await openRemove(user);
  act(() => management.frame({
    type: "snapshot", tasks: [], sandbox_choice: true, recent_folders: ["~/Downloads"], models: [], default_model: null,
    bots: [{ ...BOT, name: "Renamed elsewhere" }, BOT_TWO], bots_revision: SECOND,
  }));
  await user.click(screen.getByRole("button", { name: "Remove bot" }));
  expect(sent("bots")).toHaveLength(1);
  expect(sent("bots")[0]!.base).toBe(FIRST);
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "stale" }));
  expect(await screen.findByText(en["bots.stale"])).toBeVisible();
});

it("H-opener: New and Edit hand the clicked control to the caller as the focus-return target (#410)", async () => {
  const user = userEvent.setup();
  const onNew = vi.fn();
  const onEdit = vi.fn();
  render(<HomeBots bots={[BOT]} selectedId={null} usable busy={false} onSelect={vi.fn()} onNew={onNew} onEdit={onEdit} onRemove={vi.fn()} />);
  const newButton = document.querySelector<HTMLElement>("[data-bot-new]")!;
  await user.click(newButton);
  expect(onNew).toHaveBeenLastCalledWith(newButton);
  const newCard = document.querySelector<HTMLElement>("[data-bot-new-card]")!;
  await user.click(newCard);
  expect(onNew).toHaveBeenLastCalledWith(newCard);
  const menu = document.querySelector<HTMLElement>(`[data-bot-menu="${BOT.id}"]`)!;
  await user.click(menu);
  await user.click(screen.getByRole("menuitem", { name: "Edit…" }));
  expect(onEdit).toHaveBeenCalledWith(BOT.id, menu);
});
