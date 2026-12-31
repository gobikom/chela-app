import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { TaskOwner } from "../bridge/owner";
import { queueOf } from "../bridge/queue";
import { createTaskStore, type Connection } from "../bridge/store";
import en from "../i18n/en.json";
import i18n from "../i18n";
import { ModelCatalogProvider } from "../layout/model-choice";
import { TaskModelLabel } from "../layout/ModelChip";
import { parseEvent, type UiCommand } from "../protocol";
import { Chat } from "./Chat";

beforeEach(async () => { await i18n.changeLanguage("en"); });

const ACTIVE = { id: "agent/claude-sonnet-5", provider: "claude_code" } as const;
const OTHER = { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" } as const;

function chat(extra: object = { can_compact: true }, catalog = false) {
  const store = createTaskStore();
  const client = { send: vi.fn<(command: UiCommand) => boolean>(() => true), retry: vi.fn() };
  const frame = (value: object) => act(() => store.getState().apply(parseEvent(JSON.stringify(value))!));
  const info = (fields: object) => frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", model: ACTIVE.id, provider: ACTIVE.provider, ...fields });
  store.getState().setConnection("open");
  info(extra);
  const view = <TaskOwner store={store}><Chat client={client} bar={<TaskModelLabel />} /></TaskOwner>;
  render(catalog ? <ModelCatalogProvider models={[ACTIVE, OTHER]} defaultModel={ACTIVE.id}>{view}</ModelCatalogProvider> : view);
  const u = userEvent.setup();
  const chip = () => screen.getByRole("button", { name: /^Model:/ });
  const menu = async () => {
    await u.click(chip());
    return within(screen.getByRole("dialog", { name: en["model.switch_title"] }));
  };
  const box = screen.getByRole("textbox", { name: en["chat.input_label"] });
  const enter = async (draft: string) => { fireEvent.change(box, { target: { value: draft } }); await u.type(box, "{Enter}"); };
  const dock = document.querySelector("[data-compact-status]")!;
  const start = () => enter("/compact");
  const result = (code: string, counts: object = {}, request = "another-window") => frame({ type: "compact_result", request, code, ...counts });
  const connect = (connection: Connection) => act(() => store.getState().setConnection(connection));
  const written = () => {
    const command = client.send.mock.calls.find(([command]) => command.type === "compact")?.[0];
    if (command?.type !== "compact") throw new Error("Expected a compact request");
    return command.request;
  };
  return { client, store, frame, info, u, chip, menu, box, enter, start, dock, result, connect, written };
}

it("keeps an unsupported locked chip disabled", async () => {
  const c = chat({});
  expect(c.chip()).toHaveAttribute("aria-disabled", "true");
  await c.u.click(c.chip());
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("opens a locked chip for summaries, without enabling its model rows", async () => {
  const c = chat();
  const menu = await c.menu();
  expect(menu.getByRole("radio")).toHaveAccessibleDescription(en["model.fixed"]);
  expect(menu.getByRole("radio")).toHaveAttribute("aria-disabled", "true");
  expect(menu.getByRole("button", { name: en["model.compact_button"] })).toBeEnabled();
});

it("omits the summary section from an existing model menu without the start fact", async () => {
  const c = chat({ switch_from: ACTIVE.id }, true);
  expect((await c.menu()).queryByRole("button", { name: en["model.compact_button"] })).not.toBeInTheDocument();
});

it("makes the summary section reachable even if the model is unreported", async () => {
  const c = chat({ can_compact: true, model: null });
  await c.u.click(screen.getByRole("button", { name: en["model.chip_label"] }));
  expect(screen.getByRole("button", { name: en["model.compact_button"] })).toBeEnabled();
});

it("starts from the menu and returns focus to the chip", async () => {
  const c = chat();
  await c.u.click((await c.menu()).getByRole("button", { name: en["model.compact_button"] }));
  expect(c.chip()).toHaveFocus();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(c.client.send).toHaveBeenCalledExactlyOnceWith({ type: "compact", request: expect.any(String) });
});

const blocked = {
  reply: (c: ReturnType<typeof chat>) => c.frame({ type: "turn_started" }),
  owed: (c: ReturnType<typeof chat>) => act(() => queueOf(c.store).store.setState({ owed: true })),
  waiting: (c: ReturnType<typeof chat>) => act(() => { const q = queueOf(c.store); q.add("already waiting", []); q.pause("stopped"); }),
  approval: (c: ReturnType<typeof chat>) => c.frame({ type: "approval_status", waiting: true }),
  safety: (c: ReturnType<typeof chat>) => c.frame({ type: "safety", changeable: true, level: { sandbox: "workspace-write", ask: false }, pending: { sandbox: "read-only", ask: false }, changing: null, failed: null, on_command: false, command_left: false, ask_before: null }),
  safetyChanging: (c: ReturnType<typeof chat>) => c.frame({ type: "safety", changeable: true, level: { sandbox: "workspace-write", ask: false }, pending: null, changing: { sandbox: "read-only", ask: false }, failed: null, on_command: false, command_left: false, ask_before: null }),
  modelSwitch: (c: ReturnType<typeof chat>) => act(() => c.store.getState().noteSwitch("model-1", OTHER.id)),
  summary: (c: ReturnType<typeof chat>) => c.info({ can_compact: true, compact_request: "another-window" }),
  sentIn: (c: ReturnType<typeof chat>) => c.info({ can_compact: true, can_steer: true, steer_request: "a".repeat(32) }),
};

it("allows summaries when only a background command is running", async () => {
  const c = chat();
  c.frame({ type: "safety", changeable: true, level: { sandbox: "workspace-write", ask: false }, pending: null, changing: null, failed: null, on_command: true, command_left: true, ask_before: null });
  expect((await c.menu()).getByRole("button", { name: en["model.compact_button"] })).toBeEnabled();
});

it.each(Object.entries(blocked))("explains why menu action is disabled during %s", async (_name, block) => {
  const c = chat();
  block(c);
  const action = (await c.menu()).getByRole("button", { name: en["model.compact_button"] });
  expect(action).toHaveAccessibleDescription(en["model.compact_wait"]);
  expect(action).toHaveAttribute("aria-disabled", "true");
  action.focus();
  expect(action).toHaveFocus();
  await c.u.keyboard("{Enter}");
  expect(c.client.send).not.toHaveBeenCalled();
});

it.each(Object.entries(blocked))("keeps the typed /compact draft during %s", async (_name, block) => {
  const c = chat();
  block(c);
  await c.start();
  expect(c.box).toHaveValue("/compact");
  expect(c.dock).toHaveTextContent(en[_name === "summary" ? "chat.compact_running" : "model.compact_wait"]);
  expect(c.client.send).not.toHaveBeenCalled();
});

it("sends a trimmed /compact as a summary, not a message", async () => {
  const c = chat();
  await c.enter("  /compact  ");
  expect(c.client.send).toHaveBeenCalledExactlyOnceWith({ type: "compact", request: expect.any(String) });
  expect(c.box).toHaveValue("");
  expect(c.store.getState().messages).toEqual([]);
});

it.each([[{}, "/compact"], [{ can_compact: true }, "/compact extra"]] as const)("preserves ordinary slash messages (%j, %s)", async (facts, draft) => {
  const c = chat(facts);
  await c.enter(draft);
  expect(c.client.send).toHaveBeenCalledExactlyOnceWith({ type: "prompt", text: draft });
});

it("releases a waiting message once a summary fails", async () => {
  const c = chat({ can_compact: true, compact_request: "another-window" });
  await c.enter("next message");
  expect(c.client.send).not.toHaveBeenCalled();
  expect(screen.getByText("next message")).toBeInTheDocument();
  c.result("failed");
  await waitFor(() => expect(c.client.send).toHaveBeenCalledExactlyOnceWith({ type: "prompt", text: "next message" }));
  // The waiting message went by itself: the person has not read the line yet.
  expect(c.dock).toHaveTextContent(en["chat.compact_failed"]);
  await c.enter("and then");
  expect(c.dock).toHaveTextContent(/^$/);
});

it("Stop interrupts the summary and leaves the waiting message paused", async () => {
  const c = chat({ can_compact: true, compact_request: "another-window" });
  await c.enter("next message");
  await c.u.click(screen.getByRole("button", { name: en["chat.interrupt"] }));
  c.result("interrupted");
  expect(c.client.send).toHaveBeenCalledExactlyOnceWith({ type: "stop_compact", request: "another-window" });
  expect(queueOf(c.store).store.getState().paused).toBe("stopped");
  expect(screen.queryByText(en["chat.stopped_by_you"])).not.toBeInTheDocument();
});

it("a summary Stop is not an interrupt even if a reply has started before the result arrives", async () => {
  const c = chat({ can_compact: true, compact_request: "another-window" });
  c.frame({ type: "turn_started" });
  await c.u.click(screen.getByRole("button", { name: en["chat.interrupt"] }));
  expect(c.client.send).toHaveBeenCalledExactlyOnceWith({ type: "stop_compact", request: "another-window" });
  expect(c.store.getState().stopSent).toBe(false);
});

it("a second window shows summary work without entering a turn", () => {
  const c = chat({ can_compact: true, compact_request: "another-window" });
  expect(c.dock).toHaveTextContent(en["chat.compact_running"]);
  expect(screen.getByRole("log")).toHaveAttribute("aria-busy", "false");
  expect(c.store.getState().messages).toEqual([]);
  c.result("done");
  expect(c.dock).toHaveTextContent(en["chat.compact_done"]);
});

it.each([
  ["done", en["chat.compact_done"], "text-text2"],
  ["nothing", en["chat.compact_nothing"], "text-text2"],
  ["blocked", en["chat.compact_failed"], "text-warn"],
  ["interrupted", en["chat.compact_interrupted"], "text-text2"],
  ["failed", en["chat.compact_failed"], "text-warn"],
  ["unknown", en["chat.compact_unknown"], "text-warn"],
  ["busy", en["model.compact_wait"], "text-text2"],
  ["unavailable", en["chat.compact_unavailable"], "text-text2"],
])("shows the fixed %s result even for a request this page did not send", (code, text, tone) => {
  const c = chat();
  c.result(code);
  expect(within(c.dock as HTMLElement).getByText(text)).toHaveClass(tone);
});

it.each([[5000, 1600], [5000, 5000], [5000, 8000]])("shows token counts only when they fell (%d → %d)", (before, after) => {
  const c = chat();
  c.result("done", { before, after });
  expect(c.dock).toHaveTextContent(after < before ? "Done. The AI now reads about 1,600 tokens of this chat instead of 5,000." : en["chat.compact_same"]);
});

it.each(["busy", "unavailable", "failed", "unknown"])("does not put a sent /compact back after %s", async (code) => {
  const c = chat();
  await c.start();
  const command = c.client.send.mock.calls[0]?.[0];
  expect(command?.type).toBe("compact");
  if (command?.type !== "compact") return;
  c.result(code, {}, command.request);
  expect(c.box).toHaveValue("");
});

it("keeps /compact if the socket write fails", async () => {
  const c = chat();
  c.client.send.mockReturnValueOnce(false);
  await c.start();
  expect(c.box).toHaveValue("/compact");
  expect(c.dock).toHaveTextContent(en["chat.compact_failed"]);
});

it("does not release waiting messages on a live idle snapshot before the result", async () => {
  const c = chat();
  await c.start();
  const request = c.written();
  c.info({ can_compact: true, compact_request: request });
  await c.enter("next");
  c.info({ can_compact: true });
  expect(c.client.send).toHaveBeenCalledTimes(1);
  expect(c.dock).toHaveTextContent(en["chat.compact_running"]);
  c.result("done", {}, request);
  await waitFor(() => expect(c.client.send).toHaveBeenLastCalledWith({ type: "prompt", text: "next" }));
});

it("ends a summary whose answer was lost with other events, and leaves the waiting message to the person", async () => {
  const c = chat();
  await c.start();
  await c.enter("next");
  c.frame({ type: "error", code: "events_lost" });
  expect(c.client.send).toHaveBeenCalledTimes(1);
  // Another summary's answer is the last one the bridge kept.
  c.info({ can_compact: true, compact_result: { request: "another-window", code: "done" } });
  expect(c.dock).toHaveTextContent(en["chat.compact_unknown"]);
  expect(screen.queryByRole("button", { name: en["chat.interrupt"] })).not.toBeInTheDocument();
  // Lost events pause the list, as they do in a reply.
  expect(queueOf(c.store).store.getState().paused).toBe("failed");
  await c.u.click(screen.getByRole("button", { name: en["queue.resume"] }));
  await waitFor(() => expect(c.client.send).toHaveBeenLastCalledWith({ type: "prompt", text: "next" }));
});

it("keeps a summary that still runs after lost events", async () => {
  const c = chat();
  await c.start();
  c.frame({ type: "error", code: "events_lost" });
  c.info({ can_compact: true, compact_request: c.written() });
  expect(c.dock).toHaveTextContent(en["chat.compact_running"]);
});

it("holds a summary where messages are held because chela cannot ask", async () => {
  const c = chat({ can_compact: true, ask_unmet: true });
  await c.start();
  expect(c.client.send).not.toHaveBeenCalled();
  expect(c.box).toHaveValue("/compact");
  expect(c.dock).toHaveTextContent(en["chat.compact_unavailable"]);
  const button = (await c.menu()).getByRole("button", { name: en["model.compact_button"] });
  expect(button).toHaveAttribute("aria-disabled", "true");
  expect(button).toHaveAccessibleDescription(en["safety.ask_unavailable"]);
});

it("stops saying that a summary runs once the page has given up reconnecting", async () => {
  const c = chat();
  await c.start();
  c.connect("closed");
  expect(c.dock).toHaveTextContent(en["chat.compact_running"]);
  c.connect("failed");
  expect(c.dock).toHaveTextContent(/^$/);
});

it("does not write /compact until the reconnect snapshot arrives", async () => {
  const c = chat();
  c.connect("closed");
  c.connect("open");
  await c.start();
  expect(c.client.send).not.toHaveBeenCalled();
  expect(c.box).toHaveValue("/compact");
  c.info({ can_compact: true });
  await c.start();
  expect(c.client.send).toHaveBeenCalledExactlyOnceWith({ type: "compact", request: expect.any(String) });
  expect(c.dock).toHaveTextContent(en["chat.compact_running"]);
});

it("shows the finished result from the reconnect snapshot instead of guessing unknown", async () => {
  const c = chat();
  await c.start();
  c.connect("closed");
  c.connect("open");
  c.info({ can_compact: true, compact_result: { request: c.written(), code: "done" } });
  expect(c.dock).toHaveTextContent(en["chat.compact_done"]);
  expect(c.box).toHaveValue("");
});

it("shows a completed summary to a fresh attachment without waiting for a live event", () => {
  const c = chat({ can_compact: true, compact_result: { request: "another-window", code: "nothing" } });
  expect(c.dock).toHaveTextContent(en["chat.compact_nothing"]);
});

it.each([true, false])("does not announce a result again after sending a message (snapshot first: %s)", async (snapshotFirst) => {
  const c = chat();
  await c.start();
  const request = c.written();
  const snapshot = () => c.info({ can_compact: true, compact_result: { request, code: "done" } });
  if (snapshotFirst) snapshot();
  else c.result("done", {}, request);
  await c.enter("next");
  if (snapshotFirst) c.result("done", {}, request);
  else snapshot();
  expect(c.dock).toHaveTextContent(/^$/);
});

it("does not reissue an unconfirmed request on reattach", async () => {
  const c = chat();
  await c.start();
  c.connect("closed");
  c.connect("open");
  c.info({ can_compact: true });
  expect(c.box).toHaveValue("");
  expect(c.dock).toHaveTextContent(en["chat.compact_unknown"]);
  expect(c.client.send).toHaveBeenCalledTimes(1);
});

it("does not replace a newer draft when a refusal arrives", async () => {
  const c = chat();
  await c.start();
  fireEvent.change(c.box, { target: { value: "new words" } });
  c.result("busy", {}, c.written());
  expect(c.box).toHaveValue("new words");
});

it("settles a local write when the socket ends with a terminal tail and no stopped event", async () => {
  const c = chat();
  await c.start();
  act(() => c.store.getState().setConnection("terminal", true));
  expect(c.store.getState()).toMatchObject({ compactSent: null, compactRequest: null, compactResult: null });
});

it.each(["local", "bridge"])("keeps only the running notice after a %s refusal", async (source) => {
  const c = chat({ can_compact: true, compact_request: "another-window" });
  const notice = within(c.dock as HTMLElement).getByText(en["chat.compact_running"]);
  if (source === "local") {
    await c.start();
    expect(c.box).toHaveValue("/compact");
  } else c.result("busy", {}, "different-request");
  expect(within(c.dock as HTMLElement).getByText(en["chat.compact_running"])).toBe(notice);
  expect(c.dock).not.toHaveTextContent(en["model.compact_wait"]);
});

it("allows a summary while a background command is running without a pending Safety change", async () => {
  const c = chat();
  c.frame({ type: "safety", changeable: true, level: { sandbox: "workspace-write", ask: false }, pending: null, changing: null, failed: null, on_command: true, command_left: false, ask_before: null });
  await c.start();
  expect(c.client.send).toHaveBeenCalledExactlyOnceWith({ type: "compact", request: expect.any(String) });
});

it("keeps the background-command warning when Safety also waits on a summary", () => {
  const c = chat({ can_compact: true, compact_request: "another-window" });
  c.frame({ type: "safety", changeable: true, level: { sandbox: "workspace-write", ask: false }, pending: { sandbox: "read-only", ask: false }, changing: null, failed: null, on_command: true, command_left: true, ask_before: null });
  expect(screen.getByText(en["chat.compact_safety_wait"])).toBeInTheDocument();
  expect(screen.getByText(en["safety.change.left_running"])).toBeInTheDocument();
});

it("clears the result when the next message is sent", async () => {
  const c = chat();
  c.result("nothing");
  await c.enter("next");
  expect(c.dock).toHaveTextContent(/^$/);
});

it("clears the result when the next message joins the queue", async () => {
  const c = chat();
  c.frame({ type: "turn_started" });
  c.result("nothing");
  expect(c.dock).toHaveTextContent(en["chat.compact_nothing"]);
  await c.enter("next");
  expect(c.client.send).not.toHaveBeenCalled();
  expect(screen.getByText("next")).toBeInTheDocument();
  expect(c.dock).toHaveTextContent(/^$/);
});

it("does not start a summary from a held Enter key", async () => {
  const c = chat();
  fireEvent.change(c.box, { target: { value: "/compact" } });
  fireEvent.keyDown(c.box, { key: "Enter", repeat: true });
  expect(c.client.send).not.toHaveBeenCalled();
  expect(c.box).toHaveValue("/compact");
  fireEvent.keyDown(c.box, { key: "Enter" });
  expect(c.client.send).toHaveBeenCalledExactlyOnceWith({ type: "compact", request: expect.any(String) });
});
