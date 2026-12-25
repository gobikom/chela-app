// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { canRereadChat, forgetChat, importChat, rereadChat, saveChat } from "../bridge/desktop";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { ManagedApp } from "../ManagedApp";
import { NOTICE_MS } from "./import-chat";
import { FixtureSocket } from "../test/fixture-socket";

vi.mock("../bridge/desktop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bridge/desktop")>()),
  saveChat: vi.fn(async () => "saved"),
  importChat: vi.fn(),
  rereadChat: vi.fn(),
  forgetChat: vi.fn(async () => {}),
  canRereadChat: vi.fn(() => true),
}));

const jl = (...records: unknown[]) => records.map((r) => JSON.stringify(r)).join("\n");
const claude = (...turns: [string, string][]) => jl(...turns.map(([role, text]) => ({ type: role, message: { role, content: [{ type: "text", text }] } })));
const picked = (text: string, id?: number) => ({ outcome: "picked" as const, text, ...(id !== undefined && { id }) });

beforeEach(async () => { await i18n.changeLanguage("en"); vi.mocked(canRereadChat).mockReturnValue(true); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

async function home() {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; };
  render(<ManagedApp token="fixture" open={open} />);
  act(() => sockets.get("ws://127.0.0.1:44125/manage")!.frame({ type: "snapshot", tasks: [] }));
  await screen.findByRole("heading", { name: en["home.closed.title"] });
  return userEvent.setup();
}
/** The chat's own message with this text: an imported chat's title repeats its first message in the header, so the text alone is not unique. */
const chatText = async (text: string) => (await screen.findAllByText(text)).find((el) => el.closest("[data-closed-message]") !== null)!;
const importButton = () => screen.getByRole("button", { name: en["settings.history.import_file"] });
// The deck's one live region announces every failure (a refresh or a file pick); Settings › Chat history also draws it inline.
const notice = () => document.querySelector("[data-import-notice]") as HTMLElement;
const inline = () => document.querySelector("[data-import-inline]") as HTMLElement | null;
/** The one way in (#492): Settings › Chat history › Choose a file…. */
async function pickFile(user: ReturnType<typeof userEvent.setup>) {
  if (!screen.queryByRole("button", { name: en["settings.history.import_file"] })) {
    await user.click(document.querySelector('[data-rail="settings"]') as HTMLElement);
    await user.click(screen.getByRole("tab", { name: en["settings.tab.history"] }));
  }
  await user.click(importButton());
}

it("has no Import button on Home (the Earlier chats section stays, with its hint, even when the list is empty)", async () => {
  await home();
  expect(screen.queryByRole("button", { name: en["settings.history.import_file"] })).toBeNull();
  expect(document.querySelector("[data-home-history-soon]")).not.toBeNull();
  expect(document.querySelector("[data-closed-task]")).toBeNull();
});

it("a picked file becomes a row 'Imported from Claude Code' and its read-only view opens", async () => {
  vi.mocked(importChat).mockResolvedValue(picked(claude(["user", "Plan my trip"], ["assistant", "Here is **a plan**"]), 3));
  const user = await home();
  await pickFile(user);
  const view = await waitFor(() => { const v = document.querySelector("[data-closed-view]") as HTMLElement; expect(v).not.toBeNull(); return v; });
  // #522: the heading is the chat's title; the source is named on the line under it.
  expect(within(view).getByRole("heading", { level: 1, name: "Plan my trip" })).toBeInTheDocument();
  expect(view.querySelector("[data-closed-detail]")).toHaveTextContent(en["closed.imported_claude_code"]);
  expect(await chatText("Plan my trip")).toBeVisible();
  expect(within(view).getByText("a plan").tagName).toBe("STRONG");
  expect(view.querySelector("[data-closed-truncated]")).toBeNull();
  // The only message box is "Continue in chela" (#352); the chat itself is read-only.
  expect(screen.getAllByRole("textbox")).toHaveLength(1);
  expect(screen.getByRole("textbox").closest("[data-continue]")).not.toBeNull();
  expect(within(view).getByRole("button", { name: en["closed.refresh"] })).toBeVisible();
  await user.click(within(view).getByRole("button", { name: en["closed.back"] }));
  const row = document.querySelector("[data-closed-task]") as HTMLElement;
  // The row names the chat by its title (the first thing typed), with the source in a chip; the fixed "Imported from" label is for a chat with no title.
  expect(row).toHaveTextContent("Plan my trip");
  expect(row).toHaveTextContent(en["chat.claude_code"]);
  expect(row).not.toHaveTextContent(/Task/);
});

it("a Codex file says Codex", async () => {
  const text = jl({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hello codex" }] } });
  vi.mocked(importChat).mockResolvedValue(picked(text));
  const user = await home();
  await pickFile(user);
  expect(await screen.findByRole("heading", { level: 1, name: "hello codex" })).toBeInTheDocument();
  expect(document.querySelector("[data-closed-detail]")).toHaveTextContent(en["closed.imported_codex"]);
  // No import id (web): no Refresh.
  expect(screen.queryByRole("button", { name: en["closed.refresh"] })).toBeNull();
});

it("a cancel changes nothing and shows nothing", async () => {
  vi.mocked(importChat).mockResolvedValue({ outcome: "cancelled" });
  const user = await home();
  await pickFile(user);
  await waitFor(() => expect(importChat).toHaveBeenCalledTimes(1));
  expect(notice()).toHaveTextContent("");
  expect(inline()).toBeNull();
  await user.click(document.querySelector('[data-rail="home"]') as HTMLElement);
  expect(document.querySelector("[data-closed-task]")).toBeNull();
});

it.each([
  [{ outcome: "failed" as const }, "import.failed"],
  [{ outcome: "too_large" as const }, "import.too_large"],
  [picked("just text"), "import.unrecognised"],
  [picked(jl({ type: "summary" }, { type: "user", message: { role: "user", content: [{ type: "tool_result" }] } })), "import.empty"],
])("%j shows one fixed notice and no row", async (result, key) => {
  vi.mocked(importChat).mockResolvedValue(result);
  const user = await home();
  await pickFile(user);
  await waitFor(() => expect(notice()).toHaveTextContent((en as Record<string, string>)[key]!));
  // Inline on the tab the person is on, and one live region: the deck's copy is then screen-reader only.
  expect(inline()).toHaveTextContent((en as Record<string, string>)[key]!);
  expect(notice()).toHaveClass("sr-only");
  await user.click(document.querySelector('[data-rail="home"]') as HTMLElement);
  expect(document.querySelector("[data-closed-task]")).toBeNull();
});

it("says when older messages are not shown", async () => {
  vi.mocked(importChat).mockResolvedValue(picked(claude(["user", "x".repeat(1_500_000)], ["assistant", "y".repeat(1_500_000)])));
  const user = await home();
  await pickFile(user);
  expect(await screen.findByText(en["closed.imported_truncated"])).toBeVisible();
});

it("Refresh of a chat read from the tail of a very large file keeps saying older messages are not shown", async () => {
  vi.mocked(importChat).mockResolvedValue(picked(claude(["user", "short chat"]), 6));
  const user = await home();
  await pickFile(user);
  await chatText("short chat");
  expect(screen.queryByText(en["closed.imported_truncated"])).toBeNull();
  vi.mocked(rereadChat).mockResolvedValueOnce({ ...picked(claude(["user", "short chat"], ["assistant", "newer"]), 6), tail: true });
  await user.click(screen.getByRole("button", { name: en["closed.refresh"] }));
  expect(await screen.findByText("newer")).toBeVisible();
  expect(screen.getByText(en["closed.imported_truncated"])).toBeVisible();
});

it("Refresh re-reads and replaces the messages in place; a failure keeps the old ones", async () => {
  vi.mocked(importChat).mockResolvedValue(picked(claude(["user", "first version"]), 5));
  const user = await home();
  await pickFile(user);
  await chatText("first version");
  vi.mocked(rereadChat).mockResolvedValueOnce(picked(claude(["user", "first version"], ["assistant", "second version"]), 5));
  await user.click(screen.getByRole("button", { name: en["closed.refresh"] }));
  expect(await screen.findByText("second version")).toBeVisible();
  expect(rereadChat).toHaveBeenCalledWith(5);
  expect(await chatText("first version")).toBeVisible();

  vi.mocked(rereadChat).mockResolvedValueOnce({ outcome: "failed" });
  await user.click(screen.getByRole("button", { name: en["closed.refresh"] }));
  await waitFor(() => expect(notice()).toHaveTextContent(en["import.refresh_failed"]));
  expect(screen.getByText("second version")).toBeVisible();

  // A file that is no longer a chat is a failure too, and the old messages stay.
  vi.mocked(rereadChat).mockResolvedValueOnce(picked("garbage"));
  await user.click(screen.getByRole("button", { name: en["closed.refresh"] }));
  await waitFor(() => expect(rereadChat).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(notice()).toHaveTextContent(en["import.refresh_failed"]));
  expect(screen.getByText("second version")).toBeVisible();
});

it("on the web (no desktop) there is no Refresh even for a row with an import id", async () => {
  vi.mocked(canRereadChat).mockReturnValue(false);
  vi.mocked(importChat).mockResolvedValue(picked(claude(["user", "hi there"]), 2));
  const user = await home();
  await pickFile(user);
  await chatText("hi there");
  expect(screen.queryByRole("button", { name: en["closed.refresh"] })).toBeNull();
});

it("Find, Save chat and Remove work on an imported chat", async () => {
  vi.mocked(importChat).mockResolvedValue(picked(claude(["user", "needle in a haystack"], ["assistant", "reply text"])));
  const user = await home();
  await pickFile(user);
  await chatText("needle in a haystack");
  await user.keyboard("{Control>}f{/Control}");
  await user.type(await screen.findByRole("searchbox", { name: "Find text" }), "needle");
  expect(within(await screen.findByRole("search")).getByText("1 of 1")).toBeVisible();
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: en["closed.save"] }));
  const [markdown, number, ] = vi.mocked(saveChat).mock.calls[0]!;
  expect(number).toBe(0);
  expect(markdown).toContain("# Imported from Claude Code");
  expect(markdown).toContain("## You\n\nneedle in a haystack");
  expect(markdown).toContain("## Claude Code\n\nreply text");
  expect(markdown).not.toContain("## chela");
  // The read-only view names the product, never chela.
  const labels = [...document.querySelectorAll("[data-closed-message=assistant] > span")].map((n) => n.textContent);
  expect(labels).toEqual(["Claude Code"]);
  await user.click(screen.getByRole("button", { name: en["closed.remove"] }));
  expect(document.querySelector("[data-closed-task]")).toBeNull();
});

it("removing an imported row makes the desktop forget its id, once no other row shares it", async () => {
  vi.mocked(importChat).mockResolvedValue(picked(claude(["user", "first import"]), 7));
  const user = await home();
  await pickFile(user);
  await chatText("first import");
  await user.click(screen.getByRole("button", { name: en["closed.remove"] }));
  await waitFor(() => expect(forgetChat).toHaveBeenCalledWith(7));
  expect(forgetChat).toHaveBeenCalledTimes(1);
});

it("a Codex chat is labelled Codex and saved as an imported file with ## Codex", async () => {
  const codex = jl(
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "codex question" }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "codex answer" }] } },
  );
  vi.mocked(importChat).mockResolvedValue(picked(codex));
  const user = await home();
  await pickFile(user);
  await screen.findByText("codex answer");
  expect([...document.querySelectorAll("[data-closed-message=assistant] > span")].map((n) => n.textContent)).toEqual(["Codex"]);
  await user.click(screen.getByRole("button", { name: en["closed.save"] }));
  const [markdown, number] = vi.mocked(saveChat).mock.calls[0]!;
  expect(number).toBe(0);
  expect(markdown).toContain("# Imported from Codex");
  expect(markdown).toContain("## Codex\n\ncodex answer");
});

it("on the web a new Import click supersedes a pick that is still pending", async () => {
  vi.mocked(canRereadChat).mockReturnValue(false);
  let first!: (value: { outcome: "cancelled" }) => void;
  vi.mocked(importChat).mockImplementationOnce(() => new Promise((resolve) => { first = resolve; }));
  vi.mocked(importChat).mockResolvedValueOnce(picked(claude(["user", "second pick"])));
  const user = await home();
  await pickFile(user);
  expect(importButton()).not.toHaveAttribute("aria-disabled", "true");
  await pickFile(user);
  await chatText("second pick");
  expect(importChat).toHaveBeenCalledTimes(2);
  // The older pick finally ends as cancelled: nothing more happens.
  await act(async () => { first({ outcome: "cancelled" }); });
  expect(await chatText("second pick")).toBeVisible();
  expect(notice()).toHaveTextContent("");
});

it("a failure from a slow pick is announced wherever the person is, shows inline on return until it expires, and is never replayed afterwards", async () => {
  // Testing Library waits on a zero timer after each user action and only advances fake timers when it sees `jest`: say so, so a fake clock cannot stall it.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  (globalThis as { jest?: unknown }).jest = { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) };
  try {
    let finish!: (value: { outcome: "failed" }) => void;
    vi.mocked(importChat).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const sockets = new Map<string, FixtureSocket>();
    const open = (url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; };
    render(<ManagedApp token="fixture" open={open} />);
    act(() => sockets.get("ws://127.0.0.1:44125/manage")!.frame({ type: "snapshot", tasks: [] }));
    const user = userEvent.setup({ delay: null });
    await pickFile(user);
    // Mid-read the person goes to another tab; the read ends there.
    await user.click(screen.getByRole("tab", { name: en["settings.tab.about"] }));
    expect(inline()).toBeNull();
    await act(async () => { finish({ outcome: "failed" }); });
    expect(notice()).toHaveTextContent(en["import.failed"]);
    expect(notice()).not.toHaveClass("sr-only");
    // Back on Chat history: the same failure, inline, and the deck's copy goes quiet (one announcement, no duplicate on screen).
    await user.click(screen.getByRole("tab", { name: en["settings.tab.history"] }));
    expect(inline()).toHaveTextContent(en["import.failed"]);
    expect(notice()).toHaveClass("sr-only");
    expect(notice()).toHaveTextContent(en["import.failed"]);
    // Switching tabs back and forth keeps it, and it expires once, in the deck's state.
    await user.click(screen.getByRole("tab", { name: en["settings.tab.about"] }));
    await user.click(screen.getByRole("tab", { name: en["settings.tab.history"] }));
    expect(inline()).toHaveTextContent(en["import.failed"]);
    act(() => { vi.advanceTimersByTime(NOTICE_MS - 1); });
    expect(inline()).toHaveTextContent(en["import.failed"]);
    act(() => { vi.advanceTimersByTime(1); });
    expect(inline()).toBeNull();
    expect(notice()).toHaveTextContent("");
    // No replay of the expired failure when the person comes back to the tab.
    await user.click(screen.getByRole("tab", { name: en["settings.tab.about"] }));
    await user.click(screen.getByRole("tab", { name: en["settings.tab.history"] }));
    expect(inline()).toBeNull();
    expect(notice()).toHaveTextContent("");
  } finally {
    delete (globalThis as { jest?: unknown }).jest;
    vi.useRealTimers();
  }
});

it("a Refresh failure that arrives while Chat history is open stays in the deck, visible, and is never drawn inline", async () => {
  vi.mocked(importChat).mockResolvedValue(picked(claude(["user", "first version"]), 5));
  const user = await home();
  await pickFile(user);
  await chatText("first version");
  let finish!: (value: { outcome: "failed" }) => void;
  vi.mocked(rereadChat).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await user.click(screen.getByRole("button", { name: en["closed.refresh"] }));
  // Mid-read the person opens Settings › Chat history; the read ends there.
  await user.click(document.querySelector('[data-rail="settings"]') as HTMLElement);
  await user.click(screen.getByRole("tab", { name: en["settings.tab.history"] }));
  await act(async () => { finish({ outcome: "failed" }); });
  expect(notice()).toHaveTextContent(en["import.refresh_failed"]);
  expect(notice()).not.toHaveClass("sr-only");
  expect(inline()).toBeNull();
});
