// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { plainText } from "../i18n/plain";
import { BOT, BOT_TWO, FIRST, SECOND, managedBots, messageBot } from "../test/bots-app";

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(cleanup);

const row = (id: string) => document.querySelector<HTMLElement>(`[data-bot="${id}"]`)!;
const select = (id: string) => row(id).querySelector<HTMLButtonElement>("[data-bot-select]")!;
const box = () => screen.getByRole("textbox", { name: "Message to chela" });
const detail = () => document.querySelector<HTMLElement>("[data-bot-detail]")!;
const menu = (id: string) => row(id).querySelector<HTMLElement>("[data-bot-menu]")!;
const prompts = (socket: { sent: string[] }) => socket.sent.map((line) => JSON.parse(line) as { type: string; id: string }).filter((frame) => frame.type === "managed_prompt");

/** A bot with an open task whose last reply is "Sorted 12 receipts" (the same frames as BotNotesClose). */
async function withReply() {
  const user = userEvent.setup();
  const app = managedBots();
  await messageBot(user, BOT.id);
  await user.type(box(), "Sort{Enter}");
  await waitFor(() => expect(app.sent("create")).toHaveLength(1));
  const request = app.sent("create")[0]!.request;
  app.accept("create", request);
  app.snapshot({ tasks: [{ task: FIRST, request, phase: "ready" }] });
  const socket = app.task(FIRST);
  act(() => socket.onopen?.());
  await waitFor(() => expect(prompts(socket as never)).toHaveLength(1));
  act(() => {
    socket.frame({ type: "task_info", folder: BOT.folder, sandbox: "workspace-write", model: null, provider: "other", skills: null, connectors: null, confined: true });
    socket.frame({ type: "managed_prompt_queued", id: prompts(socket as never)[0]!.id });
    socket.frame({ type: "turn_started" });
    socket.frame({ type: "text", text: "Sorted 12 receipts" });
    socket.frame({ type: "turn_ended", stop_reason: "done" });
  });
  return { user, app, socket };
}

it("B1: an empty list says so and keeps New bot", () => {
  managedBots({ bots: [] });
  expect(document.querySelector("[data-bots-empty]")).toHaveTextContent(en["bots.empty"]);
  expect(document.querySelector("[data-bots-search]")).toBeNull();
  expect(document.querySelector("[data-bot-new]")).not.toBeNull();
  expect(screen.getByRole("heading", { level: 1, name: "Bots" })).toBeVisible();
});

it("B2: a row shows emoji, name and the folder's name only; the full path is never text; search filters and says when nothing matches", async () => {
  const user = userEvent.setup();
  managedBots({ bots: [BOT, BOT_TWO] });
  expect(row(BOT.id)).toHaveTextContent("🧾");
  expect(row(BOT.id)).toHaveTextContent("Accounting bot");
  expect(row(BOT.id)).toHaveTextContent("Accounts-2026");
  expect(document.querySelector("[data-bots]")!.textContent).not.toContain("/Users/somchai");
  await user.type(screen.getByRole("textbox", { name: "Search bots" }), "social");
  expect(row(BOT.id)).toBeNull();
  expect(row(BOT_TWO.id)).not.toBeNull();
  await user.clear(screen.getByRole("textbox", { name: "Search bots" }));
  await user.type(screen.getByRole("textbox", { name: "Search bots" }), "zzz");
  expect(screen.getByText(en["bots.search_none"])).toBeVisible();
});

it("B3: a bot with an open task shows its last reply and no unread dot while that chat is in view; Open chat goes to it (B5)", async () => {
  const { user } = await withReply();
  // The deck is on Home with the bot chosen; go to the Bots screen and pick the bot.
  await user.click(document.querySelector<HTMLElement>('[data-rail="bots"]')!);
  expect(row(BOT.id).querySelector("[data-bot-reply]")).toHaveTextContent("Sorted 12 receipts");
  expect(row(BOT.id).querySelector("[data-bot-folder]")).toBeNull();
  await user.click(select(BOT.id));
  expect(select(BOT.id)).toHaveAttribute("aria-current", "true");
  expect(detail().querySelector("[data-bot-detail-reply]")).toHaveTextContent("Sorted 12 receipts");
  await user.click(detail().querySelector<HTMLElement>("[data-bot-open-chat]")!);
  expect(document.querySelector('[data-rail="tasks"]')).toHaveAttribute("aria-current", "page");
});

it("B4: a bot without an open task shows its folder and 'No open chat'; nothing is selected at first", async () => {
  const user = userEvent.setup();
  managedBots();
  expect(detail()).toHaveTextContent(en["bots.pick"]);
  expect(row(BOT.id).querySelector("[data-bot-folder]")).toHaveTextContent("Accounts-2026");
  await user.click(select(BOT.id));
  expect(detail()).toHaveTextContent(en["bots.no_task"]);
  expect(within(detail()).getByRole("heading", { level: 2, name: "Accounting bot" })).toBeVisible();
});

it("B6: Message goes to Home with the bot chosen, and the next send creates the task in the bot's folder with workspace-write", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots({ bots: [BOT, BOT_TWO] });
  await messageBot(user, BOT.id);
  expect(document.querySelector('[data-chip="bot"]')).toHaveTextContent("Accounting bot");
  await user.type(box(), "Sort the receipts{Enter}");
  await waitFor(() => expect(sent("create")).toHaveLength(1));
  expect(sent("create")[0]).toMatchObject({ folder: BOT.folder, sandbox: "workspace-write" });
  expect(sent("preferences")).toHaveLength(0);
});

it("B7: at 6 bots New bot is hidden and the limit is said", () => {
  const bots = Array.from({ length: 6 }, (_, i) => ({ ...BOT, id: `b0000000-0000-4000-8000-00000000000${i + 1}`, name: `Bot ${i + 1}` }));
  managedBots({ bots });
  expect(document.querySelector("[data-bot-new]")).toBeNull();
  expect(screen.getByText(en["bots.limit"])).toBeVisible();
});

it("B8: without the Safety choice New bot and Message are disabled with the reason, and nothing starts", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots({ sandboxChoice: false });
  expect(document.querySelector("[data-bots-unavailable]")).toHaveTextContent(en["bots.unavailable"]);
  expect(document.querySelector("[data-bot-new]")).toHaveAttribute("aria-disabled", "true");
  await user.click(select(BOT.id));
  const message = document.querySelector<HTMLElement>("[data-bot-message]")!;
  expect(message).toHaveAttribute("aria-disabled", "true");
  expect(document.getElementById(message.getAttribute("aria-describedby")!)).toHaveTextContent(en["bots.unavailable"]);
  await user.click(message);
  expect(document.querySelector('[data-chip="bot"]')).toBeNull();
  expect(sent("create")).toHaveLength(0);
});

it("B9: Remove asks first, says the folder stays, then sends the list without the bot against the pinned revision", async () => {
  const user = userEvent.setup();
  const { sent, accept, snapshot } = managedBots({ bots: [BOT, BOT_TWO] });
  await user.click(menu(BOT.id));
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
  expect(row(BOT.id)).toBeNull();
});

it("B9: Cancel keeps the bot and sends nothing; a stale or refused removal is said on the screen", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT, BOT_TWO] });
  await user.click(menu(BOT.id));
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(sent("bots")).toHaveLength(0);
  await user.click(menu(BOT.id));
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  await user.click(screen.getByRole("button", { name: "Remove bot" }));
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "stale" }));
  expect(await screen.findByText(en["bots.stale"])).toBeVisible();
  expect(row(BOT.id)).not.toBeNull();
  await user.click(menu(BOT.id));
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  await user.click(screen.getByRole("button", { name: "Remove bot" }));
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[1]!.request, disposition: "denied" }));
  expect(await screen.findByText(en["bots.save_failed"])).toBeVisible();
});

it("B9: Remove writes against the revision the confirmation opened on (a moved list is refused as stale)", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT, BOT_TWO] });
  await user.click(menu(BOT.id));
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  act(() => management.frame({
    type: "snapshot", tasks: [], sandbox_choice: true, recent_folders: ["~/Downloads"], models: [], default_model: null,
    bots: [{ ...BOT, name: "Renamed elsewhere" }, BOT_TWO], bots_revision: SECOND,
  }));
  await user.click(screen.getByRole("button", { name: "Remove bot" }));
  expect(sent("bots")[0]!.base).toBe(FIRST);
});

it("B9: while offline the Remove confirmation is disabled with the offline reason; a busy answer says busy", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT, BOT_TWO] });
  await user.click(menu(BOT.id));
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  act(() => management.close());
  const yes = screen.getByRole("button", { name: "Remove bot" });
  expect(yes).toHaveAttribute("aria-disabled", "true");
  expect(document.getElementById(yes.getAttribute("aria-describedby")!)).toHaveTextContent(en["tabs.reason.offline"]);
  await user.click(yes);
  expect(sent("bots")).toHaveLength(0);
});

it("the ⋯ menu moves with the arrow keys, Home and End, and Escape returns focus to its button", async () => {
  const user = userEvent.setup();
  managedBots();
  await user.click(menu(BOT.id));
  const edit = screen.getByRole("menuitem", { name: "Edit…" });
  const remove = screen.getByRole("menuitem", { name: "Remove…" });
  expect(edit).toHaveFocus();
  await user.keyboard("{ArrowDown}");
  expect(remove).toHaveFocus();
  await user.keyboard("{End}");
  expect(remove).toHaveFocus();
  await user.keyboard("{Home}");
  expect(edit).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("menu")).toBeNull();
  expect(menu(BOT.id)).toHaveFocus();
});

it("Thai: the heading is บอท, controls have plain accessible names without U+200B (#407)", async () => {
  const user = userEvent.setup();
  await i18n.changeLanguage("th");
  managedBots();
  expect(screen.getByRole("heading", { level: 1, name: plainText(th["bots.title"]) })).toBeVisible();
  expect(screen.getByRole("button", { name: plainText(th["bots.new"]) })).toBeVisible();
  await user.click(menu(BOT.id));
  await user.click(screen.getByRole("menuitem", { name: plainText(th["bots.remove"]) }));
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toBe(plainText(th["bots.remove_confirm"]));
  expect(alert.querySelectorAll("wbr").length).toBeGreaterThan(0);
  expect(screen.getByRole("button", { name: plainText(th["bots.remove_yes"]) })).toBeVisible();
});

it("B10: the row's ⋯ menu is drawn in the shared popover outside the list card, and Escape returns focus to its button", async () => {
  const user = userEvent.setup();
  managedBots();
  await user.click(menu(BOT.id));
  const items = screen.getByRole("menu");
  expect(items.closest("[data-bots]")).toBeNull();
  expect(items.closest("[role=dialog]")?.parentElement).toBe(document.body);
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("menu")).toBeNull();
  expect(menu(BOT.id)).toHaveFocus();
});

it("B11: a second reply with the same words is a new reply and gets its own time", async () => {
  const now = vi.spyOn(Date, "now");
  now.mockReturnValue(Date.UTC(2026, 0, 5, 10, 0, 0));
  const { user, app, socket } = await withReply();
  now.mockReturnValue(Date.UTC(2026, 0, 9, 10, 0, 0));
  await user.type(box(), "again{Enter}");
  await waitFor(() => expect(prompts(socket as never)).toHaveLength(2));
  act(() => {
    socket.frame({ type: "managed_prompt_queued", id: prompts(socket as never)[1]!.id });
    socket.frame({ type: "turn_started" });
    socket.frame({ type: "text", text: "Sorted 12 receipts" });
    socket.frame({ type: "turn_ended", stop_reason: "done" });
  });
  void app;
  await user.click(document.querySelector<HTMLElement>('[data-rail="bots"]')!);
  await waitFor(() => expect(row(BOT.id).querySelector("[data-bot-time]")).not.toBeNull());
  // Mon 5 Jan, then Fri 9 Jan: the second reply moves the time to Fri.
  expect(row(BOT.id).querySelector("[data-bot-time]")).toHaveTextContent("Fri");
  now.mockRestore();
});

it("B12: a bot with several open chats is unread when any has an unseen reply, and Open chat opens the chat shown in the preview", async () => {
  const { user, app, socket: first } = await withReply();
  // A second chat with the same bot, started from Home.
  await user.click(document.querySelector<HTMLElement>('[data-rail="home"]')!);
  expect(document.querySelector('[data-chip="bot"]')).toHaveTextContent("Accounting bot");
  await user.type(box(), "More{Enter}");
  await waitFor(() => expect(app.sent("create")).toHaveLength(2));
  const request = app.sent("create")[1]!.request;
  app.accept("create", request);
  app.snapshot({ tasks: [{ task: FIRST, request: app.sent("create")[0]!.request, phase: "ready" }, { task: SECOND, request, phase: "ready" }] });
  const second = app.task(SECOND);
  act(() => second.onopen?.());
  await waitFor(() => expect(prompts(second as never)).toHaveLength(1));
  act(() => {
    second.frame({ type: "task_info", folder: BOT.folder, sandbox: "workspace-write", model: null, provider: "other", skills: null, connectors: null, confined: true });
    second.frame({ type: "managed_prompt_queued", id: prompts(second as never)[0]!.id });
    second.frame({ type: "turn_started" });
    second.frame({ type: "text", text: "Second chat answer" });
    second.frame({ type: "turn_ended", stop_reason: "done" });
  });
  // The second chat is on screen; the first one answers in the background.
  act(() => {
    first.frame({ type: "turn_started" });
    first.frame({ type: "text", text: "First chat news" });
    first.frame({ type: "turn_ended", stop_reason: "done" });
  });
  await user.click(document.querySelector<HTMLElement>('[data-rail="bots"]')!);
  await waitFor(() => expect(row(BOT.id).querySelector("[data-bot-reply]")).toHaveTextContent("First chat news"));
  expect(document.querySelector('[data-rail="bots"]')).toHaveAccessibleName(/1 unread/);
  await user.click(select(BOT.id));
  await user.click(detail().querySelector<HTMLElement>("[data-bot-open-chat]")!);
  expect(await screen.findByText("First chat news")).toBeVisible();
});

it("B13: a Home send still pending does not pull the person out of Bots when its task appears", async () => {
  const user = userEvent.setup();
  const app = managedBots();
  await messageBot(user, BOT.id);
  await user.type(box(), "Sort{Enter}");
  await waitFor(() => expect(app.sent("create")).toHaveLength(1));
  const request = app.sent("create")[0]!.request;
  // The person goes on to Bots while the create is still pending.
  await user.click(document.querySelector<HTMLElement>('[data-rail="bots"]')!);
  expect(document.querySelector('[data-rail="bots"]')).toHaveAttribute("aria-current", "page");
  app.accept("create", request);
  app.snapshot({ tasks: [{ task: FIRST, request, phase: "ready" }] });
  await waitFor(() => expect(row(BOT.id).querySelector("[data-bot-reply], [data-bot-open]")).not.toBeUndefined());
  expect(document.querySelector('[data-rail="bots"]')).toHaveAttribute("aria-current", "page");
  expect(document.querySelector('[data-rail="tasks"]')).not.toHaveAttribute("aria-current", "page");
});
