// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearHistory, dismissHistoryNotice, dismissRestored, labelHistory, listHistory, putHistory, quitReady, removeHistory } from "../bridge/chat-history";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";

vi.mock("../bridge/chat-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bridge/chat-history")>()),
  listHistory: vi.fn(), getHistory: vi.fn(), putHistory: vi.fn(), removeHistory: vi.fn(), clearHistory: vi.fn(), dismissHistoryNotice: vi.fn(), quitReady: vi.fn(), labelHistory: vi.fn(), dismissRestored: vi.fn(),
}));

const first = "0000000000000001";
const second = "0000000000000002";

beforeEach(async () => {
  await i18n.changeLanguage("en");
  sessionStorage.clear();
  vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice: "none", entries: [], restored: [] });
  vi.mocked(putHistory).mockResolvedValue("saved");
  vi.mocked(removeHistory).mockResolvedValue("removed");
  vi.mocked(clearHistory).mockResolvedValue({ cleared: true, generation: 1 });
  vi.mocked(dismissHistoryNotice).mockResolvedValue(undefined);
  vi.mocked(quitReady).mockResolvedValue(undefined);
  vi.mocked(labelHistory).mockResolvedValue(undefined);
  vi.mocked(dismissRestored).mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.resetAllMocks(); sessionStorage.clear(); });

function app(task = first) {
  const sockets = new Map<string, FixtureSocket>();
  render(<ManagedApp token="fixture" open={(url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; }} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks: [{ task, request: null, phase: "ready" }] }));
  const socket = sockets.get(`ws://127.0.0.1:44125/task/${task}/ws`)!;
  act(() => {
    socket.onopen?.();
    socket.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: "m1", provider: "anthropic", skills: null, connectors: null });
  });
  return { socket };
}

it("after a page reload an open chat says where its earlier messages are", async () => {
  const before = app();
  act(() => { before.socket.frame({ type: "turn_started" }); before.socket.frame({ type: "text", text: "a private reply" }); before.socket.frame({ type: "turn_ended", stop_reason: "done" }); });
  await waitFor(() => expect(Object.keys(sessionStorage).some((key) => key.startsWith("chela.open-chat-messages."))).toBe(true));
  expect(document.querySelector("[data-chat-reload-note]")).toBeNull();
  for (const key of Object.keys(sessionStorage)) expect(sessionStorage.getItem(key)).not.toContain("a private reply");
  cleanup();
  const after = app();
  await waitFor(() => expect(document.querySelector("[data-chat-reload-note]")).toHaveTextContent(en["chat.still_open"]));
  for (const key of Object.keys(sessionStorage)) expect(sessionStorage.getItem(key)).not.toContain("a private reply");
  await userEvent.type(screen.getByRole("textbox", { name: "Message to chela" }), "A later prompt{Enter}");
  expect(screen.getByRole("tab", { name: /^Task 1/ }).querySelector(".page-tab-label")).toHaveTextContent(/^Task 1$/);
  expect(document.querySelector("[data-recent-item] bdi")).toHaveTextContent(/^Task 1$/);
  // It goes as soon as the chat shows messages again.
  act(() => { after.socket.frame({ type: "turn_started" }); after.socket.frame({ type: "text", text: "a new reply" }); after.socket.frame({ type: "turn_ended", stop_reason: "done" }); });
  await waitFor(() => expect(document.querySelector("[data-chat-reload-note]")).toBeNull());
});

it("does not promise saved messages where the app keeps no chats", async () => {
  vi.mocked(listHistory).mockResolvedValue(null);
  const before = app();
  act(() => { before.socket.frame({ type: "turn_started" }); before.socket.frame({ type: "text", text: "a private reply" }); before.socket.frame({ type: "turn_ended", stop_reason: "done" }); });
  await waitFor(() => expect(Object.keys(sessionStorage).some((key) => key.startsWith("chela.open-chat-messages."))).toBe(true));
  cleanup();
  app();
  await act(async () => {});
  expect(document.querySelector("[data-chat-reload-note]")).toBeNull();
});

it("never says so for a new task", async () => {
  app(second);
  // The kept chats have been read: nothing but "new" keeps the line away.
  await act(async () => {});
  expect(listHistory).toHaveBeenCalled();
  expect(document.querySelector("[data-chat-reload-note]")).toBeNull();
});
