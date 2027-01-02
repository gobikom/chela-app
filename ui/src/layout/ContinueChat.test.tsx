// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
// "Continue in chela" on an imported chat (#352): the composer, the start path, and what is shown versus what is sent.
import { composeWithFiles } from "../chat/files-prompt";
import { buildContinue, CONTINUE_OMITTED, CONTINUE_PROMPT_BYTES } from "../chat/continue-prompt";
import { promptWireBytes } from "../bridge/prompt-limit";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { importChat } from "../bridge/desktop";
import { keptMessages, type ClosedTask } from "../bridge/closed-tasks";
import { createTaskStore } from "../bridge/store";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";
import { ClosedTaskView, type ContinueStart } from "./ClosedTaskView";

vi.mock("../bridge/desktop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bridge/desktop")>()),
  importChat: vi.fn(),
  canRereadChat: vi.fn(() => false),
}));

const first = "0000000000000001";
const SECRET = "SECRET-TRANSCRIPT-LINE";
// The first typed text is the chat's title (shown in Recent and on its page); a marker in a later user turn is attached but never shown.
const USER_SECRET = "SECRET-LATER-USER-TURN";
const file = [["user", "Plan my trip"], ["assistant", `Here is a plan ${SECRET}`], ["user", `Also keep this in mind ${USER_SECRET}`]]
  .map(([role, text]) => JSON.stringify({ type: role, message: { role, content: [{ type: "text", text }] } })).join("\n");

beforeEach(async () => { await i18n.changeLanguage("en"); vi.mocked(importChat).mockResolvedValue({ outcome: "picked", text: file }); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

function setup() {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  const snapshot = (tasks: object[]) => act(() => management.frame({ type: "snapshot", tasks, sandbox_choice: true, recent_folders: ["~/shop"] }));
  snapshot([]);
  return { management, snapshot, task: (id: string) => sockets.get(`ws://127.0.0.1:44125/task/${id}/ws`)! };
}
const creates = (m: FixtureSocket) => m.sent.filter((l) => l.includes('"create"'));
const requestOf = (m: FixtureSocket) => (JSON.parse(creates(m)[0]!) as { request: string }).request;

async function openImported() {
  const ctx = setup();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Settings" }));
  await user.click(await screen.findByRole("tab", { name: en["settings.tab.history"] }));
  await user.click(await screen.findByRole("button", { name: en["settings.history.import_file"] }));
  await waitFor(() => expect(document.querySelector("[data-closed-view] h1")).not.toBeNull());
  return { ...ctx, user };
}
const box = () => screen.getByRole("textbox", { name: "Message to chela" });

it("an imported chat shows Continue in chela with the Home folder chip, the fixed note and an example placeholder", async () => {
  await openImported();
  const section = document.querySelector("[data-continue]") as HTMLElement;
  const title = within(section).getByRole("heading", { name: en["closed.continue_title"] });
  expect(title).toBeVisible();
  // The brand name stays lowercase "chela" in every language: this label is never uppercased.
  expect(title).not.toHaveClass("uppercase");
  expect(box()).toHaveAttribute("placeholder", en["closed.continue_placeholder"]);
  expect(section.querySelector('[data-chip="folder"]')).not.toBeNull();
  expect(section).toHaveTextContent(en["closed.continue_note"]);
});

it("Send starts a new task whose prompt is the chat as context + the request, and the bubble shows only the typed text and the note", async () => {
  const { management, snapshot, task, user } = await openImported();
  await user.type(box(), "Book the hotel{Enter}");
  expect(creates(management)).toHaveLength(1);
  act(() => management.frame({ type: "result", operation: "create", id: requestOf(management), disposition: "accepted" }));
  snapshot([{ task: first, request: requestOf(management), phase: "ready" }]);
  act(() => task(first).onopen?.());
  await waitFor(() => expect(task(first).sent.some((l) => l.includes("managed_prompt"))).toBe(true));
  const sent = (JSON.parse(task(first).sent.find((l) => l.includes("managed_prompt"))!) as { text: string }).text;
  expect(sent).toContain("imported into chela-app for context");
  expect(sent).toContain("User: Plan my trip");
  expect(sent).toContain(`Claude Code: Here is a plan ${SECRET}`);
  expect(sent).toContain(`User: Also keep this in mind ${USER_SECRET}`);
  expect(sent.endsWith("Book the hotel")).toBe(true);
  expect(await screen.findByText("Book the hotel")).toBeVisible();
  expect(screen.getByText(en["chat.imported_note_claude_code"])).toBeVisible();
  // #2C: the messages that were sent show above, dimmed, as reference (3 or fewer: all of them, no "Show more").
  const earlier = document.querySelector("[data-earlier]") as HTMLElement;
  expect(within(earlier).getByRole("region", { name: en["chat.earlier_label"] })).toBeVisible();
  expect(earlier.querySelectorAll("[data-earlier-message]")).toHaveLength(3);
  expect(earlier).toHaveTextContent(SECRET);
  expect(earlier).toHaveTextContent(USER_SECRET);
  expect(earlier.querySelector("[data-earlier-toggle]")).toBeNull();
  expect(earlier.querySelector("[data-earlier-omitted]")).toBeNull();
  // The prompt's frame never reaches the page: not in the new bubble, its note, or the earlier block.
  expect(document.body).not.toHaveTextContent("IMPORTED CHAT START");
  expect(document.querySelector("[data-prompt-note]")).not.toHaveTextContent("IMPORTED CHAT");
  // The imported row stays in Earlier chats.
  expect(document.querySelectorAll("[data-closed-task]")).toHaveLength(0);
});

// 2C: the earlier block is drawn from what was really sent, not from the whole chat.
it("an over-budget chat shows exactly the turns that were sent, says older ones were not, and counts the rest", async () => {
  const big = "x".repeat(10 * 1024);
  const long = Array.from({ length: 12 }, (_, i) => [i % 2 === 0 ? "user" : "assistant", `turn-${i + 1} ${big}`]);
  vi.mocked(importChat).mockResolvedValue({ outcome: "picked", text: long.map(([role, text]) => JSON.stringify({ type: role, message: { role, content: [{ type: "text", text }] } })).join("\n") });
  const { management, snapshot, task, user } = await openImported();
  await user.type(box(), "Book the hotel{Enter}");
  act(() => management.frame({ type: "result", operation: "create", id: requestOf(management), disposition: "accepted" }));
  snapshot([{ task: first, request: requestOf(management), phase: "ready" }]);
  act(() => task(first).onopen?.());
  await waitFor(() => expect(task(first).sent.some((l) => l.includes("managed_prompt"))).toBe(true));
  const sent = (JSON.parse(task(first).sent.find((l) => l.includes("managed_prompt"))!) as { text: string }).text;
  const turns = (sent.match(/^(User|Claude Code): turn-/gm) ?? []).length;
  expect(turns).toBeGreaterThan(3);
  expect(turns).toBeLessThan(12);
  expect(sent).toContain("(Earlier messages were omitted.)");
  const earlier = (await waitFor(() => { const el = document.querySelector("[data-earlier]"); expect(el).not.toBeNull(); return el; })) as HTMLElement;
  // Shown (3) + the button's count = the turns that were sent, and the newest sent turn is the chat's last.
  expect(earlier.querySelectorAll("[data-earlier-message]")).toHaveLength(3);
  expect(earlier.querySelector("[data-earlier-toggle]")).toHaveTextContent(`Show ${turns - 3} earlier messages`);
  expect(earlier.querySelector("[data-earlier-omitted]")).toHaveTextContent(en["chat.earlier_omitted"]);
  await user.click(earlier.querySelector("[data-earlier-toggle]") as HTMLElement);
  expect(earlier.querySelectorAll("[data-earlier-message]")).toHaveLength(turns);
  expect(earlier.querySelector("[data-earlier-message]")).toHaveTextContent(`turn-${12 - turns + 1} `);
  expect(sent).not.toContain("turn-1 ");
});

it("an empty message is not sent", async () => {
  const { management, user } = await openImported();
  await user.type(box(), "   {Enter}");
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(creates(management)).toHaveLength(0);
});

it("Esc while typing in the composer does not leave the view", async () => {
  const { user } = await openImported();
  await user.type(box(), "hello{Escape}");
  expect(document.querySelector("[data-closed-view]")).not.toBeNull();
  expect(box()).toHaveValue("hello");
});

// The view alone: which rows get the composer.
const row = (source: ClosedTask["source"]): ClosedTask => ({ id: "r1" as ClosedTask["id"], source, number: 1, name: null, folder: null, closedAt: 0, messages: [{ id: "a", role: "user", text: "hi" }] });
const start: ContinueStart = { folder: "~/shop", recent: ["~/shop"], onFolder: () => {}, full: false, connected: true, busy: false, sending: false, error: null };

it.each([["imported-claude-code", true], ["imported-codex", true], ["closed", true]] as const)("%s row: composer shown = %s", (source, shown) => {
  render(<ClosedTaskView task={row(source)} onBack={() => {}} onSave={() => {}} onRemove={() => {}} onContinue={() => {}} start={start} />);
  expect(document.querySelector("[data-continue]") !== null).toBe(shown);
});

// #509: a closed chat can be continued once it has loaded and has messages.
it.each([
  ["closed, loaded, with messages", {}, undefined, true],
  ["closed, not yet loaded (unloaded row)", { unloaded: true as const, messages: [] }, "loading" as const, false],
  ["closed, unloaded flag still set", { unloaded: true as const }, undefined, false],
  ["closed, load failed", {}, "failed" as const, false],
  ["closed, too long (messages null)", { messages: null }, undefined, false],
  ["closed, no messages", { messages: [] }, undefined, false],
  ["imported, loaded", { source: "imported-codex" as const }, undefined, true],
])("Continue visibility: %s = %s", (_name, patch, load, shown) => {
  render(<ClosedTaskView task={{ ...row("closed"), ...patch }} load={load} onBack={() => {}} onSave={() => {}} onRemove={() => {}} onContinue={() => {}} start={start} />);
  expect(document.querySelector("[data-continue]") !== null).toBe(shown);
});

it("a closed chat's attached-note line uses its own fixed text, not the imported one", () => {
  const messages: NonNullable<ClosedTask["messages"]> = [{ id: "a", role: "user", text: "next", note: "closed" }];
  render(<ClosedTaskView task={{ ...row("closed"), messages }} onBack={() => {}} onSave={() => {}} onRemove={() => {}} />);
  expect(screen.getByText(en["chat.closed_note"])).toBeVisible();
  expect(document.body.textContent).not.toMatch(/chat\.closed_note|Imported chat attached/);
});

it("goes to the last message once per chat: a refresh keeps the reader's place", () => {
  const tall = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(700);
  try {
    const view = (n: number) => <ClosedTaskView task={{ ...row("imported-codex"), messages: Array.from({ length: n }, (_, i) => ({ id: `m${i}`, role: "user" as const, text: `text ${i}` })) }}
      onBack={() => {}} onSave={() => {}} onRemove={() => {}} />;
    const { rerender } = render(view(1));
    const scroller = document.querySelector<HTMLElement>("[data-closed-scroll]")!;
    expect(scroller.scrollTop).toBe(700);
    scroller.scrollTop = 20;
    rerender(view(2));
    expect(screen.getByText("text 1")).toBeVisible();
    expect(scroller.scrollTop).toBe(20);
  } finally {
    tall.mockRestore();
  }
});

it("Send hands the typed text to onContinue", async () => {
  const onContinue = vi.fn();
  render(<ClosedTaskView task={row("imported-codex")} onBack={() => {}} onSave={() => {}} onRemove={() => {}} onContinue={onContinue} start={start} />);
  await userEvent.setup().type(box(), "next step{Enter}");
  expect(onContinue).toHaveBeenCalledWith("next step", null);
});

it("if the prompt is never confirmed, the 'not sent' card shows and copies only the typed text", async () => {
  const { management, snapshot, task, user } = await openImported();
  await user.type(box(), "Book the hotel{Enter}");
  const request = requestOf(management);
  act(() => management.frame({ type: "result", operation: "create", id: request, disposition: "accepted" }));
  snapshot([{ task: first, request, phase: "ready" }]);
  act(() => task(first).onopen?.());
  await waitFor(() => expect(task(first).sent.some((l) => l.includes("managed_prompt"))).toBe(true));
  snapshot([{ task: first, request, phase: "failed" }]);
  const card = await waitFor(() => { const c = document.querySelector("[data-not-sent]") as HTMLElement; expect(c).not.toBeNull(); return c; });
  expect(card.querySelector("[data-held-text]")).toHaveTextContent(/^Book the hotel$/);
  expect(card).not.toHaveTextContent(SECRET);
});

// #507: the closed view only shows exceptions. Saving and seeding preserve the status behind each message.
it.each([
  ["no status", {}, {}, null],
  ["queued", { promptStatus: "queued" }, { promptStatus: "queued" }, null],
  ["pending", { promptStatus: "pending" }, { promptStatus: "pending" }, en["chat.prompt_unknown"]],
  ["unknown", { promptStatus: "unknown" }, { promptStatus: "unknown" }, en["chat.prompt_unknown"]],
  ["never sent", { promptStatus: "pending", incomplete: true }, { promptStatus: "pending", incomplete: true }, en["chat.prompt_not_sent"]],
  ["held without a final disposition", { promptStatus: "held" }, { promptStatus: "unknown" }, en["chat.prompt_unknown"]],
] as const)("preserves %s through repeated closes and seeds, with the right note", (_name, live, saved, note) => {
  const user = { role: "user", text: "msg" } as const;
  let messages = keptMessages([{ id: "m1", ...user, ...live }]);
  const view = () => <ClosedTaskView task={{ ...row("closed"), messages }} onBack={() => {}} onSave={() => {}} onRemove={() => {}} />;
  const { rerender } = render(view());
  for (let round = 0; round < 3; round++) {
    expect(messages).toEqual([{ id: expect.any(String), ...user, ...saved }]);
    for (const text of [en["chat.prompt_unknown"], en["chat.prompt_not_sent"]]) {
      expect(screen.queryAllByText(text)).toHaveLength(text === note ? 1 : 0);
    }
    expect(document.body.textContent).not.toMatch(/chat\.prompt_/);
    const store = createTaskStore();
    store.getState().seed(messages);
    expect(store.getState().messages).toEqual([{ id: "m-1", ...user, ...saved }]);
    messages = keptMessages(store.getState().messages);
    rerender(view());
  }
});

it("the continue box is a footer outside the scrolling message list", () => {
  render(<ClosedTaskView task={row("imported-codex")} onBack={() => {}} onSave={() => {}} onRemove={() => {}} onContinue={() => {}} start={start} />);
  const scroller = document.querySelector("[data-closed-scroll]")!;
  expect(scroller.querySelector("[data-closed-message]")).not.toBeNull();
  expect(scroller.querySelector("[data-continue]")).toBeNull();
  expect(document.querySelector("[data-closed-footer] [data-continue]")).not.toBeNull();
  expect(scroller.querySelector("[data-closed-back]")).toBeNull();
});

it("a request that leaves no room for the first prompt starts no task, says so, and keeps the draft (#507)", async () => {
  const { management, user } = await openImported();
  const request = "x".repeat(65_000); // the request alone fits, but with the preamble and delimiters the prompt is over the limit
  fireEvent.change(box(), { target: { value: request } });
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(creates(management)).toHaveLength(0);
  expect(screen.getByRole("alert")).toHaveTextContent(en["error.prompt_too_long"]);
  expect(box()).toHaveValue(request);
});

// The saved chat keeps the whole text that was sent: the view shows what the person saw.
it("shows a saved message with files as the typed words and the files, not the list written for chela", () => {
  const text = composeWithFiles("look at these", [{ name: "notes/a.txt" }, { name: "b \"q\".md" }] as unknown as Parameters<typeof composeWithFiles>[1]);
  render(<ClosedTaskView task={{ ...row("closed"), messages: [{ id: "a", role: "user", text }] }} onBack={() => {}} onSave={() => {}} onRemove={() => {}} />);
  const bubble = document.querySelector("[data-closed-message]")!;
  expect(bubble).toHaveTextContent("look at these");
  expect(bubble).toHaveTextContent("notes/a.txt");
  expect(bubble).toHaveTextContent('b "q".md');
  expect(bubble.textContent).not.toContain("Only the names are here");
});

// #601: a continued chat's first message that is held shows and edits only the request; the prompt keeps the chat before it.
/** Send from the imported chat into a task that holds the first message (its events were lost). */
async function held() {
  const ctx = await openImported();
  await ctx.user.type(box(), "Book the hotel{Enter}");
  act(() => ctx.management.frame({ type: "result", operation: "create", id: requestOf(ctx.management), disposition: "accepted" }));
  const row = { task: first, request: requestOf(ctx.management), phase: "ready" };
  ctx.snapshot([row]);
  const socket = ctx.task(first);
  act(() => { socket.onopen?.(); socket.frame({ type: "error", code: "events_lost" }); });
  act(() => socket.frame({ type: "task_info", folder: "~/shop", sandbox: null, model: "gpt-6.2-sol", provider: "chatgpt", skills: null, connectors: null, confined: true }));
  const queue = await screen.findByRole("region", { name: /^Paused \(1\)/ });
  const prompts = () => socket.sent.filter((l) => l.includes("managed_prompt")).map((l) => JSON.parse(l) as { text: string; shown?: { text: string } });
  return { ...ctx, row, queue, prompts };
}
async function rewrite(ctx: Awaited<ReturnType<typeof held>>, words: string) {
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: "Edit waiting message 1" }));
  const field = within(ctx.queue).getByRole("textbox", { name: "Waiting message 1" });
  expect(field).toHaveValue("Book the hotel");
  await ctx.user.clear(field);
  await ctx.user.type(field, words);
  return field;
}

it("shows only the request of a held continued chat, and sends the edited one after the same chat", async () => {
  const ctx = await held();
  expect(ctx.queue).toHaveTextContent("Book the hotel");
  expect(ctx.queue).not.toHaveTextContent("IMPORTED CHAT");
  expect(ctx.queue).not.toHaveTextContent(SECRET);
  await rewrite(ctx, "Book a train");
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: en["queue.save"] }));
  expect(ctx.queue).toHaveTextContent("Book a train");
  expect(ctx.queue).not.toHaveTextContent("IMPORTED CHAT");
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: en["queue.resume"] }));
  await waitFor(() => expect(ctx.prompts()).toHaveLength(1));
  const [sent] = ctx.prompts();
  expect(sent!.text).toContain(`Claude Code: Here is a plan ${SECRET}`);
  expect(sent!.text.endsWith("<<<IMPORTED CHAT END>>>\n\nBook a train")).toBe(true);
  expect(sent!.shown!.text).toBe("Book a train");
  const log = screen.getByRole("log");
  expect(within(log).getByText("Book a train")).toBeVisible();
  expect(within(log).queryByText("Book the hotel")).toBeNull();
});

it("shows the edited request on the card of a task that failed before sending", async () => {
  const ctx = await held();
  await rewrite(ctx, "Book a train");
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: en["queue.save"] }));
  ctx.snapshot([{ ...ctx.row, phase: "failed" }]);
  const card = await screen.findByRole("region", { name: en["notsent.title"] });
  expect(card.querySelector("[data-held-text]")).toHaveTextContent(/^Book a train$/);
});

// The request typed and not saved goes to the card alone: the chat before it stays with the held prompt.
it("shows the request as typed on the card when the task fails while it is edited", async () => {
  const ctx = await held();
  await rewrite(ctx, "Book a train");
  ctx.snapshot([{ ...ctx.row, phase: "failed" }]);
  const card = await screen.findByRole("region", { name: en["notsent.title"] });
  expect(card.querySelector("[data-held-text]")).toHaveTextContent(/^Book a train$/);
  expect(ctx.prompts()).toEqual([]);
});

it("measures the whole prompt: a request too big even with the whole chat trimmed away keeps the editor open and says so", async () => {
  const ctx = await held();
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: "Edit waiting message 1" }));
  const field = within(ctx.queue).getByRole("textbox", { name: "Waiting message 1" });
  const long = "x".repeat(64_900); // under the limit alone, over it inside the frame
  fireEvent.change(field, { target: { value: long } });
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: en["queue.save"] }));
  expect(field).toHaveValue(long);
  expect(screen.getByText(en["error.prompt_too_long"])).toBeVisible();
});

it("refuses a request that would leave none of the earlier chat, and leaves the message as it was", async () => {
  const ctx = await held();
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: "Edit waiting message 1" }));
  const field = within(ctx.queue).getByRole("textbox", { name: "Waiting message 1" });
  // Room for the framing alone: a prompt built again would fit, with nothing of the chat in it.
  const frame = promptWireBytes(buildContinue({ source: "claude-code", messages: [], text: "" }).prompt);
  const long = "x".repeat(CONTINUE_PROMPT_BYTES - frame - CONTINUE_OMITTED.length - 10);
  const bare = buildContinue({ source: "claude-code", messages: [{ role: "user", text: "y".repeat(100) }], text: long });
  expect(bare.sent).toEqual([]);
  expect(promptWireBytes(bare.prompt)).toBeLessThanOrEqual(CONTINUE_PROMPT_BYTES);
  fireEvent.change(field, { target: { value: long } });
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: en["queue.save"] }));
  expect(field).toHaveValue(long);
  expect(screen.getByText(en["error.prompt_too_long"])).toBeVisible();
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: en["queue.cancel"] }));
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: en["queue.resume"] }));
  await waitFor(() => expect(ctx.prompts()).toHaveLength(1));
  expect(ctx.prompts()[0]!.text).toContain(`Claude Code: Here is a plan ${SECRET}`);
  expect(ctx.prompts()[0]!.text.endsWith("<<<IMPORTED CHAT END>>>\n\nBook the hotel")).toBe(true);
});

// The Resume button is off while a row is edited; a message chela gave back goes on by itself at the next Safety report.
it.each([["save", "Book a train"], ["cancel", "Book the hotel"]] as const)("sends nothing while a given-back first message is edited, then one with the words after %s", async (how, words) => {
  const ctx = await openImported();
  await ctx.user.type(box(), "Book the hotel{Enter}");
  act(() => ctx.management.frame({ type: "result", operation: "create", id: requestOf(ctx.management), disposition: "accepted" }));
  ctx.snapshot([{ task: first, request: requestOf(ctx.management), phase: "ready" }]);
  const socket = ctx.task(first);
  const prompts = () => socket.sent.filter((l) => l.includes("managed_prompt")).map((l) => JSON.parse(l) as { id: number; text: string });
  act(() => socket.onopen?.());
  await waitFor(() => expect(prompts()).toHaveLength(1));
  act(() => socket.frame({ type: "managed_prompt_queued", id: prompts()[0]!.id }));
  act(() => socket.frame({ type: "managed_prompt_state", id: prompts()[0]!.id, state: "over_limit" }));
  const queue = await screen.findByRole("region", { name: /^Paused \(1\)/ });
  await ctx.user.click(within(queue).getByRole("button", { name: "Edit waiting message 1" }));
  const field = within(queue).getByRole("textbox", { name: "Waiting message 1" });
  await ctx.user.clear(field);
  await ctx.user.type(field, "Book a train");
  // Awaited, so that the line has had its turn to send before it is looked at.
  await act(async () => socket.frame({ type: "safety", changeable: true, level: { sandbox: "read-only", ask: false }, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: null, heard: null }));
  // No longer paused, and the editor is still there with its words.
  expect(screen.queryByRole("button", { name: en["queue.resume"] })).toBeNull();
  expect(field).toHaveValue("Book a train");
  expect(prompts()).toHaveLength(1);
  await ctx.user.click(screen.getByRole("button", { name: en[how === "save" ? "queue.save" : "queue.cancel"] }));
  await waitFor(() => expect(prompts()).toHaveLength(2));
  expect(prompts()[1]!.text.endsWith(`<<<IMPORTED CHAT END>>>\n\n${words}`)).toBe(true);
});
