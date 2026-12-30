// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveChat } from "../bridge/desktop";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";

vi.mock("../bridge/desktop", async (importOriginal) => ({ ...(await importOriginal<typeof import("../bridge/desktop")>()), saveChat: vi.fn(async () => "saved") }));

const first = "0000000000000001";
const initial = { task: first, request: null, phase: "ready" };
const closeBtn = () => document.querySelector<HTMLButtonElement>(`#panel-${first} [data-task-action="close"]`)!;

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

/** One task with one reply, closed through the real close path; lands on Home. */
async function closeATask(reply = "Plan **done** <img src=x onerror=alert(1)>", waitFor = "done", finish = true) {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks: [initial] }));
  const task = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => { task.onopen?.(); task.frame({ type: "turn_started" }); task.frame({ type: "text", text: reply }); if (finish) task.frame({ type: "turn_ended", stop_reason: "done" }); });
  await screen.findByText(waitFor);
  const user = userEvent.setup();
  await user.click(closeBtn());
  act(() => management.frame({ type: "result", operation: "close", id: first, disposition: "accepted" }));
  act(() => management.frame({ type: "snapshot", tasks: [] }));
  if (!finish) await act(async () => {
    task.frame({ type: "managed_prompt_tail" });
    task.onclose?.({ code: 4001 });
  });
  return Object.assign(user, { management, sockets });
}

it("shows a closed task with a reply under Earlier chats, and no rows before any task closed", async () => {
  await closeATask();
  const section = document.querySelector("[data-home-closed]") as HTMLElement;
  expect(within(section).getByRole("heading", { name: en["home.closed.title"] })).toBeVisible();
  const button = section.querySelector("[data-closed-task]") as HTMLElement;
  expect(button).toHaveTextContent("Task 1");
  expect(button).toHaveTextContent(/Closed .*\d/);
  expect(document.querySelector("[data-home-history-soon]")).toHaveTextContent("Closed tasks and imported chats stay here (up to 50) until you reload or quit the app.");
});

it("has no rows when nothing closed (the section keeps its hint)", () => {
  const sockets = new Map<string, FixtureSocket>();
  render(<ManagedApp token="fixture" open={(url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; }} />);
  act(() => sockets.get("ws://127.0.0.1:44125/manage")!.frame({ type: "snapshot", tasks: [] }));
  expect(document.querySelector("[data-closed-task]")).toBeNull();
});

it("a task closed with no chat is not listed", async () => {
  const sockets = new Map<string, FixtureSocket>();
  render(<ManagedApp token="fixture" open={(url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; }} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks: [initial] }));
  await userEvent.click(closeBtn());
  act(() => management.frame({ type: "result", operation: "close", id: first, disposition: "accepted" }));
  act(() => management.frame({ type: "snapshot", tasks: [] }));
  expect(document.querySelector("[data-closed-task]")).toBeNull();
});

it("opens a read-only view: heading focused, markdown drawn safely, no composer; Esc returns to Home", async () => {
  const user = await closeATask();
  await user.click(document.querySelector("[data-closed-task]") as HTMLElement);
  const heading = screen.getByRole("heading", { name: "Task 1 (closed)" });
  expect(heading).toHaveFocus();
  // #509: the chat is read-only; the only message box is the Continue in chela one.
  expect(screen.getAllByRole("textbox")).toHaveLength(1);
  expect(screen.getByRole("textbox").closest("[data-continue]")).not.toBeNull();
  const view = document.querySelector("[data-closed-view]") as HTMLElement;
  expect(within(view).getByText("done").tagName).toBe("STRONG");
  expect(view.querySelector("img")).toBeNull();
  await user.keyboard("{Escape}");
  expect(document.querySelector("[data-closed-view]")).toBeNull();
  expect(document.querySelector("[data-home-closed]")).not.toBeNull();
  expect(document.querySelector("[data-closed-task]")).toHaveFocus();
});

it("saves the chat with the transcript and removes the row, focusing the list heading's fallback", async () => {
  const user = await closeATask("plain reply", "plain reply");
  await user.click(document.querySelector("[data-closed-task]") as HTMLElement);
  await user.click(screen.getByRole("button", { name: en["closed.save"] }));
  expect(saveChat).toHaveBeenCalledTimes(1);
  const [markdown, number] = vi.mocked(saveChat).mock.calls[0]!;
  expect(number).toBe(1);
  expect(markdown).toContain("# Task 1");
  expect(markdown).toContain("## chela\n\nplain reply");
  await user.click(screen.getByRole("button", { name: en["closed.remove"] }));
  expect(document.querySelector("[data-closed-view]")).toBeNull();
  expect(document.querySelector("[data-closed-task]")).toBeNull();
  // The section stays (it holds the Earlier chats hint), so its heading takes the focus.
  expect(document.getElementById("closed-tasks-title")).toHaveFocus();
});

it("New task while viewing a closed task shows the Home composer", async () => {
  const user = await closeATask();
  await user.click(document.querySelector("[data-closed-task]") as HTMLElement);
  expect(document.querySelector("[data-closed-view]")).not.toBeNull();
  await user.click(document.querySelector('[data-task-action="new"]') as HTMLElement);
  expect(document.querySelector("[data-closed-view]")).toBeNull();
  expect(document.querySelector("[data-home]")).not.toBeNull();
  expect(screen.getByRole("textbox")).toBeVisible();
});

it("selecting a task tab then Home shows Home, not the closed view", async () => {
  const user = await closeATask();
  const second = "0000000000000002";
  await user.click(document.querySelector("[data-closed-task]") as HTMLElement);
  act(() => user.management.frame({ type: "snapshot", tasks: [{ task: second, request: null, phase: "ready" }] }));
  await user.click(document.getElementById(`tab-${second}`) as HTMLElement);
  expect(document.querySelector("[data-closed-view]")).toBeNull();
  await user.click(document.querySelector('[data-rail="home"]') as HTMLElement);
  expect(document.querySelector("[data-closed-view]")).toBeNull();
  expect(document.querySelector("[data-home]")).not.toBeNull();
  expect(document.querySelector("[data-closed-task]")).not.toBeNull();
});

it("a task closed mid-reply keeps the partial reply with the live 'may be incomplete' wording", async () => {
  const user = await closeATask("half a reply", "half a reply", false);
  await user.click(document.querySelector("[data-closed-task]") as HTMLElement);
  const view = document.querySelector("[data-closed-view]") as HTMLElement;
  expect(within(view).getByText("half a reply")).toBeVisible();
  expect(within(view).getByText(en["chat.incomplete"])).toBeVisible();
});

it("Esc returns to Home even when focus is on the body", async () => {
  const user = await closeATask();
  await user.click(document.querySelector("[data-closed-task]") as HTMLElement);
  (document.activeElement as HTMLElement).blur();
  expect(document.body).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(document.querySelector("[data-closed-view]")).toBeNull();
  expect(document.querySelector("[data-home-closed]")).not.toBeNull();
});

it("Find works in a closed task: count, highlight, next/previous; Esc closes the bar first, then leaves", async () => {
  const user = await closeATask("alpha one alpha two", "alpha one alpha two");
  await user.click(document.querySelector("[data-closed-task]") as HTMLElement);
  expect(screen.queryByRole("search")).toBeNull();
  fireEvent.keyDown(document, { key: "f", metaKey: true });
  const field = screen.getByRole("searchbox", { name: en["find.input"] });
  expect(field).toHaveFocus();
  expect(document.querySelectorAll("[role=search]")).toHaveLength(1);
  await user.keyboard("alpha");
  const view = document.querySelector("[data-closed-view]") as HTMLElement;
  expect(within(screen.getByRole("search")).getByText("1 of 2")).toBeVisible();
  const marks = () => [...view.querySelectorAll("mark")];
  expect(marks()).toHaveLength(2);
  expect(marks()[0]).toHaveAttribute("data-active");
  await user.keyboard("{Enter}");
  expect(within(screen.getByRole("search")).getByText("2 of 2")).toBeVisible();
  expect(marks()[1]).toHaveAttribute("data-active");
  await user.keyboard("{Shift>}{Enter}{/Shift}");
  expect(within(screen.getByRole("search")).getByText("1 of 2")).toBeVisible();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("search")).toBeNull();
  expect(document.querySelector("[data-closed-view]")).not.toBeNull();
  expect(screen.getByRole("heading", { name: "Task 1 (closed)" })).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(document.querySelector("[data-closed-view]")).toBeNull();
  expect(document.querySelector("[data-home-closed]")).not.toBeNull();
});

it("the Find shortcut does nothing on a closed task whose chat was too long to keep", async () => {
  const long = `kept ${"x".repeat(2 * 1024 * 1024)}`;
  const user = await closeATask(long, long);
  await user.click(document.querySelector("[data-closed-task]") as HTMLElement);
  expect(screen.getByText(en["closed.too_long"])).toBeVisible();
  fireEvent.keyDown(document, { key: "f", metaKey: true });
  expect(screen.queryByRole("search")).toBeNull();
});

it("the Find shortcut does nothing on Home", async () => {
  await closeATask();
  fireEvent.keyDown(document, { key: "f", metaKey: true });
  expect(screen.queryByRole("search")).toBeNull();
});
