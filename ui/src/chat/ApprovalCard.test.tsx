import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore, type ApprovalAsk } from "../bridge/store";
import { ACTION_HEAD, ACTION_LIMIT, ACTION_TAIL, ARMING_MS, ApprovalCard, SHOW_APPROVAL_DETAILS, actionView } from "./ApprovalCard";

const store = createTaskStore();
const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={store}>{children}</TaskOwner>;
const send = vi.fn<(command: object) => boolean>(() => true);
const ask = (over: Partial<ApprovalAsk> = {}): ApprovalAsk => ({ id: "a1", kind: "command", action: "mkdir -p 2026-01", masked: true, ...over });
/** The store side of a live ask: a running turn holding the card and its nonce, as `approval_asked` leaves it. */
const seed = (...asks: ApprovalAsk[]) => store.setState({
  connection: "open", running: true, asks, pendingApprovals: asks.map((a) => a.id),
  approvalNonces: new Map(asks.map((a) => [a.id, `n-${a.id}`])),
});
type Opts = { showDetails?: boolean; armingMs?: number; index?: number; total?: number };
/** Renders one card. `showDetails` is left to the component's own default (SHOW_APPROVAL_DETAILS) unless given. */
const show = (a: ApprovalAsk = ask(), { armingMs = 0, ...opts }: Opts = {}) => {
  if (!store.getState().asks.some((x) => x.id === a.id)) seed(a);
  return render(<ApprovalCard ask={a} client={{ send }} armingMs={armingMs} {...opts} />, { wrapper });
};
/** Disclosure tests always ask for details, so they hold whatever SHOW_APPROVAL_DETAILS ships as. */
const withDetails = (a: ApprovalAsk = ask(), opts: Opts = {}) => show(a, { ...opts, showDetails: true });
const reply = (decision: string, id = "a1") => ({ type: "approval_reply", id, nonce: `n-${id}`, decision });
const char = (code: number) => String.fromCharCode(code);

beforeEach(async () => {
  await i18n.changeLanguage("en");
  send.mockClear();
  store.setState(store.getInitialState(), true);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("ApprovalCard", () => {
  it("offers the details control by default exactly when SHOW_APPROVAL_DETAILS is on (Q1 = B; off is fallback F1)", () => {
    show();
    expect(screen.queryByRole("button", { name: "Show the actual command" }) !== null).toBe(SHOW_APPROVAL_DETAILS);
  });

  it.each([
    ["command", "chela wants to run a command"],
    ["file", "chela wants to change a file"],
    ["web", "chela wants to open a web page"],
    ["agent", "chela wants to work with another agent"],
    ["connector", "chela wants to use a connected service"],
    ["other", "chela wants to take an action"],
  ] as const)("titles a %s ask in plain words", (kind, title) => {
    show(ask({ kind }));
    expect(screen.getByRole("group", { name: title })).toBeInTheDocument();
    expect(screen.getByText("Needs your OK")).toBeInTheDocument();
  });

  it.each([
    ["command", "Runs a command on this computer"],
    ["file", "Changes or creates a file"],
    ["web", "Sends data off this computer"],
    ["agent", "Talks to another chela agent"],
    ["connector", "Uses a connector"],
    ["other", "chela wants to do something that needs your OK"],
  ] as const)("gives a %s ask its fixed caution line (D6), and every kind the same low card style", (kind, caution) => {
    show(ask({ kind }));
    expect(screen.getByText(caution)).toBeInTheDocument();
    const card = screen.getByRole("group");
    expect(card).toHaveClass("border-warn/[var(--signal-border-opacity)]", "bg-warn/[var(--tint)]", "rounded-xl");
    expect(card.className).not.toMatch(/bad|red/);
  });

  it("says how Deny and Stop differ", () => {
    show();
    expect(screen.getByText("Deny skips only this step, and chela may keep working. Stop ends the whole reply.")).toBeInTheDocument();
  });

  it("says which of several open asks this is, in the group's name", () => {
    show(ask(), { index: 1, total: 3 });
    expect(screen.getByRole("group", { name: "chela wants to run a command 1 of 3" })).toBeInTheDocument();
    cleanup();
    show();
    expect(screen.queryByText(/of \d/)).toBeNull();
  });

  describe("details (Q1 = A: masked or unmasked, behind the disclosure)", () => {
    it("keeps the action out of the page until Show, then shows it as text in a pre, with the masking note", async () => {
      withDetails();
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
      expect(screen.getByText("chela hides secrets, such as passwords and keys, in this text.")).toBeInTheDocument();
      expect(screen.queryByText("This is the exact command chela asked to run.")).toBeNull();
      await userEvent.click(hide);
      expect(document.body.textContent).not.toContain("mkdir");
    });

    it("shows an unmasked action behind Show, whole, in pre/bdi, with the raw note; reason and tool never appear", async () => {
      // The card is handed extra reason/tool fields on purpose: it must never render them.
      withDetails(Object.assign(ask({ masked: false, action: "ls -la" }), { reason: "R-SECRET", tool: "T-SECRET" }));
      expect(document.body.textContent).not.toContain("ls -la");
      await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
      const pre = screen.getByText("ls -la").closest("pre");
      expect(pre).not.toBeNull();
      expect(screen.getByText("ls -la").closest("bdi")).toHaveAttribute("dir", "ltr");
      expect(screen.getByText("This is the exact command chela asked to run.")).toBeInTheDocument();
      expect(screen.queryByText(/hides secrets/)).toBeNull();
      expect(document.body.textContent).not.toMatch(/R-SECRET|T-SECRET/);
      expect(screen.getByRole("button", { name: "Allow" })).toHaveAttribute("aria-keyshortcuts");
    });

    it("an unmasked action with a bidi override or newline is withheld whole: its text never reaches the page", async () => {
      for (const action of ["rm\u202ex", "ls\nrm -rf ~"]) {
        const { unmount } = withDetails(ask({ masked: false, action }));
        await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
        expect(document.body.textContent).not.toMatch(/\u202e|rm -rf/);
        expect(document.querySelector("pre")).toBeNull();
        unmount();
        store.setState(store.getInitialState(), true);
      }
    });

    it("renders markup in the action as plain text", async () => {
      withDetails(ask({ action: "<img src=x onerror=alert(1)>" }));
      await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
      expect(document.querySelector("img")).toBeNull();
      expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
    });

    it.each([
      ["a bidi override", `rm${char(0x202e)}x`],
      ["a bell", `a${char(7)}b`],
      ["a zero-width space", `zero${char(0x200b)}width`],
      ["a newline", "ls\nrm -rf ~"],
      ["a carriage return", "ls\rrm -rf ~"],
      ["a tab", "ls\trm"],
      ["a line separator", `ls${char(0x2028)}rm`],
      ["a paragraph separator", `ls${char(0x2029)}rm`],
      ["a no-break space", `rm -rf /${char(0xa0)}tmp`],
      ["a Hangul filler", `rm${char(0x3164)}x`],
      ["a blank Braille glyph", `rm${char(0x2800)}x`],
      ["a variation selector (default ignorable)", `rm${char(0xfe0f)}x`],
      ["a combining grapheme joiner (default ignorable)", `rm${char(0x034f)}x`],
      ["a Mongolian free variation selector (default ignorable)", `rm${char(0x180b)}x`],
    ])("withholds an action with %s, and steers to Deny before it is opened", async (_name, action) => {
      withDetails(ask({ action }));
      expect(screen.getByText(/can't be shown safely\. If you're not sure, choose Deny\./)).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
      expect(document.querySelector("pre")).toBeNull();
      expect(document.body.textContent).not.toContain("rm");
      // Allow is a deliberate click only: no shortcut, and the warning describes it.
      const allow = screen.getByRole("button", { name: "Allow" });
      expect(allow).not.toHaveAttribute("aria-keyshortcuts");
      expect(allow).toHaveAccessibleDescription(/can't be shown safely/);
    });

    it("shows the head and the tail of a long action with how many characters are hidden between them", async () => {
      const action = "h".repeat(ACTION_HEAD) + "m".repeat(500) + "t".repeat(ACTION_TAIL);
      withDetails(ask({ action }));
      expect(screen.getByText("Part of this command can't be shown here. If you're not sure, choose Deny.")).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
      const pres = [...document.querySelectorAll("pre")].map((p) => p.textContent);
      expect(pres).toEqual(["h".repeat(ACTION_HEAD), "t".repeat(ACTION_TAIL)]);
      expect(screen.getByText("… 500 characters hidden here …")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Allow" })).not.toHaveAttribute("aria-keyshortcuts");
    });

    it("counts characters, not UTF-16 units, so an emoji is never split", () => {
      expect(actionView("📷".repeat(ACTION_LIMIT))).toEqual({ kind: "whole", text: "📷".repeat(ACTION_LIMIT) });
      const cut = actionView("📷".repeat(ACTION_LIMIT + 1));
      expect(cut).toMatchObject({ kind: "cut", hidden: 1 });
    });

    it("shows a whole action at exactly the limit, with no hidden line and the shortcut kept", async () => {
      withDetails(ask({ action: "x".repeat(ACTION_LIMIT) }));
      await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
      expect(document.querySelector("pre")!.textContent).toHaveLength(ACTION_LIMIT);
      expect(screen.queryByText(/hidden here/)).toBeNull();
      expect(screen.getByRole("button", { name: "Allow" })).toHaveAttribute("aria-keyshortcuts", "Meta+Enter Control+Enter");
    });

    it("F1 (showDetails=false): no details control, no 'can't show the details' note, no action text anywhere, buttons intact", () => {
      show(ask(), { showDetails: false });
      show(ask({ id: "a2", masked: false }), { showDetails: false });
      expect(screen.queryByRole("button", { name: /actual command/i })).toBeNull();
      expect(screen.queryByText(/can't show the details/)).toBeNull();
      expect(document.body.textContent).not.toContain("mkdir");
      expect(screen.getAllByRole("button", { name: "Allow" })).toHaveLength(2);
    });

    it("offers no details control for a blank action", () => {
      withDetails(ask({ action: "  " }));
      expect(screen.queryByRole("button", { name: /actual command/i })).toBeNull();
    });
  });

  it("Allow sends exactly the once reply, bound to the card's nonce, disables the buttons and Show, and says sending", async () => {
    withDetails();
    expect(screen.getByRole("heading", { level: 3 })).toBeVisible();
    expect(screen.queryByRole("status")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(send.mock.calls).toEqual([[reply("once")]]);
    expect(store.getState().answering).toBe("a1");
    // aria-disabled, not disabled: the pressed button keeps focus while the answer is on its way.
    expect(screen.getByRole("button", { name: "Allow" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Deny" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Allow" })).toHaveFocus();
    const toggle = screen.getByRole("button", { name: "Show the actual command" });
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Sending your answer…")).toBeVisible();
    // A second press while sending sends nothing more (AC3.4: once).
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    await userEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("Deny sends reject", async () => {
    show();
    await userEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(send.mock.calls).toEqual([[reply("reject")]]);
  });

  it("sends nothing once the card's ask is gone from the store (a late click)", async () => {
    show();
    act(() => store.setState({ approvalNonces: new Map() }));
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(send).not.toHaveBeenCalled();
  });

  it("a send that returns false shows approval_not_sent and stays answerable", async () => {
    send.mockReturnValueOnce(false);
    show();
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(store.getState().error).toBe("approval_not_sent");
    expect(screen.getByRole("button", { name: "Allow" })).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByText("Sending your answer…")).toBeNull();
  });

  it.each(["unknown_approval", "bad_decision", "stale_approval"])("a bridge %s refusal re-enables, and a second refusal does too", async (code) => {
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

  it("another card's answer in flight never disables this card", () => {
    seed(ask(), ask({ id: "a2" }));
    store.getState().noteAnswer("a2");
    show();
    expect(screen.getByRole("button", { name: "Allow" })).not.toHaveAttribute("aria-disabled");
  });

  it("after Stop reached the bridge, the card sends nothing and says it is waiting for chela to stop", async () => {
    show();
    act(() => store.getState().noteStop());
    expect(screen.getByRole("button", { name: "Allow" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Deny" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("You pressed Stop. Waiting for chela to stop…")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    screen.getByRole("button", { name: "Deny" }).focus();
    await userEvent.keyboard("{Escape}");
    expect(send).not.toHaveBeenCalled();
  });

  describe("arming (#251: a double-click must not answer the next card unread)", () => {
    it(`ignores clicks and keys for ${ARMING_MS} ms after it appears, without looking disabled`, async () => {
      vi.useFakeTimers();
      show(ask(), { armingMs: ARMING_MS });
      const allow = screen.getByRole("button", { name: "Allow" });
      expect(allow).not.toHaveAttribute("aria-disabled");
      fireEvent.click(allow);
      fireEvent.keyDown(screen.getByRole("button", { name: "Deny" }), { key: "Escape" });
      act(() => { vi.advanceTimersByTime(ARMING_MS - 1); });
      fireEvent.click(allow);
      expect(send).not.toHaveBeenCalled();
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.getByRole("group")).toHaveAttribute("data-armed");
      fireEvent.click(allow);
      expect(send.mock.calls).toEqual([[reply("once")]]);
    });

    it("arms again for the next ask: a new card (keyed by id) starts unarmed", () => {
      vi.useFakeTimers();
      seed(ask(), ask({ id: "a2" }));
      const view = render(<ApprovalCard key="a1" ask={ask()} client={{ send }} />, { wrapper });
      act(() => { vi.advanceTimersByTime(ARMING_MS); });
      fireEvent.click(screen.getByRole("button", { name: "Allow" }));
      expect(send).toHaveBeenCalledTimes(1);
      view.rerender(<ApprovalCard key="a2" ask={ask({ id: "a2" })} client={{ send }} />);
      fireEvent.click(screen.getByRole("button", { name: "Allow" }));
      expect(send).toHaveBeenCalledTimes(1);
      act(() => { vi.advanceTimersByTime(ARMING_MS); });
      fireEvent.click(screen.getByRole("button", { name: "Allow" }));
      expect(send.mock.calls[1]).toEqual([reply("once", "a2")]);
    });
  });

  it("takes no focus and has no autofocus", () => {
    show();
    expect(document.body).toHaveFocus();
    expect(document.querySelector("[autofocus]")).toBeNull();
  });

  it("renders in Thai", async () => {
    await i18n.changeLanguage("th");
    withDetails(ask({ kind: "file" }));
    expect(screen.getByRole("group", { name: "chela ขอแก้ไขไฟล์" })).toBeInTheDocument();
    expect(screen.getByText("แก้ไขหรือสร้างไฟล์")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "ดูคำสั่งจริง" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "อนุญาต" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "ไม่อนุญาต" })).toBeInTheDocument();
    expect(screen.getByText("รอคุณอนุญาต")).toBeInTheDocument();
  });

  it("writes nothing from the ask to the console", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    withDetails(ask({ action: "secret-action-text" }));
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

    // ⌘⏎ / Ctrl+⏎ allow only when the whole action is on screen (details open); with details closed or off, the
    // same keys send nothing and Esc still denies.
    it.each([
      ["{Control>}{Enter}{/Control}", SHOW_APPROVAL_DETAILS ? "once" : null],
      ["{Meta>}{Enter}{/Meta}", SHOW_APPROVAL_DETAILS ? "once" : null],
      ["{Escape}", "reject"],
    ] as const)("%s on a focused card control sends %s once", async (keys, decision) => {
      show();
      if (SHOW_APPROVAL_DETAILS) await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
      screen.getByRole("button", { name: "Deny" }).focus();
      await userEvent.keyboard(keys);
      await userEvent.keyboard(keys);
      expect(send.mock.calls).toEqual(decision === null ? [] : [[reply(decision)]]);
    });

    it("Tab reaches every control in order, and Enter / Space on a focused button answer", async () => {
      withDetails();
      await userEvent.tab();
      expect(screen.getByRole("button", { name: "Show the actual command" })).toHaveFocus();
      await userEvent.keyboard("{Enter}");
      expect(screen.getByRole("button", { name: "Hide the actual command" })).toHaveFocus();
      await userEvent.tab();
      expect(screen.getByRole("button", { name: "Allow" })).toHaveFocus();
      await userEvent.tab();
      expect(screen.getByRole("button", { name: "Deny" })).toHaveFocus();
      await userEvent.keyboard(" ");
      expect(send.mock.calls).toEqual([[reply("reject")]]);
    });

    it.each([
      ["withheld (multi-line)", ask({ action: "ls\nrm -rf ~" }), true, /can't be shown safely/],
      ["cut (head and tail)", ask({ action: "x".repeat(ACTION_LIMIT + 1) }), true, /Part of this command/],
      ["unmasked multi-line", ask({ masked: false, action: "ls\nrm -rf ~" }), true, /can't be shown safely/],
      ["unmasked cut", ask({ masked: false, action: "x".repeat(ACTION_LIMIT + 1) }), true, /Part of this command/],
      ["blank", ask({ action: "  " }), true, /doesn't show what chela will do/],
      ["F1 fallback (showDetails=false)", ask(), false, /doesn't show what chela will do/],
    ] as const)("%s: no ⌘⏎ (handler, aria-keyshortcuts, hint), Allow is click-only and described by the Deny line", async (_name, a, details, line) => {
      show(a, { showDetails: details });
      const allow = screen.getByRole("button", { name: "Allow" });
      expect(screen.getByText(line)).toHaveClass("text-warn");
      expect(allow).not.toHaveAttribute("aria-keyshortcuts");
      expect(allow).toHaveAccessibleDescription(line);
      expect(allow.querySelector("kbd")).toBeNull();
      screen.getByRole("button", { name: "Deny" }).focus();
      await userEvent.keyboard("{Control>}{Enter}{/Control}");
      await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
      expect(send).not.toHaveBeenCalled();
      await userEvent.click(allow);
      expect(send.mock.calls).toEqual([[reply("once")]]);
    });

    it("⌘⏎ does not allow an action that can't be shown in full; Esc still denies", async () => {
      withDetails(ask({ action: "ls\nrm -rf ~" }));
      screen.getByRole("button", { name: "Deny" }).focus();
      await userEvent.keyboard("{Control>}{Enter}{/Control}");
      await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
      expect(send).not.toHaveBeenCalled();
      await userEvent.keyboard("{Escape}");
      expect(send.mock.calls).toEqual([[reply("reject")]]);
    });

    it.each(["{Control>}{Enter}{/Control}", "{Meta>}{Enter}{/Meta}", "{Escape}"])("%s outside the card (the composer) does nothing and moves no focus", async (keys) => {
      show();
      const input = outside();
      input.focus();
      await userEvent.keyboard(keys);
      expect(send).not.toHaveBeenCalled();
      expect(input).toHaveFocus();
    });

    it.each([
      ["Shift+Enter", { key: "Enter", shiftKey: true }],
      ["Alt+Enter", { key: "Enter", altKey: true }],
      ["Ctrl+Alt+Enter", { key: "Enter", ctrlKey: true, altKey: true }],
      ["Shift+Esc", { key: "Escape", shiftKey: true }],
      ["Ctrl+Esc", { key: "Escape", ctrlKey: true }],
      ["a", { key: "a" }],
    ])("%s inside the card is not a shortcut", (_name, init) => {
      show();
      const deny = screen.getByRole("button", { name: "Deny" });
      deny.focus();
      fireEvent.keyDown(deny, init);
      expect(send).not.toHaveBeenCalled();
    });

    it("ignores Esc and ⌘⏎ while an IME is composing", () => {
      show();
      const deny = screen.getByRole("button", { name: "Deny" });
      deny.focus();
      // Both signals, for both shortcuts: Chromium sets isComposing; WebKit (WKWebView) ends the composition first and
      // leaves only keyCode 229 (F20).
      fireEvent.keyDown(deny, { key: "Escape", isComposing: true });
      fireEvent.keyDown(deny, { key: "Escape", keyCode: 229 });
      fireEvent.keyDown(deny, { key: "Enter", ctrlKey: true, isComposing: true });
      fireEvent.keyDown(deny, { key: "Enter", metaKey: true, isComposing: true });
      fireEvent.keyDown(deny, { key: "Enter", ctrlKey: true, keyCode: 229 });
      fireEvent.keyDown(deny, { key: "Enter", metaKey: true, keyCode: 229 });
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

    it("closed details: Allow has no shortcut (aria-keyshortcuts, hint, ⌘⏎); after Show the shortcut works", async () => {
      withDetails();
      const allow = screen.getByRole("button", { name: "Allow" });
      expect(allow).not.toHaveAttribute("aria-keyshortcuts");
      expect(allow.querySelector("kbd")).toBeNull();
      screen.getByRole("button", { name: "Deny" }).focus();
      await userEvent.keyboard("{Control>}{Enter}{/Control}");
      await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
      expect(send).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
      expect(allow).toHaveAttribute("aria-keyshortcuts", "Meta+Enter Control+Enter");
      expect(allow.querySelector("kbd")).not.toBeNull();
      screen.getByRole("button", { name: "Deny" }).focus();
      await userEvent.keyboard("{Control>}{Enter}{/Control}");
      expect(send.mock.calls).toEqual([[reply("once")]]);
    });

    it("closed details: clicking Allow still answers", async () => {
      withDetails();
      await userEvent.click(screen.getByRole("button", { name: "Allow" }));
      expect(send.mock.calls).toEqual([[reply("once")]]);
    });

    it("names the shortcuts for assistive tech and shows this platform's keys", async () => {
      show();
      if (SHOW_APPROVAL_DETAILS) await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
      expect(screen.getByRole("button", { name: "Allow" })).toHaveAttribute("aria-keyshortcuts", "Meta+Enter Control+Enter");
      expect(screen.getByRole("button", { name: "Deny" })).toHaveAttribute("aria-keyshortcuts", "Escape");
      // jsdom reports no Mac platform: Linux is where chela asks, so Ctrl.
      expect(screen.getByRole("button", { name: "Allow" })).toHaveTextContent("Allow Ctrl ⏎");
      vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
      cleanup();
      show();
      if (SHOW_APPROVAL_DETAILS) await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
      expect(screen.getByRole("button", { name: "Allow" })).toHaveTextContent("Allow ⌘⏎");
    });
  });

  it("hands focus back when it goes away while holding it, and leaves focus alone otherwise", () => {
    const lost = vi.fn();
    seed(ask());
    const view = render(<ApprovalCard ask={ask()} client={{ send }} onFocusLost={lost} />, { wrapper });
    view.unmount();
    expect(lost).not.toHaveBeenCalled();
    const again = render(<ApprovalCard ask={ask()} client={{ send }} onFocusLost={lost} />, { wrapper });
    screen.getByRole("button", { name: "Allow" }).focus();
    again.unmount();
    expect(lost).toHaveBeenCalledTimes(1);
  });

  const asking = (over: object = {}) => store.setState({ taskInfo: { folder: "/w", sandbox: "workspace-write", model: null, provider: "other", skills: null, connectors: null, confined: true, askCommands: true, ...over } });
  const limit = () => document.querySelector("[data-approval-limit]");

  it.each([
    ["workspace-write", "Even if you allow a command, it can't use the internet or change files outside the folder."],
    ["read-only", "Even if you allow a command, it can't use the internet or change any files."],
  ])("says what an allowed command still cannot do under %s", (sandbox, text) => {
    asking({ sandbox });
    show();
    expect(limit()).toHaveTextContent(text);
  });

  it.each([
    ["a task without the switch", { askCommands: undefined }],
    ["a task not kept to its folder", { confined: false }],
    ["full access", { sandbox: "danger-full-access" }],
    ["an unknown level", { sandbox: null }],
  ])("claims no limit for %s", (_name, over) => {
    asking(over);
    show();
    expect(limit()).toBeNull();
  });

  it("claims no limit for a request that is not a command", () => {
    asking();
    show(ask({ kind: "web" }));
    expect(limit()).toBeNull();
  });

  it("never shows risk levels, undo claims, a task-wide allow or Revoke (AC3.3)", async () => {
    for (const lang of ["en", "th"]) {
      await i18n.changeLanguage(lang);
      for (const kind of ["command", "file", "web", "agent", "connector", "other"] as const) {
        for (const masked of [true, false]) {
          const view = show(ask({ kind, masked }));
          const toggle = screen.queryByRole("button", { name: lang === "en" ? "Show the actual command" : "ดูคำสั่งจริง" });
          if (toggle) await userEvent.click(toggle);
          expect(document.body.textContent).not.toMatch(
            /risk|undo|undone|permanent|for this task|revoke|ความเสี่ยง|ย้อนกลับ|ถาวร|ตลอดงานนี้|เพิกถอน/i);
          expect(screen.getAllByRole("button")).toHaveLength(toggle ? 3 : 2);
          view.unmount();
        }
      }
    }
  });
});
