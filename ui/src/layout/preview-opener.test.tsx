import type { ReactNode } from "react";
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore } from "../bridge/store";
import { usePreviewOpener } from "./TaskStatus";

const setup = (send: (command: unknown) => boolean) => {
  const store = createTaskStore();
  const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={store}>{children}</TaskOwner>;
  const { result } = renderHook(() => usePreviewOpener({ send: send as never }), { wrapper });
  return { store, open: result.current };
};

it("sends the closed preview command and shows loading once the socket took it", () => {
  const send = vi.fn(() => true);
  const { store, open } = setup(send);
  open("notes/a.md");
  expect(send).toHaveBeenCalledWith({ type: "preview", id: expect.stringMatching(/^[A-Za-z0-9_-]{1,32}$/), path: "notes/a.md" });
  expect(store.getState().preview).toEqual({ path: "notes/a.md", status: "loading" });
  expect(store.getState().previewOut).toEqual({ id: expect.any(String), path: "notes/a.md" });
});

it("a socket that cannot take it reads as unavailable, and nothing is left loading", () => {
  const { store, open } = setup(() => false);
  open("a.md");
  expect(store.getState().preview).toEqual({ path: "a.md", status: "refused", code: "unavailable" });
  expect(store.getState().previewOut).toBeNull();
});

it("after chela stopped the request is still sent (a preview is read-only, #268)", () => {
  const send = vi.fn(() => true);
  const { store, open } = setup(send);
  store.getState().apply({ type: "agent_stopped", reason: "chela_ended" });
  open("a.md");
  expect(send).toHaveBeenCalledWith({ type: "preview", id: expect.any(String), path: "a.md" });
  expect(store.getState().preview).toEqual({ path: "a.md", status: "loading" });
});

it("with no client at all it reads as unavailable", () => {
  const store = createTaskStore();
  const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={store}>{children}</TaskOwner>;
  const { result } = renderHook(() => usePreviewOpener(null), { wrapper });
  result.current("a.md");
  expect(store.getState().preview).toEqual({ path: "a.md", status: "refused", code: "unavailable" });
});

it("a pick made while a request is in flight is not sent; the latest one waits", () => {
  const send = vi.fn(() => true);
  const { store, open } = setup(send);
  open("a.md");
  open("b.md");
  open("c.md");
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith({ type: "preview", id: expect.any(String), path: "a.md" });
  expect(store.getState().preview).toEqual({ path: "c.md", status: "loading" });
  expect(store.getState().previewNext).toBe("c.md");
});
