import type { ReactNode } from "react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore, type ApprovalAsk } from "../bridge/store";
import { ACTION_LIMIT, ApprovalCard, SHOW_APPROVAL_DETAILS } from "./ApprovalCard";

const store = createTaskStore();
const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={store}>{children}</TaskOwner>;
const send = vi.fn<(command: object) => boolean>(() => true);
const ask = (over: Partial<ApprovalAsk> = {}): ApprovalAsk => ({ id: "a1", kind: "command", action: "mkdir -p 2026-01", ...over });
const show = (a: ApprovalAsk = ask(), showDetails?: boolean) =>
  render(<ApprovalCard ask={a} client={{ send }} {...(showDetails !== undefined && { showDetails })} />, { wrapper });

beforeEach(async () => {
  await i18n.changeLanguage("en");
  send.mockClear();
  store.setState(store.getInitialState(), true);
});
afterEach(() => vi.restoreAllMocks());

describe("ApprovalCard", () => {
  it("ships with details on (Q1 = B); flipping the constant is the F1 fallback", () => {
    expect(SHOW_APPROVAL_DETAILS).toBe(true);
  });

  it.each([
    ["command", "chela wants to run a command"],
    ["file", "chela wants to change a file"],
    ["web", "chela wants to open a web page"],
    ["connector", "chela wants to use a connected service"],
    ["other", "chela wants to do something that needs your OK"],
  ] as const)("titles a %s ask in plain words", (kind, title) => {
    show(ask({ kind }));
    expect(screen.getByRole("group", { name: title })).toBeInTheDocument();
    expect(screen.getByText("Needs your OK")).toBeInTheDocument();
    expect(screen.getByText("chela is paused until you answer.")).toBeInTheDocument();
  });

  it("keeps the action out of the page until Show details, then shows it as text in a pre", async () => {
    show();
    const toggle = screen.getByRole("button", { name: "Show details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(document.body.textContent).not.toContain("mkdir");
    await userEvent.click(toggle);
    const hide = screen.getByRole("button", { name: "Hide details" });
    expect(hide).toHaveAttribute("aria-expanded", "true");
    const pre = screen.getByText("mkdir -p 2026-01").closest("pre");
    expect(pre).not.toBeNull();
    expect(hide.getAttribute("aria-controls")).toBe(pre!.parentElement!.id);
    expect(screen.getByText("mkdir -p 2026-01").closest("bdi")).toHaveAttribute("dir", "ltr");
    expect(screen.getByText("What chela wants to do")).toBeInTheDocument();
    await userEvent.click(hide);
    expect(document.body.textContent).not.toContain("mkdir");
  });

  it("renders markup in the action as plain text", async () => {
    show(ask({ action: "<img src=x onerror=alert(1)>" }));
    await userEvent.click(screen.getByRole("button", { name: "Show details" }));
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
  });

  it("shows the unsafe line, never the text, for control or bidi characters", async () => {
    for (const action of ["rm‮x", "a\u0007b", "zero​width"]) {
      const view = show(ask({ action }));
      await userEvent.click(screen.getByRole("button", { name: "Show details" }));
      expect(screen.getByText(/can't be shown safely/)).toBeInTheDocument();
      expect(document.querySelector("pre")).toBeNull();
      expect(document.body.textContent).not.toContain("width");
      view.unmount();
    }
  });

  it("cuts a long action at the limit and says so", async () => {
    show(ask({ action: "x".repeat(ACTION_LIMIT + 1) }));
    await userEvent.click(screen.getByRole("button", { name: "Show details" }));
    expect(document.querySelector("pre")!.textContent).toBe("x".repeat(ACTION_LIMIT));
    expect(screen.getByText("(shortened)")).toBeInTheDocument();
  });

  it("does not say shortened at exactly the limit", async () => {
    show(ask({ action: "x".repeat(ACTION_LIMIT) }));
    await userEvent.click(screen.getByRole("button", { name: "Show details" }));
    expect(document.querySelector("pre")!.textContent).toHaveLength(ACTION_LIMIT);
    expect(screen.queryByText("(shortened)")).toBeNull();
  });

  it("F1 (showDetails=false): no details control, no action text anywhere, buttons intact", () => {
    show(ask(), false);
    expect(screen.queryByRole("button", { name: /details/i })).toBeNull();
    expect(document.body.textContent).not.toContain("mkdir");
    expect(screen.getByRole("button", { name: "Allow" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Don't allow" })).toBeInTheDocument();
  });

  it("offers no details control for a blank action", () => {
    show(ask({ action: "  " }));
    expect(screen.queryByRole("button", { name: /details/i })).toBeNull();
  });

  it("Allow sends exactly the once reply, disables both buttons and says sending", async () => {
    show();
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(send.mock.calls).toEqual([[{ type: "approval_reply", id: "a1", decision: "once" }]]);
    expect(screen.getByRole("button", { name: "Allow" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Don't allow" })).toBeDisabled();
    expect(screen.getByText("Sending your answer…")).toHaveAttribute("role", "status");
  });

  it("Don't allow sends reject", async () => {
    show();
    await userEvent.click(screen.getByRole("button", { name: "Don't allow" }));
    expect(send.mock.calls).toEqual([[{ type: "approval_reply", id: "a1", decision: "reject" }]]);
  });

  it("a send that returns false shows approval_not_sent and re-enables", async () => {
    send.mockReturnValueOnce(false);
    show();
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(store.getState().error).toBe("approval_not_sent");
    expect(screen.getByRole("button", { name: "Allow" })).toBeEnabled();
    expect(screen.queryByText("Sending your answer…")).toBeNull();
  });

  it.each(["unknown_approval", "bad_decision"])("a bridge %s refusal re-enables, and a second refusal does too", async (code) => {
    show();
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    act(() => store.getState().apply({ type: "error", code }));
    expect(screen.getByRole("button", { name: "Allow" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(screen.getByRole("button", { name: "Allow" })).toBeDisabled();
    act(() => store.getState().apply({ type: "error", code }));
    expect(screen.getByRole("button", { name: "Allow" })).toBeEnabled();
  });

  it("takes no focus and has no autofocus", () => {
    show();
    expect(document.body).toHaveFocus();
    expect(document.querySelector("[autofocus]")).toBeNull();
  });

  it("renders in Thai", async () => {
    await i18n.changeLanguage("th");
    show(ask({ kind: "file" }));
    expect(screen.getByRole("group", { name: "chela ขอแก้ไขไฟล์" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "ดูรายละเอียด" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "อนุญาต" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "ไม่อนุญาต" })).toBeInTheDocument();
    expect(screen.getByText("รอคุณอนุญาต")).toBeInTheDocument();
  });

  it("writes nothing from the ask to the console", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    show(ask({ action: "secret-action-text" }));
    await userEvent.click(screen.getByRole("button", { name: "Show details" }));
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    for (const spy of spies) for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain("secret-action-text");
  });
});
