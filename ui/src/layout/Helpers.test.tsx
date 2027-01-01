import type { ReactNode } from "react";
import { act, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTaskStore } from "../bridge/store";
import { TaskOwner } from "../bridge/owner";
import i18n from "../i18n";
import { parseEvent, type HelperKind, type HelperStatus } from "../protocol";
import { Helpers, HELPER_ROWS, clock } from "./Helpers";

const useStore = createTaskStore();
const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={useStore}>{children}</TaskOwner>;
const start = (helper: number, kind: HelperKind = "general", model: string | null = null, now = 1_000) =>
  act(() => useStore.getState().apply({ type: "helper_started", helper, kind, model }, now));
const end = (helper: number, status: HelperStatus, duration_secs: number | null = null, now = 5_000) =>
  act(() => useStore.getState().apply({ type: "helper_ended", helper, status, duration_secs }, now));

beforeEach(() => useStore.setState({ ...useStore.getInitialState(), running: true }, true));
afterEach(async () => { vi.useRealTimers(); await i18n.changeLanguage("en"); });

describe("Helpers card", () => {
  it("renders nothing without helpers", () => {
    const { container } = render(<Helpers />, { wrapper });
    expect(container).toBeEmptyDOMElement();
  });

  it("names every kind and every status in words", () => {
    render(<Helpers />, { wrapper });
    const kinds: HelperKind[] = ["general", "explore", "fork", "custom", "other"];
    kinds.forEach((kind, i) => start(i, kind));
    const statuses: HelperStatus[] = ["ok", "error", "timeout", "interrupted", "other"];
    statuses.forEach((status, i) => end(i, status));
    const text = screen.getByRole("region", { name: "Helpers" }).textContent ?? "";
    for (const word of ["General helper", "Explore helper", "Copy of this task", "Custom helper", "Done", "Failed", "Timed out", "Stopped", "Unknown", "None running"]) {
      expect(text).toContain(word);
    }
  });

  it("shows running first, newest first, a summary, and a model the app does not list as its own id", () => {
    vi.useFakeTimers();
    const t0 = Date.now();
    render(<Helpers />, { wrapper });
    act(() => useStore.getState().apply({ type: "task_info", folder: "~/p", sandbox: null, confined: false, model: "agent/claude-sonnet-5", provider: "claude_code", skills: null, connectors: null }));
    start(0, "explore", "agent/claude-sonnet-5", t0);
    start(1, "fork", "unknown/model-x", t0);
    start(2, "general", null, t0);
    end(0, "ok", 61.3, t0);
    act(() => { vi.advanceTimersByTime(4000); });
    const rows = within(screen.getByRole("region", { name: "Helpers" })).getAllByRole("listitem");
    expect(rows.map((r) => r.textContent)).toEqual([
      "General helper · — · Running0:04",
      "Copy of this task · unknown/model-x · Running0:04",
      "✓Explore helper · claude-sonnet-5 · Done1:01",
    ]);
    expect(screen.getByText("2 running")).toBeInTheDocument();
    // An id the app does not list is shown as sent, with the whole id in its tooltip; "—" is only for no id at all.
    expect(screen.getByText("unknown/model-x")).toHaveAttribute("title", "unknown/model-x");
    expect(screen.getByText("—")).not.toHaveAttribute("title");
  });

  it("a background helper whose turn ended cleanly reads 'Moved to the background', not 'Stopped', and counts as ended; a plain one still reads Stopped", async () => {
    const { container } = render(<Helpers />, { wrapper });
    act(() => {
      useStore.getState().apply({ type: "turn_started" }, 1_000);
      useStore.getState().apply({ type: "helper_started", helper: 0, kind: "explore", model: null, background: true }, 1_000);
      useStore.getState().apply({ type: "helper_started", helper: 1, kind: "general", model: null }, 1_000);
      useStore.getState().apply({ type: "turn_ended", stop_reason: "done" }, 2_000);
    });
    const rows = screen.getAllByRole("listitem");
    const bg = rows.find((r) => r.textContent?.includes("Explore helper"))!;
    const plain = rows.find((r) => r.textContent?.includes("General helper"))!;
    expect(bg).toHaveTextContent("Moved to the background");
    expect(bg).not.toHaveTextContent("Stopped");
    expect(bg.querySelector(".animate-spin")).toBeNull();
    expect(bg.querySelector("li > span:first-child")).toHaveAttribute("aria-hidden", "true");
    // Its own neutral mark: not the stopped dot, not a spinner.
    expect(bg.querySelector("li > span:first-child")!.textContent).toBe("→");
    expect(plain.querySelector("li > span:first-child")!.textContent).toBe("•");
    // Ended: the header does not count it as running, and it is ranked with the ended ones.
    expect(screen.getByText("None running")).toBeInTheDocument();
    expect(plain).toHaveTextContent("Stopped");
    expect(container.querySelector("[data-helper=background]")).not.toBeNull();
    await act(async () => { await i18n.changeLanguage("th"); });
    expect(screen.getByText(/ย้ายไปทำเบื้องหลังแล้ว/)).toBeInTheDocument();
  });

  it("a turn that failed gives Stopped, not background, even when its end says done", () => {
    render(<Helpers />, { wrapper });
    act(() => {
      useStore.getState().apply({ type: "turn_started" }, 1_000);
      useStore.getState().apply({ type: "helper_started", helper: 0, kind: "explore", model: null, background: true }, 1_000);
      useStore.getState().apply({ type: "turn_failed", reason: "unknown" } as never, 1_500);
      useStore.getState().apply({ type: "turn_ended", stop_reason: "done" }, 2_000);
    });
    expect(screen.getByRole("listitem")).toHaveTextContent("Stopped");
  });

  it("a later helper_ended settles a background helper, and nothing else changes it", () => {
    render(<Helpers />, { wrapper });
    act(() => {
      useStore.getState().apply({ type: "turn_started" }, 1_000);
      useStore.getState().apply({ type: "helper_started", helper: 0, kind: "explore", model: null, background: true }, 1_000);
      useStore.getState().apply({ type: "turn_ended", stop_reason: "done" }, 2_000);
      useStore.getState().apply({ type: "helper_progress", helper: 0, tools: 3, last: "read", elapsed_secs: 9 });
    });
    expect(screen.getByRole("listitem")).toHaveTextContent("Moved to the background");
    expect(screen.getByRole("listitem")).not.toHaveTextContent("3 tools");
    end(0, "ok", 7);
    expect(screen.getByRole("listitem")).toHaveTextContent("Done");
  });

  it("a background helper is still Stopped when the person pressed Stop or the turn did not end cleanly", () => {
    render(<Helpers />, { wrapper });
    act(() => {
      useStore.getState().apply({ type: "turn_started" }, 1_000);
      useStore.getState().apply({ type: "helper_started", helper: 0, kind: "explore", model: null, background: true }, 1_000);
      useStore.getState().noteStop();
      useStore.getState().apply({ type: "turn_ended", stop_reason: "interrupted" }, 2_000);
    });
    expect(screen.getByRole("listitem")).toHaveTextContent("Stopped");
    expect(screen.getByRole("listitem")).not.toHaveTextContent("background");
  });

  it("caps the rows and counts the rest", () => {
    render(<Helpers />, { wrapper });
    for (let i = 0; i < HELPER_ROWS + 3; i++) start(i);
    expect(screen.getAllByRole("listitem")).toHaveLength(HELPER_ROWS);
    expect(screen.getByText("+3 more")).toBeInTheDocument();
  });

  it("keeps the status mark decorative and the ticking clock out of any live region", () => {
    vi.useFakeTimers();
    const { container } = render(<Helpers />, { wrapper });
    start(0, "general", null, Date.now());
    expect(container.querySelector("[aria-live], [role=status], [role=timer]")).toBeNull();
    for (const mark of container.querySelectorAll("li > span:first-child")) expect(mark).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByText("0:00")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(3000); });
    expect(screen.getByText("0:03")).toBeInTheDocument();
  });

  it("reads in Thai", async () => {
    render(<Helpers />, { wrapper });
    start(0, "custom");
    await act(async () => { await i18n.changeLanguage("th"); });
    expect(screen.getByRole("heading", { name: "ผู้ช่วย" })).toBeInTheDocument();
    expect(screen.getByText("กำลังทำงาน 1 ตัว")).toBeInTheDocument();
    expect(screen.getByText(/ผู้ช่วยแบบกำหนดเอง/)).toBeInTheDocument();
  });

  it("never draws chela's raw text: an odd kind, status or model is projected away", () => {
    const marker = "ac21_marker";
    const started = parseEvent(JSON.stringify({ type: "helper_started", helper: 0, kind: marker, model: `${marker} x`, subagent_type: marker, child_agent_id: marker }));
    const ended = parseEvent(JSON.stringify({ type: "helper_ended", helper: 0, status: marker, duration_secs: 2, cost_usd: marker, child_log: marker }));
    expect(started).toEqual({ type: "helper_started", helper: 0, kind: "other", model: null });
    expect(ended).toEqual({ type: "helper_ended", helper: 0, status: "other", duration_secs: 2 });
    const { container } = render(<Helpers />, { wrapper });
    act(() => { useStore.getState().apply(started!); useStore.getState().apply(ended!); });
    expect(container.textContent).not.toContain(marker);
    expect(container.textContent).toContain("Unknown");
  });

  it("shows chela's progress for a running helper as plain text, and a listed agent's own name", () => {
    const { container } = render(<Helpers />, { wrapper });
    act(() => {
      useStore.getState().apply({ type: "helper_started", helper: 0, kind: "custom", model: null, agent: "code-reviewer", step: "t0" }, 1_000);
      useStore.getState().apply({ type: "helper_started", helper: 1, kind: "custom", model: null }, 1_000);
      useStore.getState().apply({ type: "helper_progress", helper: 0, tools: 7, last: "search", elapsed_secs: 3 });
    });
    const rows = screen.getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Custom helper"); // newest first: helper 1 has no name
    expect(rows[1]).toHaveTextContent("code-reviewer · — · Running7 tools · last: search");
    expect(container.querySelector("[aria-live], [role=status]")).toBeNull();
    end(0, "ok", 4);
    expect(container.querySelector("[data-helper-progress]")).toBeNull();
  });

  it("offers Show in chat only while the helper's step is still in the chat, and asks the chat to show it", async () => {
    render(<Helpers />, { wrapper });
    act(() => { useStore.getState().apply({ type: "helper_started", helper: 0, kind: "explore", model: null, step: "t0" }, 1_000); });
    expect(screen.queryByRole("button", { name: "Show in chat" })).toBeNull();
    act(() => { useStore.getState().apply({ type: "tool_started", id: "t0", name: "agent", detail: { kind: "agent" } }, 1_000); });
    const button = screen.getByRole("button", { name: "Show in chat" });
    act(() => button.click());
    expect(useStore.getState().showStepRequest).toEqual({ id: "t0", n: 1 });
    await act(async () => { await i18n.changeLanguage("th"); });
    expect(screen.getByRole("button", { name: "ดูในแชท" })).toBeInTheDocument();
  });

  it("a monitor item whose id matches a background helper's step does not make it working", () => {
    render(<Helpers />, { wrapper });
    act(() => {
      useStore.getState().apply({ type: "turn_started" }, 1_000);
      useStore.getState().apply({ type: "helper_started", helper: 0, kind: "explore", model: null, background: true, step: "m1" }, 1_000);
      useStore.getState().apply({ type: "turn_ended", stop_reason: "done" }, 2_000);
      useStore.getState().apply({
        type: "background", state: "ok",
        items: [{ kind: "monitor", id: "m1", label: "Watch", started_ms: 1_500, target: "t1" }],
        queued: 0, omitted: 0,
      });
    });
    const row = screen.getByRole("listitem");
    expect(row).toHaveTextContent("Moved to the background");
    expect(row).not.toHaveTextContent("working in the background");
    expect(row.querySelector(".animate-spin")).toBeNull();
  });

  it("finished and running helpers whose step matches an agent item keep their own words", () => {
    render(<Helpers />, { wrapper });
    act(() => {
      useStore.getState().apply({ type: "helper_started", helper: 0, kind: "explore", model: null, step: "call-0" }, 1_000);
      useStore.getState().apply({ type: "helper_ended", helper: 0, status: "ok", duration_secs: 5 }, 2_000);
      useStore.getState().apply({ type: "helper_started", helper: 1, kind: "general", model: null, step: "call-1" }, 1_000);
      useStore.getState().apply({
        type: "background", state: "ok",
        items: [
          { kind: "agent", id: "call-0", label: "Explore", started_ms: 1_000 },
          { kind: "agent", id: "call-1", label: "General", started_ms: 1_000 },
        ],
        queued: 0, omitted: 0,
      });
    });
    const rows = screen.getAllByRole("listitem");
    const done = rows.find((row) => row.textContent?.includes("Explore helper"))!;
    const running = rows.find((row) => row.textContent?.includes("General helper"))!;
    expect(done).toHaveTextContent("Done");
    expect(done).not.toHaveTextContent("working in the background");
    expect(running).toHaveTextContent("Running");
    expect(running).not.toHaveTextContent("working in the background");
    expect(screen.getByText("1 running")).toBeVisible();
  });

  it("with no helpers and one queued draws the card without all finished or an empty list", () => {
    render(<Helpers />, { wrapper });
    act(() => {
      useStore.getState().apply({ type: "background", state: "ok", items: [], queued: 1, omitted: 0 });
    });
    expect(screen.getByRole("heading", { name: "Helpers" })).toBeVisible();
    expect(screen.getByText("1 more is about to start")).toBeVisible();
    expect(screen.queryByText("None running")).toBeNull();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("a helper working in the background ticks its clock from the agent item's start", () => {
    vi.useFakeTimers();
    const t0 = Date.now();
    render(<Helpers />, { wrapper });
    act(() => {
      useStore.getState().apply({ type: "turn_started" }, t0);
      useStore.getState().apply({ type: "helper_started", helper: 0, kind: "explore", model: null, background: true, step: "call-1" }, t0);
      useStore.getState().apply({ type: "turn_ended", stop_reason: "done" }, t0 + 500);
      useStore.getState().apply({
        type: "background", state: "ok",
        items: [{ kind: "agent", id: "call-1", label: "Explore", started_ms: t0 }],
        queued: 0, omitted: 0,
      });
    });
    const row = () => screen.getByRole("listitem");
    expect(row()).toHaveTextContent("working in the background");
    expect(row()).toHaveTextContent("0:00");
    act(() => { vi.advanceTimersByTime(3_000); });
    expect(row()).toHaveTextContent("0:03");
  });

  it("formats elapsed time as m:ss", () => {
    expect([0, 7.9, 61, 3605, -3].map(clock)).toEqual(["0:00", "0:07", "1:01", "60:05", "0:00"]);
  });
});
