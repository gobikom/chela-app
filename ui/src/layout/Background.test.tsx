import type { ReactNode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Client } from "../bridge/client";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore } from "../bridge/store";
import i18n from "../i18n";
import type { BackgroundItem, UiCommand } from "../protocol";
import { Background } from "./Background";
import { Helpers } from "./Helpers";
import { Workspace } from "./Workspace";

const useStore = createTaskStore();
const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={useStore}>{children}</TaskOwner>;
const card = () => within(screen.getByRole("region", { name: /Running in the background|ทำอยู่เบื้องหลัง/ }));
const send = vi.fn<(command: UiCommand) => boolean>(() => true);
const client: Pick<Client, "send"> = { send };

const monitor = (over: Partial<BackgroundItem> = {}): BackgroundItem => ({
  kind: "monitor", id: "m1", label: "Watch files", started_ms: 1_000, target: "monitor:session:m1:1", ...over,
});
const agent = (over: Partial<BackgroundItem> = {}): BackgroundItem => ({
  kind: "agent", id: "call-1", label: "Explore", started_ms: 500, ...over,
});
const apply = (event: object) => act(() => { useStore.getState().apply(event as never); });
const list = (items: BackgroundItem[], extra: object = {}) => apply({ type: "background", state: "ok", items, queued: 0, omitted: 0, ...extra });

beforeEach(() => {
  useStore.setState(useStore.getInitialState(), true);
  send.mockClear();
  useStore.getState().setConnection("open");
});
afterEach(async () => { vi.useRealTimers(); await i18n.changeLanguage("en"); });

describe("Background card", () => {
  it("is not drawn until this chat had a monitor, then stays and says nothing is running", () => {
    const { container } = render(<Background client={client} />, { wrapper });
    expect(container).toBeEmptyDOMElement();
    list([agent()]);
    expect(container).toBeEmptyDOMElement();
    list([agent(), monitor()], { omitted: 2 });
    expect(card().getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "Running in the background" })).toBeVisible();
    expect(card().getByText("Continues after a reply. Stops when you close the task.")).toBeVisible();
    expect(card().getByText("Watch files")).toHaveAttribute("title", "Watch files");
    expect(card().getByText("+ 2 more")).toBeVisible();
    list([]);
    expect(screen.getByRole("heading", { name: "Running in the background" })).toBeVisible();
    expect(card().getByText("No commands are running in the background.")).toBeVisible();
    expect(card().queryByRole("listitem")).toBeNull();
  });

  it("draws every monitor with its time, an unnamed one, and a Stop named after it", () => {
    vi.useFakeTimers();
    const t0 = Date.now();
    render(<Background client={client} />, { wrapper });
    list([
      monitor({ id: "m1", label: "", started_ms: t0 - 65_000, target: "t1" }),
      monitor({ id: "m2", label: "Preview of the web page", started_ms: t0 - 3_000, target: "t2" }),
    ]);
    const rows = card().getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Unnamed command");
    expect(rows[0]?.querySelector(".line-clamp-3")).toHaveTextContent("Unnamed command");
    expect(rows[0]).toHaveTextContent("1:05");
    expect(rows[1]).toHaveTextContent("Preview of the web page");
    expect(rows[1]).toHaveTextContent("0:03");
    expect(card().getByRole("button", { name: "Stop: Unnamed command" })).toBeVisible();
    expect(card().getByRole("button", { name: "Stop: Preview of the web page" })).toBeVisible();
    // The ticking clock is plain text, never in a live region.
    expect(screen.getByRole("region", { name: "Running in the background" }).querySelector("[aria-live], [role=status], [role=timer]")).toBeNull();
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(rows[1]).toHaveTextContent("0:05");
  });

  it("sends stop_background for the row target and disables Stop while stopping", () => {
    render(<Background client={client} />, { wrapper });
    list([monitor()]);
    const button = card().getByRole("button", { name: "Stop: Watch files" });
    button.focus();
    fireEvent.click(button);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: "stop_background", request: expect.any(String), target: "monitor:session:m1:1" });
    const request = (send.mock.calls[0]![0] as { request: string }).request;
    expect(useStore.getState().backgroundStop).toEqual({ request, target: "monitor:session:m1:1", label: "Watch files", code: null });
    apply({ type: "background_stop", request, target: "monitor:session:m1:1", code: "stopping" });
    const stopping = card().getByRole("button", { name: "Stop: Watch files" });
    expect(stopping).toHaveAttribute("aria-disabled", "true");
    expect(card().getByText("Stopping…")).toBeVisible();
    fireEvent.click(stopping);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(["unavailable", "unknown", "not_found"] as const)("shows an alert for %s while the item is still listed", (code) => {
    render(<Background client={client} />, { wrapper });
    list([monitor()]);
    act(() => useStore.getState().noteBackgroundStop("r1", "monitor:session:m1:1", "Watch files"));
    apply({ type: "background_stop", request: "r1", target: "monitor:session:m1:1", code });
    const alert = card().getByRole("alert");
    expect(alert).toHaveTextContent("chela could not stop it. Try again.");
    expect(card().queryByRole("status")).toBeNull();
  });

  it("says at once that the stop did not work when it could not be sent", () => {
    send.mockReturnValueOnce(false);
    render(<Background client={client} />, { wrapper });
    list([monitor()]);
    fireEvent.click(card().getByRole("button", { name: "Stop: Watch files" }));
    expect(card().getByRole("alert")).toHaveTextContent("chela could not stop it. Try again.");
    expect(card().getByRole("button", { name: "Stop: Watch files" })).not.toHaveAttribute("aria-disabled");
  });

  it("marks only the item that was asked for as stopping", () => {
    render(<Background client={client} />, { wrapper });
    list([monitor({ id: "m1", target: "t1" }), monitor({ id: "m2", label: "Preview", target: "t2" })]);
    act(() => useStore.getState().noteBackgroundStop("r1", "t1", "Watch files"));
    apply({ type: "background_stop", request: "r1", target: "t1", code: "stopping" });
    expect(card().getByRole("button", { name: "Stop: Watch files" })).toHaveAttribute("aria-disabled", "true");
    expect(card().getByRole("button", { name: "Stop: Preview" })).not.toHaveAttribute("aria-disabled");
  });

  it("shows Stopped when a stopped item leaves, and the next stop replaces that line; already_finished says nothing", () => {
    render(<Background client={client} />, { wrapper });
    list([monitor({ id: "m1", label: "Watch files", target: "t1" }), monitor({ id: "m2", label: "Preview", target: "t2" })]);
    act(() => useStore.getState().noteBackgroundStop("r1", "t1", "Watch files"));
    apply({ type: "background_stop", request: "r1", target: "t1", code: "stopping" });
    expect(card().queryByRole("status")).toBeNull();
    // The target leaves the list.
    list([monitor({ id: "m2", label: "Preview", target: "t2" })]);
    expect(card().getByRole("status")).toHaveTextContent("Stopped: Watch files");
    expect(card().getByRole("status")).toBeVisible();

    // The next stop replaces the line (with no failure line).
    act(() => useStore.getState().noteBackgroundStop("r2", "t2", "Preview"));
    expect(card().queryByRole("status")).toBeNull();
    apply({ type: "background_stop", request: "r2", target: "t2", code: "stopping" });
    list([]);
    expect(card().getByRole("status")).toHaveTextContent("Stopped: Preview");

    // already_finished says nothing more; the row goes away.
    list([monitor({ id: "m3", label: "Unnamed", target: "t3" })]);
    act(() => useStore.getState().noteBackgroundStop("r3", "t3", "Unnamed"));
    apply({ type: "background_stop", request: "r3", target: "t3", code: "already_finished" });
    expect(card().queryByRole("alert")).toBeNull();
    expect(card().queryByRole("status")).toBeNull();
    list([]);
    expect(card().queryByRole("status")).toBeNull();
    expect(card().queryByRole("alert")).toBeNull();
    expect(card().getByText("No commands are running in the background.")).toBeVisible();
  });

  it.each([null, "unknown", "not_found"] as const)("does not say Stopped when the row leaves and the answer is %s", (code) => {
    render(<Background client={client} />, { wrapper });
    list([monitor()]);
    act(() => useStore.getState().noteBackgroundStop("r1", "monitor:session:m1:1", "Watch files"));
    if (code !== null) apply({ type: "background_stop", request: "r1", target: "monitor:session:m1:1", code });
    list([]);
    expect(card().queryByRole("status")).toBeNull();
    expect(card().queryByRole("alert")).toBeNull();
    expect(card().getByText("No commands are running in the background.")).toBeVisible();
  });

  it("moves focus to the card heading when a focused row leaves, and never steals it from elsewhere", () => {
    render(<Background client={client} />, { wrapper });
    list([monitor({ id: "m1", target: "t1" }), monitor({ id: "m2", label: "Preview", target: "t2" })]);
    const stop = card().getByRole("button", { name: "Stop: Watch files" });
    stop.focus();
    expect(stop).toHaveFocus();
    list([monitor({ id: "m2", label: "Preview", target: "t2" })]);
    const heading = screen.getByRole("heading", { name: "Running in the background" });
    expect(heading).toHaveFocus();
    expect(heading).toHaveAttribute("tabindex", "-1");

    const elsewhere = document.createElement("button");
    elsewhere.textContent = "Elsewhere";
    document.body.append(elsewhere);
    try {
      // The Stop button had the focus once; the person then moved on before its row left.
      card().getByRole("button", { name: "Stop: Preview" }).focus();
      elsewhere.focus();
      list([]);
      expect(elsewhere).toHaveFocus();
    } finally {
      elsewhere.remove();
    }
  });

  it("shows unavailable in place of the rows only once the card is already there", () => {
    const { container } = render(<Background client={client} />, { wrapper });
    apply({ type: "background", state: "unavailable", items: [], queued: 0, omitted: 0 });
    expect(container).toBeEmptyDOMElement();
    list([monitor()]);
    apply({ type: "background", state: "unavailable", items: [], queued: 0, omitted: 0 });
    expect(card().getByText("It is not possible to see right now what is running in the background.")).toBeVisible();
    expect(card().queryByRole("listitem")).toBeNull();
    expect(card().queryByRole("button")).toBeNull();
    expect(card().queryByText("Continues after a reply. Stops when you close the task.")).toBeNull();
  });

  it("reads in Thai with the mockup's words", async () => {
    render(<Background client={client} />, { wrapper });
    list([monitor({ label: "" })]);
    await act(async () => { await i18n.changeLanguage("th"); });
    expect(screen.getByRole("heading", { name: "ทำอยู่เบื้องหลัง" })).toBeVisible();
    expect(card().getByText("ทำต่อหลังตอบจบ หยุดเมื่อปิดงาน")).toBeVisible();
    expect(card().getByText("คำสั่งที่ไม่มีชื่อ")).toBeVisible();
    expect(card().getByRole("button", { name: "หยุด: คำสั่งที่ไม่มีชื่อ" })).toBeVisible();
    expect(card().getByRole("button", { name: "หยุด: คำสั่งที่ไม่มีชื่อ" })).toHaveTextContent("หยุด");
    apply({ type: "background", state: "unavailable", items: [], queued: 0, omitted: 0 });
    expect(card().getByText("ตอนนี้ดูไม่ได้ว่ามีอะไรทำอยู่เบื้องหลัง")).toBeVisible();
  });

  it("a background helper whose tool call is an agent item works in the background, and queued helpers add a line", () => {
    useStore.setState({ ...useStore.getInitialState(), running: true }, true);
    render(<Helpers />, { wrapper });
    act(() => {
      useStore.getState().apply({ type: "turn_started" }, 1_000);
      useStore.getState().apply({ type: "helper_started", helper: 0, kind: "explore", model: null, background: true, step: "call-1" }, 1_000);
      useStore.getState().apply({ type: "turn_ended", stop_reason: "done" }, 2_000);
    });
    // Without an agent item it keeps today's words.
    list([agent({ id: "other" })], { queued: 2 });
    expect(screen.getByRole("listitem")).toHaveTextContent("Moved to the background");
    expect(screen.getByRole("listitem").querySelector(".animate-spin")).toBeNull();
    expect(screen.getByText("2 more are about to start")).toBeVisible();
    // Matching agent item: "working in the background" with the running mark.
    list([agent({ id: "call-1" })], { queued: 1 });
    const row = screen.getByRole("listitem");
    expect(row).toHaveTextContent("working in the background");
    expect(row).not.toHaveTextContent("Moved to the background");
    expect(row.querySelector(".animate-spin")).not.toBeNull();
    expect(screen.getByText("1 working")).toBeVisible();
    expect(screen.getByText("1 more is about to start")).toBeVisible();
  });

  it("draws a monitor without a target and offers no Stop button", () => {
    render(<Background client={client} />, { wrapper });
    list([{ kind: "monitor", id: "m1", label: "No target", started_ms: 1_000 }]);
    expect(card().getAllByRole("listitem")).toHaveLength(1);
    expect(card().getByText("No target")).toBeVisible();
    expect(card().queryByRole("button")).toBeNull();
  });

  it("a connection drop shows unavailable with no stale row or alert, and a snapshot brings the row back", () => {
    render(<Background client={client} />, { wrapper });
    list([monitor()]);
    expect(card().getByText("Watch files")).toBeVisible();
    act(() => useStore.getState().setConnection("closed"));
    expect(card().queryByRole("listitem")).toBeNull();
    expect(card().getByText("It is not possible to see right now what is running in the background.")).toBeVisible();
    expect(card().queryByRole("alert")).toBeNull();

    act(() => useStore.getState().setConnection("open"));
    apply({
      type: "task_info", folder: "~/p", sandbox: null, confined: false, model: "m", provider: "claude_code",
      skills: null, connectors: null, background: { state: "ok", items: [monitor()], queued: 0, omitted: 0 },
    });
    expect(card().getByText("Watch files")).toBeVisible();

    // A background event brings it back too.
    act(() => useStore.getState().setConnection("connecting"));
    expect(card().queryByRole("listitem")).toBeNull();
    list([monitor({ label: "Back again" })]);
    expect(card().getByText("Back again")).toBeVisible();
  });

  it("a reconnect after a stop was asked for shows no old stop line or alert", () => {
    render(<Background client={client} />, { wrapper });
    list([monitor()]);
    fireEvent.click(card().getByRole("button", { name: "Stop: Watch files" }));
    const stop = send.mock.calls[0]![0] as { request: string; target: string };
    expect(send).toHaveBeenCalledTimes(1);
    act(() => useStore.getState().setConnection("closed"));
    // The answer arrives while the socket is gone.
    apply({ type: "background_stop", request: stop.request, target: stop.target, code: "stopping" });
    act(() => useStore.getState().setConnection("open"));
    apply({
      type: "task_info", folder: "~/p", sandbox: null, confined: false, model: "m", provider: "claude_code",
      skills: null, connectors: null, background: { state: "ok", items: [], queued: 0, omitted: 0 },
    });
    expect(card().queryByRole("listitem")).toBeNull();
    expect(card().queryByRole("status")).toBeNull();
    expect(card().queryByRole("alert")).toBeNull();
    expect(card().getByText("No commands are running in the background.")).toBeVisible();
  });

  it("with only an agent item says no commands are running; omitted items show only + N more", () => {
    render(<Background client={client} />, { wrapper });
    list([monitor()]);
    list([agent()]);
    expect(card().getByText("No commands are running in the background.")).toBeVisible();
    expect(card().queryByRole("listitem")).toBeNull();
    list([agent()], { omitted: 3 });
    expect(card().getByText("+ 3 more")).toBeVisible();
    expect(card().queryByText("No commands are running in the background.")).toBeNull();
    expect(card().queryByRole("listitem")).toBeNull();
  });

  it("holds Stop while its answer waits, and lets it work again after an unavailable outcome", () => {
    render(<Background client={client} />, { wrapper });
    list([monitor()]);
    fireEvent.click(card().getByRole("button", { name: "Stop: Watch files" }));
    expect(send).toHaveBeenCalledTimes(1);
    const request = (send.mock.calls[0]![0] as { request: string }).request;
    expect(card().getByRole("button", { name: "Stop: Watch files" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(card().getByRole("button", { name: "Stop: Watch files" }));
    expect(send).toHaveBeenCalledTimes(1);
    apply({ type: "background_stop", request, target: "monitor:session:m1:1", code: "unavailable" });
    const again = card().getByRole("button", { name: "Stop: Watch files" });
    expect(again).not.toHaveAttribute("aria-disabled");
    fireEvent.click(again);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not hold the Stop of another row while one waits", () => {
    render(<Background client={client} />, { wrapper });
    list([monitor(), monitor({ id: "m2", label: "Other", target: "t2" })]);
    fireEvent.click(card().getByRole("button", { name: "Stop: Watch files" }));
    const other = card().getByRole("button", { name: "Stop: Other" });
    expect(other).not.toHaveAttribute("aria-disabled");
    fireEvent.click(other);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not move focus to the heading when Stop was blurred to the page body before its row left", () => {
    render(<Background client={client} />, { wrapper });
    list([monitor({ id: "m1", target: "t1" })]);
    const stop = card().getByRole("button", { name: "Stop: Watch files" });
    stop.focus();
    stop.blur();
    fireEvent.focusOut(stop);
    expect(document.activeElement).toBe(document.body);
    list([]);
    const heading = screen.getByRole("heading", { name: "Running in the background" });
    expect(heading).not.toHaveFocus();
    expect(document.activeElement).toBe(document.body);
  });

  it("sits between Helpers and Warnings in the side panel", () => {
    useStore.setState({ ...useStore.getInitialState(), running: true }, true);
    render(<Workspace />, { wrapper });
    act(() => {
      useStore.getState().apply({ type: "turn_started" }, 1_000);
      useStore.getState().apply({ type: "helper_started", helper: 0, kind: "explore", model: null }, 1_000);
      useStore.getState().apply({ type: "background", state: "ok", items: [monitor()], queued: 0, omitted: 0 });
      useStore.getState().apply({ type: "activity", category: "upstream_warning" });
    });
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Changed files", "Helpers", "Running in the background", "Warnings",
    ]);
  });
});
