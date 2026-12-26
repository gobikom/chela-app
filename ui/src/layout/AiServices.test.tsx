// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { App } from "../App";
import { ManagedApp } from "../ManagedApp";
import { PROVIDER_LETTER } from "../ui/ProviderTile";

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

it("does not mark a row for commands_blocked or unknown", async () => {
  const { task } = await openScreen();
  act(() => { task(first).frame({ type: "turn_started" }); task(first).frame({ type: "turn_failed", reason: "unknown" }); });
  expect(screen.queryByText("The AI service didn't work on the last task")).toBeNull();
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

it("single-task page: the API-key note makes no promise and offers no link or address, and the task's DeepSeek row is pay-per-use", async () => {
  const sockets: FixtureSocket[] = [];
  const open = () => { const s = new FixtureSocket(); sockets.push(s); return s as unknown as WebSocket; };
  render(<App token="tok" open={open} />);
  act(() => sockets[0]!.onopen?.());
  act(() => sockets[0]!.frame(info({ model: "deepseek-v4", provider: "deepseek" })));
  await user().click(rail("Settings"));
  expect(groupRows("Pay-per-use API keys").map(rowName)).toEqual(["Anthropic API", "OpenAI API", "DeepSeek"]);
  expect(screen.getByText("API keys are set up in chela itself, outside this app.")).toBeVisible();
  expect(screen.queryByRole("link")).toBeNull();
});

it("the Thai copy-failure text exists", () => {
  expect(i18n.getResource("th", "translation", "ai.copy_failed")).toBe("คัดลอกไม่ได้ เลือกคำสั่งแล้วคัดลอกเอง");
});

it("the rail keeps focus on its own button", async () => {
  await openScreen();
  expect(rail("Settings")).toHaveFocus();
});

const groupRows = (name: string) => within(screen.getByRole("heading", { level: 2, name }).parentElement!).getAllByRole("listitem");
const rowName = (row: HTMLElement) => row.querySelector("span.font-semibold")!.textContent;
const chipOf = (row: HTMLElement) => row.querySelector("span.rounded-full")!;

it("opens from the rail: one h1, the tabs, then the three v6 groups as h2", async () => {
  const { task } = await openScreen();
  expect(rail("Settings")).toHaveAttribute("aria-current", "page");
  expect(screen.getByRole("tab", { name: "AI services" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getAllByRole("heading").map((h) => [h.tagName, h.textContent])).toEqual([
    ["H1", "Settings"], ["H2", "Your AI accounts"], ["H2", "Pay-per-use API keys"], ["H2", "Defaults"],
  ]);
  expect(document.getElementById("composer-input")).not.toBeVisible();
  expect(task(first)).toBeDefined();
  await user().click(screen.getByRole("tab", { name: /^Task 1/ }));
  expect(document.getElementById("composer-input")).toBeVisible();
});

it("Your AI accounts: Claude, ChatGPT, Grok in that order, each with a mark, a subtitle and exactly one chip", async () => {
  await openScreen();
  const rows = groupRows("Your AI accounts");
  expect(rows.map(rowName)).toEqual(["Claude (Claude Code)", "ChatGPT", "Grok"]);
  expect(rows[0]).toHaveTextContent("Your Claude plan, through Claude Code");
  expect(rows[1]).toHaveTextContent("Your ChatGPT plan");
  expect(rows[2]).toHaveTextContent("Your Grok subscription");
  expect(rows.map((r) => chipOf(r).textContent)).toEqual(["–Set up in Claude Code", "–Set up in Terminal", "–Set up in Terminal"]);
  for (const row of rows) {
    expect(row.querySelectorAll("span.rounded-full")).toHaveLength(1);
    expect(row.querySelector("span[aria-hidden]")).toHaveAttribute("aria-hidden", "true");
  }
  expect(rows.map((r) => r.querySelector("span[aria-hidden]")!.textContent)).toEqual(["C", "G", "X"]);
});

it("ChatGPT and Grok show the real device-code steps and one copyable command each; Claude has no command", async () => {
  const { u } = await openScreen();
  const [claude, chatgpt, grok] = groupRows("Your AI accounts");
  const steps = "Open Terminal and run the command below. It shows a link and a code: open the link in your browser, enter the code, and Terminal finishes the sign-in.";
  expect(within(chatgpt!).getByText(steps)).toBeVisible();
  expect(within(grok!).getByText(steps)).toBeVisible();
  expect(within(chatgpt!).getByText("chela login codex")).toBeVisible();
  expect(within(grok!).getByText("chela login grok")).toBeVisible();
  expect(chatgpt).toHaveTextContent("Already signed in to the Codex app? chela uses that sign-in too.");
  expect(claude).toHaveTextContent("Sign in with the Claude Code app on this computer.");
  expect(within(claude!).queryByRole("button")).toBeNull();
  // Neither CLI opens a browser: no step may say so.
  expect(screen.getByRole("tabpanel").textContent).not.toMatch(/browser that opens|opens? (a|your) browser for you|Open sign-in page/i);
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  await u.click(within(grok!).getByRole("button", { name: "Copy" }));
  expect(writeText).toHaveBeenCalledWith("chela login grok");
  expect(within(grok!).getByRole("button", { name: "Copied" })).toBeVisible();
});

it("Pay-per-use API keys: Anthropic and OpenAI rows, one outside-chela chip each, no key field, one shared note", async () => {
  await openScreen();
  const rows = groupRows("Pay-per-use API keys");
  expect(rows.map(rowName)).toEqual(["Anthropic API", "OpenAI API"]);
  expect(rows.map((r) => chipOf(r).textContent)).toEqual(["–Set up outside chela app", "–Set up outside chela app"]);
  expect(screen.getByText("API keys are set up in chela itself, outside this app.")).toBeVisible();
  const panel = screen.getByRole("tabpanel");
  expect(panel.querySelectorAll('input, textarea, button[aria-pressed]')).toHaveLength(0);
  // The intro stays honest about what the app cannot check.
  expect(screen.getByText(/chela app can't check sign-in or usage yet\./)).toHaveClass("text-muted");
});

it("classifies by how a service bills: DeepSeek is pay-per-use; OpenCode, Z.ai and unknown go to a neutral Other services group", async () => {
  await openScreen({ ...choice, models: [{ id: "deepseek-v4", provider: "deepseek" }, { id: "glm-5.2", provider: "zai" }, { id: "opencode/deepseek-v4.1-flash", provider: "opencode" }], default_model: "deepseek-v4" });
  expect(groupRows("Pay-per-use API keys").map(rowName)).toEqual(["Anthropic API", "OpenAI API", "DeepSeek"]);
  expect(groupRows("Other services").map(rowName)).toEqual(["Z.ai (GLM)", "OpenCode"]);
  for (const row of [...groupRows("Pay-per-use API keys"), ...groupRows("Other services")]) {
    expect(row.querySelectorAll("span.rounded-full"), rowName(row)!).toHaveLength(1);
    expect(chipOf(row).textContent).toBe("–Set up outside chela app");
  }
  // The neutral group makes no billing claim: no "pay per use" in its rows.
  for (const row of groupRows("Other services")) expect(row.textContent).not.toMatch(/pay|per use|subscription|free/i);
  expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Your AI accounts", "Pay-per-use API keys", "Other services", "Defaults"]);
});

it("no Other services group when every offered service is a known one", async () => {
  await openScreen();
  expect(screen.queryByRole("heading", { name: "Other services" })).toBeNull();
});

it("rule 21: free text that arrives with a failed turn is never rendered, and no row shows a raw key or placeholder", async () => {
  const { task } = await openScreen();
  act(() => { task(first).frame({ type: "turn_started" }); task(first).frame({ type: "turn_failed", reason: "usage_limit", message: "SECRET-RAW-CHELA-TEXT", detail: "SECRET-RAW-CHELA-TEXT" }); });
  expect(screen.getByText("The AI service didn't work on the last task")).toBeVisible();
  expect(document.body.textContent).not.toContain("SECRET-RAW-CHELA-TEXT");
  // Row names and chips come only from fixed keys: every visible row text is a known catalog string.
  for (const row of screen.getAllByRole("listitem")) expect(row.textContent).not.toMatch(/\{\{|ai\.[a-z_.]+/);
});

it("honesty: no Verified, Connected, Test, Add or Remove key, Sign out, usage, fallback, Full access", async () => {
  await openScreen();
  const body = screen.getByRole("tabpanel").textContent ?? "";
  for (const text of ["Verified", "Connected", "Signed out", "Sign out", "Test", "Add key", "Remove key", "Checking", "used this week", "% used", "Spending cap", "Fallback", "isn't available", "Full access", "Keychain"]) {
    expect(body, text).not.toContain(text);
  }
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByRole("button", { name: /test|add|remove|sign/i })).toBeNull();
  // Exactly one select: Model for new tasks.
  expect(screen.getAllByRole("combobox")).toHaveLength(1);
});

it("Defaults: Model for new tasks is a labelled select with the default marked and the full id in title; choosing sets the choice", async () => {
  const { u } = await openScreen();
  const select = screen.getByRole("combobox", { name: "Model for new tasks" });
  expect(select).toHaveAccessibleDescription("Applies to new tasks. Open tasks keep their model.");
  const options = within(select).getAllByRole("option");
  expect(options.map((o) => o.textContent)).toEqual(["claude-sonnet-5 · Claude (Claude Code) (default)", "gpt-6.2 · ChatGPT"]);
  expect(options[1]).toHaveAttribute("title", GPT.id);
  expect(select).toHaveValue(CLAUDE.id);
  await u.selectOptions(select, GPT.id);
  expect(select).toHaveValue(GPT.id);
});

it("Defaults: one model shows it as text with the single-model line and no select; a legacy bridge hides Defaults", async () => {
  await openScreen({ models: [CLAUDE], default_model: CLAUDE.id });
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.getByText("Only one model is set up.")).toBeVisible();
  expect(screen.getByText("claude-sonnet-5 · Claude (Claude Code) (default)")).toBeVisible();
  cleanup();
  await openScreen({});
  expect(screen.queryByText("Defaults")).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(groupRows("Your AI accounts")).toHaveLength(3);
});

it.each([
  ["sign_in_required"], ["usage_limit"], ["model_unavailable"],
])("after %s the visible task's own service row shows ONE chip, \"The AI service didn't work on the last task\", and it clears on the next turn", async (reason) => {
  const { task } = await openScreen();
  const rows = () => groupRows("Your AI accounts");
  expect(screen.queryByText("The AI service didn't work on the last task")).toBeNull();
  act(() => { task(first).frame({ type: "turn_started" }); task(first).frame({ type: "turn_failed", reason }); });
  const chip = screen.getByText("The AI service didn't work on the last task");
  expect(chip.closest("li")).toBe(rows()[1]); // ChatGPT: the task's provider
  expect(chip).toHaveClass("text-warn");
  expect(screen.getAllByText("The AI service didn't work on the last task")).toHaveLength(1);
  expect(rows()[1]!.querySelectorAll("span.rounded-full")).toHaveLength(1);
  expect(rows()[1]).not.toHaveTextContent("Set up in Terminal");
  expect(rows()[2]).toHaveTextContent("Set up in Terminal");
  act(() => { task(first).frame({ type: "turn_ended", stop_reason: "error" }); task(first).frame({ type: "turn_started" }); });
  expect(screen.queryByText("The AI service didn't work on the last task")).toBeNull();
  expect(rows()[1]).toHaveTextContent("Set up in Terminal");
});

it("a failure for an API-key service marks its row in the API-key group", async () => {
  const { task } = await openScreen({ ...choice, models: [{ id: "deepseek-v4", provider: "deepseek" }], default_model: "deepseek-v4" }, info({ model: "deepseek-v4", provider: "deepseek" }));
  act(() => { task(first).frame({ type: "turn_started" }); task(first).frame({ type: "turn_failed", reason: "usage_limit" }); });
  expect(screen.getByText("The AI service didn't work on the last task").closest("li")).toBe(groupRows("Pay-per-use API keys")[2]);
});

it("the single-task page lists the same rows, no Defaults, no link, and the Thai screen", async () => {
  const sockets: FixtureSocket[] = [];
  const open = () => { const s = new FixtureSocket(); sockets.push(s); return s as unknown as WebSocket; };
  render(<App token="tok" open={open} />);
  act(() => sockets[0]!.onopen?.());
  act(() => sockets[0]!.frame(info({ model: "chatgpt-codex/gpt-6.2-sol" })));
  await user().click(rail("Settings"));
  expect(groupRows("Your AI accounts")).toHaveLength(3);
  expect(screen.queryByText("Defaults")).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
  await act(() => i18n.changeLanguage("th"));
  expect(screen.getByRole("heading", { level: 1, name: "ตั้งค่า" })).toBeVisible();
  expect(screen.getByRole("heading", { level: 2, name: "บัญชี AI ของคุณ" })).toBeVisible();
  expect(screen.getByRole("heading", { level: 2, name: "คีย์ API แบบจ่ายตามการใช้งาน" })).toBeVisible();
  expect(screen.getAllByText("ตั้งค่าใน Terminal")).toHaveLength(2);
  expect(screen.getByText("ตั้งค่าใน Claude Code")).toBeVisible();
  expect(screen.getAllByText("ตั้งค่านอกแอป chela")).toHaveLength(2);
  expect(screen.getAllByRole("button", { name: "คัดลอก" })).toHaveLength(2);
});

it("Thai: the failure chip, the model select and the steps text render", async () => {
  const { task } = await openScreen();
  await act(() => i18n.changeLanguage("th"));
  act(() => { task(first).frame({ type: "turn_started" }); task(first).frame({ type: "turn_failed", reason: "sign_in_required" }); });
  expect(screen.getByText("บริการ AI ใช้ไม่ได้ในงานล่าสุด")).toBeVisible();
  expect(screen.getByRole("combobox", { name: "โมเดลสำหรับงานใหม่" })).toBeVisible();
  expect(screen.getAllByText(/ระบบจะแสดงลิงก์และรหัส/)).toHaveLength(2);
});

it("every new ai.* key has EN and TH text, and the steps say the CLI shows a link and a code", () => {
  for (const key of ["ai.group.accounts", "ai.group.keys", "ai.group.defaults", "ai.chip.terminal", "ai.chip.claude_code", "ai.chip.outside", "ai.chip.failed", "ai.option_default", "ai.signin.device_steps", "ai.group.other", "ai.keys.note"]) {
    expect(i18n.getResource("en", "translation", key), key).toBeTruthy();
    expect(i18n.getResource("th", "translation", key), key).toBeTruthy();
  }
  expect(i18n.getResource("en", "translation", "ai.signin.device_steps")).toMatch(/shows a link and a code/);
});

it("a rejected clipboard write says so politely, selects the command, and Copied still times out", async () => {
  const { u } = await openScreen();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const copy = within(groupRows("Your AI accounts")[1]!).getByRole("button", { name: "Copy" });
    await u.click(copy);
    const live = screen.getByText("Couldn't copy. Select the command and copy it yourself.");
    expect(live).toHaveAttribute("aria-live", "polite");
    await u.click(copy);
    expect(screen.queryByText(/Couldn't copy/)).toBeNull();
    expect(within(groupRows("Your AI accounts")[1]!).getByRole("button", { name: "Copied" })).toBeVisible();
    act(() => { vi.advanceTimersByTime(2100); });
    expect(within(groupRows("Your AI accounts")[1]!).getByRole("button", { name: "Copy" })).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

it("the API-key note says only that keys are set up in chela itself: no link, no address, no copy row, EN and TH, on the managed route", async () => {
  await openScreen();
  expect(screen.getByText("API keys are set up in chela itself, outside this app.")).toBeVisible();
  expect(screen.queryByRole("link")).toBeNull();
  expect(document.querySelector('a[target="_blank"]')).toBeNull();
  expect(screen.queryByText(/github\.com/)).toBeNull();
  expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(2); // the two sign-in commands only
  await act(() => i18n.changeLanguage("th"));
  expect(screen.getByText("คีย์ API ตั้งค่าใน chela เอง ไม่ได้ตั้งค่าในแอปนี้")).toBeVisible();
});

it("an unknown provider from the bridge becomes a row in Other services with the neutral chip", async () => {
  await openScreen({ ...choice, models: [CLAUDE, { id: "mystery/model-1", provider: "mystery" }], default_model: CLAUDE.id });
  const rows = groupRows("Other services");
  expect(rows.map(rowName)).toEqual(["Other service"]);
  expect(chipOf(rows[0]!).textContent).toBe("–Set up outside chela app");
  expect(rows[0]).toHaveTextContent("Another service");
});

it("a hostile model id on task_info (bidi override) is dropped by the protocol: nothing from it is rendered", async () => {
  await openScreen(choice, info({ model: "evil\u202Emodel" }));
  expect(document.body.textContent).not.toMatch(/evil|\u202E/);
  expect(groupRows("Your AI accounts")).toHaveLength(3);
});

it("unique code ids across every copy row (aria-describedby targets)", async () => {
  await openScreen();
  const ids = [...document.querySelectorAll("code[id]")].map((el) => el.id);
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(2);
});

// ---- #469: API keys in the Keychain, live status and Test (macOS desktop) -----------------------------------------------

const KEY = "sk-ant-SECRETVALUE-a1F4";
const ANTHROPIC = { id: "claude-sonnet-5", provider: "anthropic" };
const OPENAI = { id: "gpt-6", provider: "openai" };
const keyChoice = { ...choice, models: [CLAUDE, GPT, ANTHROPIC, OPENAI], default_model: CLAUDE.id };

type Call = { action: string; [key: string]: unknown };
/** A fake desktop host: it answers `ai_services` like the real one (the key goes in once and never comes back). */
/** The bundled suggestions (a copy of `models::suggested`) and a live list that has one more model. */
const OC_BUNDLED = ["opencode/deepseek-v4.1-flash", "opencode/glm-5.3"];
const OC_IDS = ["opencode/deepseek-v4.1-flash", "opencode/glm-5.3", "opencode/glm-5.3-flash"];
const CC_IDS = ["agent/sonnet", "agent/opus", "agent/haiku"];
const PREFIX: Record<string, string> = { opencode: "opencode/", claude_code: "agent/", grok: "grok-sub/", chatgpt: "chatgpt-codex/" };
function aiHost(over: { claude?: boolean; list?: "live" | "bundled" | "refuse"; listIds?: string[]; listGate?: Promise<void>; keyPresent?: boolean; modelGate?: (id: string) => Promise<void>; modelReplyGate?: (id: string) => Promise<void>; preAdded?: string[]; models?: boolean; modelAnswer?: Record<string, unknown>; keys?: boolean; checkable?: boolean; busyAtOpen?: boolean; problem?: string | null; notice?: string | null; services?: Record<string, string>; test?: () => Promise<string>; save?: string; subscriptions?: boolean } = {}) {
  /** While a Test runs it holds the host's one probe slot, like the real host: a status without `wait` answers not live (unsaved services Unknown), one with `wait` waits for the Test to end. */
  let testRunning: Promise<void> | null = null;
  const saved = new Map<string, string>();
  const calls: Call[] = [];
  const added = new Set<string>(over.preAdded ?? []);
  /** While set, every status answer waits for it (the post-toggle refresh is held). */
  const hold: { status: Promise<void> | null } = { status: null };
  const reply = async (request: Call): Promise<unknown> => {
    calls.push(request);
    switch (request.action) {
      case "status":
        if (hold.status) await hold.status;
        if (testRunning !== null && request.wait === true) await testRunning;
        {
        const notLive = (over.busyAtOpen || testRunning !== null) && request.wait !== true;
        return {
          outcome: "status", keys: over.keys ?? true, checkable: over.checkable ?? true, problem: over.problem ?? null, notice: over.notice ?? null,
          // A Test holds the live check: the first answer is not live, the one that waits for it is.
          live: !notLive,
          services: notLive && testRunning !== null ? [] : Object.entries(over.services ?? {}).map(([provider, state]) => ({ provider, state })),
          saved: [...saved].map(([provider, key]) => ({ provider, last4: key.slice(-4) })),
          models: [
            ...(over.models ? [{ provider: "opencode", key_present: over.keyPresent ?? saved.has("opencode"), addable: OC_BUNDLED, added: [...added].filter((id) => id.startsWith("opencode/")) }] : []),
            ...(over.claude ? [{ provider: "claude_code", key_present: true, addable: CC_IDS, added: [...added].filter((id) => id.startsWith("agent/")) }] : []),
            // Grok and ChatGPT: no key and no suggestions; the page gates them on the signed-in state.
            ...(over.subscriptions ? [{ provider: "grok", key_present: true, addable: [], added: [...added].filter((id) => id.startsWith("grok-sub/")) }, { provider: "chatgpt", key_present: true, addable: [], added: [...added].filter((id) => id.startsWith("chatgpt-codex/")) }] : []),
          ],
        };
        }
      case "list":
        await over.listGate;
        if (over.list === "refuse") return { outcome: "model_refused", reason: "not_available" };
        return { outcome: "model_list", provider: request.provider, source: over.list ?? "live", models: over.listIds ?? (over.list === "bundled" ? OC_BUNDLED : OC_IDS) };
      case "model":
        if (over.modelAnswer) { await over.modelReplyGate?.(String(request.model)); return over.modelAnswer; }
        if (!String(request.model).startsWith(PREFIX[String(request.provider)] ?? "opencode/")) return { outcome: "model_refused", reason: "invalid_id" };
        await over.modelGate?.(String(request.model));
        if (request.on === true) added.add(String(request.model));
        else added.delete(String(request.model));
        {
          // Committed in request order; only the delivery of the answer can be held (and so reordered).
          const answer = { outcome: "model_saved", provider: request.provider, added: [...added].filter((id) => id.startsWith(PREFIX[String(request.provider)] ?? "opencode/")) };
          await over.modelReplyGate?.(String(request.model));
          return answer;
        }
      case "save":
        if (over.save) return { outcome: "refused", reason: over.save };
        saved.set(String(request.provider), String(request.key));
        return { outcome: "saved", provider: request.provider, last4: String(request.key).slice(-4) };
      case "remove":
        saved.delete(String(request.provider));
        return { outcome: "removed", provider: request.provider };
      case "test": {
        const owner = { "claude-sonnet-5": "anthropic", "gpt-6": "openai", "opencode/deepseek-v4.1-flash": "opencode" }[String(request.model)];
        // The key is read when the Test starts, before the child runs, as the real host does.
        const key = owner === undefined ? undefined : saved.get(owner);
        let done!: () => void;
        testRunning = new Promise<void>((resolve) => { done = resolve; });
        const result = await (over.test?.() ?? Promise.resolve("works")).finally(() => { testRunning = null; done(); });
        return { outcome: "tested", result, provider: owner ?? null, app_key: key !== undefined, last4: key?.slice(-4) ?? null };
      }
      default:
        return { outcome: "unavailable" };
    }
  };
  const invoke = vi.fn(async (command: string, args?: object) => (command === "ai_services" ? reply((args as { request: Call }).request) : null));
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };
  return { calls, saved, hold };
}
afterEach(() => { delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__; });
const row = async (group: string, name: string) => {
  await screen.findByRole("heading", { level: 2, name: group });
  return groupRows(group).find((r) => rowName(r) === name)!;
};
const testButton = (r: HTMLElement) => within(r).getByRole("button", { name: /^Test / });
/** Opens a card's folded "Add a model" panel (a model's Test lives on its row inside it). */
const openAddModel = async (u: ReturnType<typeof user>, r: HTMLElement, service: string) => {
  const toggle = within(r).getByRole("button", { name: new RegExp(`^Add a model\\s*${service}`) });
  if (toggle.getAttribute("aria-expanded") !== "true") await u.click(toggle);
};

describe("OpenCode key card (#482)", () => {
  const OC = { id: "opencode/deepseek-v4.1-flash", provider: "opencode" };
  const HINT = /To use an OpenCode model, add its id/;
  it("is listed with a key field when keys can be managed, even with no OpenCode model, and no longer sends the person to config.json", async () => {
    aiHost();
    await openScreen(keyChoice);
    const oc = await row("Other services", "OpenCode");
    expect(within(oc).getByLabelText("API key for OpenCode")).toHaveAttribute("type", "password");
    expect(within(oc).queryByText(HINT)).toBeNull();
    expect(oc.textContent).not.toContain("config.json");
    // No test is possible without a listed model, and this host has no Add a model control (#508): no Test, a fixed line.
    expect(within(oc).queryByRole("button", { name: /^Test / })).toBeNull();
    expect(within(oc).getByText("No OpenCode model in the menu to test.")).toBeVisible();
  });
  it("hides the hint and enables Test when the catalog lists an OpenCode model; Save sends only the provider and key", async () => {
    const host = aiHost({ models: true });
    const { u } = await openScreen({ ...keyChoice, models: [...keyChoice.models, OC] });
    const oc = await row("Other services", "OpenCode");
    expect(within(oc).queryByText(HINT)).toBeNull();
    await u.type(within(oc).getByLabelText("API key for OpenCode"), "sk-oc-SECRETVALUE-a1F4");
    await u.click(within(oc).getByRole("button", { name: "Save" }));
    expect(await within(await row("Other services", "OpenCode")).findByText("••••••••a1F4")).toBeVisible();
    expect(host.calls.filter((c) => c.action === "save")).toEqual([{ action: "save", provider: "opencode", key: "sk-oc-SECRETVALUE-a1F4" }]);
    expect(document.body.innerHTML).not.toContain("SECRETVALUE");
    // No Test in the card's header: the model's own row has it, always visible (not inside the folded "Add a model").
    const card = await row("Other services", "OpenCode");
    expect(within(card).queryByRole("button", { name: /^Test (OpenCode|opencode\/glm)/ })).toBeNull();
    await u.click(within(card).getByRole("button", { name: `Test ${OC.id}` }));
    await waitFor(() => expect(host.calls.filter((c) => c.action === "test")).toEqual([{ action: "test", model: OC.id }]));
  });
  it("a key set outside shows Add a model; switches turn models on at once and send one closed request each (#486)", async () => {
    const host = aiHost({ models: true, keyPresent: true, services: { opencode: "set_outside" } });
    const { u } = await openScreen(keyChoice);
    const oc = await row("Other services", "OpenCode");
    expect(oc.textContent).not.toContain("config.json");
    expect(within(oc).queryByRole("switch")).toBeNull();
    const add = within(oc).getByRole("button", { name: /^Add a model/ });
    expect(add).toHaveAttribute("aria-expanded", "false");
    await u.click(add);
    expect(add).toHaveAttribute("aria-expanded", "true");
    const switches = within(oc).getAllByRole("switch");
    expect(switches.map((s) => s.getAttribute("aria-checked"))).toEqual(["false", "false", "false"]);
    expect(within(oc).getByText("opencode/glm-5.3")).toBeVisible();
    await u.click(within(oc).getByRole("switch", { name: "glm-5.3" }));
    await waitFor(() => expect(within(oc).getByRole("switch", { name: "glm-5.3" })).toBeChecked());
    expect(host.calls.filter((c) => c.action === "model")).toEqual([{ action: "model", provider: "opencode", model: "opencode/glm-5.3", on: true }]);
    await u.click(within(oc).getByRole("switch", { name: "glm-5.3" }));
    await waitFor(() => expect(within(oc).getByRole("switch", { name: "glm-5.3" })).not.toBeChecked());
    expect(host.calls.filter((c) => c.action === "model").at(-1)).toEqual({ action: "model", provider: "opencode", model: "opencode/glm-5.3", on: false });
    // Only OpenCode has a list: no other card has the button.
    for (const name of ["Anthropic API", "OpenAI API"]) expect(within(await row("Pay-per-use API keys", name)).queryByRole("button", { name: /^Add a model/ })).toBeNull();
  });
  it("with no key it says to save one and shows no switch (#486)", async () => {
    aiHost({ models: true });
    await openScreen(keyChoice);
    const oc = await row("Other services", "OpenCode");
    expect(within(oc).getByText("Save your OpenCode key to add its models.")).toBeVisible();
    expect(within(oc).queryByRole("button", { name: /^Add a model/ })).toBeNull();
    expect(within(oc).queryByRole("switch")).toBeNull();
    expect(oc.textContent).not.toContain("config.json");
  });
  it("a saved key turns the line into the Add a model button (#486)", async () => {
    aiHost({ models: true });
    const { u } = await openScreen(keyChoice);
    const oc = await row("Other services", "OpenCode");
    await u.type(within(oc).getByLabelText("API key for OpenCode"), "sk-oc-SECRETVALUE-a1F4");
    await u.click(within(oc).getByRole("button", { name: "Save" }));
    expect(await within(await row("Other services", "OpenCode")).findByRole("button", { name: /^Add a model/ })).toBeVisible();
  });
  it("a refused change keeps the switch off and says why, in a live notice (#486)", async () => {
    aiHost({ models: true, keyPresent: true, services: { opencode: "set_outside" }, modelAnswer: { outcome: "model_refused", reason: "not_saved" } });
    const { u } = await openScreen(keyChoice);
    const oc = await row("Other services", "OpenCode");
    await u.click(within(oc).getByRole("button", { name: /^Add a model/ }));
    await u.click(within(oc).getByRole("switch", { name: "glm-5.3-flash" }));
    expect(await within(oc).findByRole("alert")).toHaveTextContent("The change couldn't be saved. Try again.");
    expect(within(oc).getByRole("switch", { name: "glm-5.3-flash" })).not.toBeChecked();
  });
  it("when the menu is full the switches that are off are disabled, and one that is on can still be turned off (#486)", async () => {
    const eight = [CLAUDE, GPT, ANTHROPIC, OPENAI, { id: "m5", provider: "zai" }, { id: "m6", provider: "zai" }, { id: "m7", provider: "zai" }, { id: "opencode/glm-5.3", provider: "opencode" }];
    const host = aiHost({ models: true, keyPresent: true, preAdded: ["opencode/glm-5.3"], services: { opencode: "set_outside" } });
    const { u } = await openScreen({ ...keyChoice, models: eight });
    const oc = await row("Other services", "OpenCode");
    await u.click(within(oc).getByRole("button", { name: /^Add a model/ }));
    expect(within(oc).getByText("The model menu is full (8 models). Turn one off to add another.")).toBeVisible();
    for (const name of ["deepseek-v4.1-flash", "glm-5.3-flash"]) expect(within(oc).getByRole("switch", { name })).toBeDisabled();
    expect(within(oc).getByRole("switch", { name: "glm-5.3" })).toBeEnabled();
    await u.click(within(oc).getByRole("switch", { name: "glm-5.3-flash" }));
    expect(host.calls.filter((c) => c.action === "model")).toEqual([]);
    await u.click(within(oc).getByRole("switch", { name: "glm-5.3" }));
    await waitFor(() => expect(host.calls.filter((c) => c.action === "model")).toEqual([{ action: "model", provider: "opencode", model: "opencode/glm-5.3", on: false }]));
  });
  it("the host's own key answer gates the switches: an env-only key shows them while chela's status is busy or failed (#486)", async () => {
    // No saved key, chela reports nothing set up and not checkable, yet the host says the key is there.
    aiHost({ models: true, keyPresent: true, checkable: false });
    const { u } = await openScreen(keyChoice);
    const oc = await row("Other services", "OpenCode");
    expect(within(oc).queryByText(/to add its models/)).toBeNull();
    await u.click(within(oc).getByRole("button", { name: /^Add a model/ }));
    expect(within(oc).getAllByRole("switch")).toHaveLength(3);
  });
  it("a saved key that the host does not report as present shows no switches (#486)", async () => {
    aiHost({ models: true, keyPresent: false, services: { opencode: "set_outside" } });
    await openScreen(keyChoice);
    const oc = await row("Other services", "OpenCode");
    expect(within(oc).getByText("Save your OpenCode key to add its models.")).toBeVisible();
    expect(within(oc).queryByRole("switch")).toBeNull();
  });
  it("a Test result belongs to the model it tested: when that model leaves the menu, 'Works' goes (#486)", async () => {
    aiHost({ models: true, keyPresent: true, services: { opencode: "set_outside" } });
    const { u, management } = await openScreen({ ...keyChoice, models: [...keyChoice.models, OC] });
    const oc = await row("Other services", "OpenCode");
    await openAddModel(u, oc, "OpenCode");
    await u.click(within(oc).getByRole("button", { name: `Test ${OC.id}` }));
    expect(await within(oc).findByText(/Works/)).toBeVisible();
    // The host removes the model: the next snapshot no longer lists it.
    act(() => management().frame(snapshot(keyChoice)));
    await waitFor(() => expect(within(oc).queryByText(/Works/)).toBeNull());
    // The same id is the target again: its own result is the one shown.
    act(() => management().frame(snapshot({ ...keyChoice, models: [...keyChoice.models, OC] })));
    expect(await within(oc).findByText(/Works/)).toBeVisible();
    // A different model becoming the target hides it.
    act(() => management().frame(snapshot({ ...keyChoice, models: [...keyChoice.models, { id: "opencode/glm-5.3", provider: "opencode" }] })));
    await waitFor(() => expect(within(oc).queryByText(/Works/)).toBeNull());
  });
  it("two overlapping saves: each pending switch is aria-disabled, focus stays put, and a second activation of it sends nothing (#486)", async () => {
    const gates = new Map<string, () => void>();
    const host = aiHost({ models: true, keyPresent: true, services: { opencode: "set_outside" }, modelGate: (id) => new Promise<void>((resolve) => gates.set(id, resolve)) });
    const { u } = await openScreen(keyChoice);
    const oc = await row("Other services", "OpenCode");
    await u.click(within(oc).getByRole("button", { name: /^Add a model/ }));
    const glm = within(oc).getByRole("switch", { name: "glm-5.3" });
    const gpt = within(oc).getByRole("switch", { name: "glm-5.3-flash" });
    glm.focus();
    await u.keyboard(" ");
    await waitFor(() => expect(glm).toHaveAttribute("aria-disabled", "true"));
    expect(glm).toHaveFocus();
    expect(glm).not.toBeDisabled();
    // The other switch is still usable and takes focus; its request overlaps the first.
    await u.tab();
    expect(within(oc).getByRole("switch", { name: "glm-5.3-flash" })).toHaveFocus();
    await u.keyboard(" ");
    await waitFor(() => expect(gpt).toHaveAttribute("aria-disabled", "true"));
    expect(gpt).toHaveFocus();
    // Activating the pending glm switch again sends nothing.
    await u.click(glm);
    expect(host.calls.filter((c) => c.action === "model")).toEqual([
      { action: "model", provider: "opencode", model: "opencode/glm-5.3", on: true },
      { action: "model", provider: "opencode", model: "opencode/glm-5.3-flash", on: true },
    ]);
    // The answers arrive in the other order; both switches end on, with no pending mark.
    gates.get("opencode/glm-5.3-flash")!();
    gates.get("opencode/glm-5.3")!();
    // Turned on, a model moves from the folded list to the rows above it (a new element); the answers decide what shows.
    const on = (name: string) => within(oc).getByRole("switch", { name });
    await waitFor(() => expect(on("glm-5.3")).toBeChecked());
    await waitFor(() => expect(on("glm-5.3-flash")).toBeChecked());
    expect(on("glm-5.3")).not.toHaveAttribute("aria-disabled");
    expect(on("glm-5.3-flash")).not.toHaveAttribute("aria-disabled");
  });
  it("a toggle keeps the card: with the follow-up status held, the switches stay visible and focused (#486)", async () => {
    const host = aiHost({ models: true, keyPresent: true, services: { opencode: "set_outside" } });
    const { u } = await openScreen(keyChoice);
    const oc = await row("Other services", "OpenCode");
    await u.click(within(oc).getByRole("button", { name: /^Add a model/ }));
    const glm = within(oc).getByRole("switch", { name: "glm-5.3" });
    let release!: () => void;
    host.hold.status = new Promise<void>((resolve) => { release = resolve; });
    glm.focus();
    await u.keyboard(" ");
    const now = () => within(oc).getByRole("switch", { name: "glm-5.3" });
    await waitFor(() => expect(now()).toBeChecked());
    // The status that follows is still held: all three switches are there (the one that is on moved up to the rows), and focus followed it.
    expect(within(oc).getAllByRole("switch")).toHaveLength(3);
    await waitFor(() => expect(now()).toHaveFocus());
    release();
    await waitFor(() => expect(host.calls.filter((c) => c.action === "status").length).toBeGreaterThan(1));
    expect(within(oc).getAllByRole("switch")).toHaveLength(3);
    expect(now()).toBeChecked();
    expect(now()).toHaveFocus();
  });
  it("two toggles whose answers arrive in the other order end in the right state (#486)", async () => {
    const gates = new Map<string, () => void>();
    const host = aiHost({ models: true, keyPresent: true, services: { opencode: "set_outside" }, modelReplyGate: (id) => new Promise<void>((resolve) => gates.set(id, resolve)) });
    const { u } = await openScreen(keyChoice);
    const oc = await row("Other services", "OpenCode");
    await u.click(within(oc).getByRole("button", { name: /^Add a model/ }));
    const glm = within(oc).getByRole("switch", { name: "glm-5.3" });
    const gpt = within(oc).getByRole("switch", { name: "glm-5.3-flash" });
    // Hold the follow-up status too, so only the answers decide what the switches show.
    host.hold.status = new Promise<void>(() => {});
    await u.click(glm);
    await u.click(gpt);
    // The host committed glm, then gpt (so its answer for gpt lists both); delivery is reversed.
    await waitFor(() => expect(host.calls.filter((c) => c.action === "model")).toHaveLength(2));
    const on = (name: string) => within(oc).getByRole("switch", { name });
    gates.get("opencode/glm-5.3-flash")!();
    await waitFor(() => expect(on("glm-5.3-flash")).toBeChecked());
    gates.get("opencode/glm-5.3")!(); // the older answer lists only glm
    await waitFor(() => expect(on("glm-5.3")).toBeChecked());
    expect(on("glm-5.3-flash")).toBeChecked();
    expect(within(oc).getByRole("button", { name: /^Add a model/ })).toBeVisible();
  });
  it("without the desktop host (web page) it is not listed unless the catalog offers it", async () => {
    await openScreen(keyChoice);
    expect(screen.queryByRole("heading", { level: 2, name: "Other services" })).toBeNull();
  });
});

it("macOS desktop: each row has one live pill, a header Test only on the key cards, and no pill is a button", async () => {
  aiHost({ subscriptions: true, services: { chatgpt: "signed_in", grok: "needs_sign_in", anthropic: "not_set_up", openai: "set_outside" } });
  await openScreen(keyChoice);
  const accounts = groupRows("Your AI accounts");
  await within(accounts[1]!).findByText("Signed in");
  expect(accounts.map((r) => chipOf(r).textContent)).toEqual(["Can't check here", "Signed in", "Needs sign-in"]);
  expect(groupRows("Pay-per-use API keys").map((r) => chipOf(r).textContent)).toEqual(["Not set up", "Set up outside chela app"]);
  for (const r of [...accounts, ...groupRows("Pay-per-use API keys")]) {
    expect(r.querySelectorAll("span.rounded-full"), rowName(r)!).toHaveLength(1);
    expect(chipOf(r).closest("button")).toBeNull();
  }
  expect(within(accounts[0]!).queryByRole("button", { name: /^Test / })).toBeNull();
  for (const r of groupRows("Pay-per-use API keys")) expect(testButton(r)).toBeVisible();
  // Grok and ChatGPT test each model on its own row: no Test in the header, whatever the sign-in state. The signed-in ChatGPT
  // card shows its model's row with Test at once (not folded); the Grok card, known to be signed out, has none.
  expect(within(accounts[1]!).queryByRole("button", { name: "Test ChatGPT" })).toBeNull();
  expect(within(accounts[1]!).getByRole("button", { name: `Test ${GPT.id}` })).toBeVisible();
  expect(within(accounts[2]!).queryByRole("button", { name: /^Test / })).toBeNull();
  // Not signed in to Grok, and keyChoice offers no Grok model: its row asks to sign in and does not also say there is nothing to test (#527).
  expect(within(accounts[2]!).getByText("Sign in to Grok to add its models.")).toBeVisible();
  expect(within(accounts[2]!).queryByText("No Grok model in the menu to test.")).toBeNull();
  expect(screen.getByText("Test sends one tiny request to the service. It may use a very small part of your plan or credit.")).toBeVisible();
  expect(screen.getByText(/chela app can't check usage\./)).toBeVisible();
  expect(screen.queryByText("API keys are set up in chela itself, outside this app.")).toBeNull();
});

// #512: chela now reports Claude Code's own sign-in; the card shows it, and anything it cannot say stays "Can't check here".
describe("Claude Code card status (#512)", () => {
  it("signed in: the pill says Signed in and the how-to-sign-in note is gone; there is still no Test", async () => {
    aiHost({ subscriptions: true, services: { claude_code: "signed_in", chatgpt: "signed_in" } });
    await openScreen(keyChoice);
    const card = groupRows("Your AI accounts")[0]!;
    await within(card).findByText("Signed in");
    expect(chipOf(card).textContent).toBe("Signed in");
    expect(within(card).queryByText("Sign in with the Claude Code app on this computer.")).toBeNull();
    expect(within(card).queryByRole("button", { name: /^Test / })).toBeNull();
  });
  it("signed out: the pill says Needs sign-in and the Claude Code sign-in note stays; there is no in-app sign-in button", async () => {
    aiHost({ subscriptions: true, services: { claude_code: "needs_sign_in", chatgpt: "signed_in" } });
    await openScreen(keyChoice);
    const accounts = groupRows("Your AI accounts");
    await within(accounts[1]!).findByText("Signed in");
    const card = accounts[0]!;
    expect(chipOf(card).textContent).toBe("Needs sign-in");
    expect(within(card).getByText("Sign in with the Claude Code app on this computer.")).toBeVisible();
    expect(within(card).queryByRole("button", { name: /sign/i })).toBeNull();
    expect(within(card).queryByRole("button", { name: /^Test / })).toBeNull();
  });
  it.each(["unknown", "not_set_up", "set_outside", "key_saved"])("a %s answer, or no row from an older chela, stays Can't check here", async (state) => {
    aiHost({ subscriptions: true, services: { claude_code: state, chatgpt: "signed_in" } });
    await openScreen(keyChoice);
    const accounts = groupRows("Your AI accounts");
    await within(accounts[1]!).findByText("Signed in");
    expect(chipOf(accounts[0]!).textContent).toBe("Can't check here");
    expect(within(accounts[0]!).getByText("Sign in with the Claude Code app on this computer.")).toBeVisible();
  });
  it("a chela too old to check leaves every card Can't check here, Claude Code included", async () => {
    aiHost({ subscriptions: true, checkable: false, services: { claude_code: "signed_in" } });
    await openScreen(keyChoice);
    await screen.findByText("Update chela to check and test services.");
    expect(chipOf(groupRows("Your AI accounts")[0]!).textContent).toBe("Can't check here");
  });
});

it("desktop honesty: no Verified, Connected, Signed out, Sign out, usage, fallback, Full access; no sign-in button", async () => {
  aiHost({ services: { chatgpt: "signed_in" } });
  await openScreen(keyChoice);
  await screen.findByText("Signed in");
  const body = screen.getByRole("tabpanel").textContent ?? "";
  for (const text of ["Verified", "Connected", "Signed out", "Sign out", "used this week", "% used", "Spending cap", "Fallback", "Full access"]) expect(body, text).not.toContain(text);
  // The only "sign" control is the closed "Sign in again" disclosure of the signed-in card: it never signs in itself.
  expect(screen.getAllByRole("button", { name: /sign/i }).map((b) => [b.textContent, b.getAttribute("aria-expanded")])).toEqual([["Sign in again", "false"]]);
});

it("a signed-in subscription card hides the Terminal steps behind Sign in again; a card that needs sign-in shows them", async () => {
  aiHost({ services: { chatgpt: "signed_in", grok: "needs_sign_in" } });
  const { u } = await openScreen(keyChoice);
  const accounts = groupRows("Your AI accounts");
  await within(accounts[1]!).findByText("Signed in");
  const chatgpt = accounts[1]!, grok = accounts[2]!;
  expect(within(chatgpt).queryByText("chela login codex")).toBeNull();
  const again = within(chatgpt).getByRole("button", { name: "Sign in again" });
  expect(again).toHaveAttribute("aria-expanded", "false");
  await u.click(again);
  expect(again).toHaveAttribute("aria-expanded", "true");
  expect(within(chatgpt).getByText("chela login codex")).toBeVisible();
  expect(within(grok).queryByRole("button", { name: "Sign in again" })).toBeNull();
  expect(within(grok).getByText("chela login grok")).toBeVisible();
});

it("every Settings row mark uses the one shared provider letter", async () => {
  await openScreen(keyChoice);
  const letters = (name: string) => groupRows(name).map((r) => r.querySelector("span[aria-hidden='true']")!.textContent);
  expect(letters("Your AI accounts")).toEqual([PROVIDER_LETTER.claude_code, PROVIDER_LETTER.chatgpt, PROVIDER_LETTER.grok]);
  expect(letters("Pay-per-use API keys")).toEqual([PROVIDER_LETTER.anthropic, PROVIDER_LETTER.openai]);
});

it("U1: Save sends the key once, clears the field, shows only bullets and the last four, and the page never holds the key again", async () => {
  const host = aiHost();
  const { u } = await openScreen(keyChoice);
  const anthropic = await row("Pay-per-use API keys", "Anthropic API");
  const field = within(anthropic).getByLabelText("API key for Anthropic API");
  expect(field).toHaveAttribute("type", "password");
  expect(field).toHaveAttribute("autocomplete", "off");
  expect(within(anthropic).getByText(/Saved on this computer, in chela app's own settings, where only your user account can read it/)).toBeVisible();
  const save = within(anthropic).getByRole("button", { name: "Save" });
  await u.click(save); // empty: nothing is sent
  expect(host.calls.filter((c) => c.action === "save")).toHaveLength(0);
  await u.type(field, KEY);
  await u.click(save);
  const mask = await within(await row("Pay-per-use API keys", "Anthropic API")).findByText("••••••••a1F4");
  expect(mask).toBeVisible();
  expect(host.calls.filter((c) => c.action === "save")).toEqual([{ action: "save", provider: "anthropic", key: KEY }]);
  // The typed key is gone from the DOM: not as text, not in any input.
  expect(document.body.innerHTML).not.toContain("SECRETVALUE");
  for (const input of document.querySelectorAll("input")) expect((input as HTMLInputElement).value).not.toContain("SECRETVALUE");
  const done = await row("Pay-per-use API keys", "Anthropic API");
  expect(within(done).getByText("Key saved")).toBeVisible();
  expect(within(done).queryByLabelText("API key for Anthropic API")).toBeNull();
  expect(within(done).getByRole("button", { name: "Replace Anthropic API" })).toHaveFocus();
  expect(within(done).getByRole("button", { name: "Remove Anthropic API" })).toBeVisible();
  expect(within(done).getByText("Saved key ending in a1F4")).toHaveClass("sr-only");
});

it("Replace shows the empty field again (and Cancel goes back); Remove asks for no confirm and the row is Not set up again", async () => {
  aiHost({ services: { anthropic: "not_set_up" } });
  const { u } = await openScreen(keyChoice);
  let anthropic = await row("Pay-per-use API keys", "Anthropic API");
  await u.type(within(anthropic).getByLabelText("API key for Anthropic API"), KEY);
  await u.click(within(anthropic).getByRole("button", { name: "Save" }));
  anthropic = await row("Pay-per-use API keys", "Anthropic API");
  await u.click(await within(anthropic).findByRole("button", { name: /^Replace/ }));
  const field = within(anthropic).getByLabelText("API key for Anthropic API");
  expect(field).toHaveValue("");
  expect(field).toHaveFocus();
  await u.click(within(anthropic).getByRole("button", { name: "Cancel" }));
  expect(within(anthropic).getByText("••••••••a1F4")).toBeVisible();
  await u.click(within(anthropic).getByRole("button", { name: /^Remove/ }));
  await within(anthropic).findByLabelText("API key for Anthropic API");
  expect(within(anthropic).getByText("Not set up")).toBeVisible();
  expect(within(anthropic).getByLabelText("API key for Anthropic API")).toHaveFocus();
});

it("U7: a key file problem shows a fixed warning, at launch and after a refused save, and the field is cleared", async () => {
  aiHost({ problem: "store_unreadable" });
  await openScreen(keyChoice);
  expect(await screen.findByText("chela app couldn't read its saved keys. Save your key again to replace them.")).toBeVisible();
  cleanup();
  aiHost({ save: "store_failed" });
  const { u } = await openScreen(keyChoice);
  const openai = await row("Pay-per-use API keys", "OpenAI API");
  const field = within(openai).getByLabelText("API key for OpenAI API");
  await u.type(field, KEY);
  await u.click(within(openai).getByRole("button", { name: "Save" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The key couldn't be saved. Try again.");
  expect(field).toHaveValue("");
  expect(document.body.innerHTML).not.toContain("SECRETVALUE");
});

it("#476: a failed move of an earlier version's Keychain key says so, once, above the key rows", async () => {
  aiHost({ notice: "keychain_move_failed" });
  await openScreen(keyChoice);
  const notice = await screen.findByText("chela app couldn't move a key saved by an earlier version out of your Mac's Keychain. Paste the key again to save it.");
  expect(notice).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  cleanup();
  aiHost({});
  await openScreen(keyChoice);
  await screen.findByRole("heading", { level: 2, name: "Pay-per-use API keys" });
  expect(screen.queryByText(/earlier version/)).toBeNull();
});

it("U3: Test shows Testing…, then a fixed success or plain reason in a live region; the cost note stays", async () => {
  let release: (result: string) => void = () => {};
  aiHost({ subscriptions: true, services: { chatgpt: "signed_in" }, test: () => new Promise<string>((resolve) => { release = resolve; }) });
  const { u } = await openScreen(keyChoice);
  const chatgpt = await row("Your AI accounts", "ChatGPT");
  await within(chatgpt).findByText("Signed in");
  await openAddModel(u, chatgpt, "ChatGPT");
  const test = within(chatgpt).getByRole("button", { name: `Test ${GPT.id}` });
  const status = document.getElementById(test.getAttribute("aria-describedby")!)!;
  expect(status).toHaveAttribute("role", "status");
  expect(status).toBeEmptyDOMElement();
  await u.click(test);
  expect(status).toHaveTextContent("Testing…");
  // One test at a time: every Test button is aria-disabled but stays focusable.
  expect(test).toHaveAttribute("aria-disabled", "true");
  await act(async () => release("works"));
  expect(status).toHaveTextContent("✓ Works · tested just now");
  expect(status).toHaveClass("text-ok");
  expect(status.querySelector("code")).toHaveTextContent(GPT.id);
  expect(test).not.toHaveAttribute("aria-disabled");
});

it.each([
  ["key_rejected", "✗ The service didn't accept the key."],
  ["not_signed_in", "✗ Not signed in."],
  ["unreachable", "✗ Couldn't reach the service."],
  ["credential_unreadable", "✗ The saved sign-in couldn't be read."],
  ["service_error", "✗ The service answered with an error."],
  ["service_rejected", "✗ The service refused or failed the request."],
  ["model_not_testable", "✗ This model can't be tested here."],
  ["timeout", "✗ No answer in time."],
  ["not_run", "✗ The test couldn't start."],
  ["anything-else", "✗ The service answered with an error."],
])("U3: Test result %s reads in plain words", async (result, text) => {
  aiHost({ subscriptions: true, services: { chatgpt: "signed_in" }, test: async () => result });
  const { u } = await openScreen(keyChoice);
  const chatgpt = await row("Your AI accounts", "ChatGPT");
  await within(chatgpt).findByText("Signed in");
  await openAddModel(u, chatgpt, "ChatGPT");
  await u.click(within(chatgpt).getByRole("button", { name: `Test ${GPT.id}` }));
  expect(await within(chatgpt).findByText(text)).toHaveClass("text-bad");
  expect(document.body.textContent).not.toContain("anything-else");
});

it("each Test button names its service (header) or its model id (row), so a list of buttons tells them apart", async () => {
  aiHost({ subscriptions: true, services: { chatgpt: "signed_in" } });
  await openScreen(keyChoice);
  await row("Your AI accounts", "ChatGPT");
  const names = screen.getAllByRole("button", { name: /^Test / }).map((b) => b.getAttribute("aria-label") ?? b.textContent);
  expect(names).toEqual([`Test ${GPT.id}`, "Test Anthropic API", "Test OpenAI API"]);
  expect(screen.getAllByRole("button", { name: /^Test / }).every((b) => !b.hasAttribute("aria-label"))).toBe(true);
});

it("a tab opened while a Test runs asks again and ends with the live check, not today's screen", async () => {
  const host = aiHost({ services: { chatgpt: "signed_in" }, busyAtOpen: true });
  await openScreen(keyChoice);
  await within(await row("Your AI accounts", "ChatGPT")).findByText("Signed in");
  expect(host.calls.filter((c) => c.action === "status").map((c) => c.wait)).toEqual([false, true]);
});

it("a result is shown only while it describes the current key: Replace or Remove hides it, another service's change does not", async () => {
  let release: (result: string) => void = () => {};
  aiHost({ test: () => new Promise<string>((resolve) => { release = resolve; }) });
  const { u } = await openScreen(keyChoice);
  const saveKey = async (service: string, key: string) => {
    const r = await row("Pay-per-use API keys", service);
    await u.type(within(r).getByLabelText(`API key for ${service}`), key);
    await u.click(within(r).getByRole("button", { name: "Save" }));
    await within(await row("Pay-per-use API keys", service)).findByText(/^••••••••/);
  };
  await saveKey("OpenAI API", "sk-test-OPENAI-key-1111");
  await saveKey("Anthropic API", "sk-test-ANTHRO-key-2222");
  const openai = await row("Pay-per-use API keys", "OpenAI API");
  await u.click(within(openai).getByRole("button", { name: /^Test / }));
  await act(async () => release("works"));
  expect(await within(openai).findByText("✓ Works · tested just now")).toBeVisible();
  // Another service's key changes: this result stays.
  const anthropic = await row("Pay-per-use API keys", "Anthropic API");
  await u.click(within(anthropic).getByRole("button", { name: /^Remove/ }));
  await within(anthropic).findByLabelText("API key for Anthropic API");
  expect(within(openai).getByText("✓ Works · tested just now")).toBeVisible();
  // Replace: the result about the old key is no longer shown.
  await u.click(within(openai).getByRole("button", { name: /^Replace/ }));
  await u.type(within(openai).getByLabelText("API key for OpenAI API"), "sk-test-NEWKEY-9Z8Y");
  await u.click(within(openai).getByRole("button", { name: "Save" }));
  await within(openai).findByText("••••••••9Z8Y");
  expect(within(openai).queryByText("✓ Works · tested just now")).toBeNull();
  // A Test still running when its key is removed: its answer is about a key that is gone, so nothing is shown.
  await u.click(within(openai).getByRole("button", { name: /^Test / }));
  expect(within(openai).getByRole("status")).toHaveTextContent("Testing…");
  await u.click(within(openai).getByRole("button", { name: /^Remove/ }));
  await within(openai).findByLabelText("API key for OpenAI API");
  await act(async () => release("works"));
  await waitFor(() => expect(within(openai).getByRole("status")).toHaveTextContent("Save a key first."));
  expect(within(openai).queryByText("✓ Works · tested just now")).toBeNull();
});

it("U6: Test without a model or a key is aria-disabled with the reason visible, and pressing it does nothing", async () => {
  const host = aiHost();
  const { u } = await openScreen({ ...choice, models: [CLAUDE, GPT, OPENAI], default_model: CLAUDE.id });
  const anthropic = await row("Pay-per-use API keys", "Anthropic API");
  const openai = await row("Pay-per-use API keys", "OpenAI API");
  // #508: Anthropic has no model in the menu and no "Add a model" control, so there is no Test, only a true line.
  expect(within(anthropic).queryByRole("button", { name: /^Test / })).toBeNull();
  expect(within(anthropic).getByText("No Anthropic API model in the menu to test.")).toBeVisible();
  expect(testButton(openai)).toHaveAttribute("aria-disabled", "true");
  expect(within(openai).getByText("Save a key first.")).toBeVisible();
  expect(testButton(openai)).toHaveAccessibleDescription("Save a key first.");
  await u.click(testButton(openai));
  expect(host.calls.filter((c) => c.action === "test")).toHaveLength(0);
});

it("#508: a Test result names the model it tested, as text", async () => {
  aiHost({ subscriptions: true, services: { chatgpt: "signed_in" } });
  const { u } = await openScreen({ ...choice, models: [CLAUDE, GPT], default_model: CLAUDE.id });
  const chatgpt = await row("Your AI accounts", "ChatGPT");
  await openAddModel(u, chatgpt, "ChatGPT");
  const test = within(chatgpt).getByRole("button", { name: `Test ${GPT.id}` });
  await u.click(test);
  const status = document.getElementById(test.getAttribute("aria-describedby")!)!;
  await waitFor(() => expect(status).toHaveTextContent("✓ Works · tested just now"));
  const tested = status.querySelector("code");
  expect(tested?.textContent).toBe(GPT.id);
  expect(tested).toHaveAttribute("dir", "ltr");
});

it("#508: OpenCode with no model in the menu and no key hides Test; with a model in the menu and no key there is no Test either, only the key line", async () => {
  aiHost({ models: true, keyPresent: false });
  await openScreen(keyChoice);
  const bare = await row("Other services", "OpenCode");
  expect(within(bare).queryByRole("button", { name: /^Test / })).toBeNull();
  expect(within(bare).getByText("No OpenCode model in the menu to test.")).toBeVisible();
  expect(within(bare).getByText("Save your OpenCode key to add its models.")).toBeVisible();
  cleanup();
  aiHost({ models: true, keyPresent: false });
  await openScreen({ ...keyChoice, models: [...keyChoice.models, { id: "opencode/glm-5.3", provider: "opencode" }] });
  const withModel = await row("Other services", "OpenCode");
  expect(within(withModel).queryByRole("button", { name: /^Test / })).toBeNull();
  expect(within(withModel).getByText("Save your OpenCode key to add its models.")).toBeVisible();
  expect(within(withModel).queryByText("No OpenCode model in the menu to test.")).toBeNull();
});

it("AC7: an older chela keeps keys but hides status and Test, and says to update", async () => {
  aiHost({ checkable: false });
  await openScreen(keyChoice);
  expect(await screen.findByText("Update chela to check and test services.")).toBeVisible();
  expect(screen.queryByRole("button", { name: /^Test / })).toBeNull();
  expect(groupRows("Your AI accounts").map((r) => chipOf(r).textContent)).toEqual(["Can't check here", "Can't check here", "Can't check here"]);
  expect(within(groupRows("Pay-per-use API keys")[0]!).getByLabelText("API key for Anthropic API")).toBeVisible();
});

it("U4: a host without keys (Linux, Windows) or a refused status leaves today's screen", async () => {
  aiHost({ keys: false });
  await openScreen(keyChoice);
  await waitFor(() => expect((window as unknown as { __TAURI_INTERNALS__: { invoke: ReturnType<typeof vi.fn> } }).__TAURI_INTERNALS__.invoke).toHaveBeenCalled());
  expect(groupRows("Your AI accounts").map((r) => chipOf(r).textContent)).toEqual(["–Set up in Claude Code", "–Set up in Terminal", "–Set up in Terminal"]);
  expect(screen.getByText("API keys are set up in chela itself, outside this app.")).toBeVisible();
  expect(screen.getByRole("tabpanel").querySelectorAll("input, textarea")).toHaveLength(0);
  expect(screen.queryByRole("button", { name: /^Test / })).toBeNull();
});

it("the new text exists in all four languages with the same placeholders", () => {
  const keys = Object.keys(i18n.getResourceBundle("en", "translation")).filter((k) => /^ai\.(status\.(signed_in|needs_sign_in|key_saved|not_set_up|unknown|not_checkable|update_chela)|key\.|test\.|intro_live)/.test(k));
  expect(keys.length).toBeGreaterThan(35);
  for (const lang of ["th", "ja", "zh-Hans"]) for (const key of keys) expect(i18n.getResource(lang, "translation", key), `${lang} ${key}`).toBeTruthy();
});

describe("Add a model: live list, Add by id and the Claude Code card (#491)", () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `opencode/model-${String(i + 1).padStart(2, "0")}`);
  const open = async (over: Parameters<typeof aiHost>[0] = {}, name = "OpenCode") => {
    const host = aiHost({ models: true, keyPresent: true, services: { opencode: "set_outside" }, ...over });
    const { u } = await openScreen(keyChoice);
    const card = await row("Other services", name);
    await u.click(await within(card).findByRole("button", { name: /^Add a model/ }));
    return { host, u, card };
  };
  const lists = (host: { calls: Call[] }) => host.calls.filter((c) => c.action === "list");

  it("asks the host for the list once, says so while it waits, then shows the live ids and an empty status", async () => {
    let release = () => {};
    const { host, u, card } = await open({ listGate: new Promise<void>((resolve) => { release = resolve; }), listIds: ["opencode/kimi-k3", "opencode/glm-5.3"] });
    expect(within(card).getByText("Getting OpenCode's current models…")).toBeVisible();
    expect(within(card).queryByRole("switch")).toBeNull();
    release();
    expect(await within(card).findByRole("switch", { name: "kimi-k3" })).toBeVisible();
    expect(within(card).getAllByRole("switch").map((s) => s.closest("div")!.textContent)).toEqual(["kimi-k3opencode/kimi-k3", "glm-5.3opencode/glm-5.3"]);
    expect(within(card).queryByText("Getting OpenCode's current models…")).toBeNull();
    expect(within(card).queryByText(/Showing the built-in list/)).toBeNull();
    // Closing and opening again does not ask again.
    const button = within(card).getByRole("button", { name: /^Add a model/ });
    await u.click(button);
    await u.click(button);
    expect(lists(host)).toEqual([{ action: "list", provider: "opencode" }]);
  });

  it("a built-in answer says so in one fixed line and shows the two built-in switches; a refusal does the same", async () => {
    const first = await open({ list: "bundled" });
    expect(await within(first.card).findByText("Couldn't get the current list from OpenCode. Showing the built-in list.")).toBeVisible();
    expect(within(first.card).getAllByRole("switch")).toHaveLength(2);
    cleanup();
    const second = await open({ list: "refuse" });
    expect(await within(second.card).findByText("Couldn't get the current list from OpenCode. Showing the built-in list.")).toBeVisible();
    expect(within(second.card).getAllByRole("switch")).toHaveLength(2);
  });

  it("puts the models that are on first, keeps one that is not listed, and shows a find field only above 8 models", async () => {
    const { card, u } = await open({ preAdded: ["opencode/mine-x", "opencode/model-03"], listIds: ids(10) });
    await within(card).findByRole("switch", { name: "mine-x" });
    const names = within(card).getAllByRole("switch").map((s) => s.closest("div")!.querySelector("label")!.textContent);
    expect(names.slice(0, 2)).toEqual(["mine-x", "model-03"]);
    // The two that are on are rows; the nine others are the folded list, which is what the find field is about (9 > 8).
    expect(names).toHaveLength(11);
    const find = within(card).getByLabelText("Find a model");
    expect(find).toHaveAttribute("type", "search");
    await u.type(find, "MODEL-0");
    // The two that are on stay as rows whatever is typed; the find narrows the folded list only (8 of its 9 match).
    expect(within(card).getAllByRole("switch")).toHaveLength(10);
    await u.clear(find);
    await u.type(find, "nothing-like-this");
    expect(within(card).getAllByRole("switch")).toHaveLength(2);
    expect(within(card).getByText("No model matches.")).toBeVisible();
    // M1: the words are in a polite status region.
    expect(within(card).getByText("No model matches.")).toHaveAttribute("role", "status");
  });

  it("the find field counts the folded list only: two rows plus eight folded models show none", async () => {
    const { card } = await open({ preAdded: ["opencode/model-01", "opencode/model-02"], listIds: ids(10) });
    await within(card).findByRole("switch", { name: "model-03" });
    expect(within(card).getAllByRole("switch")).toHaveLength(10);
    expect(within(card).queryByLabelText("Find a model")).toBeNull();
  });

  it("shows no find field for 8 models or fewer", async () => {
    const { card } = await open({ listIds: ids(8) });
    await within(card).findByRole("switch", { name: "model-01" });
    expect(within(card).queryByLabelText("Find a model")).toBeNull();
  });

  it("shows at most 30 switches and says how many there are", async () => {
    const { card, u } = await open({ listIds: ids(40) });
    await within(card).findByRole("switch", { name: "model-01" });
    expect(within(card).getAllByRole("switch")).toHaveLength(30);
    expect(within(card).getByText("Showing 30 of 40. Type to narrow the list.")).toBeVisible();
    await u.type(within(card).getByLabelText("Find a model"), "model-4");
    expect(within(card).getAllByRole("switch")).toHaveLength(1);
    expect(within(card).queryByText(/Showing 30/)).toBeNull();
  });

  it("Add by id: an id without the prefix is refused on the page and nothing is sent", async () => {
    const { host, u, card } = await open();
    const field = await within(card).findByLabelText("Add by id");
    expect(field).toHaveAttribute("placeholder", "opencode/model-id");
    expect(field).not.toHaveAttribute("aria-invalid");
    await u.type(field, "kimi-k3{Enter}");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(within(card).getByRole("alert")).toHaveTextContent(/^Start the id with opencode\/\.$/);
    expect(host.calls.filter((c) => c.action === "model")).toEqual([]);
    // Typing again clears the mark.
    await u.type(field, "x");
    expect(field).not.toHaveAttribute("aria-invalid");
    expect(within(card).queryByRole("alert")).toBeNull();
  });

  it("Add by id: a good id is sent once, the field clears and keeps focus, the switch is on first, and a line says it is in the menu", async () => {
    const { host, u, card } = await open({ listIds: ["opencode/glm-5.3"] });
    const field = await within(card).findByLabelText("Add by id");
    await u.type(field, "  opencode/kimi-k3  ");
    await u.click(within(card).getByRole("button", { name: "Add" }));
    expect(await within(card).findByText("kimi-k3 is in the model menu.")).toBeVisible();
    expect(host.calls.filter((c) => c.action === "model")).toEqual([{ action: "model", provider: "opencode", model: "opencode/kimi-k3", on: true }]);
    expect(field).toHaveValue("");
    expect(field).toHaveFocus();
    const switches = within(card).getAllByRole("switch");
    expect(switches[0]).toHaveAccessibleName("kimi-k3");
    expect(switches[0]).toBeChecked();
    // Enter submits too, and an empty field sends nothing.
    await u.type(field, "{Enter}");
    expect(host.calls.filter((c) => c.action === "model")).toHaveLength(1);
    expect(within(card).getByRole("button", { name: "Add" })).toHaveAttribute("aria-disabled", "true");
  });

  it("a host refusal as invalid_id marks the field and shows the same line", async () => {
    const { u, card } = await open({ modelAnswer: { outcome: "model_refused", reason: "invalid_id" } });
    const field = await within(card).findByLabelText("Add by id");
    await u.type(field, "opencode/kimi-k3{Enter}");
    expect(await within(card).findByRole("alert")).toHaveTextContent("That id can't be used.");
    expect(field).toHaveAttribute("aria-invalid", "true");
  });

  it("the by-id form has no Test: an id is tested from its own row once it is added", async () => {
    const { host, u, card } = await open();
    const field = await within(card).findByLabelText("Add by id");
    expect(within(card).queryByRole("button", { name: /^Test/ })).toBeNull();
    await u.type(field, "opencode/kimi-k3{Enter}");
    await waitFor(() => expect(within(card).getByRole("switch", { name: /kimi-k3/ })).toBeChecked());
    await u.click(within(card).getByRole("button", { name: "Test opencode/kimi-k3" }));
    await waitFor(() => expect(host.calls.filter((c) => c.action === "test")).toEqual([{ action: "test", model: "opencode/kimi-k3" }]));
    const result = await within(card).findByText("✓ Works · tested just now");
    // The result sits under that model's row, with the id as a code span; other rows stay empty.
    expect(result.querySelector("code")).toHaveTextContent("opencode/kimi-k3");
    expect(within(card).getAllByText("✓ Works · tested just now")).toHaveLength(1);
    expect(within(card).getByRole("button", { name: "Test opencode/kimi-k3" }).getAttribute("aria-describedby")).toBe(result.id);
  });

  it("the Add button is not available while the menu is full", async () => {
    const eight = [CLAUDE, GPT, ANTHROPIC, OPENAI, { id: "m5", provider: "zai" }, { id: "m6", provider: "zai" }, { id: "m7", provider: "zai" }, { id: "m8", provider: "zai" }];
    aiHost({ models: true, keyPresent: true, services: { opencode: "set_outside" } });
    const { u } = await openScreen({ ...keyChoice, models: eight });
    const card = await row("Other services", "OpenCode");
    await u.click(await within(card).findByRole("button", { name: /^Add a model/ }));
    await u.type(await within(card).findByLabelText("Add by id"), "opencode/kimi-k3");
    expect(within(card).getByRole("button", { name: "Add" })).toHaveAttribute("aria-disabled", "true");
  });

  it("Claude Code: Add a model needs no key and asks for no list; three aliases, Add by id, no Test, and a fixed line says why", async () => {
    const host = aiHost({ claude: true });
    const { u } = await openScreen(keyChoice);
    const card = await row("Your AI accounts", "Claude (Claude Code)");
    expect(within(card).queryByText(/to add its models/)).toBeNull();
    await u.click(await within(card).findByRole("button", { name: /^Add a model/ }));
    expect(within(card).getByText("Turn on the Claude models you want in the model menu. They use your Claude Code sign-in. A change applies at once.")).toBeVisible();
    expect(within(card).getAllByRole("switch").map((s) => s.closest("div")!.textContent)).toEqual(["sonnetagent/sonnet", "opusagent/opus", "haikuagent/haiku"]);
    const field = within(card).getByLabelText("Add by id");
    expect(field).toHaveAttribute("placeholder", "agent/model-id");
    expect(within(card).queryByRole("button", { name: /^Test/ })).toBeNull();
    const line = within(card).getByText("Claude Code models can't be tested here. If a model doesn't work, the task says so.");
    expect(field.getAttribute("aria-describedby")).toContain(line.id);
    expect(within(card).queryByText(/Getting|built-in list/)).toBeNull();
    await u.type(field, "agent/claude-opus-5{Enter}");
    expect(await within(card).findByText("claude-opus-5 is in the model menu.")).toBeVisible();
    await u.click(within(card).getByRole("switch", { name: "opus" }));
    await waitFor(() => expect(within(card).getByRole("switch", { name: "opus" })).toBeChecked());
    const calls = host.calls;
    expect(calls.filter((c) => c.action === "list")).toEqual([]);
    expect(calls.filter((c) => c.action === "model")).toEqual([
      { action: "model", provider: "claude_code", model: "agent/claude-opus-5", on: true },
      { action: "model", provider: "claude_code", model: "agent/opus", on: true },
    ]);
  });

  it("a problem on one card is not shown on the other", async () => {
    const { u, card } = await open({ claude: true, modelAnswer: { outcome: "model_refused", reason: "not_saved" } });
    await u.click(await within(card).findByRole("switch", { name: "glm-5.3" }));
    expect(await within(card).findByRole("alert")).toBeVisible();
    const claude = await row("Your AI accounts", "Claude (Claude Code)");
    expect(within(claude).queryByRole("alert")).toBeNull();
  });

  it("an Add answer is about the id that was sent: a newer draft stays, focus is not pulled back, and the old id is turned on", async () => {
    const gates = new Map<string, () => void>();
    const { u, card } = await open({ modelReplyGate: (id) => new Promise<void>((resolve) => gates.set(id, resolve)) });
    const field = await within(card).findByLabelText("Add by id");
    await u.type(field, "opencode/kimi-k3{Enter}");
    await waitFor(() => expect(gates.has("opencode/kimi-k3")).toBe(true));
    await u.clear(field);
    await u.type(field, "opencode/next-draft");
    // Focus moved out of the form while the host was answering.
    const elsewhere = within(card).getByRole("button", { name: /^Add a model/ });
    elsewhere.focus();
    gates.get("opencode/kimi-k3")!();
    await waitFor(() => expect(within(card).getByRole("switch", { name: /kimi-k3/ })).toBeChecked());
    // The confirmation belongs to a field that no longer holds that id, so it is not shown over the newer draft.
    expect(within(card).queryByText("kimi-k3 is in the model menu.")).toBeNull();
    expect(field).toHaveValue("opencode/next-draft");
    expect(elsewhere).toHaveFocus();
  });

  it("an Add answer does not pull focus back from another control inside the form", async () => {
    const gates = new Map<string, () => void>();
    const { u, card } = await open({ modelReplyGate: (id) => new Promise<void>((resolve) => gates.set(id, resolve)) });
    const field = await within(card).findByLabelText("Add by id");
    await u.type(field, "opencode/kimi-k3{Enter}");
    await waitFor(() => expect(gates.has("opencode/kimi-k3")).toBe(true));
    const other = within(card).getByRole("button", { name: "Add" });
    other.focus();
    gates.get("opencode/kimi-k3")!();
    await waitFor(() => expect(within(card).getByRole("switch", { name: /kimi-k3/ })).toBeChecked());
    expect(other).toHaveFocus();
  });

  it("a refusal of the sent id is not shown against a newer draft", async () => {
    const gates = new Map<string, () => void>();
    const { u, card } = await open({ modelAnswer: { outcome: "model_refused", reason: "invalid_id" }, modelReplyGate: (id) => new Promise<void>((resolve) => gates.set(id, resolve)) });
    const field = await within(card).findByLabelText("Add by id");
    await u.type(field, "opencode/kimi-k3{Enter}");
    await waitFor(() => expect(gates.has("opencode/kimi-k3")).toBe(true));
    await u.type(field, "x");
    gates.get("opencode/kimi-k3")!();
    await waitFor(() => expect(field).not.toBeDisabled());
    await act(async () => { await Promise.resolve(); });
    expect(within(card).queryByRole("alert")).toBeNull();
    expect(field).not.toHaveAttribute("aria-invalid");
    expect(field).toHaveValue("opencode/kimi-k3x");
  });

  it("the field names the alert in aria-describedby while it is invalid", async () => {
    const { u, card } = await open();
    const field = await within(card).findByLabelText("Add by id");
    await u.type(field, "kimi{Enter}");
    const alert = within(card).getByRole("alert");
    expect(field.getAttribute("aria-describedby")).toContain(alert.id);
  });

  it("removing the OpenCode key stops Add and Test at once, before the next status answers", async () => {
    const host = aiHost({ models: true });
    const { u } = await openScreen(keyChoice);
    let card = await row("Other services", "OpenCode");
    await u.type(within(card).getByLabelText("API key for OpenCode"), "sk-oc-SECRETVALUE-a1F4");
    await u.click(within(card).getByRole("button", { name: "Save" }));
    card = await row("Other services", "OpenCode");
    await u.click(await within(card).findByRole("button", { name: /^Add a model/ }));
    expect(await within(card).findByLabelText("Add by id")).toBeVisible();
    // Every later status is held, so only the page's own reaction to the Remove can change the card.
    host.hold.status = new Promise<void>(() => {});
    await u.click(within(card).getByRole("button", { name: "Remove OpenCode" }));
    expect(await within(card).findByText("Save your OpenCode key to add its models.")).toBeVisible();
    expect(within(card).queryByLabelText("Add by id")).toBeNull();
    expect(within(card).queryByRole("button", { name: "Add" })).toBeNull();
  });

  it("a model the config already offers is shown as already in the menu, not as a switch", async () => {
    const { u, card } = await open({ modelAnswer: { outcome: "model_saved", provider: "opencode", added: [], configured: true } });
    const field = await within(card).findByLabelText("Add by id");
    const before = within(card).getAllByRole("switch").length;
    await u.type(field, "opencode/deepseek-v4.1-flash{Enter}");
    expect(await within(card).findByText("deepseek-v4.1-flash is already in the model menu.")).toBeVisible();
    expect(within(card).getAllByRole("switch")).toHaveLength(before);
    for (const sw of within(card).getAllByRole("switch")) expect(sw).not.toBeChecked();
    expect(field).toHaveValue("");
  });

  it("refusals are kept per card: both show, and typing in one field clears only that card's", async () => {
    aiHost({ models: true, claude: true, keyPresent: true, services: { opencode: "set_outside" }, modelAnswer: { outcome: "model_refused", reason: "invalid_id" } });
    const { u } = await openScreen(keyChoice);
    const oc = await row("Other services", "OpenCode");
    const cc = await row("Your AI accounts", "Claude (Claude Code)");
    await u.click(await within(oc).findByRole("button", { name: /^Add a model/ }));
    await u.click(await within(cc).findByRole("button", { name: /^Add a model/ }));
    await u.type(within(oc).getByLabelText("Add by id"), "opencode/kimi-k3{Enter}");
    await u.type(within(cc).getByLabelText("Add by id"), "agent/opus-9{Enter}");
    expect(await within(oc).findByRole("alert")).toBeVisible();
    expect(await within(cc).findByRole("alert")).toBeVisible();
    await u.type(within(cc).getByLabelText("Add by id"), "z");
    expect(within(cc).queryByRole("alert")).toBeNull();
    expect(within(oc).getByRole("alert")).toBeVisible();
  });

  it("a row's Test announces in its own row only, and the other rows stay silent", async () => {
    const OC = { id: "opencode/deepseek-v4.1-flash", provider: "opencode" };
    const host = aiHost({ models: true, keyPresent: true, services: { opencode: "set_outside" } });
    const { u } = await openScreen({ ...keyChoice, models: [...keyChoice.models, OC] });
    const card = await row("Other services", "OpenCode");
    await u.click(await within(card).findByRole("button", { name: /^Add a model/ }));
    const test = within(card).getByRole("button", { name: `Test ${OC.id}` });
    await u.click(test);
    await waitFor(() => expect(host.calls.filter((c) => c.action === "test")).toEqual([{ action: "test", model: OC.id }]));
    const result = await within(card).findByText("✓ Works · tested just now");
    expect(within(card).getAllByText("✓ Works · tested just now")).toHaveLength(1);
    expect(test.getAttribute("aria-describedby")).toBe(result.id);
    expect(result.querySelector("code")).toHaveTextContent(OC.id);
  });
});

describe("Grok and ChatGPT: Add a model by id, and Test on each model row", () => {
  const GROK = { id: "grok-sub/grok-4.7", provider: "grok" };
  const GROK_HINT = /^Starts with grok-sub\/, for example grok-sub\/grok-4\.7\./;
  const CHATGPT_HINT = /^Starts with chatgpt-codex\/, for example chatgpt-codex\/gpt-6\.2\./;
  const open = async (service: "Grok" | "ChatGPT", over: Parameters<typeof aiHost>[0] = {}, models: object[] = keyChoice.models) => {
    const state = service === "Grok" ? "grok" : "chatgpt";
    const host = aiHost({ subscriptions: true, services: { [state]: "signed_in" }, ...over });
    const { u } = await openScreen({ ...keyChoice, models });
    const card = await row("Your AI accounts", service);
    await within(card).findByText("Signed in");
    return { host, u, card };
  };

  it("a signed-in Grok card gets the Add a model control with its own id hint and placeholder, and no Test in its header", async () => {
    const { u, card } = await open("Grok");
    expect(within(card).queryByRole("button", { name: /^Test / })).toBeNull();
    // Nothing in the menu yet: the card says so, and offers the way to add one.
    expect(within(card).getByText("No Grok model in the menu to test.")).toBeVisible();
    await openAddModel(u, card, "Grok");
    expect(within(card).getByText(GROK_HINT)).toBeVisible();
    expect(within(card).getByLabelText("Add by id")).toHaveAttribute("placeholder", "grok-sub/model-id");
    expect(within(card).queryByRole("switch")).toBeNull();
    expect(within(card).queryByRole("button", { name: /^Test/ })).toBeNull();
  });

  it("the ChatGPT card is the same control with chatgpt-codex/ ids", async () => {
    const { u, card } = await open("ChatGPT");
    await openAddModel(u, card, "ChatGPT");
    expect(within(card).getByText(CHATGPT_HINT)).toBeVisible();
    expect(within(card).getByLabelText("Add by id")).toHaveAttribute("placeholder", "chatgpt-codex/model-id");
  });

  it("an id of the wrong service, a bare prefix or a bad first character is refused on the page and nothing is sent", async () => {
    const { host, u, card } = await open("Grok");
    await openAddModel(u, card, "Grok");
    const field = within(card).getByLabelText("Add by id");
    const exact: Record<string, string> = {
      "chatgpt-codex/gpt-6.2": "Start the id with grok-sub/.", "grok-sub/": "After grok-sub/, start with an English letter or a number.",
      "grok-sub/-x": "After grok-sub/, start with an English letter or a number.", "grok-4.7": "Start the id with grok-sub/.",
      "grok-sub/a b": "Use only English letters, numbers and these symbols: . _ : / @ + -",
    };
    for (const [bad, line] of Object.entries(exact)) {
      await u.clear(field);
      await u.type(field, bad);
      await u.click(within(card).getByRole("button", { name: "Add" }));
      expect((await within(card).findByRole("alert")).textContent).toBe(line);
      expect(field).toHaveAttribute("aria-invalid", "true");
    }
    expect(host.calls.filter((c) => c.action === "model")).toEqual([]);
  });

  it("#527: a bad id is answered with the first rule it breaks (prefix, characters, first character, length), and never echoed", async () => {
    const { host, u, card } = await open("Grok");
    await openAddModel(u, card, "Grok");
    const field = within(card).getByLabelText("Add by id");
    const cases: [string, string][] = [
      ["grok-4.7", "Start the id with grok-sub/."],
      ["chatgpt-codex/gpt-6.2", "Start the id with grok-sub/."],
      // Prefix is right but a character is not allowed, even though the first character after the slash is also wrong: characters come first.
      ["grok-sub/-x y", "Use only English letters, numbers and these symbols: . _ : / @ + -"],
      ["grok-sub/modèle", "Use only English letters, numbers and these symbols: . _ : / @ + -"],
      ["grok-sub/-x", "After grok-sub/, start with an English letter or a number."],
      ["grok-sub/", "After grok-sub/, start with an English letter or a number."],
      [`grok-sub/${"a".repeat(120)}`, "Use 128 characters or fewer. This id has 129."],
    ];
    for (const [bad, line] of cases) {
      await u.clear(field);
      await u.type(field, bad);
      await u.click(within(card).getByRole("button", { name: "Add" }));
      const alert = await within(card).findByRole("alert");
      expect(alert.textContent).toBe(line);
      expect(alert.textContent).not.toContain("modèle");
      expect(alert.textContent).not.toContain("-x");
    }
    expect(host.calls.filter((c) => c.action === "model")).toEqual([]);
  });

  it("#527: an empty or .. segment has its own line; the general line is only for the host's refusal", async () => {
    const { u, card } = await open("Grok");
    await openAddModel(u, card, "Grok");
    const field = within(card).getByLabelText("Add by id");
    for (const bad of ["grok-sub/a//b", "grok-sub/a/../b"]) {
      await u.clear(field);
      await u.type(field, bad);
      await u.click(within(card).getByRole("button", { name: "Add" }));
      expect((await within(card).findByRole("alert")).textContent).toBe("Don't use // or .. in the id.");
    }
  });

  it("#527: every hint ends by saying the id is at most 128 characters", () => {
    for (const p of ["opencode", "claude_code", "grok", "chatgpt"]) expect(i18n.t(`ai.models.id_hint.${p}`)).toMatch(/Up to 128 characters\.$/);
  });

  it("#527: a model the config owns has a hidden 36 px spacer where a switch sits, so its name starts at the same edge", async () => {
    const { card } = await open("ChatGPT");
    // The owned row's id line is the one whose name block has no switch before it.
    const name = within(card).getAllByText(GPT.id).find((el) => el.parentElement?.parentElement?.querySelector("[role=switch]") == null)!;
    const body = name.parentElement!;
    const spacer = body.previousElementSibling as HTMLElement;
    expect(spacer).toHaveAttribute("aria-hidden", "true");
    expect(spacer.className).toContain("w-9");
    expect(spacer.textContent).toBe("");
    expect(spacer.tabIndex).toBe(-1);
    expect(spacer.parentElement).toBe(body.parentElement);
  });

  it("adding an id sends one closed request, turns the switch on, and the new row has its own Test", async () => {
    const { host, u, card } = await open("Grok");
    await openAddModel(u, card, "Grok");
    const field = within(card).getByLabelText("Add by id");
    await u.type(field, `${GROK.id}{Enter}`);
    await waitFor(() => expect(host.calls.filter((c) => c.action === "model")).toEqual([{ action: "model", provider: "grok", model: GROK.id, on: true }]));
    expect(await within(card).findByRole("switch", { name: "grok-4.7" })).toBeChecked();
    expect(field).toHaveValue("");
    expect(within(card).getByRole("button", { name: `Test ${GROK.id}` })).toBeVisible();
    // The card's own line for an empty menu is gone once there is a model.
    expect(within(card).queryByText("No Grok model in the menu to test.")).toBeNull();
  });

  it("Test on a row tests that row's model id: with two models each Test sends its own id and only the tested row shows a result", async () => {
    const GPT_B = { id: "chatgpt-codex/gpt-6.2-mini", provider: "chatgpt" };
    const { host, u, card } = await open("ChatGPT", { preAdded: [GPT.id, GPT_B.id] }, [...keyChoice.models, GPT_B]);
    await openAddModel(u, card, "ChatGPT");
    const first = within(card).getByRole("button", { name: `Test ${GPT.id}` });
    const second = within(card).getByRole("button", { name: `Test ${GPT_B.id}` });
    await u.click(second);
    await waitFor(() => expect(host.calls.filter((c) => c.action === "test")).toEqual([{ action: "test", model: GPT_B.id }]));
    const result = await within(card).findByText("✓ Works · tested just now");
    expect(result.querySelector("code")).toHaveTextContent(GPT_B.id);
    expect(second.getAttribute("aria-describedby")).toBe(result.id);
    expect(first.getAttribute("aria-describedby")).not.toBe(result.id);
    expect(within(card).getAllByText("✓ Works · tested just now")).toHaveLength(1);
    await u.click(first);
    await waitFor(() => expect(host.calls.filter((c) => c.action === "test").at(-1)).toEqual({ action: "test", model: GPT.id }));
    // A newer Test replaces the older line: still exactly one result on the card.
    expect((await within(card).findByText("✓ Works · tested just now")).id).toBe(first.getAttribute("aria-describedby"));
    expect(within(card).getAllByText("✓ Works · tested just now")).toHaveLength(1);
  });

  it("a failed row Test says why in plain words, with the model id, and never shows a key", async () => {
    const { u, card } = await open("Grok", { preAdded: [GROK.id], test: async () => "not_signed_in" }, [...keyChoice.models, GROK]);
    await openAddModel(u, card, "Grok");
    await u.click(within(card).getByRole("button", { name: `Test ${GROK.id}` }));
    const line = await within(card).findByText("✗ Not signed in.");
    expect(line).toHaveClass("text-bad");
    expect(line.querySelector("code")).toHaveTextContent(GROK.id);
  });

  it("a model the config offers is a row with its own Test, not a switch", async () => {
    const { u, card } = await open("ChatGPT");
    await openAddModel(u, card, "ChatGPT");
    expect(within(card).queryByRole("switch")).toBeNull();
    expect(within(card).getByRole("button", { name: `Test ${GPT.id}` })).toBeVisible();
  });

  it("when the card is not signed in it asks to sign in instead of showing the add form (no fake capability)", async () => {
    aiHost({ subscriptions: true, services: { grok: "needs_sign_in", chatgpt: "signed_in" } });
    await openScreen(keyChoice);
    const grok = await row("Your AI accounts", "Grok");
    await within(grok).findByText("Needs sign-in");
    expect(within(grok).getByText("Sign in to Grok to add its models.")).toBeVisible();
    expect(within(grok).queryByRole("button", { name: /^Add a model/ })).toBeNull();
    expect(within(grok).queryByLabelText("Add by id")).toBeNull();
    // The signed-in card beside it still has the control.
    expect(within(await row("Your AI accounts", "ChatGPT")).getByRole("button", { name: /^Add a model\s*ChatGPT/ })).toBeVisible();
  });

  it("a Test in flight keeps the card: the host answers not live with every service Unknown, and the rows, the Testing line and the form stay (the last live sign-in state is kept)", async () => {
    let release: (result: string) => void = () => {};
    const { host, u, card } = await open("ChatGPT", { test: () => new Promise<string>((resolve) => { release = resolve; }) });
    const test = within(card).getByRole("button", { name: `Test ${GPT.id}` });
    const line = document.getElementById(test.getAttribute("aria-describedby")!)!;
    await u.click(test);
    expect(line).toHaveTextContent("Testing…");
    // A status read now (adding a model asks for one) is not live: the real host holds the slot for the Test.
    await openAddModel(u, card, "ChatGPT");
    await u.type(within(card).getByLabelText("Add by id"), "chatgpt-codex/gpt-6.3{Enter}");
    await waitFor(() => expect(host.calls.filter((c) => c.action === "model")).toHaveLength(1));
    await waitFor(() => expect(host.calls.filter((c) => c.action === "status").length).toBeGreaterThan(1));
    expect(within(card).queryByText("Sign in to ChatGPT to add its models.")).toBeNull();
    expect(within(card).getByText("Signed in")).toBeVisible();
    expect(within(card).getByLabelText("Add by id")).toBeVisible();
    expect(within(card).getByRole("button", { name: `Test ${GPT.id}` })).toBe(test);
    // Folding and unfolding "Add a model" mid-test does not touch the rows: the line is outside the fold and is the same live region.
    await u.click(within(card).getByRole("button", { name: /^Add a model/ }));
    expect(within(card).queryByLabelText("Add by id")).toBeNull();
    expect(line).toBeInTheDocument();
    expect(line).toHaveTextContent("Testing…");
    expect(line).toHaveAttribute("role", "status");
    await act(async () => release("works"));
    expect(line).toHaveTextContent("✓ Works · tested just now");
    expect(line.querySelector("code")).toHaveTextContent(GPT.id);
  });

  it("a service whose state is persistently Unknown still shows its models and their Test (only a known 'needs sign-in' hides them)", async () => {
    const host = aiHost({ subscriptions: true, services: {} });
    await openScreen(keyChoice);
    const chatgpt = await row("Your AI accounts", "ChatGPT");
    await within(chatgpt).findByRole("button", { name: `Test ${GPT.id}` });
    expect(within(chatgpt).queryByText("Sign in to ChatGPT to add its models.")).toBeNull();
    expect(within(chatgpt).getByRole("button", { name: /^Add a model/ })).toBeVisible();
    await user().click(within(chatgpt).getByRole("button", { name: `Test ${GPT.id}` }));
    await waitFor(() => expect(host.calls.filter((c) => c.action === "test")).toEqual([{ action: "test", model: GPT.id }]));
    expect(await within(chatgpt).findByText("✓ Works · tested just now")).toBeVisible();
  });

  it("the model rows are always visible; only the add form and its hint are folded, and the hint is absent when there is nothing to switch on", async () => {
    const { u, card } = await open("Grok", { preAdded: [GROK.id] }, [...keyChoice.models, GROK]);
    expect(within(card).getByRole("switch", { name: "grok-4.7" })).toBeChecked();
    expect(within(card).getByRole("button", { name: `Test ${GROK.id}` })).toBeVisible();
    expect(within(card).queryByLabelText("Add by id")).toBeNull();
    await openAddModel(u, card, "Grok");
    expect(within(card).getByLabelText("Add by id")).toBeVisible();
    // Grok has no suggestions: nothing to turn on, so no "Turn on the … models" sentence.
    expect(within(card).queryByText(/^Turn on the Grok models/)).toBeNull();
  });

  it("a Test pressed right after Add is accepted and runs, even while the status read that follows is still in flight (the host, not the page, orders them)", async () => {
    const { host, u, card } = await open("Grok");
    await openAddModel(u, card, "Grok");
    host.hold.status = new Promise<void>(() => {});
    await u.type(within(card).getByLabelText("Add by id"), `${GROK.id}{Enter}`);
    const test = await within(card).findByRole("button", { name: `Test ${GROK.id}` });
    expect(test).not.toHaveAttribute("aria-disabled");
    await u.click(test);
    await waitFor(() => expect(host.calls.filter((c) => c.action === "test")).toEqual([{ action: "test", model: GROK.id }]));
    expect(await within(card).findByText("✓ Works · tested just now")).toBeVisible();
    expect(within(card).queryByText("Another test is still running.")).toBeNull();
  });

  it("turning a model off from its row (Grok, nothing left to list) moves focus to the next row, then to Add a model, and is never armed again", async () => {
    const GROK_B = { id: "grok-sub/grok-4.5", provider: "grok" };
    const { u, card } = await open("Grok", { preAdded: [GROK.id, GROK_B.id] }, [...keyChoice.models, GROK, GROK_B]);
    const switchOf = (name: string) => within(card).getByRole("switch", { name });
    switchOf("grok-4.7").focus();
    await u.keyboard(" ");
    // The first row is gone (Grok lists nothing to switch on): focus is on the next row's switch, not on <body>.
    await waitFor(() => expect(within(card).queryByRole("switch", { name: "grok-4.7" })).toBeNull());
    expect(switchOf("grok-4.5")).toHaveFocus();
    // The last one: no row is left, so focus goes to the stable "Add a model" button.
    await u.keyboard(" ");
    await waitFor(() => expect(within(card).queryByRole("switch")).toBeNull());
    const add = within(card).getByRole("button", { name: /^Add a model/ });
    expect(add).toHaveFocus();
    // Nothing is armed any more: opening the form leaves focus on the button the person pressed.
    await u.click(add);
    expect(add).toHaveFocus();
    await u.type(within(card).getByLabelText("Add by id"), "grok-sub/grok-4.9");
    expect(within(card).getByLabelText("Add by id")).toHaveFocus();
  });

  it("OpenCode with the add form folded: a row turned off lands focus on Add a model, and a focus the person moved elsewhere is respected", async () => {
    const OC = { id: "opencode/glm-5.3", provider: "opencode" };
    const host = aiHost({ models: true, keyPresent: true, services: { opencode: "set_outside" }, preAdded: [OC.id] });
    const { u } = await openScreen(keyChoice);
    const card = await row("Other services", "OpenCode");
    const sw = await within(card).findByRole("switch", { name: "glm-5.3" });
    sw.focus();
    await u.keyboard(" ");
    await waitFor(() => expect(within(card).queryByRole("switch", { name: "glm-5.3" })).toBeNull());
    // Folded: the model moved into the closed list, so focus goes to the stable control.
    expect(within(card).getByRole("button", { name: /^Add a model/ })).toHaveFocus();
    // Turn it on again from the open list.
    await u.click(within(card).getByRole("button", { name: /^Add a model/ }));
    const folded = await within(card).findByRole("switch", { name: "glm-5.3" });
    expect(host.calls.filter((c) => c.action === "model")).toHaveLength(1);
    folded.focus();
    // Focus moves to the field while the host is answering: it is not pulled back.
    const field = within(card).getByLabelText("Add by id");
    await u.keyboard(" ");
    field.focus();
    await within(card).findByRole("switch", { name: "glm-5.3", checked: true });
    expect(field).toHaveFocus();
  });

  it("without the live status (web page) neither card gets the control or a Test", async () => {
    await openScreen(keyChoice);
    const grok = await row("Your AI accounts", "Grok");
    expect(within(grok).queryByRole("button", { name: /^Add a model/ })).toBeNull();
    expect(within(grok).queryByRole("button", { name: /^Test/ })).toBeNull();
  });
});
