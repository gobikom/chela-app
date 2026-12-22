import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Step } from "../bridge/store";
import i18n from "../i18n";
import { TurnSteps } from "./TurnSteps";

const step = (over: Partial<Step> & Pick<Step, "id" | "name">): Step => ({ status: "ok", startedAt: 1_000_000, endedAt: 1_001_000, ...over });
const STEPS: Step[] = [
  step({ id: "1", name: "grep", detail: { kind: "search", subject: "sales" } }),
  step({ id: "2", name: "read_file", detail: { kind: "read", subject: "report.md" } }),
  step({ id: "3", name: "edit_file", detail: { kind: "edit", subject: "report.md", added: 12, removed: 3 } }),
  step({ id: "4", name: "bash", status: "error", detail: { kind: "command", subject: "python3 chart.py", more_lines: 2 }, output: "line one\nModuleNotFoundError", endedAt: 1_002_000 }),
];
const running = (steps: Step[], thinking = true) => <TurnSteps steps={steps} summary={null} running since={1_000_000 - 12_000} thinking={thinking} clean={false} />;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => vi.useRealTimers());

describe("TurnSteps", () => {
  it("T-U9: one row per step with its state, its words and its +N −M badge", () => {
    render(running([...STEPS.slice(0, 3), step({ id: "5", name: "bash", status: "running", endedAt: null, detail: { kind: "command", subject: "python3 summarize.py" } })]));
    const rows = screen.getAllByRole("listitem");
    expect(rows.map((r) => r.getAttribute("data-step"))).toEqual(["ok", "ok", "ok", "running"]);
    expect(rows[0]).toHaveTextContent("Searched sales");
    expect(rows[1]).toHaveTextContent("Read report.md");
    expect(rows[2]).toHaveTextContent("Edited report.md");
    expect(rows[2]).toHaveTextContent("+12");
    expect(rows[2]).toHaveTextContent("−3");
    expect(rows[3]).toHaveTextContent("Running a command");
    expect(screen.getByRole("list", { name: "Steps" })).toBeInTheDocument();
  });

  it("shows Thinking… with elapsed seconds only while there is nothing else to show", () => {
    const { rerender } = render(running(STEPS.slice(0, 1)));
    expect(screen.getByRole("status")).toHaveTextContent("Thinking…");
    expect(screen.getByRole("status").closest("p")).toHaveTextContent("Thinking… 12s");
    act(() => { vi.advanceTimersByTime(3000); });
    expect(screen.getByRole("status").closest("p")).toHaveTextContent("Thinking… 15s");
    rerender(running(STEPS.slice(0, 1), false));
    expect(screen.queryByText("Thinking…")).toBeNull();
  });

  it("a running command starts open with the command; a finished one opens on click and on Enter, and Space closes it", async () => {
    vi.useRealTimers();
    const u = userEvent.setup();
    render(running([step({ id: "9", name: "bash", status: "running", endedAt: null, detail: { kind: "command", subject: "python3 summarize.py", more_lines: 3 } })], false));
    const row = screen.getByRole("button", { name: /Running a command/ });
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("python3 summarize.py")).toBeVisible();
    expect(screen.getByText("+3 more lines")).toBeVisible();
    await u.click(row);
    expect(row).toHaveAttribute("aria-expanded", "false");
    row.focus();
    await u.keyboard("{Enter}");
    expect(row).toHaveAttribute("aria-expanded", "true");
    await u.keyboard(" ");
    expect(row).toHaveAttribute("aria-expanded", "false");
  });

  it("a failed step shows ✗ and its last output lines when opened", async () => {
    vi.useRealTimers();
    const u = userEvent.setup();
    render(running(STEPS.slice(3), false));
    const row = screen.getByRole("button", { name: /Command failed/ });
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(within(row).getByText("✗")).toHaveAttribute("aria-hidden", "true");
    await u.click(row);
    expect(screen.getByText("ModuleNotFoundError")).toBeVisible();
  });

  it("a step with nothing to show is not a button", () => {
    render(running(STEPS.slice(0, 2), false));
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a stopped step reads Stopped: …, with ■ and no failure", () => {
    render(running([step({ id: "1", name: "bash", status: "stopped", detail: { kind: "command", subject: "x" } })], false));
    expect(screen.getByRole("listitem")).toHaveTextContent("Stopped: Running a command");
    expect(screen.getByText("■")).toBeInTheDocument();
  });

  it("at the end the rows collapse into 'Worked for Ns · N steps', failures counted, and open again", async () => {
    vi.useRealTimers();
    const u = userEvent.setup();
    render(<TurnSteps steps={STEPS} summary={{ seconds: 9, steps: 4, failed: 1 }} running={false} since={null} thinking={false} clean />);
    const summary = screen.getByRole("button", { name: /Worked for 9s/ });
    expect(summary).toHaveTextContent("Worked for 9s · 4 steps · 1 failed");
    expect(summary).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list")).toBeNull();
    await u.click(summary);
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
    expect(screen.getByText("· 1 failed")).toHaveClass("text-bad");
    await u.click(summary);
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("uses singular words for one step and ■ when the turn did not end cleanly", () => {
    render(<TurnSteps steps={STEPS.slice(0, 1)} summary={{ seconds: 1, steps: 1, failed: 0 }} running={false} since={null} thinking={false} clean={false} />);
    const summary = screen.getByRole("button");
    expect(summary).toHaveTextContent("Worked for 1s · 1 step");
    expect(summary).not.toHaveTextContent("failed");
    expect(within(summary).getByText("■")).toBeInTheDocument();
  });

  it("draws nothing for a turn with no steps", () => {
    const { container } = render(<TurnSteps steps={[]} summary={{ seconds: 3, steps: 0, failed: 0 }} running={false} since={null} thinking={false} clean />);
    expect(container).toBeEmptyDOMElement();
  });

  it("a path or command in a script that runs the other way keeps its own direction", () => {
    render(running([step({ id: "1", name: "read_file", detail: { kind: "read", subject: "مبيعات.xlsx" } })], false));
    expect(screen.getByText(/مبيعات/).closest("bdi")).toHaveAttribute("dir", "auto");
  });
});
