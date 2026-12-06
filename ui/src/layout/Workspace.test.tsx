import { act, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { useStore } from "../bridge/store";
import i18n from "../i18n";
import { parseEvent } from "../protocol";
import { Workspace } from "./Workspace";

beforeEach(() => useStore.setState(useStore.getInitialState(), true));
afterEach(async () => { await i18n.changeLanguage("en"); });

it("shows only localized, noninteractive activity labels and restores the empty state on reset", async () => {
  render(<Workspace />);
  const pane = within(screen.getByRole("complementary", { name: "Activity" }));
  expect(pane.getByText("What chela does will show up here.")).toBeInTheDocument();
  expect(pane.queryByRole("list")).not.toBeInTheDocument();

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
  expect(screen.getByRole("complementary", { name: "กิจกรรม" })).toBeInTheDocument();
  expect(labels()).toEqual(["ไม่ได้รับข้อมูลที่ส่งเข้าไป", "Chela รายงานข้อผิดพลาดที่ไม่ทำให้หยุดทำงาน"]);
  expect(pane.queryByText(marker, { exact: false })).not.toBeInTheDocument();

  act(() => useStore.getState().setConnection("closed"));
  expect(pane.getByText("สิ่งที่ chela ทำจะแสดงที่นี่")).toBeInTheDocument();
  expect(pane.queryByRole("list")).not.toBeInTheDocument();
});
