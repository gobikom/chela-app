import type { ReactNode } from "react";
import { act, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ACTIVITY_LIMIT, createTaskStore } from "../bridge/store";
import i18n from "../i18n";
import { parseEvent } from "../protocol";
import { SHOW_PATHS, Workspace } from "./Workspace";
import { TaskOwner } from "../bridge/owner";

const useStore = createTaskStore();
const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={useStore}>{children}</TaskOwner>;

beforeEach(() => useStore.setState(useStore.getInitialState(), true));
afterEach(async () => { await i18n.changeLanguage("en"); });

it("shows only localized, noninteractive warnings and hides their card again on reset", async () => {
  render(<Workspace />, { wrapper });
  const pane = within(screen.getByRole("complementary", { name: "Task details" }));
  expect(pane.queryByRole("region", { name: "Warnings" })).not.toBeInTheDocument();
  expect(pane.queryAllByRole("listitem")).toHaveLength(0);

  const marker = "SYNTHETIC_TOKEN && echo SYNTHETIC_COMMAND";
  act(() => {
    for (const category of ["input_not_accepted", "upstream_warning", marker]) {
      const event = parseEvent(JSON.stringify({ type: "activity", category, message: marker }));
      if (event) useStore.getState().apply(event);
    }
  });
  const labels = () => pane.getAllByRole("listitem").map((row) => row.textContent);
  expect(labels()).toEqual(["Input was not accepted", "chela reported a nonfatal error"]);
  expect(pane.getByRole("region", { name: "Warnings" })).toBeInTheDocument();
  expect(pane.queryByText(marker, { exact: false })).not.toBeInTheDocument();
  expect(pane.queryByRole("button")).not.toBeInTheDocument();
  expect(pane.queryByRole("link")).not.toBeInTheDocument();

  await act(async () => { await i18n.changeLanguage("th"); });
  expect(screen.getByRole("complementary", { name: "รายละเอียดงาน" })).toBeInTheDocument();
  expect(labels()).toEqual(["ไม่ได้รับข้อมูลที่ส่งเข้าไป", "chela รายงานข้อผิดพลาดที่ไม่ทำให้หยุดทำงาน"]);
  expect(pane.queryByText(marker, { exact: false })).not.toBeInTheDocument();

  expect(pane.getByRole("region", { name: "คำเตือน" })).toBeInTheDocument();
  act(() => useStore.getState().setConnection("closed"));
  expect(pane.queryByRole("region", { name: "คำเตือน" })).not.toBeInTheDocument();
  expect(pane.queryAllByRole("listitem")).toHaveLength(0);
});

it("keeps a focusable additions-only feed and preserves duplicate item nodes through eviction and locale changes", async () => {
  render(<Workspace />, { wrapper });
  const aside = screen.getByRole("complementary", { name: "Task details" });
  expect(aside).toHaveAttribute("tabindex", "0");
  aside.focus();
  expect(aside).toHaveFocus();
  const pane = within(aside);
  const list = pane.getByRole("list");
  expect(list).toHaveAttribute("aria-live", "polite");
  expect(list).toHaveAttribute("aria-relevant", "additions");
  expect(list).toHaveAttribute("aria-atomic", "false");
  const add = () => useStore.getState().apply({ type: "activity", category: "upstream_warning" });
  const rows = () => pane.queryAllByRole("listitem");

  expect(list).toBeEmptyDOMElement();
  expect(list.parentElement).toHaveClass("sr-only");
  expect(pane.queryByRole("region", { name: "Warnings" })).not.toBeInTheDocument();
  act(add);
  expect(within(pane.getByRole("region", { name: "Warnings" })).getByRole("list")).toBe(list);
  expect(list.parentElement).not.toHaveClass("sr-only");
  expect(within(list).getByRole("listitem")).toHaveTextContent("chela reported a nonfatal error");

  act(() => { for (let i = 1; i < ACTIVITY_LIMIT; i++) add(); });
  const initial = rows();
  expect(initial).toHaveLength(ACTIVITY_LIMIT);
  act(add);
  expect(initial[0]).not.toBeInTheDocument();
  initial.slice(1).forEach((row, index) => expect(rows()[index]).toBe(row));
  const afterEviction = rows();
  await act(async () => { await i18n.changeLanguage("th"); });
  afterEviction.forEach((row, index) => expect(rows()[index]).toBe(row));
  expect(rows()[0]).toHaveTextContent("chela รายงานข้อผิดพลาดที่ไม่ทำให้หยุดทำงาน");
  expect(aside).toHaveFocus();

  act(() => useStore.getState().setConnection("closed"));
  expect(rows()).toHaveLength(0);
  expect(pane.getByRole("list")).toBe(list);
  act(() => { useStore.getState().setConnection("open"); add(); });
  expect(rows()).toHaveLength(1);
  expect(afterEviction).not.toContain(rows()[0]);
});

it("shows the fixed sandbox notice in English and Thai without chela's text", async () => {
  render(<Workspace />, { wrapper });
  const pane = within(screen.getByRole("complementary", { name: "Task details" }));
  const marker = "secret path inside workspace: /Users/someone/.codex/auth.json";
  act(() => {
    const event = parseEvent(JSON.stringify({ type: "activity", category: "sandbox_unavailable", message: marker }));
    if (event) useStore.getState().apply(event);
  });
  const labels = () => pane.getAllByRole("listitem").map((row) => row.textContent);
  expect(labels()).toEqual([
    "chela can't run commands in this folder. Choose a different project folder to let it run commands.",
  ]);
  expect(pane.queryByText("/Users/someone", { exact: false })).not.toBeInTheDocument();

  await act(async () => { await i18n.changeLanguage("th"); });
  expect(labels()).toEqual(["chela รันคำสั่งในโฟลเดอร์นี้ไม่ได้ ถ้าต้องการให้รันคำสั่ง ให้เลือกโฟลเดอร์โปรเจกต์อื่น"]);
  expect(pane.queryByText("/Users/someone", { exact: false })).not.toBeInTheDocument();
});

it("shows the fixed approval-channel notice in English and Thai", async () => {
  render(<Workspace />, { wrapper });
  const pane = within(screen.getByRole("complementary", { name: "Task details" }));
  const marker = "SYNTHETIC_TOKEN";
  act(() => {
    const event = parseEvent(JSON.stringify({ type: "activity", category: "approval_channel_unavailable", message: marker }));
    if (event) useStore.getState().apply(event);
  });
  const labels = () => pane.getAllByRole("listitem").map((row) => row.textContent);
  expect(labels()).toEqual([
    "This task can't ask for your approval, so chela won't do anything that needs it.",
  ]);
  expect(pane.queryByText(marker, { exact: false })).not.toBeInTheDocument();
  expect(pane.queryByRole("button")).not.toBeInTheDocument();
  expect(pane.queryByRole("link")).not.toBeInTheDocument();

  await act(async () => { await i18n.changeLanguage("th"); });
  expect(labels()).toEqual(["งานนี้ขออนุญาตคุณไม่ได้ chela จึงจะไม่ทำสิ่งที่ต้องขออนุญาตก่อน"]);
  expect(pane.queryByText(marker, { exact: false })).not.toBeInTheDocument();
});

const frame = (over: Partial<Record<string, unknown>> = {}) => {
  const event = parseEvent(JSON.stringify({ type: "changed_files", files: [], more: 0, outside: 0, unshown: 0, unlisted: false, ...over }));
  if (!event) throw new Error("bad frame");
  act(() => useStore.getState().apply(event));
};
const changes = () => within(screen.getByRole("region", { name: "Changed files" }));
const PATH = "notes/SYNTHETIC_todo.md";

it("shows the empty line before any frame and with an empty snapshot, with no section buttons", () => {
  render(<Workspace />, { wrapper });
  expect(changes().getByText("chela hasn't changed any files in this task yet.")).toBeInTheDocument();
  frame();
  expect(changes().getByText("chela hasn't changed any files in this task yet.")).toBeInTheDocument();
  expect(changes().queryByRole("button")).not.toBeInTheDocument();
  expect(changes().queryByRole("link")).not.toBeInTheDocument();
});

it("keeps Changed files when it is the only card and puts warnings below it", () => {
  render(<Workspace />, { wrapper });
  expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Changed files"]);
  act(() => useStore.getState().apply({ type: "activity", category: "upstream_warning" }));
  expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Changed files", "Warnings"]);
});

it("lists paths by default now that SHOW_PATHS is on (v6 plan Q2 = A)", () => {
  expect(SHOW_PATHS).toBe(true);
  render(<Workspace />, { wrapper });
  frame({ files: [PATH] });
  expect(changes().getAllByRole("listitem").map((r) => r.textContent)).toEqual([PATH]);
});

it("draws exactly the names the bridge sends and says how many it refused (it re-judges none)", () => {
  render(<Workspace />, { wrapper });
  // The bridge is the only judge of a name (bridge/src/changes.rs classify); a name it sent is drawn as text, left to right.
  frame({ files: ["ok.txt", "a b", "file\\ノート.txt", "ก๊อป-🎉.md"], unshown: 3 });
  expect(changes().getAllByRole("listitem").map((r) => r.textContent)).toEqual(["ok.txt", "a b", "file\\ノート.txt", "ก๊อป-🎉.md"]);
  expect(changes().getByText("3 file names can't be shown safely")).toBeInTheDocument();
});

it("shows counts and no file paths or more line while showPaths is off", () => {
  const { container } = render(<Workspace showPaths={false} />, { wrapper });
  frame({ files: [PATH, "a.txt"], more: 3 });
  expect(changes().getByRole("status")).toHaveTextContent("5 files changed in this task");
  expect(changes().queryByText(/and 3 more/)).not.toBeInTheDocument();
  expect(container).not.toHaveTextContent("SYNTHETIC_todo");
  expect(container).not.toHaveTextContent("a.txt");
  expect(changes().queryByRole("list")).not.toBeInTheDocument();
  frame({ files: [PATH] });
  expect(changes().getByRole("status")).toHaveTextContent("1 file changed in this task");
});

it("lists paths as ltr text only when showPaths is on", () => {
  const { container } = render(<Workspace showPaths />, { wrapper });
  frame({ files: [PATH, "a.txt"] });
  expect(changes().getAllByRole("listitem").map((r) => r.textContent)).toEqual([PATH, "a.txt"]);
  expect(container.querySelector("bdi[dir=ltr]")).toHaveTextContent(PATH);
  expect(changes().getByRole("status")).not.toHaveTextContent("SYNTHETIC");
  expect(changes().queryByRole("button")).not.toBeInTheDocument();
});

it("shows the unlisted, outside and unshown lines only when they apply, in English and Thai", async () => {
  render(<Workspace showPaths={false} />, { wrapper });
  frame({ files: ["a.txt"] });
  expect(changes().queryByText(/ran commands/)).not.toBeInTheDocument();
  expect(changes().queryByText(/outside the work folder/)).not.toBeInTheDocument();
  expect(changes().queryByText(/can't be shown safely/)).not.toBeInTheDocument();
  frame({ files: ["a.txt"], unlisted: true, outside: 1, unshown: 2 });
  expect(changes().getByText("chela also ran commands or other tools, which can change files that aren't listed here.")).toBeInTheDocument();
  expect(changes().getByText("1 change outside the work folder (not shown)")).toBeInTheDocument();
  expect(changes().getByText("2 file names can't be shown safely")).toBeInTheDocument();
  await act(async () => { await i18n.changeLanguage("th"); });
  const th = within(screen.getByRole("region", { name: "ไฟล์ที่เปลี่ยน" }));
  expect(th.getByRole("status")).toHaveTextContent("งานนี้เปลี่ยนไฟล์ 1 ไฟล์");
  expect(th.getByText("มีการเปลี่ยน 1 รายการนอกโฟลเดอร์งาน (ไม่แสดง)")).toBeInTheDocument();
  expect(th.getByText("มีชื่อไฟล์ 2 รายการที่แสดงอย่างปลอดภัยไม่ได้")).toBeInTheDocument();
  expect(th.getByText(/chela ใช้คำสั่งหรือเครื่องมืออื่นด้วย/)).toBeInTheDocument();
});

it("shows the fixed line for a Read only task, winning over everything, in English and Thai", async () => {
  render(<Workspace />, { wrapper });
  act(() => useStore.getState().apply({ type: "task_info", folder: "~/x", sandbox: "read-only", model: null, provider: "chatgpt", skills: null, connectors: null, confined: true }));
  frame({ files: ["a.txt"], unlisted: true, outside: 1 });
  expect(changes().getByText("This task is Read only, so chela can't change files.")).toBeInTheDocument();
  expect(changes().queryByRole("status")).not.toBeInTheDocument();
  expect(changes().queryByText(/ran commands/)).not.toBeInTheDocument();
  await act(async () => { await i18n.changeLanguage("th"); });
  expect(within(screen.getByRole("region", { name: "ไฟล์ที่เปลี่ยน" })).getByText("งานนี้ตั้งเป็นดูได้อย่างเดียว chela จึงเปลี่ยนไฟล์ไม่ได้")).toBeInTheDocument();
});

it("shows what changed for a task that could write before it became Read only", () => {
  render(<Workspace />, { wrapper });
  act(() => useStore.getState().apply({ type: "task_info", folder: "~/x", sandbox: "read-only", was_writable: true, model: null, provider: "chatgpt", skills: null, connectors: null, confined: true }));
  frame({ files: ["a.txt"], unlisted: true });
  expect(changes().queryByText(/can't change files/)).not.toBeInTheDocument();
  expect(changes().getByRole("status")).toHaveTextContent("1");
  expect(changes().getByText(/ran commands/)).toBeInTheDocument();
});

it("says nothing changed only when nothing is known or possible; unlisted alone drops the empty line", () => {
  render(<Workspace />, { wrapper });
  const empty = "chela hasn't changed any files in this task yet.";
  frame({ unlisted: true });
  expect(changes().queryByText(empty)).not.toBeInTheDocument();
  expect(changes().getByText(/ran commands/)).toBeInTheDocument();
  frame({ outside: 1 });
  expect(changes().queryByText(empty)).not.toBeInTheDocument();
  frame({ unshown: 1 });
  expect(changes().queryByText(empty)).not.toBeInTheDocument();
  frame();
  expect(changes().getByText(empty)).toBeInTheDocument();
});

it("shows the more line only with paths", () => {
  render(<Workspace showPaths />, { wrapper });
  frame({ files: ["a.txt"], more: 3 });
  expect(changes().getByText("…and 3 more")).toBeInTheDocument();
});

it("a long name wraps inside the pane and carries its full text in a title", () => {
  const long = `${"x".repeat(290)}.md`; // under the 300-character cap
  render(<Workspace />, { wrapper });
  frame({ files: [long] });
  const item = changes().getByRole("listitem");
  expect(item).toHaveAttribute("title", long);
  expect(item.className).toContain("overflow-wrap:anywhere");
});

it.each([
  ["does not ask (the normal state of a task with the switch off)", {}, 0],
  ["was to ask and cannot", { askUnmet: true as const }, 1],
])("shows the approval-channel line only when it is news: a task that %s", (_name, over, rows) => {
  useStore.setState({ taskInfo: { folder: "/w", sandbox: "workspace-write", model: null, provider: "other", skills: null, connectors: null, confined: true, ...over } });
  render(<Workspace />, { wrapper });
  act(() => useStore.getState().apply({ type: "activity", category: "approval_channel_unavailable" }));
  const pane = within(screen.getByRole("complementary", { name: "Task details" }));
  expect(pane.queryAllByRole("listitem")).toHaveLength(rows);
  expect(pane.queryByRole("region", { name: "Warnings" }) !== null).toBe(rows > 0);
});
