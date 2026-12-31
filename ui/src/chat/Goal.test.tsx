import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore, type TaskStore } from "../bridge/store";
import type { UiCommand } from "../protocol";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { Chat } from "./Chat";

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

function setup(goal: object | null = { state: "set", text: "Sort photos", saved: true }, interactive = true) {
  const store = createTaskStore();
  const client = { send: vi.fn<(command: UiCommand) => boolean>(() => true), retry: vi.fn() };
  store.getState().setConnection("open");
  if (goal !== null) store.getState().apply({ type: "goal", ...goal } as never);
  render(<TaskOwner store={store}><Chat client={client} interactive={interactive} /></TaskOwner>);
  return { store, client, u: userEvent.setup() };
}

const dialog = () => within(screen.getByRole("dialog", { name: en["goal.title"] }));
const openEdit = () => {
  fireEvent.click(screen.getByRole("button", { name: en["goal.edit"] }));
  return dialog();
};

async function move(store: TaskStore, event: object) {
  await act(async () => store.getState().apply(event as never));
}

it("shows the goal line with its full text and opens the dialog with the current goal", () => {
  setup();
  expect(screen.getByText(en["goal.label"])).toBeVisible();
  expect(screen.getByTitle("Sort photos")).toHaveTextContent("Sort photos");
  const d = openEdit();
  expect(screen.getByRole("dialog")).toBeVisible();
  expect(d.getByRole("textbox", { name: en["goal.field"] })).toHaveValue("Sort photos");
  expect(d.getByRole("button", { name: en["goal.save"] })).toHaveAttribute("aria-disabled", "true");
  expect(d.getByRole("button", { name: en["goal.remove"] })).toBeVisible();
  expect(d.getByText("11 / 2,000", { exact: true })).toBeVisible();
});

it("does not show the line when no goal is set", () => {
  setup(null);
  expect(screen.queryByText(en["goal.label"])).toBeNull();
});

it("does not show the line when the chat is not interactive", () => {
  setup({ state: "set", text: "Sort photos", saved: true }, false);
  expect(screen.queryByText(en["goal.label"])).toBeNull();
});

it("does not show the line in a stopped chat", async () => {
  const { store } = setup();
  await move(store, { type: "agent_stopped", reason: "chela_ended" });
  expect(screen.queryByText(en["goal.label"])).toBeNull();
});

it("starts empty with the masked line when the shown goal hides a secret, and offers Remove", () => {
  setup({ state: "set", text: "Keep [REDACTED:key] safe", saved: false });
  expect(screen.getByText(en["goal.unsaved"])).toBeVisible();
  expect(screen.getByTitle("Keep [REDACTED:key] safe")).toBeVisible();
  const d = openEdit();
  expect(d.getByRole("textbox", { name: en["goal.field"] })).toHaveValue("");
  expect(d.getByText(en["goal.masked"], { exact: true })).toBeVisible();
  expect(d.getByRole("button", { name: en["goal.save"] })).toHaveAttribute("aria-disabled", "true");
  expect(d.getByRole("button", { name: en["goal.remove"] })).toBeVisible();
});

it("disables Save when blank, too long or unchanged, and counts the characters", async () => {
  const { u } = setup();
  const d = openEdit();
  const field = d.getByRole("textbox", { name: en["goal.field"] });
  const save = d.getByRole("button", { name: en["goal.save"] });
  fireEvent.change(field, { target: { value: "  " } });
  expect(save).toHaveAttribute("aria-disabled", "true");
  fireEvent.change(field, { target: { value: "a".repeat(2_001) } });
  expect(d.getByText(/2,001 \/ 2,000/)).toBeVisible();
  expect(d.getByText(en["goal.too_long"], { exact: true })).toBeInTheDocument();
  expect(save).toHaveAttribute("aria-disabled", "true");
  fireEvent.change(field, { target: { value: "Another goal" } });
  expect(save).not.toHaveAttribute("aria-disabled", "true");
  fireEvent.change(field, { target: { value: "  Sort photos  " } });
  expect(save).toHaveAttribute("aria-disabled", "true");
  await u.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("saves a trimmed goal, waits for goal_result, closes on done and returns focus to the edit button", async () => {
  const { store, client, u } = setup();
  const edit = screen.getByRole("button", { name: en["goal.edit"] });
  const d = openEdit();
  const field = d.getByRole("textbox", { name: en["goal.field"] });
  fireEvent.change(field, { target: { value: "  Ship the report  " } });
  await u.click(d.getByRole("button", { name: en["goal.save"] }));
  expect(client.send).toHaveBeenCalledExactlyOnceWith({ type: "set_goal", request: expect.any(String), text: "Ship the report" });
  const { request } = client.send.mock.calls[0]![0] as Extract<UiCommand, { type: "set_goal" }>;
  expect(screen.getByRole("dialog")).toBeVisible();
  // Its own change is not "wait for the reply": no line, and the buttons are off until the answer.
  expect(d.queryByText(en["goal.busy"], { exact: true })).toBeNull();
  expect(d.getByRole("button", { name: en["goal.save"] })).toHaveAttribute("aria-disabled", "true");
  await move(store, { type: "goal_result", request, code: "done" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(edit).toHaveFocus();
});

it("removes the goal with an empty text", async () => {
  const { client, u } = setup();
  const d = openEdit();
  await u.click(d.getByRole("button", { name: en["goal.remove"] }));
  expect(client.send).toHaveBeenCalledExactlyOnceWith({ type: "set_goal", request: expect.any(String), text: "" });
});

it.each([
  ["refused", en["goal.refused"]],
  ["failed", en["goal.uncertain"]],
  ["unavailable", en["goal.uncertain"]],
  ["unknown", en["goal.uncertain"]],
  ["busy", en["goal.busy"]],
] as const)("keeps the dialog open with one line after %s, keeping the text", async (code, line) => {
  const { store, client, u } = setup();
  const d = openEdit();
  const field = d.getByRole("textbox", { name: en["goal.field"] });
  fireEvent.change(field, { target: { value: "A new goal" } });
  await u.click(d.getByRole("button", { name: en["goal.save"] }));
  const { request } = client.send.mock.calls[0]![0] as Extract<UiCommand, { type: "set_goal" }>;
  await move(store, { type: "goal_result", request, code });
  expect(d.getByText(line, { exact: true })).toBeVisible();
  expect(field).toHaveValue("A new goal");
  await u.click(d.getByRole("button", { name: en["goal.cancel"] }));
});

it("blocks Save and Remove with the waiting line while a reply runs, and keeps what is typed", async () => {
  const { store } = setup();
  const d = openEdit();
  const field = d.getByRole("textbox", { name: en["goal.field"] });
  await move(store, { type: "turn_started" });
  expect(d.getByText(en["goal.busy"], { exact: true })).toBeVisible();
  expect(d.getByRole("button", { name: en["goal.save"] })).toHaveAttribute("aria-disabled", "true");
  expect(d.getByRole("button", { name: en["goal.remove"] })).toHaveAttribute("aria-disabled", "true");
  fireEvent.change(field, { target: { value: "Draft kept when a reply starts" } });
  expect(field).toHaveValue("Draft kept when a reply starts");
  await move(store, { type: "turn_ended", stop_reason: "done" });
  expect(d.getByRole("button", { name: en["goal.save"] })).not.toHaveAttribute("aria-disabled", "true");
  expect(d.queryByText(en["goal.busy"], { exact: true })).toBeNull();
});
