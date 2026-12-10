import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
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
    ["other", "chela wants to take an action"],
  ] as const)("titles a %s ask in plain words", (kind, title) => {
    show(ask({ kind }));
    expect(screen.getByRole("group", { name: title })).toBeInTheDocument();
    expect(screen.getByText("Needs your OK")).toBeInTheDocument();
  });

  it.each([
    ["command", "Runs a command in your folder"],
    ["file", "Changes a file in your folder"],
    ["web", "Sends data off this computer"],
    ["connector", "Uses a connector"],
    ["other", "chela wants to do something that needs your OK"],
  ] as const)("gives a %s ask its fixed caution line (D6), and every kind the same low card style", (kind, caution) => {
    show(ask({ kind }));
    expect(screen.getByText(caution)).toBeInTheDocument();
    const card = screen.getByRole("group");
    expect(card).toHaveClass("border-warn/35", "from-warn/[.06]");
    expect(card.className).not.toMatch(/bad|red/);
  });

  it("keeps the action out of the page until Show details, then shows it as text in a pre", async () => {
    show();
    const toggle = screen.getByRole("button", { name: "Show the actual command" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(document.body.textContent).not.toContain("mkdir");
    await userEvent.click(toggle);
    const hide = screen.getByRole("button", { name: "Hide the actual command" });
    expect(hide).toHaveAttribute("aria-expanded", "true");
    const pre = screen.getByText("mkdir -p 2026-01").closest("pre");
    expect(pre).not.toBeNull();
    expect(hide.getAttribute("aria-controls")).toBe(pre!.parentElement!.id);
    expect(screen.getByText("mkdir -p 2026-01").closest("bdi")).toHaveAttribute("dir", "ltr");
    expect(pre).toHaveClass("font-mono", "whitespace-pre-wrap", "[overflow-wrap:anywhere]");
    await userEvent.click(hide);
    expect(document.body.textContent).not.toContain("mkdir");
  });

  it("renders markup in the action as plain text", async () => {
    show(ask({ action: "<img src=x onerror=alert(1)>" }));
    await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
  });

  it("shows the unsafe line, never the text, for control or bidi characters", async () => {
    for (const action of ["rm‮x", "a\u0007b", "zero​width"]) {
      const view = show(ask({ action }));
      await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
      expect(screen.getByText(/can't be shown safely/)).toBeInTheDocument();
      expect(document.querySelector("pre")).toBeNull();
      expect(document.body.textContent).not.toContain("width");
      view.unmount();
    }
  });

  it("cuts a long action at the limit and says so", async () => {
    show(ask({ action: "x".repeat(ACTION_LIMIT + 1) }));
    await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
    expect(document.querySelector("pre")!.textContent).toBe("x".repeat(ACTION_LIMIT));
    expect(screen.getByText("(shortened)")).toBeInTheDocument();
  });

  it("does not say shortened at exactly the limit", async () => {
    show(ask({ action: "x".repeat(ACTION_LIMIT) }));
    await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
    expect(document.querySelector("pre")!.textContent).toHaveLength(ACTION_LIMIT);
    expect(screen.queryByText("(shortened)")).toBeNull();
  });

  it("F1 (showDetails=false): no details control, no action text anywhere, buttons intact", () => {
    show(ask(), false);
    expect(screen.queryByRole("button", { name: /actual command/i })).toBeNull();
    expect(document.body.textContent).not.toContain("mkdir");
    expect(screen.getByRole("button", { name: "Allow" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Deny" })).toBeInTheDocument();
  });

  it("offers no details control for a blank action", () => {
    show(ask({ action: "  " }));
    expect(screen.queryByRole("button", { name: /actual command/i })).toBeNull();
  });

  it("Allow sends exactly the once reply, disables both buttons and says sending", async () => {
    show();
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(send.mock.calls).toEqual([[{ type: "approval_reply", id: "a1", decision: "once" }]]);
    // aria-disabled, not disabled: the pressed button keeps focus while the answer is on its way.
    expect(screen.getByRole("button", { name: "Allow" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Deny" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Allow" })).toHaveFocus();
    expect(screen.getByText("Sending your answer…")).toHaveAttribute("role", "status");
    // A second press while sending sends nothing more (AC3.4: once).
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    await userEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("Deny sends reject", async () => {
    show();
    await userEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(send.mock.calls).toEqual([[{ type: "approval_reply", id: "a1", decision: "reject" }]]);
  });

  it("a send that returns false shows approval_not_sent and re-enables", async () => {
    send.mockReturnValueOnce(false);
    show();
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(store.getState().error).toBe("approval_not_sent");
    expect(screen.getByRole("button", { name: "Allow" })).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByText("Sending your answer…")).toBeNull();
  });

  it.each(["unknown_approval", "bad_decision"])("a bridge %s refusal re-enables, and a second refusal does too", async (code) => {
    show();
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    act(() => store.getState().apply({ type: "error", code }));
    expect(screen.getByRole("button", { name: "Allow" })).not.toHaveAttribute("aria-disabled");
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(screen.getByRole("button", { name: "Allow" })).toHaveAttribute("aria-disabled", "true");
    act(() => store.getState().apply({ type: "error", code }));
    expect(screen.getByRole("button", { name: "Allow" })).not.toHaveAttribute("aria-disabled");
    expect(send).toHaveBeenCalledTimes(2);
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
    expect(screen.getByText("แก้ไฟล์ในโฟลเดอร์ของคุณ")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "ดูคำสั่งจริง" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "อนุญาต" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "ไม่อนุญาต" })).toBeInTheDocument();
    expect(screen.getByText("รอคุณอนุญาต")).toBeInTheDocument();
  });

  it("writes nothing from the ask to the console", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    show(ask({ action: "secret-action-text" }));
    await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    for (const spy of spies) for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain("secret-action-text");
  });
  describe("keyboard (Q9: only while focus is inside the card)", () => {
    const outside = () => {
      const input = document.createElement("textarea");
      document.body.append(input);
      return input;
    };
    afterEach(() => { document.body.querySelectorAll("textarea").forEach((n) => n.remove()); });

    it.each([
      ["{Control>}{Enter}{/Control}", "once"],
      ["{Meta>}{Enter}{/Meta}", "once"],
      ["{Escape}", "reject"],
    ] as const)("%s on a focused card control sends %s once", async (keys, decision) => {
      show();
      screen.getByRole("button", { name: "Show the actual command" }).focus();
      await userEvent.keyboard(keys);
      await userEvent.keyboard(keys);
      expect(send.mock.calls).toEqual([[{ type: "approval_reply", id: "a1", decision }]]);
    });

    it.each(["{Control>}{Enter}{/Control}", "{Meta>}{Enter}{/Meta}", "{Escape}"])("%s outside the card (the composer) does nothing and moves no focus", async (keys) => {
      show();
      const input = outside();
      input.focus();
      await userEvent.keyboard(keys);
      expect(send).not.toHaveBeenCalled();
      expect(input).toHaveFocus();
    });

    it.each(["{Enter}", "{Shift>}{Enter}{/Shift}", "{Alt>}{Enter}{/Alt}", "{Shift>}{Escape}{/Shift}", "a"])("%s inside the card is not a shortcut", async (keys) => {
      show();
      screen.getByRole("button", { name: "Show the actual command" }).focus();
      await userEvent.keyboard(keys);
      expect(send.mock.calls.filter(([c]) => (c as { type: string }).type === "approval_reply")).toEqual([]);
    });

    it("ignores Esc and ⌘⏎ while an IME is composing", () => {
      show();
      const toggle = screen.getByRole("button", { name: "Show the actual command" });
      toggle.focus();
      fireEvent.keyDown(toggle, { key: "Escape", isComposing: true });
      fireEvent.keyDown(toggle, { key: "Enter", ctrlKey: true, keyCode: 229 });
      expect(send).not.toHaveBeenCalled();
    });

    it("keeps Esc from reaching listeners outside the card", async () => {
      const seen = vi.fn();
      document.addEventListener("keydown", seen);
      show();
      screen.getByRole("button", { name: "Deny" }).focus();
      await userEvent.keyboard("{Escape}");
      document.removeEventListener("keydown", seen);
      expect(seen).not.toHaveBeenCalled();
    });

    it("names the shortcuts for assistive tech and shows this platform's keys", () => {
      show();
      expect(screen.getByRole("button", { name: "Allow" })).toHaveAttribute("aria-keyshortcuts", "Meta+Enter Control+Enter");
      expect(screen.getByRole("button", { name: "Deny" })).toHaveAttribute("aria-keyshortcuts", "Escape");
      // jsdom reports no Mac platform: Linux is where chela asks, so Ctrl.
      expect(screen.getByRole("button", { name: "Allow" })).toHaveTextContent("Allow Ctrl ⏎");
      vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
      cleanup();
      show();
      expect(screen.getByRole("button", { name: "Allow" })).toHaveTextContent("Allow ⌘⏎");
    });
  });

  it("hands focus back when it goes away while holding it, and leaves focus alone otherwise", () => {
    const lost = vi.fn();
    const view = render(<ApprovalCard ask={ask()} client={{ send }} onFocusLost={lost} />, { wrapper });
    view.unmount();
    expect(lost).not.toHaveBeenCalled();
    const again = render(<ApprovalCard ask={ask()} client={{ send }} onFocusLost={lost} />, { wrapper });
    screen.getByRole("button", { name: "Allow" }).focus();
    again.unmount();
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("never shows risk levels, undo claims, a task-wide allow or Revoke (AC3.3)", async () => {
    for (const lang of ["en", "th"]) {
      await i18n.changeLanguage(lang);
      for (const kind of ["command", "file", "web", "connector", "other"] as const) {
        const view = show(ask({ kind }));
        await userEvent.click(screen.getByRole("button", { name: lang === "en" ? "Show the actual command" : "ดูคำสั่งจริง" }));
        expect(document.body.textContent).not.toMatch(
          /risk|undo|undone|permanent|for this task|revoke|ความเสี่ยง|ย้อนกลับ|ถาวร|ตลอดงานนี้|เพิกถอน/i);
        expect(screen.getAllByRole("button")).toHaveLength(3);
        view.unmount();
      }
    }
  });
});
