import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore } from "../bridge/store";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { TaskModelMenu } from "./TaskModelMenu";

afterEach(async () => { await i18n.changeLanguage("en"); });

it.each([["en", en], ["th", th]] as const)("shows the task's token snapshot and contextual notes in %s", async (lang, t) => {
  await i18n.changeLanguage(lang);
  const store = createTaskStore();
  const model = "chatgpt-codex/gpt-6.2";
  render(<TaskOwner store={store}><TaskModelMenu model={model} start={model} provider="chatgpt" /></TaskOwner>);
  const user = userEvent.setup();
  const chip = screen.getByRole("button");
  await user.click(chip);
  const menu = within(screen.getByRole("dialog", { name: t["model.switch_title"] }));
  const title = t["model.usage_title"];
  expect(menu.queryByRole("heading", { name: title })).not.toBeInTheDocument();
  const snapshot = { type: "task_usage", read: 12345, written: 6789, missing: false, helpers: false, continued: false } as const;
  act(() => store.getState().apply(snapshot));
  expect(menu.getByRole("heading", { name: title })).toBeVisible();
  const number = new Intl.NumberFormat(lang);
  const row = (label: string) => menu.getByText(label, { selector: "dt" }).closest("div")!;
  expect(within(row(t["model.usage_read"])).getByText(number.format(12345), { selector: "dd" })).toBeVisible();
  expect(within(row(t["model.usage_written"])).getByText(number.format(6789), { selector: "dd" })).toBeVisible();
  expect(menu.getByText(t["model.usage_unit"])).toBeVisible();
  const notes = [t["model.usage_continued"], t["model.usage_missing"], t["model.usage_helpers"]];
  for (const note of notes) expect(menu.queryByText(note)).not.toBeInTheDocument();
  act(() => {
    store.getState().apply({ ...snapshot, written: 7000, missing: true, continued: true });
    store.getState().apply({ type: "helper_started", helper: 0, kind: "explore", model: null });
  });
  for (const note of notes) expect(menu.getByText(note)).toBeVisible();
  expect(within(row(t["model.usage_written"])).getByText(number.format(7000), { selector: "dd" })).toBeVisible();
  await user.keyboard("{Escape}");
  expect(chip).toHaveFocus();
});
