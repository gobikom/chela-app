import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Step } from "../bridge/store";
import i18n from "../i18n";
import { TurnSteps } from "./TurnSteps";
import type { TurnStatusView } from "./turn-status";

const step = (over: Partial<Step> & Pick<Step, "id" | "name">): Step => ({ status: "ok", startedAt: 1_000_000, endedAt: 1_001_000, ...over });
const STEPS: Step[] = [
  step({ id: "1", name: "grep_search", detail: { kind: "search" } }),
  step({ id: "2", name: "read_file", detail: { kind: "read", subject: "report.md" } }),
  step({ id: "3", name: "edit_file", detail: { kind: "edit", subject: "report.md", added: 12, removed: 3 } }),
  step({ id: "4", name: "bash", status: "error", detail: { kind: "command", subject: "python3" }, endedAt: 1_002_000 }),
];
const START: TurnStatusView = { kind: "start", label: "Looking into it…", category: "start" };
const running = (steps: Step[], status: TurnStatusView | null = START) => <TurnSteps steps={steps} summary={null} running since={1_000_000 - 12_000} status={status} clean={false} />;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => vi.useRealTimers());

describe("TurnSteps", () => {
  it.each([
    ["running", "Running a command"], ["ok", "Ran a command"], ["error", "Command failed"],
    ["stopped", "Stopped a command"], ["unknown", "Command, result unknown"],
  ] as const)("%s uses generic words, with an optional program exactly once in the button name", (status, label) => {
    const command = "swift build --quiet";
    render(running([
      step({ id: "named", name: "bash", status, command, detail: { kind: "command", subject: "swift" } }),
      step({ id: "unnamed", name: "bash", status, command, detail: { kind: "command" } }),
    ], null));
    const [named, unnamed] = screen.getAllByRole("listitem");
    const prefix = status === "unknown" ? "chela didn't report how this ended " : "";
    const namedButton = within(named!).getByRole("button");
    expect(namedButton).toHaveAccessibleName(`${prefix}${label} swift`);
    expect(namedButton.querySelector("code")).toHaveTextContent(/^swift$/);
    const unnamedButton = within(unnamed!).getByRole("button");
    expect(unnamedButton).toHaveAccessibleName(`${prefix}${label}`);
    expect(unnamedButton.querySelector("code")).toBeNull();
    expect(screen.queryByText(command)).not.toBeInTheDocument();
  });

  it("an unknown outcome keeps its uncertainty note and dot (#476)", () => {
    render(running([step({ id: "u", name: "bash", status: "unknown", detail: { kind: "command", subject: "python3" } })], null));
    const row = screen.getByRole("listitem");
    expect(row).toHaveTextContent("Command, result unknown");
    expect(row).not.toHaveTextContent("Ran a command");
    expect(row.querySelector("code")).toHaveTextContent(/^python3$/);
    expect(row).toHaveTextContent("chela didn't report how this ended");
    expect(row).not.toHaveTextContent("✓");
    expect(row).not.toHaveTextContent("✗");
    expect(row).toHaveAttribute("data-step", "unknown");
  });

  it("a fetch row has the globe, not the magnifier (#476)", () => {
    const { container } = render(running([step({ id: "w", name: "http_fetch", detail: { kind: "web", subject: "example.com" } }), step({ id: "s", name: "grep_search", detail: { kind: "search" } })], null));
    const rows = container.querySelectorAll("li");
    const d = (i: number) => rows[i]!.querySelector("svg path")?.getAttribute("d");
    expect(d(0)).toContain("M3 12h18");
    expect(d(1)).not.toBe(d(0));
  });

  it("focus on an open command row moves to the summary when the turn ends (#476)", () => {
    const cmd = step({ id: "c", name: "bash", detail: { kind: "command", subject: "git" }, command: "git status" });
    const { rerender } = render(running([cmd], null));
    const row = screen.getByRole("button", { expanded: false });
    row.focus();
    expect(row).toHaveFocus();
    rerender(<TurnSteps steps={[cmd]} summary={{ seconds: 3, steps: 1, failed: 0 }} running={false} since={null} status={null} clean />);
    expect(screen.getByRole("button", { name: /Worked for 3s/ })).toHaveFocus();
  });

  it("focus elsewhere is left alone when the turn ends (#476)", () => {
    const cmd = step({ id: "c", name: "bash", detail: { kind: "command", subject: "git" }, command: "git status" });
    const { rerender } = render(<><button>other</button>{running([cmd], null)}</>);
    screen.getByRole("button", { name: "other" }).focus();
    rerender(<><button>other</button><TurnSteps steps={[cmd]} summary={{ seconds: 3, steps: 1, failed: 0 }} running={false} since={null} status={null} clean /></>);
    expect(screen.getByRole("button", { name: "other" })).toHaveFocus();
  });

  it("T-U9: one row per step with its state, its words and its +N −M badge", () => {
    render(running([...STEPS.slice(0, 3), step({ id: "5", name: "bash", status: "running", endedAt: null, detail: { kind: "command", subject: "python3" } })]));
    const rows = screen.getAllByRole("listitem");
    expect(rows.map((r) => r.getAttribute("data-step"))).toEqual(["ok", "ok", "ok", "running"]);
    expect(rows[0]).toHaveTextContent("Searched files");
    expect(rows[0]).not.toHaveTextContent(/match/);
    expect(rows[1]).toHaveTextContent("Read report.md");
    expect(rows[2]).toHaveTextContent("Edited report.md");
    expect(rows[2]).toHaveTextContent("+12");
    expect(rows[2]).toHaveTextContent("−3");
    expect(rows[3]).toHaveTextContent("Running a command");
    expect(rows[3]!.querySelector("code")).toHaveTextContent(/^python3$/);
    expect(screen.getByRole("list", { name: "Steps" })).toBeInTheDocument();
  });

  it("shows the status line with elapsed seconds only while there is no reply text, and it is not a live region (#481)", () => {
    const { rerender, container } = render(running(STEPS.slice(0, 1)));
    const line = container.querySelector("[data-turn-status]")!;
    expect(line).toHaveTextContent("Looking into it… 12s");
    expect(line.getAttribute("role")).toBeNull();
    expect(container.querySelector("[role=status]")).toBeNull();
    act(() => { vi.advanceTimersByTime(3000); });
    expect(line).toHaveTextContent("Looking into it… 15s");
    rerender(running(STEPS.slice(0, 1), { kind: "step", label: "Running a command…", category: "step:command" }));
    expect(container.querySelector("[data-turn-status]")).toHaveTextContent("Running a command… 15s");
    rerender(running(STEPS.slice(0, 1), null));
    expect(container.querySelector("[data-turn-status]")).toBeNull();
  });

  it("shows only the latest line collapsed, and the focusable tail under the command when opened", async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    const cmd = step({ id: "c", name: "bash", command: "npm test", detail: { kind: "command", subject: "npm" }, status: "running", output: ["first", "second", "<img src=x>"] });
    const { rerender } = render(running([cmd], null));
    const row = screen.getByRole("button", { name: "Running a command npm" });
    const latest = screen.getByText("<img src=x>");
    expect(latest).toHaveAttribute("dir", "ltr");
    expect(latest.parentElement).toHaveClass("truncate");
    expect(screen.queryByText("first")).toBeNull();
    expect(screen.queryByRole("region")).toBeNull();
    await user.click(row);
    const box = screen.getByRole("region", { name: "Latest output (may be late or incomplete)" });
    expect(box.textContent).toBe("first\nsecond\n<img src=x>");
    expect(screen.queryByText("<img src=x>")).toBeNull(); // the one-line preview is gone, not shown twice
    expect(box).toHaveAttribute("tabindex", "0");
    expect(screen.getByText("Latest output (may be late or incomplete)")).toBe(box.previousElementSibling);
    await user.tab();
    expect(box).toHaveFocus();
    expect(box.closest("[aria-live], [role=status]")).toBeNull();
    expect(box.querySelector("img")).toBeNull();
    rerender(running([{ ...cmd, status: "ok" }], null));
    expect(screen.getByRole("region", { name: "Seen while it ran (may be incomplete)" })).toBe(box);
    await user.click(screen.getByRole("button", { name: "Ran a command npm" }));
    expect(screen.queryByText("<img src=x>")).toBeNull();
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("uses the neutral command label when the bridge sends a command without a program name", async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    const command = "for item in one two; do echo $item; done";
    render(running([step({ id: "c", name: "bash", command, detail: { kind: "command" }, status: "running" })], null));
    const row = screen.getByRole("button", { name: "Running a command" });
    expect(screen.queryByText(command)).not.toBeInTheDocument();
    await user.click(row);
    expect(screen.getByText(command)).toBeVisible();
  });

  it("shows only a running preview if the command cannot open", () => {
    const cmd = step({ id: "c", name: "bash", detail: { kind: "command", subject: "npm" }, status: "running", output: ["old", "latest"] });
    const { rerender } = render(running([cmd], null));
    expect(screen.getByText("latest")).toBeInTheDocument();
    expect(screen.queryByText("old")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    rerender(running([{ ...cmd, status: "ok" }], null));
    expect(screen.queryByText("latest")).toBeNull();
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("a row without a command text is plain: nothing in it opens", () => {
    render(running([...STEPS, step({ id: "9", name: "bash", status: "running", endedAt: null, detail: { kind: "command", subject: "python3" } })], null));
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(5);
    const failed = screen.getAllByRole("listitem")[3]!;
    expect(failed).toHaveTextContent("Command failed");
    expect(within(failed).getByText("✗")).toHaveAttribute("aria-hidden", "true");
  });

  it("a command row says what ran, opens on click and Enter to show the full command, and closes again", async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    const command = "API_KEY=x git commit -m 'a b'\n  --amend";
    render(running([step({ id: "1", name: "bash", command, detail: { kind: "command", subject: "git" } })], null));
    const row = screen.getByRole("button", { name: "Ran a command git" });
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/--amend/)).toBeNull();
    await user.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    const shown = document.getElementById(row.getAttribute("aria-controls")!)!;
    expect(shown.textContent).toBe(command);
    expect(screen.queryByRole("region")).toBeNull();
    expect(shown.querySelector("script, img")).toBeNull();
    row.focus();
    await user.keyboard("{Enter}");
    expect(row).toHaveAttribute("aria-expanded", "false");
    await user.keyboard(" ");
    expect(row).toHaveAttribute("aria-expanded", "true");
  });

  it("the command is drawn as text, never as markup", async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    render(running([step({ id: "1", name: "bash", command: "echo '<img src=x onerror=1>'", detail: { kind: "command", subject: "echo" } })], null));
    await user.click(screen.getByRole("button", { name: "Ran a command echo" }));
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByText("echo '<img src=x onerror=1>'")).toBeInTheDocument();
  });

  it("failed rows say why, from the fixed reason", () => {
    const failed = (name: string, reason: Step["reason"], detail: Step["detail"]) => step({ id: `${name}:${reason?.code}:${detail?.subject ?? "unnamed"}`, name, status: "error", reason, detail });
    render(running([
      failed("bash", { code: "exit", exit: 2 }, { kind: "command", subject: "git" }),
      failed("bash", { code: "exit", exit: 2 }, { kind: "command" }),
      failed("bash", { code: "timeout" }, { kind: "command", subject: "npm" }),
      failed("bash", { code: "interrupted" }, { kind: "command", subject: "npm" }),
      failed("read_file", { code: "blocked" }, { kind: "read", subject: "a.md" }),
      failed("bash", { code: "error" }, { kind: "command", subject: "ls" }),
    ], null));
    const rows = screen.getAllByRole("listitem");
    ["Command failed (exit 2)", "Command failed (exit 2)", "Command failed (timed out)", "Command failed (stopped)", "Couldn't read a.md · blocked by Safety", "Command failed"]
      .forEach((words, i) => expect(rows[i]).toHaveTextContent(words));
  });

  it("a stopped step reads Stopped: …, with ■ and no failure", () => {
    render(running([step({ id: "1", name: "bash", status: "stopped", detail: { kind: "command", subject: "x" } })], null));
    const row = screen.getByRole("listitem");
    expect(row).toHaveTextContent("Stopped a command");
    expect(within(row).getByText("■")).toHaveClass("text-text2");
    expect(row.querySelector(".text-bad")).toBeNull();
  });

  it("at the end the rows collapse into 'Worked for Ns · N steps', failures counted, and open again", async () => {
    vi.useRealTimers();
    const u = userEvent.setup();
    render(<TurnSteps steps={STEPS} summary={{ seconds: 9, steps: 4, failed: 1 }} running={false} since={null} status={null} clean />);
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
    render(<TurnSteps steps={STEPS.slice(0, 1)} summary={{ seconds: 1, steps: 1, failed: 0 }} running={false} since={null} status={null} clean={false} />);
    const summary = screen.getByRole("button");
    expect(summary).toHaveTextContent("Worked for 1s · 1 step");
    expect(summary).not.toHaveTextContent("failed");
    expect(within(summary).getByText("■")).toBeInTheDocument();
  });

  it("draws nothing for a turn with no steps", () => {
    const { container } = render(<TurnSteps steps={[]} summary={{ seconds: 3, steps: 0, failed: 0 }} running={false} since={null} status={null} clean />);
    expect(container).toBeEmptyDOMElement();
  });

  it("a path or command in a script that runs the other way keeps its own direction", () => {
    render(running([step({ id: "1", name: "read_file", detail: { kind: "read", subject: "مبيعات.xlsx" } })], null));
    expect(screen.getByText(/مبيعات/).closest("bdi")).toHaveAttribute("dir", "auto");
  });
});
