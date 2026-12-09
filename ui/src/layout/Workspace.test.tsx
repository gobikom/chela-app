import type { ReactNode } from "react";
import { act, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ACTIVITY_LIMIT, createTaskStore } from "../bridge/store";
import i18n from "../i18n";
import { parseEvent } from "../protocol";
import { Workspace } from "./Workspace";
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
