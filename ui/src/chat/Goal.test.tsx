import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore, type TaskStore } from "../bridge/store";
import type { UiCommand } from "../protocol";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { queueOf } from "../bridge/queue";
import { goalBlocked } from "../layout/Goal";
import { Chat } from "./Chat";

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

function setup(goal: object | null = { state: "set", text: "Sort photos", saved: true }, interactive = true) {
  const store = createTaskStore();
  const client = { send: vi.fn<(command: UiCommand) => boolean>(() => true), retry: vi.fn() };
  store.getState().setConnection("open");
  if (goal !== null) store.getState().apply({ type: "goal", ...goal } as never);
  const view = render(<TaskOwner store={store}><Chat client={client} interactive={interactive} /></TaskOwner>);
  return { store, client, view, u: userEvent.setup() };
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

it("hides the goal in a stopped chat", async () => {
  const { store } = setup();
  expect(screen.getByText(en["goal.label"])).toBeVisible();
  await move(store, { type: "agent_stopped", reason: "chela_ended" });
  expect(screen.queryByText(en["goal.label"])).toBeNull();
  expect(screen.queryByRole("button", { name: en["goal.edit"] })).toBeNull();
});

it("does not count a dialog as open after its screen went away", () => {
  const { store, view } = setup();
  openEdit();
  expect(store.getState().goalDialogOpen).toBe(true);
  view.unmount();
  expect(store.getState().goalDialogOpen).toBe(false);
});

it.each(["failed", "terminal"] as const)("does not offer the line's edit button when the connection is %s", async (connection) => {
  const { store } = setup();
  await act(async () => store.getState().setConnection(connection));
  expect(screen.queryByRole("button", { name: en["goal.edit"] })).toBeNull();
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

it("sends a lone surrogate as well-formed text", async () => {
  const { client, u } = setup();
  const d = openEdit();
  const field = d.getByRole("textbox", { name: en["goal.field"] });
  fireEvent.change(field, { target: { value: "A\ud800B" } });
  await u.click(d.getByRole("button", { name: en["goal.save"] }));
  expect(client.send).toHaveBeenCalledExactlyOnceWith({ type: "set_goal", request: expect.any(String), text: "A\ufffdB" });
});

it("sends a goal of several lines as one line, and counts and compares it that way", async () => {
  const { client, u } = setup({ state: "set", text: "Sort photos by year", saved: true });
  const d = openEdit();
  const field = d.getByRole("textbox", { name: en["goal.field"] });
  const save = d.getByRole("button", { name: en["goal.save"] });
  fireEvent.change(field, { target: { value: "Sort photos\n\nby year\n" } });
  expect(d.getByText("19 / 2,000", { exact: true })).toBeVisible();
  expect(save).toHaveAttribute("aria-disabled", "true");
  fireEvent.change(field, { target: { value: "Sort\tphotos\nby\u2028place\u0085\u0000now" } });
  await u.click(save);
  expect(client.send).toHaveBeenCalledExactlyOnceWith({ type: "set_goal", request: expect.any(String), text: "Sort\tphotos by place now" });
});

it("says when a goal under 2,000 letters is still too long for chela", () => {
  setup();
  const d = openEdit();
  const field = d.getByRole("textbox", { name: en["goal.field"] });
  const save = d.getByRole("button", { name: en["goal.save"] });
  const thai = "\u0e01".repeat(1_365);
  fireEvent.change(field, { target: { value: `${thai}a` } });
  expect(d.getByText("1,366 / 2,000", { exact: true })).toBeVisible();
  expect(save).not.toHaveAttribute("aria-disabled", "true");
  fireEvent.change(field, { target: { value: `${thai}ab` } });
  expect(d.getByText(`1,367 / 2,000 · ${en["goal.too_big"]}`, { exact: true })).toBeVisible();
  expect(d.getByText(en["goal.too_big"], { exact: true })).toHaveClass("sr-only");
  expect(field).toHaveAttribute("aria-invalid", "true");
  expect(save).toHaveAttribute("aria-disabled", "true");
});

it("counts and limits the trimmed text and compares trimmed with trimmed", () => {
  setup({ state: "set", text: " Sort photos ", saved: true });
  const d = openEdit();
  const field = d.getByRole("textbox", { name: en["goal.field"] });
  const save = d.getByRole("button", { name: en["goal.save"] });
  expect(d.getByText("11 / 2,000", { exact: true })).toBeVisible();
  fireEvent.change(field, { target: { value: "Sort photos" } });
  expect(save).toHaveAttribute("aria-disabled", "true");
  fireEvent.change(field, { target: { value: `  ${"a".repeat(1_999)}  ` } });
  expect(d.getByText("1,999 / 2,000", { exact: true })).toBeVisible();
  expect(save).not.toHaveAttribute("aria-disabled", "true");
  fireEvent.change(field, { target: { value: "\u{1f600}!" } });
  expect(d.getByText("2 / 2,000", { exact: true })).toBeVisible();
  fireEvent.change(field, { target: { value: `${"a".repeat(2_000)} ` } });
  expect(d.getByText("2,000 / 2,000", { exact: true })).toBeVisible();
  expect(save).not.toHaveAttribute("aria-disabled", "true");
});

it("says the goal was not sent when the client could not write", async () => {
  const { store, client, u } = setup();
  client.send.mockReturnValueOnce(false);
  const d = openEdit();
  const field = d.getByRole("textbox", { name: en["goal.field"] });
  fireEvent.change(field, { target: { value: "Another goal" } });
  await u.click(d.getByRole("button", { name: en["goal.save"] }));
  expect(d.getByText(en["goal.not_sent"], { exact: true })).toBeVisible();
  expect(d.queryByText(en["goal.uncertain"], { exact: true })).toBeNull();
  expect(field).toHaveValue("Another goal");
  expect(store.getState().goalSent).toBeNull();
});

it("closes while a change is on its way and shows a later failure in the goal line", async () => {
  const { store, client, u } = setup();
  const d = openEdit();
  const field = d.getByRole("textbox", { name: en["goal.field"] });
  fireEvent.change(field, { target: { value: "A new goal" } });
  await u.click(d.getByRole("button", { name: en["goal.save"] }));
  const { request } = client.send.mock.calls[0]![0] as Extract<UiCommand, { type: "set_goal" }>;
  expect(d.queryByRole("button", { name: en["goal.cancel"] })).toBeNull();
  await u.click(d.getByRole("button", { name: en["goal.close"] }));
  expect(screen.queryByRole("dialog")).toBeNull();
  await move(store, { type: "goal_result", request, code: "refused" });
  expect(screen.getByRole("alert")).toHaveTextContent(en["goal.not_changed"]);
  expect(screen.getByRole("button", { name: en["goal.edit"] })).toBeVisible();
  openEdit();
  expect(screen.queryByText(en["goal.not_changed"])).toBeNull();
  await u.keyboard("{Escape}");
});

it("shows an after-close failure even when no goal is set", async () => {
  const { store, client, u } = setup();
  const d = openEdit();
  await u.click(d.getByRole("button", { name: en["goal.remove"] }));
  const { request } = client.send.mock.calls[0]![0] as Extract<UiCommand, { type: "set_goal" }>;
  await u.click(d.getByRole("button", { name: en["goal.close"] }));
  await move(store, { type: "goal", state: "none" });
  await move(store, { type: "goal_result", request, code: "unknown" });
  expect(screen.queryByText(en["goal.label"])).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent(en["goal.not_changed"]);
  expect(screen.getByRole("button", { name: en["goal.edit"] })).toBeVisible();
});

it("clears a busy result when the text is edited", async () => {
  const { store, client, u } = setup();
  const d = openEdit();
  const field = d.getByRole("textbox", { name: en["goal.field"] });
  fireEvent.change(field, { target: { value: "A new goal" } });
  await u.click(d.getByRole("button", { name: en["goal.save"] }));
  const { request } = client.send.mock.calls[0]![0] as Extract<UiCommand, { type: "set_goal" }>;
  await move(store, { type: "goal_result", request, code: "busy" });
  expect(d.getByText(en["goal.busy"], { exact: true })).toBeVisible();
  fireEvent.change(field, { target: { value: "A newer goal" } });
  expect(d.queryByText(en["goal.busy"], { exact: true })).toBeNull();
});

it("clears a busy result when the task is no longer blocked", async () => {
  const { store, client, u } = setup();
  const d = openEdit();
  const field = d.getByRole("textbox", { name: en["goal.field"] });
  fireEvent.change(field, { target: { value: "A new goal" } });
  await u.click(d.getByRole("button", { name: en["goal.save"] }));
  const { request } = client.send.mock.calls[0]![0] as Extract<UiCommand, { type: "set_goal" }>;
  await move(store, { type: "turn_started" });
  await move(store, { type: "goal_result", request, code: "busy" });
  expect(d.getByText(en["goal.busy"], { exact: true })).toBeVisible();
  await move(store, { type: "turn_ended", stop_reason: "done" });
  expect(d.queryByText(en["goal.busy"], { exact: true })).toBeNull();
});

it("clears a busy result that came before the work behind it was known", async () => {
  const { store, client, u } = setup();
  const d = openEdit();
  fireEvent.change(d.getByRole("textbox", { name: en["goal.field"] }), { target: { value: "A new goal" } });
  await u.click(d.getByRole("button", { name: en["goal.save"] }));
  const { request } = client.send.mock.calls[0]![0] as Extract<UiCommand, { type: "set_goal" }>;
  await move(store, { type: "goal_result", request, code: "busy" });
  expect(d.getByText(en["goal.busy"], { exact: true })).toBeVisible();
  await move(store, { type: "turn_started" });
  expect(d.getByText(en["goal.busy"], { exact: true })).toBeVisible();
  await move(store, { type: "turn_ended", stop_reason: "done" });
  expect(d.queryByText(en["goal.busy"], { exact: true })).toBeNull();
});

it("shows the answer of a change that was still open when the dialog was opened again", async () => {
  const { store, client, u } = setup();
  let d = openEdit();
  fireEvent.change(d.getByRole("textbox", { name: en["goal.field"] }), { target: { value: "A new goal" } });
  await u.click(d.getByRole("button", { name: en["goal.save"] }));
  const { request } = client.send.mock.calls[0]![0] as Extract<UiCommand, { type: "set_goal" }>;
  await u.click(d.getByRole("button", { name: en["goal.close"] }));
  d = openEdit();
  expect(d.getByRole("button", { name: en["goal.close"] })).toBeVisible();
  expect(d.queryByText(en["goal.busy"], { exact: true })).toBeNull();
  await move(store, { type: "goal_result", request, code: "refused" });
  expect(d.getByRole("alert")).toHaveTextContent(en["goal.refused"]);
  expect(d.getByRole("button", { name: en["goal.cancel"] })).toBeVisible();
});

it("says the chat is not connected, not that a reply runs, when it stops under an open dialog", async () => {
  const { store } = setup();
  const d = openEdit();
  await move(store, { type: "agent_stopped", reason: "chela_ended" });
  expect(d.getByRole("status")).toHaveTextContent(en["goal.closed"]);
  expect(d.queryByText(en["goal.busy"], { exact: true })).toBeNull();
  expect(d.getByRole("button", { name: en["goal.remove"] })).toHaveAttribute("aria-disabled", "true");
});

it("says the same when only the connection is lost", async () => {
  const { store } = setup();
  const d = openEdit();
  await act(async () => store.setState({ connection: "closed" }));
  expect(d.getByRole("status")).toHaveTextContent(en["goal.closed"]);
  expect(d.queryByText(en["goal.busy"], { exact: true })).toBeNull();
});

it("also says the goal may not have been changed when the chat stops during a change", async () => {
  const { store, client, u } = setup();
  const d = openEdit();
  await u.click(d.getByRole("button", { name: en["goal.remove"] }));
  const { request } = client.send.mock.calls[0]![0] as Extract<UiCommand, { type: "set_goal" }>;
  await move(store, { type: "goal_result", request, code: "unknown" });
  await move(store, { type: "agent_stopped", reason: "chela_ended" });
  expect(d.getByRole("alert")).toHaveTextContent(`${en["goal.not_changed"]} ${en["goal.closed"]}`);
});

it("describes the masked note and announces over-limit text only when the limit is crossed", async () => {
  setup({ state: "set", text: "Keep [REDACTED:key] safe", saved: false });
  const d = openEdit();
  const field = d.getByRole("textbox", { name: en["goal.field"] });
  const described = field.getAttribute("aria-describedby")!.split(" ");
  expect(described).toHaveLength(2);
  expect(document.getElementById(described[0]!)).toHaveTextContent("0 / 2,000");
  expect(document.getElementById(described[1]!)).toHaveTextContent(en["goal.masked"]);
  const live = screen.getByRole("dialog").querySelector('[aria-live="polite"]');
  expect(live).toHaveTextContent("");
  fireEvent.change(field, { target: { value: "a".repeat(2_001) } });
  expect(live).toHaveTextContent(en["goal.too_long"]);
  fireEvent.change(field, { target: { value: "a".repeat(2_000) } });
  expect(live).toHaveTextContent("");
});

it("marks the busy line as a status", async () => {
  const { store } = setup();
  const d = openEdit();
  await move(store, { type: "turn_started" });
  expect(d.getByRole("status")).toHaveTextContent(en["goal.busy"]);
});

it("moves focus to the message box when the dialog closes and its opener is gone", async () => {
  const { store, client, u } = setup();
  const d = openEdit();
  await u.click(d.getByRole("button", { name: en["goal.remove"] }));
  const { request } = client.send.mock.calls[0]![0] as Extract<UiCommand, { type: "set_goal" }>;
  await move(store, { type: "goal", state: "none" });
  await move(store, { type: "goal_result", request, code: "done" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByRole("textbox", { name: en["chat.input_label"] })).toHaveFocus();
});

it("shows no Stop for a goal change alone, and a message sent meanwhile still waits its turn", async () => {
  const { store, client, u } = setup();
  await act(async () => store.getState().noteGoal("r1"));
  expect(screen.queryByRole("button", { name: en["chat.interrupt"] })).toBeNull();
  const box = screen.getByRole("textbox", { name: en["chat.input_label"] });
  await u.type(box, "later{Enter}");
  expect(client.send).not.toHaveBeenCalled();
  await act(async () => store.getState().apply({ type: "goal_result", request: "r1", code: "done" } as never));
  await waitFor(() => expect(client.send).toHaveBeenCalledWith({ type: "prompt", text: "later" }));
});

it("shows Stop for a reply while a goal change is pending", async () => {
  const { store } = setup();
  await act(async () => store.getState().noteGoal("r1"));
  await move(store, { type: "turn_started" });
  expect(screen.getByRole("button", { name: en["chat.interrupt"] })).toBeInTheDocument();
});

it("pauses the waiting list on Stop and change now while a goal change is pending", async () => {
  const { store, client, u } = setup();
  await act(async () => {
    store.getState().noteGoal("r1");
    store.getState().apply({
      type: "safety", changeable: true, level: { sandbox: "workspace-write", ask: false },
      pending: { sandbox: "read-only", ask: false }, changing: null, failed: null,
      on_command: false, command_left: false, ask_before: null,
    } as never);
  });
  const box = screen.getByRole("textbox", { name: en["chat.input_label"] });
  await u.type(box, "later{Enter}");
  expect(client.send).not.toHaveBeenCalled();
  await u.click(screen.getByRole("button", { name: en["safety.change.now"] }));
  expect(client.send).toHaveBeenCalledWith({ type: "safety_now" });
  expect(queueOf(store).store.getState().paused).toBe("stopped");
  await act(async () => store.getState().apply({ type: "goal_result", request: "r1", code: "done" } as never));
  expect(client.send.mock.calls.some(([command]) => (command as UiCommand).type === "prompt")).toBe(false);
});

it("does not start a summary while a goal change is pending", async () => {
  const { store, client, u } = setup();
  await act(async () => {
    store.getState().apply({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", model: "m1", provider: "openai", can_compact: true, goal: { state: "none" } } as never);
    store.getState().noteGoal("r1");
  });
  await u.type(screen.getByRole("textbox", { name: en["chat.input_label"] }), "/compact{Enter}");
  expect(client.send).not.toHaveBeenCalled();
  expect(store.getState().compactRefusal).toBe("busy");
});

it("keeps the dialog open when another window's change is done", async () => {
  const { store, client, u } = setup();
  const d = openEdit();
  fireEvent.change(d.getByRole("textbox", { name: en["goal.field"] }), { target: { value: "Another goal" } });
  await u.click(d.getByRole("button", { name: en["goal.save"] }));
  const sent = client.send.mock.calls[0]![0] as { request: string };
  await move(store, { type: "goal_result", request: "another-window", code: "done" });
  expect(screen.getByRole("dialog")).toBeVisible();
  await move(store, { type: "goal_result", request: sent.request, code: "done" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("allows a change on an idle chat, and each kind of work alone blocks it", () => {
  const { store } = setup();
  const state = store.getState();
  const queue = queueOf(store).store.getState();
  expect(goalBlocked(state, queue)).toBe(false);
  const level = { sandbox: "read-only", ask: false };
  const safety = (extra: object) => ({ changeable: true, level, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: null, ...extra });
  const message = (extra: object) => ({ messages: [{ id: "p-1", role: "user", text: "Hi", ...extra }] });
  const works: Record<string, object> = {
    "a closed connection": { connection: "closed" },
    "a stopped chat": { stopped: "chela_ended" },
    "a reply": { running: true },
    "a summary": { compactSent: "c1" },
    "a goal change here": { goalSent: "g1" },
    "a goal change elsewhere": { goalRequest: "g1" },
    "a model switch": { switching: [{ request: "s1", model: "m2" }] },
    "a waiting approval": { approvalStatus: true },
    "an unanswered question": { asks: [{ id: "a1" }] },
    "a waiting Safety change": { safety: safety({ pending: level }) },
    "a running Safety change": { safety: safety({ changing: level }) },
    "a waiting Safety change the host reported": { reportedSafety: safety({ pending: level }) },
    "a running Safety change the host reported": { reportedSafety: safety({ changing: level }) },
    "a message not written yet": message({ awaitingWrite: true }),
    "a message on its way": message({ promptStatus: "pending" }),
    "a held message": message({ promptStatus: "held" }),
  };
  for (const [name, change] of Object.entries(works))
    expect(goalBlocked({ ...state, ...change } as never, queue), name).toBe(true);
  const waits: Record<string, object> = {
    "a message sent into the reply": { steer: { id: "q1" } },
    "a queued message being applied": { applying: "q1" },
    "an owed reply": { owed: true },
    "a waiting message": { items: [{ id: "q1", text: "later" }] },
    "an asked level": { asked: level },
    "a wanted level": { wanted: level, failed: false },
  };
  for (const [name, change] of Object.entries(waits))
    expect(goalBlocked(state, { ...queue, ...change } as never), name).toBe(true);
  expect(goalBlocked(state, { ...queue, wanted: level, failed: true } as never)).toBe(false);
});
