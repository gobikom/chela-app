// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
/** #368: a task keeps its number, and has one name (Task N · bot · name or folder) on every surface. */
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { plusButton } from "../test/header";
import { BOT, FIRST, managedBots, SECOND } from "../test/bots-app";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";

const THIRD = "0000000000000003";
const two = { task: SECOND, request: "001122aabbccddee", phase: "ready" };
const three = { task: THIRD, request: "001122aabbccddef", phase: "ready" };

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const select = () => document.querySelector<HTMLButtonElement>(`[data-bot="${BOT.id}"] [data-bot-select]`)!;
const box = () => screen.getByRole("textbox", { name: "Message to chela" });
const tab = (name: RegExp) => screen.getByRole("tab", { name });

async function startBotTask(user: ReturnType<typeof userEvent.setup>, ctx: ReturnType<typeof managedBots>, id: string, others: object[] = []) {
  const before = ctx.sent("create").length;
  await user.click(plusButton());
  await user.click(select());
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

it("names a bot task the same on its tab, Home row and menu: Task N · bot · folder", async () => {
  const user = userEvent.setup();
  const ctx = managedBots();
  const { appear } = await startBotTask(user, ctx, FIRST);
  appear();
  const botTab = tab(/^Task 1/);
  expect(botTab).toHaveTextContent("Task 1 · 🧾 Accounting bot · Accounts-2026");
  await user.click(plusButton());
  const row = document.querySelector<HTMLElement>(`[data-open-task="${FIRST}"]`)!;
  expect(row.querySelector("[data-task-bot]")).not.toBeNull();
  expect(row.querySelector("[data-folder]")).toHaveTextContent("Accounts-2026");
  expect(row.firstElementChild!.nextElementSibling).toHaveTextContent("Task 1 · 🧾 Accounting bot · Accounts-2026");
  expect(row.querySelector("span[title]")).toHaveAttribute("title", "Task 1 · 🧾 Accounting bot · Accounts-2026");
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
  await waitFor(() => expect(tab(/^Task 1/)).toHaveTextContent("Task 1 · work"));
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
  await waitFor(() => expect(tab(/^Task 1/)).toHaveTextContent("Task 1 · elsewhere"));
  expect(tab(/^Task 1/)).not.toHaveTextContent("work");
});

it("draws no folder once the report suppresses it: the provisional one never outlives the real report", async () => {
  const user = userEvent.setup();
  const ctx = managedBots({ bots: [] });
  await startInWork(user, ctx);
  act(() => ctx.task(FIRST).frame({ type: "task_info", folder: "/x/wo\u00a0rk", sandbox: "workspace-write", model: null, provider: "chatgpt" }));
  await waitFor(() => expect(tab(/^Task 1/)).not.toHaveTextContent("work"));
  expect(tab(/^Task 1/)).toHaveAccessibleName("Task 1, Ready");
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
