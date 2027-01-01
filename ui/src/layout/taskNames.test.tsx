// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
/** #368: task numbers are stable even when Tab and Recent show a chat title. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { plusButton } from "../test/header";
import { BOT, FIRST, managedBots, messageBot, openBots, SECOND } from "../test/bots-app";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";
import { chatTitle } from "../chat/import-chat";
import { composeWithFiles } from "../chat/files-prompt";
import { createTaskStore } from "../bridge/store";

const THIRD = "0000000000000003";
const two = { task: SECOND, request: "001122aabbccddee", phase: "ready" };
const three = { task: THIRD, request: "001122aabbccddef", phase: "ready" };

beforeEach(async () => { sessionStorage.clear(); await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const box = () => screen.getByRole("textbox", { name: "Message to chela" });
const tab = (name: RegExp) => screen.getByRole("tab", { name });
const recentRow = (id: string) => document.querySelector(`[data-recent-item="${id}"]`)!;

it("uses the first message for both labels and keeps it after close, even with duplicate titles", async () => {
  const user = userEvent.setup();
  const ctx = managedBots();
  ctx.snapshot({ tasks: [{ task: FIRST, request: null, phase: "ready" }, two] });
  expect(tab(/^Task 1/)).toHaveAccessibleName("Task 1, Ready");
  for (const [id, number] of [[FIRST, 1], [SECOND, 2]] as const) {
    await user.click(tab(new RegExp(`^Task ${number}`)));
    const socket = ctx.task(id);
    act(() => socket.onopen?.());
    await user.type(box(), "Same title{Enter}");
    const prompt = socket.sent.map((value) => JSON.parse(value)).find((frame) => frame.type === "managed_prompt");
    act(() => {
      socket.frame({ type: "managed_prompt_queued", id: prompt.id });
      socket.frame({ type: "managed_prompt_state", id: prompt.id, state: "sent" });
      socket.frame({ type: "turn_started" });
      socket.frame({ type: "text", text: "Done." });
      socket.frame({ type: "turn_ended", stop_reason: "done" });
    });
    expect(tab(new RegExp(`^Task ${number}.*Same title`))).toHaveAttribute("title", "\u2068Same title\u2069 — Done");
    expect(recentRow(id)).toHaveAccessibleName(new RegExp(`^Same title Task ${number}`));
    expect(screen.getByRole("button", { name: `Close Task ${number}` })).toBeVisible();
  }
  expect(tab(/^Task 1/).querySelector("[data-tab-number]")).toHaveTextContent(/^#1$/);
  expect(tab(/^Task 2/).querySelector("[data-tab-number]")).toHaveTextContent(/^#2$/);
  await user.click(screen.getByRole("button", { name: "Search" }));
  const palette = screen.getByRole("dialog", { name: "Command palette" });
  await user.type(within(palette).getByRole("combobox"), "Same title");
  expect(within(palette).getAllByRole("option").map((option) => option.textContent)).toEqual([
    expect.stringMatching(/Task 1.*Same title/), expect.stringMatching(/Task 2.*Same title/),
  ]);
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "Close Task 2" }));
  ctx.accept("close", SECOND);
  ctx.snapshot({ tasks: [{ task: FIRST, request: null, phase: "ready" }] });
  expect(recentRow(SECOND)).toHaveAccessibleName(/^Same title Task 2 · .+, closed$/);
  await user.click(plusButton());
  expect(document.querySelector(`[data-closed-task="${SECOND}"] [data-task-name]`)).toHaveTextContent("Same title");
});

it("scrubs and isolates a long Thai first line with mixed direction, showing it as plain text", async () => {
  const user = userEvent.setup();
  const ctx = managedBots();
  ctx.snapshot({ tasks: [{ task: FIRST, request: null, phase: "ready" }] });
  await user.click(tab(/^Task 1/));
  act(() => ctx.task(FIRST).onopen?.());
  const plain = `مرحبا <b> ${"ก้".repeat(60)}`;
  const input = plain.replace("<b>", "\u202e<b>\u2067\u0007") + "\nnot part of the title";
  await user.click(box());
  fireEvent.change(box(), { target: { value: input } });
  await user.keyboard("{Enter}");
  const expected = chatTitle(plain)!;
  const named = tab(/^Task 1/);
  expect(named).toHaveAttribute("title", `\u2068${expected}\u2069 — Ready`);
  expect(named).toHaveAttribute("aria-label", expect.stringContaining(`\u2068${expected}\u2069`));
  expect(named.querySelector('bdi[dir="auto"].truncate')).toHaveTextContent(expected);
  expect(recentRow(FIRST)).toHaveAttribute("title", expected);
  expect(recentRow(FIRST).querySelector('bdi[dir="auto"].truncate')).toHaveTextContent(expected);
  expect(named.querySelector("b")).toBeNull();
  expect(expected.endsWith("ก้")).toBe(true);
});

it("leaves a skill-only, files-only or invisible first message untitled", () => {
  const skill = createTaskStore();
  skill.getState().addUser("/format", undefined, undefined, undefined, undefined, undefined, "skill-only");
  skill.getState().addUser("Do not rename");
  expect(skill.getState().firstTitle).toBeNull();
  const files = [{ name: "draft.txt", nameOnly: false }];
  const fileOnly = createTaskStore();
  fileOnly.getState().addUser(composeWithFiles("", files), undefined, undefined, undefined, { typed: "", list: files });
  fileOnly.getState().addUser("Do not rename");
  expect(fileOnly.getState().firstTitle).toBeNull();
  const seeded = createTaskStore();
  seeded.getState().seed([{ role: "user", text: composeWithFiles("", files) }]);
  expect(seeded.getState().firstTitle).toBeUndefined();
  const invisible = createTaskStore();
  invisible.getState().addUser("\u202E\u0007");
  expect(invisible.getState().firstTitle).toBeNull();
});

async function startBotTask(user: ReturnType<typeof userEvent.setup>, ctx: ReturnType<typeof managedBots>, id: string, others: object[] = []) {
  const before = ctx.sent("create").length;
  openBots();
  await messageBot(user, BOT.id);
  await user.type(box(), "Sort{Enter}");
  await waitFor(() => expect(ctx.sent("create")).toHaveLength(before + 1));
  const request = ctx.sent("create")[before]!.request;
  ctx.accept("create", request);
  return { request, appear: (phase = "ready") => ctx.snapshot({ tasks: [...others, { task: id, request, phase }] }) };
}

it("keeps Task 2 as Task 2 when Task 1 closes, files Task 1 under Earlier chats, and numbers the next one 3", async () => {
  const user = userEvent.setup();
  const ctx = managedBots();
  ctx.snapshot({ tasks: [{ task: FIRST, request: null, phase: "ready" }, two] });
  expect(tab(/^Task 1/)).toBeVisible();
  expect(tab(/^Task 2/)).toBeVisible();
  // Task 1 has a reply, so it is kept under Earlier chats once closed.
  act(() => { ctx.task(FIRST).onopen?.(); ctx.task(FIRST).frame({ type: "turn_started" }); ctx.task(FIRST).frame({ type: "text", text: "Plan done" }); ctx.task(FIRST).frame({ type: "turn_ended", stop_reason: "done" }); });
  await screen.findByText("Plan done");
  await user.click(document.querySelector<HTMLButtonElement>(`#panel-${FIRST} [data-task-action="close"]`)!);
  ctx.accept("close", FIRST);
  ctx.snapshot({ tasks: [two] });
  expect(screen.queryByRole("tab", { name: /^Task 1/ })).toBeNull();
  expect(tab(/^Task 2/)).toBeVisible();
  await user.click(plusButton());
  const closed = document.querySelector<HTMLElement>("[data-home-closed] [data-closed-task]")!;
  expect(closed).toHaveTextContent(/^Task 1/);
  ctx.snapshot({ tasks: [two, three] });
  expect(tab(/^Task 3/)).toBeVisible();
  expect(screen.getAllByRole("tab")).toHaveLength(2);
});

it("uses the bot task's tab title on Home and keeps the number, bot and folder searchable", async () => {
  const user = userEvent.setup();
  const ctx = managedBots();
  const { appear } = await startBotTask(user, ctx, FIRST);
  appear();
  const botTab = tab(/^Task 1/);
  expect(botTab).toHaveTextContent("Task 1 · 🧾 Accounting bot · Accounts-2026");
  act(() => ctx.task(FIRST).onopen?.());
  await waitFor(() => expect(botTab.querySelector(".page-tab-label")).toHaveTextContent(/^Sort$/));
  await user.click(screen.getByRole("button", { name: "Search" }));
  const palette = screen.getByRole("dialog", { name: "Command palette" });
  await user.type(within(palette).getByRole("combobox"), "sort 1 accounts-2026 accounting");
  expect(within(palette).getByRole("option", { name: /^Task 1.*Sort/ })).toBeVisible();
  await user.keyboard("{Escape}");
  expect(recentRow(FIRST)).toHaveAccessibleName(/^Sort Task 1.*Accounts-2026.*Accounting bot.*\d/);
  await user.click(plusButton());
  const row = document.querySelector<HTMLElement>(`[data-open-task="${FIRST}"]`)!;
  expect(row.querySelector("[data-task-bot]")).not.toBeNull();
  expect(row.querySelector("[data-folder]")).toHaveTextContent("Accounts-2026");
  expect(row.querySelector("[data-open-title]")).toHaveTextContent(/^Sort$/);
  expect(row.querySelector("span[title]")).toHaveAttribute("title", "Task 1 · 🧾 Accounting bot · Accounts-2026");
  const search = screen.getByRole("textbox", { name: "Search open tasks" });
  for (const query of ["Sort", "Task 1", "Accounts-2026", "Accounting bot"]) {
    await user.clear(search);
    await user.type(search, query);
    expect(document.querySelector(`[data-open-task="${FIRST}"]`)).toBeVisible();
  }
});

it("shows the folder a task was started in while it is starting, before the task reports its own", async () => {
  const user = userEvent.setup();
  const ctx = managedBots({ bots: [] });
  await user.click(plusButton());
  await user.click(screen.getByRole("button", { name: /^Folder for this task:/ }));
  const popover = screen.getByRole("dialog", { name: "Folder for this task" });
  await user.type(within(popover).getByRole("textbox", { name: "Or type a folder path" }), "/x/work");
  await user.click(within(popover).getByRole("button", { name: "Use this folder" }));
  await user.keyboard("{Escape}");
  await user.type(box(), "Tidy{Enter}");
  await waitFor(() => expect(ctx.sent("create")).toHaveLength(1));
  const request = ctx.sent("create")[0]!.request;
  ctx.accept("create", request);
  ctx.snapshot({ tasks: [{ task: FIRST, request, phase: "starting" }] });
  const starting = tab(/^Task 1/);
  expect(starting).toHaveTextContent("Task 1 · work");
  expect(starting).toHaveTextContent("Starting");
  // The task is listed as ready and its own socket opens: only now can it say where it runs.
  ctx.snapshot({ tasks: [{ task: FIRST, request, phase: "ready" }] });
  act(() => ctx.task(FIRST).onopen?.());
  act(() => ctx.task(FIRST).frame({ type: "task_info", folder: "/x/work", sandbox: "workspace-write", model: null, provider: "chatgpt" }));
  expect(tab(/^Task 1/)).toHaveAttribute("title", "\u2068Tidy\u2069 — Ready");
  expect(recentRow(FIRST)).toHaveAccessibleName(/^Tidy Task 1.*work/);
});

/** Starts a task in `/x/work`; the task is listed as starting, so its tab shows the folder it was started in. */
async function startInWork(user: ReturnType<typeof userEvent.setup>, ctx: ReturnType<typeof managedBots>) {
  await user.click(plusButton());
  await user.click(screen.getByRole("button", { name: /^Folder for this task:/ }));
  const popover = screen.getByRole("dialog", { name: "Folder for this task" });
  await user.type(within(popover).getByRole("textbox", { name: "Or type a folder path" }), "/x/work");
  await user.click(within(popover).getByRole("button", { name: "Use this folder" }));
  await user.keyboard("{Escape}");
  await user.type(box(), "Tidy{Enter}");
  await waitFor(() => expect(ctx.sent("create")).toHaveLength(1));
  const request = ctx.sent("create")[0]!.request;
  ctx.accept("create", request);
  ctx.snapshot({ tasks: [{ task: FIRST, request, phase: "starting" }] });
  expect(tab(/^Task 1/)).toHaveTextContent("Task 1 · work");
  ctx.snapshot({ tasks: [{ task: FIRST, request, phase: "ready" }] });
  act(() => ctx.task(FIRST).onopen?.());
}

it("replaces the folder a task was started in by the real one its own report brings", async () => {
  const user = userEvent.setup();
  const ctx = managedBots({ bots: [] });
  await startInWork(user, ctx);
  act(() => ctx.task(FIRST).frame({ type: "task_info", folder: "/x/elsewhere", sandbox: "workspace-write", model: null, provider: "chatgpt" }));
  expect(tab(/^Task 1/)).toHaveAttribute("title", "\u2068Tidy\u2069 — Ready");
  expect(recentRow(FIRST)).toHaveAccessibleName(/^Tidy Task 1.*elsewhere/);
  expect(recentRow(FIRST)).not.toHaveAccessibleName(/work/);
});

it("draws no folder once the report suppresses it: the provisional one never outlives the real report", async () => {
  const user = userEvent.setup();
  const ctx = managedBots({ bots: [] });
  await startInWork(user, ctx);
  act(() => ctx.task(FIRST).frame({ type: "task_info", folder: "/x/wo\u00a0rk", sandbox: "workspace-write", model: null, provider: "chatgpt" }));
  expect(recentRow(FIRST)).not.toHaveAccessibleName(/work/);
  expect(tab(/^Task 1/)).toHaveAccessibleName(/^Task 1 · \u2068Tidy\u2069, Ready$/);
});

it("names a bot task in Changes (group heading and task filter) like its tab: Task N · bot · folder", async () => {
  const user = userEvent.setup();
  const ctx = managedBots();
  const { appear } = await startBotTask(user, ctx, FIRST);
  appear();
  act(() => ctx.task(FIRST).onopen?.());
  act(() => ctx.task(FIRST).frame({ type: "task_info", folder: "/Users/somchai/Accounts-2026", sandbox: "workspace-write", model: null, provider: "chatgpt" }));
  act(() => ctx.task(FIRST).frame({ type: "changed_files", files: ["menu.txt"], more: 0, outside: 0, unshown: 0, unlisted: false }));
  await user.click(screen.getByRole("button", { name: /^Changes/ }));
  const title = "Task 1 · 🧾 Accounting bot · Accounts-2026";
  expect(await screen.findByRole("heading", { level: 2, name: new RegExp(`^${title}`) })).toBeVisible();
  expect(screen.getByRole("option", { name: title })).toBeInTheDocument();
});

it("draws no folder for a starting task whose folder name could spoof, and never logs a name or folder", async () => {
  const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
  const user = userEvent.setup();
  const ctx = managedBots({ bots: [] });
  await user.click(plusButton());
  await user.click(screen.getByRole("button", { name: /^Folder for this task:/ }));
  const popover = screen.getByRole("dialog", { name: "Folder for this task" });
  await user.type(within(popover).getByRole("textbox", { name: "Or type a folder path" }), "/x/wo\u202Ergnp");
  await user.click(within(popover).getByRole("button", { name: "Use this folder" }));
  await user.keyboard("{Escape}");
  await user.type(box(), "Tidy{Enter}");
  await waitFor(() => expect(ctx.sent("create")).toHaveLength(1));
  const request = ctx.sent("create")[0]!.request;
  ctx.accept("create", request);
  ctx.snapshot({ tasks: [{ task: FIRST, request, phase: "starting" }] });
  expect(tab(/^Task 1/)).not.toHaveTextContent("gnp");
  expect(tab(/^Task 1/)).toHaveTextContent(/^Task 1\s*Starting/);
  for (const spy of logs) expect(spy).not.toHaveBeenCalled();
});

it("a task without a name, bot or folder is just Task N", () => {
  const sockets = new Map<string, FixtureSocket>();
  render(<ManagedApp token="fixture" open={(url) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; }} />);
  act(() => sockets.get("ws://127.0.0.1:44125/manage")!.frame({ type: "snapshot", tasks: [{ task: FIRST, request: null, phase: "ready" }] }));
  expect(tab(/^Task 1/)).toHaveAccessibleName("Task 1, Ready");
});
