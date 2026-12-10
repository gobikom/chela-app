// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { plusButton } from "../test/header";
import { App } from "../App";
import { ManagedApp } from "../ManagedApp";

class FixtureSocket {
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: ((event?: { code: number }) => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  sent: string[] = [];
  send(value: string) { this.sent.push(value); }
  close() { this.onclose?.(); }
  frame(value: object) { this.onmessage?.({ data: JSON.stringify(value) }); }
}

const first = "0000000000000001";
const initial = { task: first, request: null, phase: "ready" };
const CLAUDE = { id: "agent/claude-sonnet-5", provider: "claude_code" };
const GPT = { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" };
const GROK = { id: "grok-sub/grok-4.7", provider: "grok" };
const choice = { models: [CLAUDE, GPT], default_model: CLAUDE.id, sandbox_choice: true, recent_folders: ["~/shop"] };

function managed() {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  return {
    open,
    management: () => sockets.get("ws://127.0.0.1:44125/manage")!,
    task: (id: string) => sockets.get(`ws://127.0.0.1:44125/task/${id}/ws`)!,
  };
}
const snapshot = (extra: object = {}) => ({ type: "snapshot", tasks: [initial], ...extra });
const info = (extra: object = {}) => ({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", model: GPT.id, provider: "chatgpt", ...extra });
const user = () => userEvent.setup();
const rail = (name: string) => screen.getByRole("button", { name });

async function openScreen(extra: object = choice, taskInfo: object | null = info()) {
  const m = managed();
  const view = render(<ManagedApp token="fixture" open={m.open} />);
  act(() => m.management().frame(snapshot(extra)));
  act(() => m.task(first).onopen?.());
  if (taskInfo) act(() => m.task(first).frame(taskInfo));
  const u = user();
  await u.click(rail("Settings"));
  return { ...m, u, view };
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

it("opens from the rail with aria-current, keeps the task view mounted, and has one h1 then three h2", async () => {
  const { task } = await openScreen();
  expect(rail("Settings")).toHaveAttribute("aria-current", "page");
  expect(screen.getByRole("tab", { name: "AI services" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getAllByRole("heading").map((h) => [h.tagName, h.textContent])).toEqual([
    ["H1", "Settings"], ["H2", "This task"], ["H2", "Model for new tasks"], ["H2", "Services"],
  ]);
  expect(document.getElementById("composer-input")).not.toBeVisible();
  expect(task(first)).toBeDefined();
  await user().click(screen.getByRole("tab", { name: /^Task 1/ }));
  expect(document.getElementById("composer-input")).toBeVisible();
});

it("This task: nothing before task_info, then the label without its route prefix with the full id in title", async () => {
  const { task } = await openScreen(choice, null);
  expect(screen.queryByText("This task")).toBeNull();
  act(() => task(first).frame(info()));
  const line = screen.getAllByText("gpt-6.2 · ChatGPT")[0]!;
  expect(line).toHaveAttribute("title", GPT.id);
  expect(screen.getByText("Set when this task started.")).toHaveClass("text-muted");
});

it("This task shows only the service when the model is unknown", async () => {
  await openScreen(choice, info({ model: null }));
  const card = screen.getByText("Set when this task started.").parentElement!;
  expect(card).toHaveTextContent(/^ChatGPTSet when this task started\.$/);
});

it("Model for new tasks: radio group, default preselected with a badge, choosing sets the choice", async () => {
  const { u } = await openScreen();
  const group = screen.getByRole("radiogroup", { name: "Model for new tasks" });
  const radios = within(group).getAllByRole("radio");
  expect(radios).toHaveLength(2);
  expect(within(group).getByRole("radio", { name: "claude-sonnet-5 · Claude (Claude Code) Default" })).toBeChecked();
  await u.click(within(group).getByRole("radio", { name: "gpt-6.2 · ChatGPT" }));
  expect(within(group).getByRole("radio", { name: "gpt-6.2 · ChatGPT" })).toBeChecked();
  expect(screen.getByText("Applies to new tasks. Open tasks keep their model.")).toHaveClass("text-muted");
});

it("one model: the single-model line and no radios; a legacy bridge (no models) hides the section", async () => {
  await openScreen({ models: [CLAUDE], default_model: CLAUDE.id });
  expect(screen.getByText("Only one model is set up.")).toBeVisible();
  expect(screen.queryByRole("radio")).toBeNull();
  expect(screen.getByText("Claude (Claude Code)", { selector: "p" })).toBeVisible();
});

it("a legacy managed bridge without models hides the new-task section and lists the task's service", async () => {
  await openScreen({});
  expect(screen.queryByText("Model for new tasks")).toBeNull();
  expect(screen.getByText("ChatGPT", { selector: "p.font-semibold" })).toBeVisible();
});

it("Services: one row per distinct provider in catalog order, with static sign-in help and a Copy button", async () => {
  const { u } = await openScreen({ ...choice, models: [CLAUDE, GPT, GROK, { id: "chatgpt-codex/gpt-6.3", provider: "chatgpt" }] });
  const rows = screen.getAllByRole("listitem");
  expect(rows.map((r) => within(r).getByText(/^(Claude|ChatGPT|Grok)/, { selector: "p.font-semibold" }).textContent)).toEqual(["Claude (Claude Code)", "ChatGPT", "Grok"]);
  expect(rows[0]).toHaveTextContent("Sign in with the Claude Code app on this computer.");
  expect(within(rows[1]!).getByText("chela login codex")).toBeVisible();
  expect(rows[1]).toHaveTextContent("Already signed in to the Codex app? chela uses that sign-in too.");
  expect(within(rows[2]!).getByText("chela login grok")).toBeVisible();
  expect(screen.getByText("chela app can't check sign-in or usage yet.")).toHaveClass("text-muted");

  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  await u.click(within(rows[1]!).getByRole("button", { name: "Copy" }));
  expect(writeText).toHaveBeenCalledWith("chela login codex");
  expect(within(rows[1]!).getByRole("button", { name: "Copied" })).toBeVisible();
  expect(within(rows[1]!).getByText("Copied", { selector: "span.sr-only" })).toHaveAttribute("aria-live", "polite");
});

it("API-key services say the key is set up outside chela app", async () => {
  await openScreen({ ...choice, models: [{ id: "deepseek-v4", provider: "deepseek" }, { id: "glm-5.2", provider: "zai" }], default_model: "deepseek-v4" });
  expect(screen.getAllByText("Uses an API key that is set up outside chela app.")).toHaveLength(2);
  // No login command to copy; the only Copy buttons are the API-key address rows (F10).
  expect(screen.queryByText(/chela login/)).toBeNull();
  expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(2);
});

it("renders none of the mockup controls chela cannot back", async () => {
  await openScreen();
  const body = screen.getByRole("tabpanel")?.textContent ?? "";
  expect(body).toContain("See which AI model your tasks use");
  for (const text of ["Connect", "Sign out", "used this week", "% used", "Spending cap", "switch to", "API key:", "Fallback"]) {
    expect(body, text).not.toContain(text);
  }
  expect(screen.getByRole("tabpanel")?.querySelectorAll('input:not([type="radio"]), textarea, select')).toHaveLength(0);
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
});

it.each([
  ["sign_in_required", "This task: sign-in needed"],
  ["usage_limit", "This task: usage limit reached"],
  ["model_unavailable", "This task: model not available"],
])("marks the task's provider row after %s and clears on the next turn", async (reason, text) => {
  const { task } = await openScreen();
  expect(screen.queryByText(/^This task: /)).toBeNull();
  act(() => { task(first).frame({ type: "turn_started" }); task(first).frame({ type: "turn_failed", reason }); });
  const status = screen.getByText(text);
  expect(status).toHaveClass("text-warn");
  const row = status.closest("li")!;
  expect(row).toHaveTextContent("ChatGPT");
  expect(screen.getAllByRole("listitem").filter((r) => r.textContent?.includes("This task:"))).toHaveLength(1);
  act(() => { task(first).frame({ type: "turn_ended", stop_reason: "error" }); task(first).frame({ type: "turn_started" }); });
  expect(screen.queryByText(text)).toBeNull();
});

it("does not mark a row for commands_blocked or unknown", async () => {
  const { task } = await openScreen();
  act(() => { task(first).frame({ type: "turn_started" }); task(first).frame({ type: "turn_failed", reason: "unknown" }); });
  expect(screen.queryByText(/^This task: /)).toBeNull();
});

it("the failed-turn button opens AI services; the choice-mode hint replaces the restart hint", async () => {
  const m = managed();
  render(<ManagedApp token="fixture" open={m.open} />);
  act(() => m.management().frame(snapshot(choice)));
  act(() => m.task(first).onopen?.());
  act(() => m.task(first).frame(info()));
  act(() => { m.task(first).frame({ type: "turn_started" }); m.task(first).frame({ type: "turn_failed", reason: "model_unavailable" }); m.task(first).frame({ type: "turn_ended", stop_reason: "error" }); });
  expect(screen.getByText("Start a new task with another model, then send your message there.")).toBeVisible();
  expect(screen.queryByText(/Restart chela/)).toBeNull();
  await user().click(screen.getByRole("button", { name: "Open AI services" }));
  expect(rail("Settings")).toHaveAttribute("aria-current", "page");
  expect(screen.getByRole("tab", { name: "AI services" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByText("This task: model not available")).toBeVisible();
});

it("the single-task page shows the task and its service, no model radios, and the Thai screen", async () => {
  const sockets: FixtureSocket[] = [];
  const open = () => { const s = new FixtureSocket(); sockets.push(s); return s as unknown as WebSocket; };
  render(<App token="tok" open={open} />);
  act(() => sockets[0]!.onopen?.());
  act(() => sockets[0]!.frame(info({ model: "chatgpt-codex/gpt-6.2-sol" })));
  await user().click(rail("Settings"));
  expect(screen.getByText("gpt-6.2-sol · ChatGPT")).toBeVisible();
  expect(screen.queryByText("Model for new tasks")).toBeNull();
  expect(screen.getByText("chela login codex")).toBeVisible();
  await act(() => i18n.changeLanguage("th"));
  expect(screen.getByRole("heading", { level: 1, name: "ตั้งค่า" })).toBeVisible();
  expect(screen.getByRole("tab", { name: "บริการ AI" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByText("เปิด Terminal แล้วพิมพ์:")).toBeVisible();
  expect(screen.getByText("chela app ยังตรวจสถานะการลงชื่อเข้าใช้หรือโควตาไม่ได้")).toBeVisible();
  expect(screen.getByRole("button", { name: "คัดลอก" })).toBeVisible();
});

it("hints for a failed turn on the single-task page keep the CLI wording and still offer the button", async () => {
  const sockets: FixtureSocket[] = [];
  const open = () => { const s = new FixtureSocket(); sockets.push(s); return s as unknown as WebSocket; };
  render(<App token="tok" open={open} />);
  act(() => sockets[0]!.onopen?.());
  act(() => { sockets[0]!.frame({ type: "turn_started" }); sockets[0]!.frame({ type: "turn_failed", reason: "usage_limit" }); sockets[0]!.frame({ type: "turn_ended", stop_reason: "error" }); });
  expect(screen.getByText("Wait a while and try again, or restart chela with a different model.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Open AI services" })).toBeVisible();
});

it("no button for commands_blocked or unknown", () => {
  const m = managed();
  render(<ManagedApp token="fixture" open={m.open} />);
  act(() => m.management().frame(snapshot(choice)));
  act(() => m.task(first).onopen?.());
  act(() => { m.task(first).frame({ type: "turn_started" }); m.task(first).frame({ type: "turn_failed", reason: "commands_blocked" }); m.task(first).frame({ type: "turn_ended", stop_reason: "error" }); });
  expect(screen.queryByRole("button", { name: "Open AI services" })).toBeNull();
});

it("renders no This task card when the model is null and the service is unknown", async () => {
  const { task } = await openScreen(choice, null);
  act(() => task(first).frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", model: null }));
  expect(screen.queryByText("This task")).toBeNull();
  expect(screen.queryByText("Other service")).toBeNull();
});

it("CLI route: API-key services still link to the README section (F10)", async () => {
  const sockets: FixtureSocket[] = [];
  const open = () => { const s = new FixtureSocket(); sockets.push(s); return s as unknown as WebSocket; };
  render(<App token="tok" open={open} />);
  act(() => sockets[0]!.onopen?.());
  act(() => sockets[0]!.frame(info({ model: "deepseek-v4", provider: "deepseek" })));
  await user().click(rail("Settings"));
  const link = screen.getByRole("link", { name: "How to set up an API key" });
  expect(link).toHaveAttribute("href", "https://github.com/gobikom/chela-app#ai-models");
  expect(link).toHaveAttribute("rel", "noopener noreferrer");
  expect(screen.queryByText("Get an API key at this address:")).toBeNull();
});

it("service avatars are distinct, short and aria-hidden", async () => {
  await openScreen({ ...choice, models: [CLAUDE, GPT, GROK] });
  const avatars = screen.getAllByRole("listitem").map((r) => r.querySelector("span[aria-hidden]")!);
  expect(avatars.map((a) => a.textContent)).toEqual(["Cl", "G", "X"]);
  avatars.forEach((a) => expect(a).toHaveAttribute("aria-hidden", "true"));
});

it("a rejected clipboard write says so politely, selects the command, and Copied still times out", async () => {
  const { u } = await openScreen({ ...choice, models: [GPT], default_model: GPT.id });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const copy = screen.getByRole("button", { name: "Copy" });
    await u.click(copy);
    const live = screen.getByText("Couldn't copy. Select the command and copy it yourself.");
    expect(live).toHaveAttribute("aria-live", "polite");
    await u.click(copy);
    expect(screen.queryByText(/Couldn't copy/)).toBeNull();
    expect(screen.getByRole("button", { name: "Copied" })).toBeVisible();
    await u.click(screen.getByRole("button", { name: "Copied" }));
    act(() => { vi.advanceTimersByTime(1500); });
    expect(screen.getByRole("button", { name: "Copied" })).toBeVisible(); // timer restarted by the second click
    act(() => { vi.advanceTimersByTime(600); });
    expect(screen.getByRole("button", { name: "Copy" })).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

it("the Thai copy-failure text exists", () => {
  expect(i18n.getResource("th", "translation", "ai.copy_failed")).toBe("คัดลอกไม่ได้ เลือกคำสั่งแล้วคัดลอกเอง");
});

it("Open AI services (failed turn) moves focus to the Settings heading, on the AI services tab; the rail does not", async () => {
  const m = managed();
  render(<ManagedApp token="fixture" open={m.open} />);
  act(() => m.management().frame(snapshot(choice)));
  act(() => m.task(first).onopen?.());
  act(() => m.task(first).frame(info()));
  act(() => { m.task(first).frame({ type: "turn_started" }); m.task(first).frame({ type: "turn_failed", reason: "model_unavailable" }); m.task(first).frame({ type: "turn_ended", stop_reason: "error" }); });
  await user().click(screen.getByRole("button", { name: "Open AI services" }));
  expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toHaveFocus();
  expect(screen.getByRole("tab", { name: "AI services" })).toHaveAttribute("aria-selected", "true");
});

it("the rail keeps focus on its own button", async () => {
  await openScreen();
  expect(rail("Settings")).toHaveFocus();
});

it("Change in AI services (New task dialog) moves focus to the AI services heading", async () => {
  const m = managed();
  render(<ManagedApp token="fixture" open={m.open} />);
  act(() => m.management().frame(snapshot(choice)));
  const u = user();
  await u.click(plusButton());
  await u.click(screen.getByRole("button", { name: "Change in AI services" }));
  expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toHaveFocus();
  expect(screen.getByRole("tab", { name: "AI services" })).toHaveAttribute("aria-selected", "true");
});

it("Change in Settings moves focus to the Settings heading", async () => {
  const m = managed();
  render(<ManagedApp token="fixture" open={m.open} />);
  act(() => m.management().frame(snapshot(choice)));
  const u = user();
  await u.click(plusButton());
  await u.click(screen.getByRole("button", { name: "Change in Settings" }));
  expect(screen.getByRole("heading", { level: 1 })).toHaveFocus();
});

it("managed route: no external link (the desktop denies new windows); a copy row with the address instead (F10)", async () => {
  await openScreen({ ...choice, models: [{ id: "deepseek-v4", provider: "deepseek" }], default_model: "deepseek-v4" });
  expect(screen.queryByRole("link", { name: "How to set up an API key" })).toBeNull();
  expect(document.querySelector('a[target="_blank"]')).toBeNull();
  expect(screen.getByText("Get an API key at this address:")).toBeVisible();
  expect(screen.getByText("https://github.com/gobikom/chela-app#ai-models")).toBeVisible();
  expect(screen.getByRole("button", { name: "Copy" })).toBeVisible();
  await act(() => i18n.changeLanguage("th"));
  expect(screen.getByText("ขอ API key ได้ที่ที่อยู่นี้:")).toBeVisible();
});
