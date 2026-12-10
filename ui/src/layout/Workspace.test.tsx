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

it("shows only localized, noninteractive activity labels and restores the empty state on reset", async () => {
  render(<Workspace />, { wrapper });
  const pane = within(screen.getByRole("complementary", { name: "Task details" }));
  expect(pane.getByText("What chela does will show up here.")).toBeInTheDocument();
  expect(pane.queryAllByRole("listitem")).toHaveLength(0);

  const marker = "SYNTHETIC_TOKEN && echo SYNTHETIC_COMMAND";
  act(() => {
    for (const category of ["input_not_accepted", "upstream_warning", marker]) {
      const event = parseEvent(JSON.stringify({ type: "activity", category, message: marker }));
      if (event) useStore.getState().apply(event);
    }
  });
  const labels = () => pane.getAllByRole("listitem").map((row) => row.textContent);
  expect(labels()).toEqual(["Input was not accepted", "Chela reported a nonfatal error"]);
  expect(pane.queryByText("What chela does will show up here.")).not.toBeInTheDocument();
  expect(pane.queryByText(marker, { exact: false })).not.toBeInTheDocument();
  expect(pane.queryByRole("button")).not.toBeInTheDocument();
  expect(pane.queryByRole("link")).not.toBeInTheDocument();

  await act(async () => { await i18n.changeLanguage("th"); });
  expect(screen.getByRole("complementary", { name: "รายละเอียดงาน" })).toBeInTheDocument();
  expect(labels()).toEqual(["ไม่ได้รับข้อมูลที่ส่งเข้าไป", "Chela รายงานข้อผิดพลาดที่ไม่ทำให้หยุดทำงาน"]);
  expect(pane.queryByText(marker, { exact: false })).not.toBeInTheDocument();

  act(() => useStore.getState().setConnection("closed"));
  expect(pane.getByText("สิ่งที่ chela ทำจะแสดงที่นี่")).toBeInTheDocument();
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

  act(() => { for (let i = 0; i < ACTIVITY_LIMIT; i++) add(); });
  const initial = rows();
  expect(initial).toHaveLength(ACTIVITY_LIMIT);
  act(add);
  expect(initial[0]).not.toBeInTheDocument();
  initial.slice(1).forEach((row, index) => expect(rows()[index]).toBe(row));
  const afterEviction = rows();
  await act(async () => { await i18n.changeLanguage("th"); });
  afterEviction.forEach((row, index) => expect(rows()[index]).toBe(row));
  expect(rows()[0]).toHaveTextContent("Chela รายงานข้อผิดพลาดที่ไม่ทำให้หยุดทำงาน");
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
    "chela can't ask for your approval on this computer, so it won't do anything that needs it.",
  ]);
  expect(pane.queryByText(marker, { exact: false })).not.toBeInTheDocument();
  expect(pane.queryByRole("button")).not.toBeInTheDocument();
  expect(pane.queryByRole("link")).not.toBeInTheDocument();

  await act(async () => { await i18n.changeLanguage("th"); });
  expect(labels()).toEqual(["chela ขออนุมัติจากคุณบนเครื่องนี้ไม่ได้ จึงจะไม่ทำงานที่ต้องได้รับอนุมัติ"]);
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

it("sits above Activity inside the Task details pane", () => {
  render(<Workspace />, { wrapper });
  expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Changed files", "Activity"]);
});

it("lists paths by default now that SHOW_PATHS is on (v6 plan Q2 = A)", () => {
  expect(SHOW_PATHS).toBe(true);
  render(<Workspace />, { wrapper });
  frame({ files: [PATH] });
  expect(changes().getAllByRole("listitem").map((r) => r.textContent)).toEqual([PATH]);
});

it("never draws a name that could spoof another path, and counts it as unshown", () => {
  const { container } = render(<Workspace />, { wrapper });
  frame({ files: ["ok.txt", "bad\u202Egpj.exe", "x\u0007y"], unshown: 1 });
  expect(changes().getAllByRole("listitem").map((r) => r.textContent)).toEqual(["ok.txt"]);
  expect(container.textContent).not.toContain("gpj");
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
  act(() => useStore.getState().apply({ type: "task_info", folder: "~/x", sandbox: "read-only", model: null, provider: "chatgpt", skills: null, connectors: null }));
  frame({ files: ["a.txt"], unlisted: true, outside: 1 });
  expect(changes().getByText("This task is Read only, so chela can't change files.")).toBeInTheDocument();
  expect(changes().queryByRole("status")).not.toBeInTheDocument();
  expect(changes().queryByText(/ran commands/)).not.toBeInTheDocument();
  await act(async () => { await i18n.changeLanguage("th"); });
  expect(within(screen.getByRole("region", { name: "ไฟล์ที่เปลี่ยน" })).getByText("งานนี้ตั้งเป็นอ่านอย่างเดียว chela จึงเปลี่ยนไฟล์ไม่ได้")).toBeInTheDocument();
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

it("keeps single inner spaces; double-space, edge-space, all-space and invisible-character names are counted as unshown, not drawn", () => {
  render(<Workspace />, { wrapper });
  frame({ files: ["a  b", "a b", "   ", " x", "y ", "a\u034Fb", "a\uFE0Eb", "a\u200Bb", "a\u2060b"] });
  expect(changes().getAllByRole("listitem").map((li) => li.textContent)).toEqual(["a b"]);
  expect(changes().getAllByRole("listitem")[0]!.className).toContain("whitespace-pre-wrap");
  expect(changes().getByText("8 file names can't be shown safely")).toBeInTheDocument();
});

it("task pane: line/paragraph separators, no-break and ideographic spaces, private use are unshown; Thai and emoji names show", () => {
  render(<Workspace />, { wrapper });
  frame({ files: ["a\u2028b", "a\u2029b", "a\u00A0b", "a\u3000b", "a\uE000b", "ก๊อป-🎉.md"] });
  expect(changes().getAllByRole("listitem").map((li) => li.textContent)).toEqual(["ก๊อป-🎉.md"]);
  expect(changes().getByText("5 file names can't be shown safely")).toBeInTheDocument();
});

it("task pane: blank-drawing letters and symbols (braille blank, Hangul fillers, U+180E, U+2062-2064) are unshown", () => {
  render(<Workspace />, { wrapper });
  frame({ files: ["a\u2800b", "a\u3164b", "a\u115Fb", "a\u1160b", "a\uFFA0b", "a\u180Eb", "a\u2062b", "a\u2063b", "a\u2064b", "ok.md"] });
  expect(changes().getAllByRole("listitem").map((li) => li.textContent)).toEqual(["ok.md"]);
  expect(changes().getByText("9 file names can't be shown safely")).toBeInTheDocument();
});
