import type { ReactNode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore } from "../bridge/store";
import en from "../i18n/en.json";
import { SkillsChip } from "../layout/Composer";
import { TaskModelLabel } from "../layout/ModelChip";
import { a11yViolations } from "../test/axe";
import { Chat } from "./Chat";

// #467: the streamed reply, the tool steps, the Copy row, status by exception and the skill list, driven by events only.
const useStore = createTaskStore();
const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={useStore}>{children}</TaskOwner>;
const client = { send: vi.fn(() => true), retry: vi.fn() };
const apply = (event: Parameters<ReturnType<typeof useStore.getState>["apply"]>[0]) => act(() => useStore.getState().apply(event));
const start = () => apply({ type: "turn_started" });
const end = () => apply({ type: "turn_ended", stop_reason: "done" });
const SKILLS = {
  items: [
    { name: "review", source: "project_skills" as const },
    { name: "revert-file", source: "project_skills" as const },
    { name: "pr-review", source: "project_commands" as const },
    { name: "plan", source: "other" as const },
  ],
  hidden: 0,
};
const taskInfo = (skillList: typeof SKILLS | null = SKILLS, skillPrompts = true, provider: "chatgpt" | "claude_code" = "chatgpt", skillsOnClaudeCode = false) => apply({
  type: "task_info", folder: "~/shop", sandbox: null, model: provider === "claude_code" ? "claude-sonnet-5" : "gpt-6.2-sol", provider, skills: 4, connectors: 0, confined: true,
  ...(skillList && { skill_list: skillList }), ...(skillPrompts && { skill_prompts: true as const }),
  ...(skillsOnClaudeCode && { skills_on_claude_code: true as const }),
});
const reduceMotion = (reduce: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({
  matches: reduce && query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false,
}));

beforeEach(async () => {
  await i18n.changeLanguage("en");
  client.send.mockClear();
  useStore.setState(useStore.getInitialState(), true);
  useStore.getState().setConnection("open");
  reduceMotion(true);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("streamed reply", () => {
  it("shows the preview line by line under reduced motion, never past what chela sent", () => {
    render(<Chat client={client} />, { wrapper });
    start();
    apply({ type: "text_delta", text: "first line\nsecond li" });
    expect(screen.getByText("first line", { exact: false })).toBeInTheDocument();
    expect(screen.queryByText(/second li/)).toBeNull();
    apply({ type: "text_delta", text: "ne\n" });
    expect(screen.getByText(/second line/)).toBeInTheDocument();
  });

  it("the authoritative message replaces the preview, and a reset removes it", async () => {
    render(<Chat client={client} />, { wrapper });
    start();
    apply({ type: "text_delta", text: "draft wording\n" });
    expect(screen.getByText(/draft wording/)).toBeInTheDocument();
    apply({ type: "text_delta_reset" });
    expect(screen.queryByText(/draft wording/)).toBeNull();
    apply({ type: "text_delta", text: "draft again\n" });
    apply({ type: "text", text: "Final wording" });
    expect(await screen.findByText("Final wording")).toBeInTheDocument();
    expect(screen.queryByText(/draft again/)).toBeNull();
  });

  it("T-U6: a chela that sends no deltas shows the whole reply at once", async () => {
    render(<Chat client={client} />, { wrapper });
    start();
    apply({ type: "text", text: "All at once" });
    expect(await screen.findByText("All at once")).toBeInTheDocument();
    expect(document.querySelector(".chela-caret")).toBeNull();
  });

  it("an interrupted turn keeps the preview through reset and marks the reply incomplete", async () => {
    render(<Chat client={client} />, { wrapper });
    start();
    apply({ type: "text_delta", text: "half a thought\n" });
    fireEvent.click(screen.getByRole("button", { name: en["chat.interrupt"] }));
    expect(client.send).toHaveBeenCalledWith({ type: "interrupt" });
    apply({ type: "text_delta_reset" });
    expect(screen.getByText(/half a thought/)).toBeInTheDocument();
    apply({ type: "turn_ended", stop_reason: "interrupted" });
    expect(await screen.findByText("half a thought")).toBeInTheDocument();
    expect(screen.getByText(en["chat.incomplete"])).toBeInTheDocument();
    expect(screen.queryByText(en["chat.incomplete_empty"])).toBeNull();
  });

  it("an interrupted turn with no delta still says no reply", () => {
    render(<Chat client={client} />, { wrapper });
    start();
    apply({ type: "turn_ended", stop_reason: "interrupted" });
    expect(screen.getByText(en["chat.incomplete_empty"])).toBeInTheDocument();
  });

  it("the preview is never inside a live region, so no word is read out as it arrives", () => {
    render(<Chat client={client} />, { wrapper });
    start();
    apply({ type: "text_delta", text: "streaming words\n" });
    const node = screen.getByText(/streaming words/);
    expect(node.closest('[role="status"], [role="alert"], [aria-live="polite"], [aria-live="assertive"]')).toBeNull();
    expect(screen.getByRole("log")).toHaveAttribute("aria-live", "off");
  });
});

describe("tool steps in the chat", () => {
  it("shows the steps above the reply, then one 'Worked for' row that opens them again", async () => {
    const u = userEvent.setup();
    render(<Chat client={client} />, { wrapper });
    start();
    apply({ type: "tool_started", id: "a", name: "read_file", detail: { kind: "read", subject: "sales.xlsx" } });
    expect(document.querySelector("[data-turn-status]")).toHaveTextContent(/Reading sales.xlsx… \d+s/);
    expect(screen.getByRole("listitem")).toHaveTextContent("Reading sales.xlsx");
    apply({ type: "tool_finished", id: "a", ok: true, code: "ok" });
    apply({ type: "text", text: "Done reading." });
    expect(await screen.findByText("Done reading.")).toBeInTheDocument();
    expect(document.querySelector("[data-turn-status]")).toBeNull();
    const row = screen.getByRole("listitem");
    expect(row).toHaveTextContent("Read sales.xlsx");
    expect(row.compareDocumentPosition(screen.getByText("Done reading.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    end();
    const summary = screen.getByRole("button", { name: /Worked for/ });
    expect(summary).toHaveTextContent("1 step");
    expect(screen.queryByRole("listitem")).toBeNull();
    await u.click(summary);
    expect(screen.getByRole("listitem")).toHaveTextContent("Read sales.xlsx");
  });

  it("after a refused message the earlier turn's summary stays under its own reply, never under the refused bubble", () => {
    render(<Chat client={client} />, { wrapper });
    useStore.getState().addUser("first question");
    start();
    apply({ type: "tool_started", id: "a", name: "read_file", detail: { kind: "read", subject: "sales.xlsx" } });
    apply({ type: "tool_finished", id: "a", ok: true, code: "ok" });
    apply({ type: "text", text: "First answer." });
    end();
    const reply = screen.getByText("First answer.");
    const before = screen.getByRole("button", { name: /Worked for/ });
    expect(before.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The next message is refused before any turn: its bubble is added, then chela's error arrives.
    act(() => { useStore.getState().addUser("/nope refused"); });
    apply({ type: "error", code: "unknown_skill" });
    const refused = screen.getByText("/nope refused");
    const summaries = screen.getAllByRole("button", { name: /Worked for/ });
    expect(summaries).toHaveLength(1);
    // Still above its own reply, and before the refused bubble.
    expect(summaries[0]!.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(summaries[0]!.compareDocumentPosition(refused) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(reply.compareDocumentPosition(refused) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("a summary with no reply drawn for it still shows once, under the last message", () => {
    render(<Chat client={client} />, { wrapper });
    useStore.getState().addUser("hello");
    start();
    apply({ type: "earlier_steps", steps: 5, failed: 0 });
    end();
    act(() => { useStore.getState().addUser("another"); });
    expect(screen.getAllByRole("button", { name: /Worked for/ })).toHaveLength(1);
  });

  it("a turn with steps and no text still shows its bubble when the turn ends", () => {
    render(<Chat client={client} />, { wrapper });
    start();
    apply({ type: "tool_started", id: "a", name: "bash" });
    apply({ type: "turn_ended", stop_reason: "done" });
    expect(screen.getByRole("button", { name: /Worked for/ })).toBeInTheDocument();
  });
});

describe("approval arrives and stopping", () => {
  it("does not pull a reader who was further up down when an approval arrives and the layout changes", () => {
    const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 600, width: 600, height: bottom - top, x: 0, y: top, toJSON: () => ({}) });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-approval-card") ? rect(100, 580) : rect(0, 0);
    });
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    render(<Chat client={client} />, { wrapper });
    const log = screen.getByRole("log") as HTMLElement;
    let top = 0;
    const sizes = () => (log.querySelector("[data-approval-card]") ? { scrollHeight: 800, clientHeight: 800 } : { scrollHeight: 500, clientHeight: 200 });
    Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => sizes().scrollHeight });
    Object.defineProperty(log, "clientHeight", { configurable: true, get: () => sizes().clientHeight });
    Object.defineProperty(log, "scrollTop", { configurable: true, get: () => top, set: (value: number) => { top = value; } });
    act(() => {
      const s = useStore.getState();
      s.apply({ type: "turn_started" });
      s.apply({ type: "approval_asked", id: "a1", nonce: "n-a1", tool: "edit_file", action: "change a file", action_masked: true, reason: "r" });
    });
    act(() => { for (const callback of frames.splice(0)) callback(0); });
    expect(screen.getByRole("group")).toBeInTheDocument();
    // The card keeps no bottom margin of its own, so the room kept for "Jump to latest" does not lift a long command out of view.
    expect(document.querySelector("[data-approval-card]")).not.toHaveClass("mb-4");
    expect(top).toBe(0);
  });

  it("shows Stopping… at once after Stop until the turn ends, announced once", () => {
    render(<Chat client={client} />, { wrapper });
    act(() => useStore.getState().apply({ type: "turn_started" }));
    fireEvent.click(screen.getByRole("button", { name: en["chat.interrupt"] }));
    const stopping = screen.getByText(en["chat.stopping"]);
    expect(stopping).toBeVisible();
    expect(stopping).toHaveAttribute("role", "status");
    expect(screen.getAllByText(en["chat.stopping"])).toHaveLength(1);
    act(() => useStore.getState().apply({ type: "turn_ended", stop_reason: "interrupted" }));
    expect(screen.queryByText(en["chat.stopping"])).toBeNull();
    expect(screen.getByText(en["chat.stopped_by_you"])).toHaveAttribute("role", "status");
  });
});

describe("a repeated message that chela skips", () => {
  it("says so in one fixed line after the bubble, and the next message clears it", () => {
    render(<Chat client={client} />, { wrapper });
    act(() => { useStore.getState().addUser("yes"); });
    apply({ type: "turn_ended", stop_reason: "duplicate_skipped" });
    const line = screen.getByText(en["error.duplicate_skipped"]);
    expect(line).toHaveAttribute("role", "status");
    expect(screen.getByText("yes").compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // No reply bubble and no "incomplete" mark: nothing ran.
    expect(screen.queryByText(en["chat.incomplete_empty"])).toBeNull();
    act(() => { useStore.getState().addUser("yes, please"); });
    expect(screen.queryByText(en["error.duplicate_skipped"])).toBeNull();
  });
});

describe("a helper's model in the real card", () => {
  it("reads by name when the app lists it, as sent when it does not, and a dash only with no id", async () => {
    const u = userEvent.setup();
    render(<Chat client={client} />, { wrapper });
    taskInfo();
    start();
    const helper = (n: number, model: string | null) => {
      apply({ type: "tool_started", id: `a${n}`, name: "agent", detail: { kind: "agent" } });
      apply({ type: "helper_started", helper: n, kind: "explore", model, step: `a${n}`, description: `Helper ${n}` });
    };
    helper(0, "gpt-6.2-sol");
    helper(1, "agent/not-listed-model-7");
    helper(2, null);
    end();
    await u.click(screen.getByRole("button", { name: /Worked for/ }));
    for (const card of screen.getAllByRole("button", { name: /Explore helper/ })) await u.click(card);
    const rows = screen.getAllByText("Model").map((el) => el.nextElementSibling as HTMLElement);
    expect(rows.map((r) => r.textContent)).toEqual(["gpt-6.2-sol", "agent/not-listed-model-7", "—"]);
    expect(rows[1]!.querySelector("[data-helper-model]")).toHaveAttribute("title", "agent/not-listed-model-7");
    expect(rows[2]!.querySelector("[data-helper-model]")).not.toHaveAttribute("title");
  });
});

describe("Copy row", () => {
  it("is out until the reply is finished, then copies the authoritative reply only", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    render(<Chat client={client} />, { wrapper });
    start();
    apply({ type: "text", text: "Whole reply" });
    apply({ type: "text_delta", text: "unconfirmed preview\n" });
    expect(screen.queryByRole("button", { name: en["copy.reply_label"] })).toBeNull();
    end();
    const copy = screen.getByRole("button", { name: en["copy.reply_label"] });
    // Hidden until the pointer or focus is on the reply, but never out of the tab order.
    expect(copy.closest("[data-reply-actions]")).toHaveClass("opacity-0", "group-focus-within:opacity-100", "group-hover:opacity-100");
    copy.focus();
    expect(copy).toHaveFocus();
    await act(async () => { fireEvent.click(copy); });
    expect(write).toHaveBeenCalledExactlyOnceWith("Whole reply");
    expect(copy).toHaveAccessibleName(en["copy.copied"]);
  });

  it("has no Copy for an empty reply", () => {
    render(<Chat client={client} />, { wrapper });
    start();
    apply({ type: "tool_started", id: "a", name: "bash" });
    end();
    expect(screen.queryByRole("button", { name: en["copy.reply_label"] })).toBeNull();
  });
});

describe("skill list", () => {
  const chat = () => render(<Chat client={client} bar={<SkillsChip />} />, { wrapper });
  const box = () => screen.getByLabelText("Message to chela") as HTMLTextAreaElement;

  it("Escape pressed elsewhere is not taken by the open list (it is scoped to the list and its box)", async () => {
    const u = userEvent.setup();
    taskInfo();
    render(<><button type="button">elsewhere</button><Chat client={client} bar={<SkillsChip />} /></>, { wrapper });
    await u.type(box(), "/");
    expect(screen.getByRole("listbox", { name: "Skills" })).toBeInTheDocument();
    const other = screen.getByRole("button", { name: "elsewhere" });
    other.focus();
    await u.keyboard("{Escape}");
    expect(screen.getByRole("listbox", { name: "Skills" })).toBeInTheDocument();
    box().focus();
    await u.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("the list closes when the chat is hidden and does not open while it is hidden (a hidden task's panel stays mounted)", async () => {
    const u = userEvent.setup();
    taskInfo();
    const view = render(<Chat client={client} bar={<SkillsChip />} visible />, { wrapper });
    await u.type(box(), "/");
    expect(screen.getByRole("listbox", { name: "Skills" })).toBeInTheDocument();
    view.rerender(<Chat client={client} bar={<SkillsChip />} visible={false} />);
    expect(screen.queryByRole("listbox")).toBeNull();
    view.rerender(<Chat client={client} bar={<SkillsChip />} visible />);
    // Back on screen the draft "/" is still there; the list stays closed until the person types again.
    expect(box()).toHaveValue("/");
    expect(screen.queryByRole("listbox")).toBeNull();
    await u.type(box(), "f");
    expect(screen.getByRole("listbox", { name: "Skills" })).toBeInTheDocument();
  });

  it("leaving the chat drops a pending Show in chat, so it does not fire on a later visit", () => {
    const view = render(<Chat client={client} visible />, { wrapper });
    // No card of that step is on screen, so nothing consumes the request while the chat is shown.
    act(() => useStore.getState().showStep("no-such-step"));
    expect(useStore.getState().showStepRequest).toEqual({ id: "no-such-step", n: 1 });
    view.rerender(<Chat client={client} visible={false} />);
    expect(useStore.getState().showStepRequest).toBeNull();
  });

  it.each([{ name: "isComposing", init: { isComposing: true } }, { name: "keyCode 229", init: { keyCode: 229 } }])("Enter that confirms an input-method choice ($name) neither inserts a skill nor sends", async ({ init }) => {
    const u = userEvent.setup();
    taskInfo();
    chat();
    await u.type(box(), "/");
    expect(screen.getByRole("listbox", { name: "Skills" })).toBeInTheDocument();
    fireEvent.keyDown(box(), { key: "Enter", ...init });
    expect(box()).toHaveValue("/");
    expect(client.send).not.toHaveBeenCalled();
    expect(screen.getByRole("listbox", { name: "Skills" })).toBeInTheDocument();
  });

  it("T-U12: typing / opens the grouped list; typing filters; arrows and Enter insert /name and do not send", async () => {
    const u = userEvent.setup();
    taskInfo();
    chat();
    await u.type(box(), "/");
    const list = screen.getByRole("listbox", { name: "Skills" });
    expect(within(list).getAllByRole("group").map((g) => g.getAttribute("aria-labelledby") && document.getElementById(g.getAttribute("aria-labelledby")!)!.textContent))
      .toEqual(["Project skills", "Project commands", "Other source"]);
    expect(box()).toHaveAttribute("aria-controls", list.id);
    await u.type(box(), "rev");
    expect(within(list).getAllByRole("option").map((o) => o.textContent)).toEqual(["/review", "/revert-file", "/pr-review"]);
    expect(within(list).getAllByRole("option")[0]).toHaveAttribute("aria-selected", "true");
    expect(box()).toHaveAttribute("aria-activedescendant", within(list).getAllByRole("option")[0]!.id);
    await u.keyboard("{ArrowDown}");
    expect(within(list).getAllByRole("option")[1]).toHaveAttribute("aria-selected", "true");
    await u.keyboard("{ArrowUp}{ArrowUp}");
    expect(within(list).getAllByRole("option")[2]).toHaveAttribute("aria-selected", "true");
    await u.keyboard("{Enter}");
    expect(client.send).not.toHaveBeenCalled();
    expect(box()).toHaveValue("/pr-review ");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(box()).toHaveFocus();
    expect(box()).not.toHaveAttribute("aria-controls");
  });

  it("Escape closes the list and keeps the text; the same text does not reopen it until it changes", async () => {
    const u = userEvent.setup();
    taskInfo();
    chat();
    await u.type(box(), "/pl");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    await u.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(box()).toHaveValue("/pl");
    expect(box()).toHaveFocus();
    await u.type(box(), "a");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("a / that is not the first thing in the box, or has a space after it, opens nothing", async () => {
    const u = userEvent.setup();
    taskInfo();
    chat();
    await u.type(box(), "see /review");
    expect(screen.queryByRole("listbox")).toBeNull();
    await u.clear(box());
    await u.type(box(), "/review now");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("with no match the list says so and Enter is a normal send", async () => {
    const u = userEvent.setup();
    taskInfo();
    chat();
    await u.type(box(), "/zzz");
    expect(screen.getByText(en["chat.skills.no_match"])).toBeVisible();
    // M1: the words are in a polite status region (not a role-less <p>), there is no empty listbox, and the box points at nothing missing.
    expect(within(screen.getByRole("dialog", { name: "Skills" })).getByRole("status")).toHaveTextContent(en["chat.skills.no_match"]);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(box()).not.toHaveAttribute("aria-controls");
    expect(box()).not.toHaveAttribute("aria-activedescendant");
    // The arrow / insert hints go; the Escape hint stays.
    expect(screen.queryByText(en["chat.skills.hint_choose"])).toBeNull();
    expect(screen.queryByText(en["chat.skills.hint_insert"])).toBeNull();
    expect(screen.getByText(en["chat.skills.hint_close"])).toBeInTheDocument();
    await u.keyboard("{Enter}");
    expect(client.send).toHaveBeenCalledWith({ type: "prompt", text: "/zzz" });
  });

  it("an older chela that sent no skill names: / is just text and nothing opens", async () => {
    const u = userEvent.setup();
    taskInfo(null);
    chat();
    await u.type(box(), "/");
    expect(screen.queryByRole("listbox")).toBeNull();
    await u.click(screen.getByRole("button", { name: /^Skills/ }));
    expect(screen.getByText(en["skills.names_unavailable"])).toBeVisible();
  });

  it("the chip opens the same list with its own search, inserts /name at the start and never leaves the chat", async () => {
    const u = userEvent.setup();
    taskInfo();
    chat();
    await u.type(box(), "do this");
    const chip = screen.getByRole("button", { name: /^Skills/ });
    await u.click(chip);
    expect(chip).toHaveAttribute("aria-expanded", "true");
    const search = screen.getByRole("combobox", { name: en["chat.skills.search"] });
    expect(search).toHaveFocus();
    await u.type(search, "plan");
    await u.keyboard("{Enter}");
    expect(box()).toHaveValue("/plan do this");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(box()).toHaveFocus();
    expect(client.send).not.toHaveBeenCalled();
  });

  it("M1: from the chip, typing a word with no match keeps the status region, drops the listbox and the footer hints, and Enter inserts nothing", async () => {
    const u = userEvent.setup();
    taskInfo();
    chat();
    await u.type(box(), "do this");
    await u.click(screen.getByRole("button", { name: /^Skills/ }));
    const search = screen.getByRole("combobox", { name: en["chat.skills.search"] });
    expect(search).toHaveAttribute("aria-controls");
    expect(within(screen.getByRole("dialog", { name: "Skills" })).getByRole("status")).toBeEmptyDOMElement();
    await u.type(search, "zzz");
    expect(within(screen.getByRole("dialog", { name: "Skills" })).getByRole("status")).toHaveTextContent(en["chat.skills.no_match"]);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(search).not.toHaveAttribute("aria-controls");
    expect(search).toHaveAttribute("aria-expanded", "false");
    expect(search).not.toHaveAttribute("aria-activedescendant");
    expect(screen.queryByText(en["chat.skills.hint_choose"])).toBeNull();
    await u.keyboard("{Enter}");
    expect(box()).toHaveValue("do this");
    expect(client.send).not.toHaveBeenCalled();
    // Back to a match: the list and the hints return, the status clears.
    await u.clear(search);
    await u.type(search, "plan");
    expect(screen.getByRole("listbox", { name: "Skills" })).toBeInTheDocument();
    expect(within(screen.getByRole("dialog", { name: "Skills" })).getByRole("status")).toBeEmptyDOMElement();
    expect(screen.getByText(en["chat.skills.hint_choose"])).toBeInTheDocument();
  });

  it("clicking a skill inserts it; Escape in the chip's search closes it and returns to the chip", async () => {
    const u = userEvent.setup();
    taskInfo();
    chat();
    const chip = screen.getByRole("button", { name: /^Skills/ });
    await u.click(chip);
    await u.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(chip).toHaveFocus();
    await u.click(chip);
    await u.click(screen.getByRole("option", { name: "/review" }));
    expect(box()).toHaveValue("/review ");
  });

  it("marks the letters that matched", async () => {
    const u = userEvent.setup();
    taskInfo();
    chat();
    await u.type(box(), "/rev");
    const marks = within(screen.getByRole("listbox")).getAllByText("rev", { selector: "mark" });
    expect(marks.length).toBe(3);
  });
});

describe("a skill chosen or typed is sent as a skill", () => {
  const chat = (c: { send: typeof client.send; retry: typeof client.retry; sendPrompt?: (text: string, display?: { text: string }, skill?: string) => boolean | "too_long" } = client) => render(<Chat client={c} bar={<SkillsChip />} />, { wrapper });
  const box = () => screen.getByLabelText("Message to chela") as HTMLTextAreaElement;
  const sent = () => client.send.mock.calls.map((call) => (call as unknown[])[0]);

  it("the picker's choice goes out as the skill field, not as /name text, and the bubble shows what was typed", async () => {
    const u = userEvent.setup();
    taskInfo();
    chat();
    await u.click(screen.getByRole("button", { name: /^Skills/ }));
    await u.click(screen.getByRole("option", { name: "/review" }));
    expect(box()).toHaveValue("/review ");
    await u.type(box(), "the login page");
    await u.keyboard("{Enter}");
    expect(sent()).toEqual([{ type: "prompt", text: "the login page", skill: "review" }]);
    expect(useStore.getState().messages.at(-1)).toMatchObject({ role: "user", text: "/review the login page" });
  });

  it("on a Claude Code model, / opens no picker and no skill is sent: the text goes as typed", async () => {
    const u = userEvent.setup();
    taskInfo(SKILLS, true, "claude_code");
    chat();
    await u.type(box(), "/");
    expect(screen.queryByRole("listbox")).toBeNull();
    await u.type(box(), "review the login page");
    await u.keyboard("{Enter}");
    expect(sent()).toEqual([{ type: "prompt", text: "/review the login page" }]);
    // The chip is not a picker there: it does not open a list or claim to.
    await u.click(screen.getByRole("button", { name: /^Skills/ }));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("button", { name: /^Skills/ })).not.toHaveAttribute("aria-haspopup");
  });

  it("on a Claude Code model with a chela that loads skills there (>= 1.64.0), / opens the picker and the skill is sent as a skill", async () => {
    const u = userEvent.setup();
    taskInfo(SKILLS, true, "claude_code", true);
    chat();
    await u.type(box(), "/");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    await u.keyboard("{Escape}");
    await u.clear(box());
    await u.type(box(), "/review the login page");
    await u.keyboard("{Escape}{Enter}");
    expect(sent()).toEqual([{ type: "prompt", text: "the login page", skill: "review" }]);
    expect(useStore.getState().messages.at(-1)).toMatchObject({ role: "user", text: "/review the login page" });
    // The chip is a picker there, as on any other model.
    await u.click(screen.getByRole("button", { name: /^Skills/ }));
    expect(screen.getByRole("listbox")).toBeInTheDocument();
  });

  it("the capability only lifts the Claude Code hold: a chela without skill_prompts still gets plain text", async () => {
    const u = userEvent.setup();
    taskInfo(SKILLS, false, "claude_code", true);
    chat();
    await u.type(box(), "/review now");
    await u.keyboard("{Escape}{Enter}");
    expect(sent()).toEqual([{ type: "prompt", text: "/review now" }]);
  });

  it("switching the model flips it: Claude Code to another model offers the picker, and back takes it away", async () => {
    const u = userEvent.setup();
    taskInfo(SKILLS, true, "claude_code");
    chat();
    await u.type(box(), "/");
    expect(screen.queryByRole("listbox")).toBeNull();
    await u.clear(box());
    apply({ type: "model_switched", model: "gpt-6.2-sol", provider: "chatgpt" });
    await u.type(box(), "/");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    await u.keyboard("{Escape}");
    await u.clear(box());
    await u.type(box(), "/review now");
    await u.keyboard("{Escape}{Enter}");
    expect(sent()).toEqual([{ type: "prompt", text: "now", skill: "review" }]);
    client.send.mockClear();
    start(); end();
    apply({ type: "model_switched", model: "claude-sonnet-5", provider: "claude_code" });
    await u.type(box(), "/review again");
    await u.keyboard("{Enter}");
    expect(sent()).toEqual([{ type: "prompt", text: "/review again" }]);
  });

  it("a '/' already in the box when the model flips back to a picker model does not open the list by itself, and typing again does", async () => {
    const u = userEvent.setup();
    taskInfo(SKILLS, true, "claude_code");
    chat();
    await u.type(box(), "/");
    expect(screen.queryByRole("listbox")).toBeNull();
    apply({ type: "model_switched", model: "gpt-6.2-sol", provider: "chatgpt" });
    expect(screen.queryByRole("listbox")).toBeNull();
    await u.type(box(), "r");
    expect(screen.queryByRole("listbox")).toBeNull();
    await u.clear(box());
    await u.type(box(), "/");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
  });

  it("a skill with nothing after it is sent with empty text (chela's $ARGUMENTS)", async () => {
    const u = userEvent.setup();
    taskInfo();
    chat();
    await u.type(box(), "/plan");
    // The list is open for a bare "/word": the first Enter picks, the second sends.
    await u.keyboard("{Enter}");
    expect(box()).toHaveValue("/plan ");
    await u.keyboard("{Enter}");
    expect(sent()).toEqual([{ type: "prompt", text: "", skill: "plan" }]);
  });

  it("a hand-typed /name of a listed skill takes the same path, with the rest as its arguments", async () => {
    const u = userEvent.setup();
    taskInfo();
    chat();
    await u.type(box(), "/pr-review 123 and then\nsome more");
    await u.keyboard("{Enter}");
    expect(sent()).toEqual([{ type: "prompt", text: "123 and then\nsome more", skill: "pr-review" }]);
  });

  it("anything that is not exactly a listed skill goes as plain text", async () => {
    const u = userEvent.setup();
    taskInfo();
    chat();
    for (const text of ["/zzz now", "/Review", "/rev", "please run /review", "//review"]) {
      await u.type(box(), text);
      await u.keyboard("{Escape}{Enter}");
      start(); end();
    }
    expect(sent()).toEqual([
      { type: "prompt", text: "/zzz now" }, { type: "prompt", text: "/Review" }, { type: "prompt", text: "/rev" },
      { type: "prompt", text: "please run /review" }, { type: "prompt", text: "//review" },
    ]);
  });

  it("an older chela that listed no skills: /name is plain text", async () => {
    const u = userEvent.setup();
    taskInfo(null);
    chat();
    await u.type(box(), "/review now");
    await u.keyboard("{Enter}");
    expect(sent()).toEqual([{ type: "prompt", text: "/review now" }]);
  });

  it("a chela that lists skills but is older than 1.62.0 (no skill_prompts) gets /name as plain text", async () => {
    const u = userEvent.setup();
    taskInfo(SKILLS, false);
    chat();
    await u.type(box(), "/review the login page");
    await u.keyboard("{Enter}");
    expect(sent()).toEqual([{ type: "prompt", text: "/review the login page" }]);
    start(); end();
    await u.type(box(), "/plan");
    await u.keyboard("{Enter}{Enter}");
    expect(sent().at(-1)).toEqual({ type: "prompt", text: "/plan" });
  });

  it("a managed task passes the skill to its client, and the bubble text to show", async () => {
    const u = userEvent.setup();
    taskInfo();
    const sendPrompt = vi.fn(() => true as const);
    chat({ send: client.send, retry: client.retry, sendPrompt });
    await u.type(box(), "/review the login page");
    await u.keyboard("{Enter}");
    expect(sendPrompt).toHaveBeenCalledExactlyOnceWith("the login page", { text: "/review the login page" }, "review", null, expect.stringMatching(/^[a-f0-9]{32}$/));
    sendPrompt.mockClear();
    await u.type(box(), "hello");
    await u.keyboard("{Enter}");
    expect(sendPrompt).toHaveBeenCalledExactlyOnceWith("hello", undefined, undefined, null, expect.stringMatching(/^[a-f0-9]{32}$/));
  });

  it("Retry after a refused send sends the skill again", async () => {
    const u = userEvent.setup();
    taskInfo();
    client.send.mockReturnValueOnce(false);
    chat();
    await u.type(box(), "/review once more");
    await u.keyboard("{Enter}");
    expect(await screen.findByText(en["chat.send_failed"])).toBeInTheDocument();
    await u.click(screen.getByRole("button", { name: en["chat.retry"] }));
    expect(sent()).toEqual([{ type: "prompt", text: "once more", skill: "review" }, { type: "prompt", text: "once more", skill: "review" }]);
  });

  it("a refusal names the skill the message asked for, and nothing from chela", async () => {
    const u = userEvent.setup();
    taskInfo();
    chat();
    await u.type(box(), "/review now");
    await u.keyboard("{Enter}");
    apply({ type: "error", code: "unknown_skill" });
    expect(screen.getByText("chela doesn't have the review skill in this task, so your message wasn't sent.")).toHaveAttribute("role", "status");
    apply({ type: "error", code: "skill_unreadable" });
    expect(screen.getByText("chela couldn't read the file of the review skill, so your message wasn't sent.")).toBeInTheDocument();
  });

  it("a refusal from chela is one fixed line, with no chela text", () => {
    taskInfo();
    chat();
    apply({ type: "error", code: "unknown_skill" });
    expect(screen.getByText(en["error.unknown_skill_unnamed"])).toHaveAttribute("role", "status");
    apply({ type: "error", code: "skill_unreadable" });
    expect(screen.getByText(en["error.skill_unreadable_unnamed"])).toBeInTheDocument();
  });
});

describe("status by exception", () => {
  it("no 'Sent.' and no 'Connected' anywhere in a normal send", async () => {
    const u = userEvent.setup();
    render(<Chat client={client} />, { wrapper });
    await u.type(screen.getByRole("textbox"), "hello");
    await u.click(screen.getByRole("button", { name: "Send" }));
    act(() => useStore.getState().settlePrompt(useStore.getState().messages[0]!.id, "queued"));
    expect(document.body).not.toHaveTextContent(/Sent\.|Connected/);
  });
});

describe("task model chip", () => {
  const label = () => document.querySelector<HTMLElement>('[data-chip="task-model"]')!;
  it("T-U13: shows the provider tile; says why it is locked while chela replies, and the fixed reason otherwise", () => {
    taskInfo();
    render(<TaskModelLabel />, { wrapper });
    expect(label().querySelector("[data-provider-tile]")).toHaveAttribute("data-letter", "G"); // the Settings letter, not the first letter of "ChatGPT (Codex)"
    expect(label()).toHaveAccessibleDescription(en["model.fixed"]);
    expect(label().querySelector("svg")).toBeNull();
    start();
    expect(label()).toHaveAccessibleDescription(en["model.locked_running"]);
    expect(label().querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(label()).toHaveAttribute("aria-disabled", "true");
    end();
    expect(label()).toHaveAccessibleDescription(en["model.fixed"]);
  });
});

describe("axe", () => {
  it.each(["en", "th", "ja", "zh-Hans"])("T-U14: running and finished chat states have no violations (%s)", async (lang) => {
    await i18n.changeLanguage(lang);
    taskInfo();
    render(<main><Chat client={client} bar={<><SkillsChip /><TaskModelLabel /></>} /></main>, { wrapper });
    start();
    apply({ type: "tool_started", id: "a", name: "bash", detail: { kind: "command", subject: "ls" } });
    apply({ type: "tool_started", id: "b", name: "edit_file", detail: { kind: "edit", subject: "a.md", added: 2, removed: 1 } });
    apply({ type: "tool_finished", id: "b", ok: false, code: "error" });
    apply({ type: "text_delta", text: "partial reply\n" });
    expect((await a11yViolations(document.body)).failing).toEqual([]);
    apply({ type: "text", text: "Final reply" });
    end();
    act(() => useStore.getState().setConnection("closed"));
    await act(async () => { await userEvent.setup().click(screen.getByRole("button", { name: /Worked for|ทำงาน|作業|已工作/ })); });
    expect((await a11yViolations(document.body)).failing).toEqual([]);
  });
});
