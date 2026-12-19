import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { createTaskStore, type TaskStore } from "../bridge/store";
import { SAVE_NOTES_PROMPT } from "./setup-prompt";
import { useSaveNotesClose } from "./useSaveNotesClose";

beforeEach(async () => { await i18n.changeLanguage("en"); });

/** A store of a task that answered once and is idle, with its socket open. */
function answered(): TaskStore {
  const store = createTaskStore();
  const s = store.getState();
  s.setConnection("open");
  s.apply({ type: "turn_started" });
  s.apply({ type: "text", text: "Done" });
  s.apply({ type: "turn_ended", stop_reason: "done" });
  return store;
}

function setup({ store = answered(), isBot = true, sent = true as boolean | "too_long", closeReason = null as string | null } = {}) {
  const sendPrompt = vi.fn((_text: string, display?: { text: string }) => {
    if (sent === true) store.getState().addUser(display?.text ?? _text, "pending");
    return sent;
  });
  const close = vi.fn();
  const view = renderHook((props: { closeReason: string | null }) =>
    useSaveNotesClose({ client: { sendPrompt }, store, isBot, closeReason: props.closeReason, close }), { initialProps: { closeReason } });
  const apply = (event: Parameters<ReturnType<TaskStore["getState"]>["apply"]>[0]) => act(() => store.getState().apply(event));
  /** The server's receipt for the save prompt (its own message, the last user message). */
  const ack = () => act(() => {
    const id = store.getState().messages.filter((m) => m.role === "user").at(-1)!.id;
    store.getState().settlePrompt(id, "queued");
  });
  return { store, sendPrompt, close, view, apply, ack };
}

it("N1: Close on a bot task sends the hidden prompt, the bubble shows the fixed text, and nothing closes yet", () => {
  const { store, sendPrompt, close, view } = setup();
  act(() => view.result.current.requestClose());
  expect(sendPrompt).toHaveBeenCalledTimes(1);
  expect(sendPrompt.mock.calls[0]![0]).toBe(SAVE_NOTES_PROMPT);
  expect(sendPrompt.mock.calls[0]![1]).toEqual({ text: en["bots.saving_notes_bubble"] });
  const bubbles = store.getState().messages.filter((m) => m.role === "user").map((m) => m.text);
  expect(bubbles).toEqual([en["bots.saving_notes_bubble"]]);
  expect(bubbles.join()).not.toContain("memory/");
  expect(view.result.current.saving).toBe(true);
  expect(close).not.toHaveBeenCalled();
});

it("N2: the turn starting and ending clean closes the task once", async () => {
  const { close, view, apply , ack } = setup();
  act(() => view.result.current.requestClose());
  ack();
  apply({ type: "turn_started" });
  expect(close).not.toHaveBeenCalled();
  apply({ type: "text", text: "Saved." });
  apply({ type: "turn_ended", stop_reason: "done" });
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(view.result.current.saving).toBe(false);
  expect(view.result.current.notSaved).toBe(false);
});

it.each([
  ["failed", [{ type: "turn_failed", reason: "unknown" }, { type: "turn_ended", stop_reason: "done" }]],
  ["interrupted", [{ type: "turn_ended", stop_reason: "interrupted" }]],
] as const)("N3: a %s save turn keeps the task open with the alert, and Close again sends again", (_name, ending) => {
  const { sendPrompt, close, view, apply, store , ack } = setup();
  act(() => view.result.current.requestClose());
  ack();
  apply({ type: "turn_started" });
  for (const event of ending) apply(event as never);
  expect(store.getState().lastEnd).not.toBe("clean");
  expect(close).not.toHaveBeenCalled();
  expect(view.result.current.saving).toBe(false);
  expect(view.result.current.notSaved).toBe(true);
  act(() => store.getState().setConnection("open"));
  act(() => view.result.current.requestClose());
  expect(view.result.current.notSaved).toBe(false);
  expect(sendPrompt).toHaveBeenCalledTimes(2);
});

it("N3: a socket drop during the save turn counts as not saved", () => {
  const { close, view, apply, store , ack } = setup();
  act(() => view.result.current.requestClose());
  ack();
  apply({ type: "turn_started" });
  act(() => store.getState().drop("test"));
  expect(close).not.toHaveBeenCalled();
  expect(view.result.current.notSaved).toBe(true);
});

it("N3: a prompt lost before any turn started counts as not saved", () => {
  const { close, view, store } = setup();
  act(() => view.result.current.requestClose());
  act(() => store.getState().setConnection("closed"));
  expect(close).not.toHaveBeenCalled();
  expect(view.result.current.notSaved).toBe(true);
});

it("N3: the alert goes away when the user sends something else", () => {
  const { view, apply, store , ack } = setup();
  act(() => view.result.current.requestClose());
  ack();
  apply({ type: "turn_started" });
  apply({ type: "turn_failed", reason: "unknown" });
  apply({ type: "turn_ended", stop_reason: "done" });
  expect(view.result.current.notSaved).toBe(true);
  act(() => { store.getState().addUser("next", "pending"); });
  expect(view.result.current.notSaved).toBe(false);
});

it("N4: the clean end of an earlier turn does not close; only a turn seen starting does", () => {
  const { store, close, view } = setup();
  expect(store.getState().lastEnd).toBe("clean");
  act(() => view.result.current.requestClose());
  expect(close).not.toHaveBeenCalled();
  // Unrelated store changes while waiting do not close either.
  act(() => { store.getState().addUser("hello", "queued"); });
  expect(close).not.toHaveBeenCalled();
  expect(view.result.current.saving).toBe(true);
});

it("N5: running, read-only, no answer yet and an ended agent close at once with no prompt", () => {
  const running = answered();
  running.getState().apply({ type: "turn_started" });
  const readOnly = answered();
  readOnly.getState().apply({ type: "task_info", folder: "/a", sandbox: "read-only", model: null, provider: "other", skills: null, connectors: null, confined: true });
  const fresh = createTaskStore();
  fresh.getState().setConnection("open");
  const ended = answered();
  ended.getState().apply({ type: "agent_stopped", reason: "unknown" });
  for (const store of [running, readOnly, fresh, ended]) {
    const { sendPrompt, close, view } = setup({ store });
    act(() => view.result.current.requestClose());
    expect(close).toHaveBeenCalledTimes(1);
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(view.result.current.saving).toBe(false);
  }
});

it("N6: a send that returns false keeps the task open with the alert", () => {
  const { close, view } = setup({ sent: false });
  act(() => view.result.current.requestClose());
  expect(close).not.toHaveBeenCalled();
  expect(view.result.current.notSaved).toBe(true);
  expect(view.result.current.saving).toBe(false);
});

it("a prompt that is too long closes at once", () => {
  const { close, view } = setup({ sent: "too_long" });
  act(() => view.result.current.requestClose());
  expect(close).toHaveBeenCalledTimes(1);
  expect(view.result.current.notSaved).toBe(false);
});

it("N7: closeNow closes at once, also while saving, and drops the save", () => {
  const { close, view, apply, ack } = setup();
  act(() => view.result.current.requestClose());
  ack();
  expect(view.result.current.saving).toBe(true);
  act(() => view.result.current.closeNow());
  expect(close).toHaveBeenCalledTimes(1);
  expect(view.result.current.saving).toBe(false);
  // The abandoned save's turn must not close a second time.
  apply({ type: "turn_started" });
  apply({ type: "turn_ended", stop_reason: "done" });
  expect(close).toHaveBeenCalledTimes(1);
});

it("N8: a task that is not a bot's closes as before, with no prompt", () => {
  const { sendPrompt, close, view } = setup({ isBot: false });
  act(() => view.result.current.requestClose());
  expect(close).toHaveBeenCalledTimes(1);
  expect(sendPrompt).not.toHaveBeenCalled();
});

it("waits for the deck's close gate after a clean end, then closes once it opens", async () => {
  const { close, view, apply, ack } = setup();
  act(() => view.result.current.requestClose());
  ack();
  view.rerender({ closeReason: "busy" });
  apply({ type: "turn_started" });
  apply({ type: "turn_ended", stop_reason: "done" });
  expect(close).not.toHaveBeenCalled();
  expect(view.result.current.saving).toBe(true);
  view.rerender({ closeReason: null });
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(view.result.current.saving).toBe(false);
});

it("I1: a clean end while the gate is shut, then the user sends a prompt: the gate opening does not close", async () => {
  const { close, view, apply, store, ack } = setup();
  act(() => view.result.current.requestClose());
  ack();
  view.rerender({ closeReason: "busy" });
  apply({ type: "turn_started" });
  apply({ type: "turn_ended", stop_reason: "done" });
  expect(view.result.current.saving).toBe(true);
  act(() => { store.getState().addUser("one more thing", "pending"); });
  expect(view.result.current.saving).toBe(false);
  view.rerender({ closeReason: null });
  await act(async () => {});
  expect(close).not.toHaveBeenCalled();
});

it("I1: a turn running when the gate opens does not close", async () => {
  const { close, view, apply, ack } = setup();
  act(() => view.result.current.requestClose());
  ack();
  view.rerender({ closeReason: "busy" });
  apply({ type: "turn_started" });
  apply({ type: "turn_ended", stop_reason: "done" });
  apply({ type: "turn_started" });
  view.rerender({ closeReason: null });
  await act(async () => {});
  expect(close).not.toHaveBeenCalled();
  expect(view.result.current.saving).toBe(false);
});

it("I2: a turn running before the save prompt was received is not taken for the save turn", async () => {
  const { close, view, apply, ack } = setup();
  act(() => view.result.current.requestClose());
  apply({ type: "turn_started" }); // unrelated turn: no receipt for our prompt yet
  apply({ type: "turn_ended", stop_reason: "done" });
  expect(close).not.toHaveBeenCalled();
  expect(view.result.current.saving).toBe(true);
  ack();
  apply({ type: "turn_started" });
  apply({ type: "turn_ended", stop_reason: "done" });
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
});

it("S1: Close again while saving sends nothing more", () => {
  const { sendPrompt, close, view } = setup();
  act(() => { view.result.current.requestClose(); view.result.current.requestClose(); });
  act(() => view.result.current.requestClose());
  expect(sendPrompt).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
});
