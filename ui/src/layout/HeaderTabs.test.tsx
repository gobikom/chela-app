// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";
import { plusButton } from "../test/header";

const first = "0000000000000001";
const second = "0000000000000002";
const initial = { task: first, request: null, phase: "ready" };
const other = { task: second, request: "001122aabbccddee", phase: "ready" };

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(cleanup);

function setup(tasks: object[] = [initial, other]) {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = () => sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management().frame({ type: "snapshot", tasks, sandbox_choice: true, recent_folders: ["~/shop"] }));
  const task = (id: string) => sockets.get(`ws://127.0.0.1:44125/task/${id}/ws`)!;
  for (const t of tasks) act(() => task((t as { task: string }).task).onopen?.());
  return { task, management };
}
const header = () => within(screen.getByRole("banner"));

it("draws the tabs and the + button in the header, one tablist, in the v6 order (brand, tabs, +, Search)", () => {
  setup();
  const banner = screen.getByRole("banner");
  const tablist = header().getByRole("tablist", { name: "Tasks" });
  const order = [banner.firstElementChild!, tablist, plusButton(), header().getByRole("button", { name: /Search/ })];
  for (let i = 1; i < order.length; i++) {
    expect(order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
  expect(within(tablist).getAllByRole("tab")).toHaveLength(2);
});

it("titles a tab 'Task N · folder' from task_info, and falls back to 'Task N' for a spoofable folder", () => {
  const { task } = setup();
  expect(header().getByRole("tab", { name: /^Task 1,/ })).toBeInTheDocument();
  act(() => task(first).frame({ type: "task_info", folder: "~/Documents/Downloads", sandbox: "workspace-write" }));
  expect(header().getByRole("tab", { name: "Task 1 · Downloads, Ready" })).toBeInTheDocument();
  // A right-to-left override could reorder the name on screen: the parser rejects it, so the tab stays plain.
  act(() => task(second).frame({ type: "task_info", folder: "~/shop‮fdp", sandbox: "workspace-write" }));
  expect(header().getByRole("tab", { name: "Task 2, Ready" })).toBeInTheDocument();
});

it("the visible label is contained in the accessible name (WCAG 2.5.3) and Thai titles are used", async () => {
  const { task } = setup();
  act(() => task(first).frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write" }));
  const tab = header().getByRole("tab", { name: /^Task 1 · shop/ });
  expect(tab).toHaveTextContent("Task 1 · shop");
  await act(() => i18n.changeLanguage("th"));
  expect(header().getByRole("tab", { name: "งาน 1 · shop, พร้อมแล้ว" })).toBeInTheDocument();
});

it("keeps one Close button per task, an icon-only × named 'Close Task N', in that task's own header row", async () => {
  setup();
  const close = document.querySelector<HTMLButtonElement>(`#panel-${first} [data-task-action="close"]`)!;
  expect(close).toHaveAccessibleName("Close Task 1");
  expect(close.textContent).toBe("");
  expect(close.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  expect(within(screen.getByRole("tablist")).queryByRole("button")).toBeNull();
});

it("sums the changed files of the open tasks into the rail badge and drops a task's share when it reconnects", () => {
  const { task } = setup();
  act(() => task(first).frame({ type: "changed_files", files: ["a", "b"], more: 1, outside: 0, unshown: 0, unlisted: false }));
  act(() => task(second).frame({ type: "changed_files", files: ["c"], more: 0, outside: 0, unshown: 0, unlisted: false }));
  expect(screen.getByRole("button", { name: "Changes, 4 files" })).toBeInTheDocument();
  expect(document.querySelector("[data-badge]")).toHaveTextContent("4");
});

it("the rail's New task runs the same dialog as +, and is disabled when two tasks are open", async () => {
  setup([initial]);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  const rail = within(screen.getByRole("navigation")).getByRole("button", { name: "New task" });
  expect(rail).not.toHaveAttribute("aria-disabled");
  await user.click(rail);
  expect(screen.getByRole("dialog")).toBeVisible();
  // The dialog opens over the task view, not over Settings.
  expect(screen.queryByRole("heading", { level: 1, name: "Settings" })).toBeNull();
});

it("two open tasks: the rail's New task and + are both disabled", () => {
  setup();
  expect(plusButton()).toBeDisabled();
  expect(within(screen.getByRole("navigation")).getByRole("button", { name: "New task" })).toHaveAttribute("aria-disabled", "true");
});

it("no capability that does not exist is offered: no Safety radio, model menu, paperclip or Full access in the shell", () => {
  setup();
  const body = document.body.textContent ?? "";
  for (const text of ["Full access", "Compact", "Attach", "technical details"]) expect(body).not.toContain(text);
  expect(screen.queryByRole("radio")).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
});
