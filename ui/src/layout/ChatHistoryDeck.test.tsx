// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearHistory, dismissHistoryNotice, listHistory, putHistory, removeHistory, type StoredChat } from "../bridge/chat-history";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";

vi.mock("../bridge/chat-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bridge/chat-history")>()),
  listHistory: vi.fn(), putHistory: vi.fn(), removeHistory: vi.fn(), clearHistory: vi.fn(), dismissHistoryNotice: vi.fn(),
}));

const first = "0000000000000001";
const initial = { task: first, request: null, phase: "ready" };
const hex = (n: number) => n.toString(16).padStart(32, "0");
const stored = (n: number, extra: Partial<StoredChat> = {}): StoredChat => ({
  version: 1, id: hex(n), source: "closed", state: "closed", task: null, number: n, name: null, folder: `~/proj${n}`, closedAt: Date.now() - n * 60_000,
  truncated: false, tooLong: false, endedAtQuit: false, messages: [{ role: "user", text: `question ${n}` }, { role: "assistant", text: `answer ${n}` }], ...extra,
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.mocked(putHistory).mockResolvedValue("saved");
  vi.mocked(removeHistory).mockResolvedValue("removed");
  vi.mocked(clearHistory).mockResolvedValue({ cleared: true, generation: 1 });
  vi.mocked(dismissHistoryNotice).mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

function app(tasks: object[] = []) {
  const sockets = new Map<string, FixtureSocket>();
  render(<ManagedApp token="fixture" open={(url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; }} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks }));
  return { management, sockets };
}
const rows = () => Array.from(document.querySelectorAll<HTMLElement>("[data-closed-task]"));
const hint = () => document.querySelector("[data-home-history-soon]") as HTMLElement;

it("a desktop that keeps history lists the stored chats after a launch and says they are kept on this computer", async () => {
  vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice: "none", entries: [stored(1), stored(2, { endedAtQuit: true }), stored(3, { source: "imported-codex", number: 0, folder: null })] });
  app();
  await waitFor(() => expect(rows()).toHaveLength(3));
  expect(hint()).toHaveTextContent(en["home.history.kept"]);
  expect(rows()[1]).toHaveTextContent(/Ended when the app closed .*\d/);
  expect(rows()[0]).toHaveTextContent(/Closed .*\d/);
  expect(rows()[2]).toHaveTextContent(en["closed.imported_codex"]);
  // A task that ended when the app closed is read-only: no composer, no Continue, no Refresh.
  await userEvent.click(rows()[1]!);
  const view = document.querySelector("[data-closed-view]") as HTMLElement;
  expect(within(view).getByText("answer 2")).toBeVisible();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(view.querySelector("[data-continue], [data-closed-refresh]")).toBeNull();
});

it("keeps the old hint and sends nothing when the host keeps no history", async () => {
  vi.mocked(listHistory).mockResolvedValue(null);
  app();
  await waitFor(() => expect(listHistory).toHaveBeenCalled());
  expect(hint()).toHaveTextContent(en["home.history.soon"]);
  expect(document.querySelector("[data-history-notice]")).toBeNull();
});

it("shows the set-aside notice once with Dismiss, and Dismiss tells the host", async () => {
  vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice: "set_aside", entries: [stored(1)] });
  app();
  expect(await screen.findByText(en["history.set_aside"], { selector: "[data-history-notice] *" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: en["history.dismiss"] }));
  expect(document.querySelector("[data-history-notice]")).toBeNull();
  expect(dismissHistoryNotice).toHaveBeenCalledTimes(1);
});

it("says the history cannot be read, in Thai too, and keeps working in memory", async () => {
  await i18n.changeLanguage("th");
  vi.mocked(listHistory).mockResolvedValue("unavailable");
  app();
  expect(await screen.findByText(th["history.unavailable"], { selector: "[data-history-notice] *" })).toBeVisible();
  expect(hint()).toHaveTextContent(th["home.history.soon"]);
});

it("Remove deletes the stored copy and drops the row; a failure keeps the row and says why", async () => {
  vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice: "none", entries: [stored(1), stored(2)] });
  app();
  await waitFor(() => expect(rows()).toHaveLength(2));
  vi.mocked(removeHistory).mockResolvedValueOnce("failed");
  await userEvent.click(rows()[0]!);
  await userEvent.click(document.querySelector("[data-closed-remove]") as HTMLElement);
  await waitFor(() => expect(document.querySelector("[data-closed-remove-failed]")).toHaveTextContent(en["closed.remove_failed"]));
  expect(document.querySelector("[data-closed-view]")).not.toBeNull();
  await userEvent.click(document.querySelector("[data-closed-remove]") as HTMLElement);
  await waitFor(() => expect(document.querySelector("[data-closed-view]")).toBeNull());
  expect(removeHistory).toHaveBeenCalledTimes(2);
  expect(removeHistory).toHaveBeenLastCalledWith(hex(1));
  expect(rows()).toHaveLength(1);
});

it("a task closed through the real close path is saved as a closed chat, and a failed save is a warn badge plus one line", async () => {
  vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice: "none", entries: [] });
  const { management, sockets } = app([initial]);
  const task = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => { task.onopen?.(); task.frame({ type: "turn_started" }); task.frame({ type: "text", text: "All done" }); task.frame({ type: "turn_ended", stop_reason: "done" }); });
  await screen.findByText("All done");
  // The reply end saved the open chat.
  await waitFor(() => expect(putHistory).toHaveBeenCalled());
  expect(vi.mocked(putHistory).mock.calls.at(-1)![0]).toMatchObject({ state: "open", task: first });
  vi.mocked(putHistory).mockResolvedValue("not_saved");
  await userEvent.click(document.querySelector<HTMLButtonElement>(`#panel-${first} [data-task-action="close"]`)!);
  act(() => management.frame({ type: "result", operation: "close", id: first, disposition: "accepted" }));
  act(() => management.frame({ type: "snapshot", tasks: [] }));
  await waitFor(() => expect(rows()).toHaveLength(1));
  expect(vi.mocked(putHistory).mock.calls.at(-1)![0]).toMatchObject({ state: "closed", task: null });
  await waitFor(() => expect(rows()[0]).toHaveTextContent(en["closed.unsaved"]));
  expect(document.querySelector("[data-history-notice='save_failed']")).toHaveTextContent(en["history.save_failed"]);
});
