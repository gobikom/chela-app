// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import ja from "../i18n/ja.json";
import zh from "../i18n/zh-Hans.json";
import { App } from "../App";
import { ManagedApp } from "../ManagedApp";
import { TURN_FAILURE_REASONS, type TurnFailureReason } from "../protocol";
import { FixtureSocket } from "../test/fixture-socket";
import { ErrorCard } from "./ErrorCard";
import { resetHostCapability } from "../bridge/ai-services";
import { a11yViolations } from "../test/axe";

const first = "0000000000000001";
const CLAUDE = { id: "agent/claude-sonnet-5", provider: "claude_code" };
const GPT = { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" };
const GROK = { id: "grok-sub/grok-4.7", provider: "grok" };
const DEEP = { id: "deepseek-v4", provider: "deepseek" };
const choice = { models: [CLAUDE, GPT, GROK], default_model: CLAUDE.id, sandbox_choice: true, recent_folders: ["~/shop"] };
const info = (provider: string, model = GPT.id) => ({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", model, provider });

function managed(extra: object = choice) {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks: [{ task: first, request: null, phase: "ready" }], ...extra }));
  const task = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => task.onopen?.());
  return { management, task };
}
/** A desktop host: it answers the capability question and records every request. A status request is what starts an auth probe. */
const invoke = vi.fn();
const actions = () => invoke.mock.calls.filter((c) => c[0] === "ai_services").map((c) => (c[1] as { request: { action: string } }).request.action);
const host = (keys: boolean | "never") => {
  invoke.mockReset();
  resetHostCapability();
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
    invoke: invoke.mockImplementation((_cmd: string, args?: { request?: { action: string } }) => (keys === "never" ? new Promise(() => {})
      : Promise.resolve(args?.request?.action === "capability" ? { outcome: "capability", keys } : { outcome: "status", keys, checkable: true, problem: null, notice: null, live: true, services: [], saved: [] }))),
  };
};
afterEach(() => { delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__; resetHostCapability(); });

const fail = (task: FixtureSocket, reason: string, detail?: string) => act(() => {
  for (const frame of [{ type: "turn_started" }, { type: "turn_failed", reason, ...(detail !== undefined && { detail }) }, { type: "turn_ended", stop_reason: "error" }]) task.frame(frame);
});
// A sign-in card takes the key title when the cause or fix is about the key (M3).
const card = (reason: string) => {
  const names = [i18n.t(`err.${reason}.title`), ...(reason === "sign_in_required" ? [i18n.t("err.sign_in_required.title_key")] : [])];
  return screen.getByRole("region", { name: (name) => names.includes(name) });
};

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { vi.restoreAllMocks(); });

describe.each(["en", "th"])("one card per reason (%s)", (lang) => {
  it.each(TURN_FAILURE_REASONS)("%s: What happened / Why / How to fix, from fixed keys only", async (reason) => {
    await i18n.changeLanguage(lang);
    const { task } = managed();
    act(() => task.frame(info("grok", GROK.id)));
    fail(task, reason);
    const c = within(card(reason));
    expect(c.getByRole("heading", { level: 3, name: i18n.t(`err.${reason}.title`) })).toBeInTheDocument();
    for (const label of ["err.what", "err.why", "err.fix"]) expect(c.getByText(i18n.t(label))).toBeInTheDocument();
    expect(c.getByText(i18n.t(`err.${reason}.why`))).toBeInTheDocument();
    // The old one-line failure copy is gone from the page body (it stays in the polite announcement only).
    // The polite announcement is the card's own title, so it can never say more than the card.
    expect([...document.querySelectorAll('[aria-live="polite"]')].map((e) => e.textContent)).toContain(i18n.t(`err.${reason}.title`));
    expect(Object.keys(en).filter((k) => k.startsWith("chat.failed"))).toEqual([]);
  });
});

describe("honest copy", () => {
  const dict = { en, th } as const;
  const keys = Object.keys(en).filter((k) => k.startsWith("err.") || k.startsWith("offline."));
  it.each(["en", "th"] as const)("(%s) promises no reset time, in-app sign-in, key setup, settings, logs, auto-retry or kept conversation", (lang) => {
    const all = keys.map((k) => (dict[lang] as Record<string, string>)[k]).join("\n");
    // EN words and the Thai words that would claim the same things. "Sign in again, then send your message again" (`fix_login`) is allowed since #434: the card shows it only with its own Sign in button (tested below).
    const forbidden = lang === "en"
      ? [/\bat \d/i, /after \d/i, /carr(y|ies) over/i, /reconnect on its own/i, /try again on its own/i, /automatic/i, /Sign in again\b(?!\s+in Terminal|\s+with|, then send your message again)/, /log file/i, /\bView log/i, /open System Settings/i, /Verified|Connected|Signed out/]
      : [/โดยอัตโนมัติ/, /ต่อเนื่องเหมือนเดิม/, /ล็อก/, /เชื่อมต่อใหม่เอง/, /ลองใหม่เอง/];
    for (const pattern of forbidden) expect(all, String(pattern)).not.toMatch(pattern);
  });
  it("has the same keys and {{holes}} in EN and TH", () => {
    for (const k of keys) {
      expect((th as Record<string, string>)[k], k).toBeTruthy();
      expect(((th as Record<string, string>)[k]!.match(/{{\w+}}/g) ?? []).sort(), k).toEqual((en[k as keyof typeof en].match(/{{\w+}}/g) ?? []).sort());
    }
  });
});

describe("network (#480)", () => {
  it("says the AI service could not be reached and asks for the connection to be checked", () => {
    const { task } = managed();
    act(() => task.frame(info("grok", GROK.id)));
    fail(task, "network");
    const c = within(card("network"));
    expect(c.getByText(en["err.network.fix"])).toBeVisible();
    expect(c.getByText(en["err.network.title"])).toBeVisible();
    // A connection problem has no "switch service" shortcut and no sign-in command.
    expect(c.queryByRole("button")).toBeNull();
  });
});

describe("claude_not_found (#498)", () => {
  it("says Claude Code is not installed or not found and how to fix it, with no action", () => {
    const { task } = managed();
    act(() => task.frame(info("grok", GROK.id)));
    fail(task, "claude_not_found");
    const c = within(card("claude_not_found"));
    expect(c.getByText(en["err.claude_not_found.title"])).toBeVisible();
    expect(c.getByText(en["err.claude_not_found.fix"])).toBeVisible();
    expect(c.queryByRole("button")).toBeNull();
  });
});

describe("service_busy, context_too_long, claude_code_failed", () => {
  it.each([
    ["service_busy", "err.service_busy.fix"],
    ["context_too_long", "err.context_too_long.fix"],
    ["claude_code_failed", "err.claude_code_failed.fix"],
  ])("%s: its own title and fix, no action, no sign-in command", (reason, fix) => {
    const { task } = managed();
    act(() => task.frame(info("claude_code", CLAUDE.id)));
    fail(task, reason);
    const c = within(card(reason));
    expect(c.getByText(en[`err.${reason}.title` as keyof typeof en])).toBeVisible();
    expect(c.getByText(en[fix as keyof typeof en])).toBeVisible();
    expect(c.queryByRole("button")).toBeNull();
    expect(document.querySelector("[data-error-detail]")).toBeNull();
  });
  it("service_busy names the service in What happened", () => {
    const { task } = managed();
    act(() => task.frame(info("grok", GROK.id)));
    fail(task, "service_busy");
    expect(within(card("service_busy")).getByText(i18n.t("err.service_busy.what", { service: i18n.t("ai.provider.grok") }))).toBeVisible();
  });
});

describe.each(["en", "th", "ja", "zh-Hans"])("Details line (%s)", (lang) => {
  it.each(["unknown", "claude_code_failed"] as const)("%s: shows the fixed class, in that language's label, never text", async (reason) => {
    await i18n.changeLanguage(lang);
    const { task } = managed();
    act(() => task.frame(info("claude_code", CLAUDE.id)));
    fail(task, reason, "init_timeout");
    const line = within(card(reason)).getByText(i18n.t("err.detail", { code: "init_timeout" }));
    expect(line).toBeVisible();
    expect(line).toHaveAttribute("data-error-detail", "init_timeout");
    expect(line.textContent).toContain("init_timeout");
  });
  it("a class that is not one of the fixed words is dropped, so no line shows", async () => {
    await i18n.changeLanguage(lang);
    const { task } = managed();
    act(() => task.frame(info("claude_code", CLAUDE.id)));
    fail(task, "unknown", "SYNTHETIC_TOKEN /Users/someone");
    expect(within(card("unknown")).queryByText(/SYNTHETIC_TOKEN|Users/)).toBeNull();
    expect(document.querySelector("[data-error-detail]")).toBeNull();
  });
});

describe("new reasons: copy in all four locales", () => {
  const dicts = { en, th, ja, zh } as Record<string, Record<string, string>>;
  const reasons = ["service_busy", "context_too_long", "claude_code_failed"];
  it.each(Object.keys(dicts))("(%s) has title, what, why, fix and detail, with the same {{holes}} as EN", (lang) => {
    const keys = [...reasons.flatMap((r) => ["title", "what", "why", "fix"].map((p) => `err.${r}.${p}`)), "err.context_too_long.fix_single", "err.claude_code_failed.fix_single", "err.detail"];
    for (const k of keys) {
      expect(dicts[lang]![k], `${lang} ${k}`).toBeTruthy();
      expect((dicts[lang]![k]!.match(/{{\w+}}/g) ?? []).sort(), `${lang} ${k}`).toEqual((en[k as keyof typeof en].match(/{{\w+}}/g) ?? []).sort());
    }
  });
  it("the copy promises nothing the app cannot do (no reset time, auto retry, in-app sign-in, settings or logs)", () => {
    const all = reasons.flatMap((r) => ["title", "what", "why", "fix"].map((p) => en[`err.${r}.${p}` as keyof typeof en])).join("\n");
    for (const pattern of [/\bat \d/i, /after \d/i, /automatic/i, /Sign in again/i, /log file/i, /Settings/]) expect(all, String(pattern)).not.toMatch(pattern);
  });
});

describe("sign_in_required", () => {
  it.each([["chatgpt", "chela login codex"], ["grok", "chela login grok"]])("%s: the command to copy, with what it prints", async (provider, command) => {
    const { task } = managed();
    act(() => task.frame(info(provider)));
    fail(task, "sign_in_required");
    const c = within(card("sign_in_required"));
    expect(c.getByText(command)).toBeVisible();
    expect(c.getByText(en["err.login_note"])).toBeVisible();
    expect(c.getByText(en["err.sign_in_required.fix_command"])).toBeVisible();
    // There is no in-app sign-in and no pretend control.
    expect(c.queryByRole("button", { name: /sign in|log in|connect/i })).toBeNull();
  });
  it("Copy writes exactly the command (and says so)", async () => {
    const u = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    const { task } = managed();
    act(() => task.frame(info("chatgpt")));
    fail(task, "sign_in_required");
    await u.click(within(card("sign_in_required")).getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("chela login codex");
    expect(await within(card("sign_in_required")).findAllByText("Copied")).not.toHaveLength(0);
  });
  it("Claude Code: sign in with the app, no command", () => {
    const { task } = managed();
    act(() => task.frame(info("claude_code", CLAUDE.id)));
    fail(task, "sign_in_required");
    const c = within(card("sign_in_required"));
    expect(c.getByText(en["err.sign_in_required.fix_app"])).toBeVisible();
    expect(c.queryByRole("button", { name: "Copy" })).toBeNull();
    expect(c.queryByText(/chela login/)).toBeNull();
  });
  it("an API-key service: keys are set up in chela itself, outside the app (no key form, no link)", () => {
    const { task } = managed({ ...choice, models: [CLAUDE, DEEP] });
    act(() => task.frame(info("deepseek", DEEP.id)));
    fail(task, "sign_in_required");
    const c = within(card("sign_in_required"));
    expect(c.getByText(en["err.sign_in_required.fix_key"])).toBeVisible();
    // A key changed outside the app is only read at start; a token works too.
    expect(en["err.sign_in_required.fix_key"]).toMatch(/key or token.*quit and reopen chela app/);
    expect(th["err.sign_in_required.fix_key"]).toMatch(/โทเค็น.*ออกจาก chela app แล้วเปิดใหม่/);
    expect(c.queryByRole("textbox")).toBeNull();
    expect(c.queryByRole("link")).toBeNull();
    expect(c.getByText(/DeepSeek/)).toBeVisible();
  });
  describe("the key step follows the host's own key flag (#482)", () => {
    const failDeep = () => {
      const { task } = managed({ ...choice, models: [CLAUDE, DEEP] });
      act(() => task.frame(info("deepseek", DEEP.id)));
      fail(task, "sign_in_required");
      return within(card("sign_in_required"));
    };
    it("flag true: add the key in Settings and start a new task", async () => {
      host(true);
      const c = failDeep();
      expect(await c.findByText("Add your key in Settings › AI services, then start a new task.")).toBeVisible();
      for (const text of [en, th, ja, zh]) expect(text["err.sign_in_required.fix_app_key"]).toContain("{{settings}} › {{ai}}");
      expect(th["settings.title"]).toBe("ตั้งค่า");
      expect(c.queryByText(en["err.sign_in_required.fix_key"])).toBeNull();
    });
    it("flag true: the cause is about the key, not about signing in (#518), in all four languages", async () => {
      host(true);
      const c = failDeep();
      expect(await c.findByText(en["err.sign_in_required.why_key"])).toBeVisible();
      expect(c.queryByText(en["err.sign_in_required.why_setup_key"])).toBeNull();
      expect(c.queryByText(en["err.sign_in_required.why"])).toBeNull();
      for (const text of [en, th, ja, zh]) expect(text["err.sign_in_required.why_key"]).not.toBe(text["err.sign_in_required.why"]);
    });
    it("a service with a sign-in command keeps the sign-in cause even when keys are on (#518)", async () => {
      host(true);
      const { task } = managed();
      act(() => task.frame(info("chatgpt")));
      fail(task, "sign_in_required");
      const c = within(card("sign_in_required"));
      await waitFor(() => expect(invoke).toHaveBeenCalled());
      expect(c.getByText(en["err.sign_in_required.why"])).toBeVisible();
      expect(c.queryByText(en["err.sign_in_required.why_key"])).toBeNull();
    });
    it("flag false: the setup wording stays", async () => {
      host(false);
      const c = failDeep();
      await waitFor(() => expect(invoke).toHaveBeenCalled());
      await act(async () => { await Promise.resolve(); });
      expect(actions()).not.toContain("status");
      expect(c.getByText(en["err.sign_in_required.fix_key"])).toBeVisible();
      expect(c.queryByText(/Settings › AI services/)).toBeNull();
      // QA8 I1: the setup-only key step names chela's setup in its cause; the in-app key cause stays for the other path.
      expect(c.getByText(en["err.sign_in_required.why_setup_key"])).toBeVisible();
      expect(c.queryByText(en["err.sign_in_required.why_key"])).toBeNull();
      for (const text of [en, th, ja, zh]) expect(text["err.sign_in_required.why_setup_key"]).not.toBe(text["err.sign_in_required.why_key"]);
      expect(c.queryByText(en["err.sign_in_required.why"])).toBeNull();
    });
    it("M3: the title says key, not sign in, whenever the cause or the fix is about the key (all four languages)", async () => {
      host(true);
      const c = failDeep();
      expect(await c.findByRole("heading", { name: en["err.sign_in_required.title_key"] })).toBeVisible();
      expect(c.queryByRole("heading", { name: en["err.sign_in_required.title"] })).toBeNull();
      // The landmark takes the same title.
      expect(card("sign_in_required")).toHaveAccessibleName(en["err.sign_in_required.title_key"]);
      for (const text of [en, th, ja, zh]) expect(text["err.sign_in_required.title_key"]).not.toBe(text["err.sign_in_required.title"]);
      expect([en["err.sign_in_required.title_key"], th["err.sign_in_required.title_key"], ja["err.sign_in_required.title_key"], zh["err.sign_in_required.title_key"]])
        .toEqual(["Check the key for this AI service", "ตรวจสอบคีย์ของบริการ AI นี้", "この AI サービスのキーを確認してください", "请检查此 AI 服务的密钥"]);
    });
    it("M3: the setup-only key line (the app keeps no key) also gets the key title", () => {
      host(false);
      const c = failDeep();
      expect(c.getByText(en["err.sign_in_required.fix_key"])).toBeVisible();
      expect(c.getByRole("heading", { name: en["err.sign_in_required.title_key"] })).toBeVisible();
      expect(c.getByText(en["err.sign_in_required.why_setup_key"])).toBeVisible();
      expect(c.queryByText(en["err.sign_in_required.why_key"])).toBeNull();
      expect(c.queryByText(en["err.sign_in_required.why"])).toBeNull();
    });
    it("M3: a service that signs in (command, or Claude Code's app) keeps the old title, also when keys are on", async () => {
      host(true);
      const { task } = managed();
      act(() => task.frame(info("chatgpt")));
      fail(task, "sign_in_required");
      const c = within(card("sign_in_required"));
      await waitFor(() => expect(invoke).toHaveBeenCalled());
      expect(c.getByRole("heading", { name: en["err.sign_in_required.title"] })).toBeVisible();
      expect(c.queryByText(en["err.sign_in_required.title_key"])).toBeNull();
    });
    it("flag unknown (the host has not answered): the setup wording stays", () => {
      host("never");
      const c = failDeep();
      expect(c.getByText(en["err.sign_in_required.fix_key"])).toBeVisible();
      expect(c.queryByText(/Settings › AI services/)).toBeNull();
    });
    it("a service the app has no key field for (Z.ai) keeps the setup wording even when keys are on", async () => {
      host(true);
      const ZAI = { id: "glm-5.2", provider: "zai" };
      const { task } = managed({ ...choice, models: [CLAUDE, ZAI] });
      act(() => task.frame(info("zai", ZAI.id)));
      fail(task, "sign_in_required");
      expect(within(card("sign_in_required")).getByText(en["err.sign_in_required.fix_key"])).toBeVisible();
    });
  });
  it("an unknown service reads \"the AI service\", never \"Other service\"", () => {
    const { task } = managed();
    act(() => task.frame(info("other", "x/unlisted")));
    fail(task, "sign_in_required");
    expect(within(card("sign_in_required")).getByText("chela couldn't send your message to the AI service.")).toBeVisible();
  });
});

describe("several cards of one kind in one chat (#518)", () => {
  const regions = () => screen.getAllByRole("region").filter((r) => r.hasAttribute("data-error-card"));
  it.each(["en", "th", "ja", "zh-Hans"])("(%s) each card has its own landmark name, still starting with the card's title, and axe finds no landmark-unique", async (lang) => {
    await i18n.changeLanguage(lang);
    const { task } = managed();
    act(() => task.frame(info("grok", GROK.id)));
    for (let i = 0; i < 3; i += 1) fail(task, "sign_in_required");
    fail(task, "network");
    const title = i18n.t("err.sign_in_required.title");
    const names = regions().map((r) => r.getAttribute("aria-label") ?? document.getElementById(r.getAttribute("aria-labelledby")!)!.textContent);
    expect(names).toHaveLength(4);
    expect(new Set(names).size).toBe(4);
    // The visible heading is the start of the name (label in name).
    for (const name of names.slice(0, 3)) expect(name!.startsWith(title)).toBe(true);
    expect(names[0]).toBe(i18n.t("err.card_named", { title, number: 1 }));
    expect(names[2]).toBe(i18n.t("err.card_named", { title, number: 3 }));
    // A reason that appears once keeps its plain name.
    expect(names[3]).toBe(i18n.t("err.network.title"));
    const { failing } = await a11yViolations(document.body);
    expect(failing.filter((f) => f.id === "landmark-unique")).toEqual([]);
  });
  it("one card keeps the plain name (the heading names it)", () => {
    const { task } = managed();
    act(() => task.frame(info("grok", GROK.id)));
    fail(task, "sign_in_required");
    expect(card("sign_in_required")).toHaveAttribute("aria-labelledby");
    expect(card("sign_in_required")).not.toHaveAttribute("aria-label");
  });
  it("the number counts replies, so a turn between two failures moves it", () => {
    const { task } = managed();
    act(() => task.frame(info("grok", GROK.id)));
    fail(task, "sign_in_required");
    act(() => { for (const frame of [{ type: "turn_started" }, { type: "text", text: "fine" }, { type: "turn_ended", stop_reason: "done" }]) task.frame(frame); });
    fail(task, "sign_in_required");
    expect(regions().map((r) => r.getAttribute("aria-label"))).toEqual([i18n.t("err.card_named", { title: i18n.t("err.sign_in_required.title"), number: 1 }), i18n.t("err.card_named", { title: i18n.t("err.sign_in_required.title"), number: 3 })]);
  });
});

describe("the new-task action", () => {
  it.each(["sign_in_required", "usage_limit", "model_unavailable"] as TurnFailureReason[])("%s: goes to Home with the model picker open, and sends nothing", async (reason) => {
    const { task, management } = managed();
    act(() => task.frame(info("chatgpt")));
    fail(task, reason);
    const sentBefore = [management.sent.length, task.sent.length];
    await userEvent.setup().click(within(card(reason)).getByRole("button", { name: "Start a new task with another AI service" }));
    expect(screen.getByRole("heading", { level: 1, name: en["home.title"] })).toBeVisible();
    const dialog = screen.getByRole("dialog", { name: en["model.for_new"] });
    expect(within(dialog).getAllByRole("radio")).toHaveLength(3);
    expect([management.sent.length, task.sent.length]).toEqual(sentBefore);
  });
  it("focus lands in the picker, on the selected model (not in Home's message box)", async () => {
    const { task } = managed();
    act(() => task.frame(info("chatgpt")));
    fail(task, "usage_limit");
    await userEvent.setup().click(within(card("usage_limit")).getByRole("button", { name: en["err.new_task"] }));
    await waitFor(() => expect(within(screen.getByRole("dialog")).getByRole("radio", { checked: true })).toHaveFocus());
    
    expect(within(screen.getByRole("dialog")).getByRole("radio", { checked: true })).toHaveFocus();
  });
  it("while a create is in flight the action is aria-disabled with a reason, then works once it settles (no lost picker request)", async () => {
    const { task, management } = managed();
    act(() => task.frame(info("chatgpt")));
    const u = userEvent.setup();
    // Home starts a second task; its create is accepted but the new task has not appeared yet.
    await u.click(document.querySelector<HTMLElement>('[data-task-action="new"]')!);
    await u.type(screen.getByRole("textbox", { name: en["chat.input_label"] }), "Tidy this{Enter}");
    const create = JSON.parse(management.sent.find((l) => l.includes('"create"'))!) as { request: string };
    act(() => management.frame({ type: "result", operation: "create", id: create.request, disposition: "accepted" }));
    await u.click(screen.getByRole("tab", { name: /^Task 1/ }));
    fail(task, "usage_limit");
    const action = within(card("usage_limit")).getByRole("button", { name: en["err.new_task"] });
    expect(action).toHaveAttribute("aria-disabled", "true");
    expect(action).toHaveAccessibleDescription(en["tabs.reason.busy"]);
    await u.click(action);
    expect(screen.queryByRole("dialog")).toBeNull();
    // The create settles: the new task appears (the deck shows it); the action works again on Task 1.
    act(() => management.frame({ type: "snapshot", tasks: [{ task: first, request: null, phase: "ready" }, { task: "0000000000000002", request: create.request, phase: "ready" }], ...choice }));
    await u.click(screen.getByRole("tab", { name: /^Task 1/ }));
    const again = within(card("usage_limit")).getByRole("button", { name: en["err.new_task"] });
    expect(again).not.toHaveAttribute("aria-disabled");
  });
  describe("the action waits for any command, with one true reason (create, close, preferences save)", () => {
    const second = "0000000000000002";
    const prefs = { preferences: { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: false } };
    function two() {
      const sockets = new Map<string, FixtureSocket>();
      const open = (url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; };
      render(<ManagedApp token="fixture" open={open} />);
      const management = sockets.get("ws://127.0.0.1:44125/manage")!;
      const tasks = [{ task: first, request: null, phase: "ready" }, { task: second, request: "001122aabbccddee", phase: "ready" }];
      act(() => management.frame({ type: "snapshot", tasks, ...choice, ...prefs }));
      const t1 = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
      act(() => t1.onopen?.()); act(() => sockets.get(`ws://127.0.0.1:44125/task/${second}/ws`)!.onopen?.());
      act(() => t1.frame(info("chatgpt")));
      fail(t1, "usage_limit");
      return { management, tasks };
    }
    const action = () => within(card("usage_limit")).getByRole("button", { name: en["err.new_task"] });

    it("closing a task: disabled with the neutral reason; enabled when the close settles", async () => {
      const { management, tasks } = two();
      const u = userEvent.setup();
      expect(action()).not.toHaveAttribute("aria-disabled");
      await u.click(screen.getByRole("tab", { name: /^Task 2/ }));
      await u.click(screen.getByRole("button", { name: "Close Task 2" }));
      await u.click(screen.getByRole("tab", { name: /^Task 1/ }));
      expect(action()).toHaveAttribute("aria-disabled", "true");
      expect(action()).toHaveAccessibleDescription(en["tabs.reason.busy"]);
      await u.click(action());
      expect(screen.queryByRole("dialog")).toBeNull();
      const close = JSON.parse(management.sent.find((l) => l.includes('"close"'))!) as { request: string };
      act(() => management.frame({ type: "result", operation: "close", id: close.request, disposition: "accepted" }));
      act(() => management.frame({ type: "snapshot", tasks: [tasks[0]], ...choice }));
      expect(action()).not.toHaveAttribute("aria-disabled");
    });

    it("saving a preference: disabled with the same reason; enabled when the save settles", async () => {
      const { management, tasks } = two();
      const u = userEvent.setup();
      await u.click(screen.getByRole("button", { name: en["rail.settings"] }));
      await u.selectOptions(screen.getByRole("combobox", { name: "Model for new tasks" }), GPT.id);
      const save = JSON.parse(management.sent.filter((l) => l.includes('"preferences"')).at(-1)!) as { request: string };
      await u.click(screen.getByRole("button", { name: /chela, Tasks/ }));
      expect(action()).toHaveAttribute("aria-disabled", "true");
      expect(action()).toHaveAccessibleDescription(en["tabs.reason.busy"]);
      act(() => management.frame({ type: "result", operation: "preferences", id: save.request, disposition: "accepted" }));
      act(() => management.frame({ type: "snapshot", tasks, ...choice, ...prefs }));
      expect(action()).not.toHaveAttribute("aria-disabled");
    });

    it("the reason is fixed EN and TH text (rule #21)", () => {
      expect(en["tabs.reason.busy"]).toBeTruthy();
      expect(th["tabs.reason.busy"]).toBeTruthy();
    });
  });
  it("the picker opens once: leaving Home and coming back does not reopen it", async () => {
    const { task } = managed();
    act(() => task.frame(info("chatgpt")));
    fail(task, "usage_limit");
    const u = userEvent.setup();
    await u.click(within(card("usage_limit")).getByRole("button", { name: en["err.new_task"] }));
    await u.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await u.click(screen.getByRole("tab", { name: /^Task 1/ }));
    await u.click(document.querySelector<HTMLElement>('[data-task-action="new"]')!);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("commands_blocked and unknown offer none; no Try again button replays anything", () => {
    const { task } = managed();
    for (const reason of ["commands_blocked", "unknown"]) {
      fail(task, reason);
      expect(within(card(reason)).queryByRole("button")).toBeNull();
    }
  });
  it("with one model to choose from: no action, and the card says where other services are set up", () => {
    const { task } = managed({ ...choice, models: [GPT], default_model: GPT.id });
    act(() => task.frame(info("chatgpt")));
    fail(task, "usage_limit");
    const c = within(card("usage_limit"));
    expect(c.queryByRole("button", { name: en["err.new_task"] })).toBeNull();
    expect(c.getByText(en["err.more_services"])).toBeVisible();
  });
  it("the 'another service' note points to Settings › AI services only where the host manages keys", async () => {
    for (const keys of [true, false]) {
      host(keys);
      const { task } = managed({ ...choice, models: [GPT], default_model: GPT.id });
      act(() => task.frame(info("chatgpt")));
      fail(task, "usage_limit");
      const c = within(card("usage_limit"));
      await waitFor(() => expect(invoke).toHaveBeenCalled());
      if (keys) {
        expect(await c.findByText("To use another AI service, add its key in Settings › AI services.")).toBeVisible();
        expect(c.queryByText(en["err.more_services"])).toBeNull();
        // The screen's own labels are interpolated, never copied into the sentence (Thai: ตั้งค่า, not การตั้งค่า).
        for (const text of [th, ja, zh]) expect(text["err.more_services_app"]).toContain("{{settings}} › {{ai}}");
      } else {
        await act(async () => { await Promise.resolve(); });
        expect(c.getByText(en["err.more_services"])).toBeVisible();
        expect(c.queryByText(/Settings › AI services/)).toBeNull();
      }
      cleanup();
    }
  });
  it("a chat with several failed turns asks the host for its key capability at most once and never starts an auth status probe", async () => {
    host(true);
    const { task } = managed({ ...choice, models: [CLAUDE, DEEP] });
    act(() => task.frame(info("deepseek", DEEP.id)));
    for (let i = 0; i < 3; i++) fail(task, "sign_in_required");
    for (let i = 0; i < 3; i++) fail(task, "usage_limit");
    expect(document.querySelectorAll("[data-error-card]").length).toBeGreaterThanOrEqual(6);
    await waitFor(() => expect(screen.getAllByText("Add your key in Settings › AI services, then start a new task.").length).toBe(3));
    expect(actions().filter((a) => a === "capability").length).toBeLessThanOrEqual(1);
    expect(actions().filter((a) => a === "status")).toEqual([]);
  });
  it("two models from ONE service: no action (a new task could not use another service), no generic switch hint, the honest note", () => {
    const { task } = managed({ ...choice, models: [GPT, { id: "chatgpt-codex/gpt-6.3", provider: "chatgpt" }], default_model: GPT.id });
    act(() => task.frame(info("chatgpt")));
    for (const reason of ["usage_limit", "model_unavailable"] as const) {
      fail(task, reason);
      const c = within(card(reason));
      expect(c.queryByRole("button", { name: en["err.new_task"] })).toBeNull();
      expect(c.getByText(en["err.more_services"])).toBeVisible();
      expect(c.getByText(en[reason === "usage_limit" ? "err.usage_limit.fix_wait" : "err.model_unavailable.fix_none"])).toBeVisible();
      expect(card(reason).textContent).not.toMatch(/start a new task/i);
    }
  });
  it("a catalog with a different service from the failed one still offers the action", () => {
    const { task } = managed({ ...choice, models: [GPT, GROK], default_model: GPT.id });
    act(() => task.frame(info("chatgpt")));
    fail(task, "usage_limit");
    expect(within(card("usage_limit")).getByRole("button", { name: en["err.new_task"] })).toBeVisible();
  });
  it.each([["other"], [null]])("sign-in with an unknown service (%s): neutral words, no API-key claim", (provider) => {
    const { task } = managed();
    if (provider !== null) act(() => task.frame(info(provider, "x/unlisted")));
    fail(task, "sign_in_required");
    const c = within(card("sign_in_required"));
    expect(c.getByText(en["err.sign_in_required.fix_unknown"])).toBeVisible();
    expect(card("sign_in_required").textContent).not.toMatch(/API key|chela login|outside this app/i);
  });
  it("the single-task page has no Home: no action", () => {
    const sockets: FixtureSocket[] = [];
    render(<App token="tok" open={() => { const s = new FixtureSocket(); sockets.push(s); return s as unknown as WebSocket; }} />);
    act(() => sockets[0]!.onopen?.());
    act(() => { for (const f of [{ type: "turn_started" }, { type: "turn_failed", reason: "usage_limit" }, { type: "turn_ended", stop_reason: "error" }]) sockets[0]!.frame(f); });
    expect(within(card("usage_limit")).queryByRole("button", { name: en["err.new_task"] })).toBeNull();
  });
  it("the single-task page's unknown failure never mentions closing a task or starting a new one", () => {
    const sockets: FixtureSocket[] = [];
    render(<App token="tok" open={() => { const s = new FixtureSocket(); sockets.push(s); return s as unknown as WebSocket; }} />);
    act(() => sockets[0]!.onopen?.());
    act(() => { for (const f of [{ type: "turn_started" }, { type: "turn_failed", reason: "unknown" }, { type: "turn_ended", stop_reason: "error" }]) sockets[0]!.frame(f); });
    const c = within(card("unknown"));
    expect(c.getByText(en["err.unknown.fix_single"])).toBeVisible();
    expect(card("unknown").textContent).not.toMatch(/close this task|new one|new task/i);
  });
});

describe.each(["en", "th", "ja", "zh-Hans"])("recovery copy follows the mode (%s)", (lang) => {
  const dicts = { en, th, ja, "zh-Hans": zh } as Record<string, Record<string, string>>;
  const dict = dicts[lang]!;
  it.each(["context_too_long", "claude_code_failed"] as const)("%s: the single-task page says restart, never close or start a task", async (reason) => {
    await i18n.changeLanguage(lang);
    const sockets: FixtureSocket[] = [];
    render(<App token="tok" open={() => { const s = new FixtureSocket(); sockets.push(s); return s as unknown as WebSocket; }} />);
    act(() => sockets[0]!.onopen?.());
    act(() => { for (const f of [{ type: "turn_started" }, { type: "turn_failed", reason }, { type: "turn_ended", stop_reason: "error" }]) sockets[0]!.frame(f); });
    const c = within(card(reason));
    expect(c.getByText(dict[`err.${reason}.fix_single`]!)).toBeVisible();
    expect(c.queryByText(dict[`err.${reason}.fix`]!)).toBeNull();
  });
  it.each(["context_too_long", "claude_code_failed"] as const)("%s: managed mode says close, new task and Earlier chats", async (reason) => {
    await i18n.changeLanguage(lang);
    const { task } = managed();
    act(() => task.frame(info("claude_code", CLAUDE.id)));
    fail(task, reason);
    const c = within(card(reason));
    expect(c.getByText(dict[`err.${reason}.fix`]!)).toBeVisible();
    expect(c.queryByText(dict[`err.${reason}.fix_single`]!)).toBeNull();
    expect(dict[`err.${reason}.fix`]).toContain(dict["home.closed.title"]!);
  });
  it.each(["err.context_too_long.fix_single", "err.claude_code_failed.fix_single", "err.unknown.fix_single"])("%s tells the single-task page to restart the command that started it and open its address, never the desktop app", (key) => {
    // The word "bridge" is never shown to a user (i18n.test), so the copy names the command by what it did.
    expect(dict[key]).not.toMatch(/chela app|chela アプリ|chela 应用/i);
    if (lang === "en") expect(dict[key]).toMatch(/restart the command that started this page.*address it prints|address it prints/);
  });
  it("the single-task copy never names a task, a new task or Earlier chats (en)", () => {
    expect(en["err.context_too_long.fix_single"]).not.toMatch(/task|Earlier/i);
    expect(en["err.claude_code_failed.fix_single"]).not.toMatch(/task|Earlier/i);
  });
});

describe("rule #21", () => {
  it("text riding on the frame, or an unknown reason, never reaches the page", () => {
    const { task } = managed();
    act(() => task.frame(info("chatgpt")));
    act(() => {
      for (const f of [{ type: "turn_started" },
        { type: "turn_failed", reason: "future_reason", message: "401 SYNTHETIC_TOKEN /Users/someone", detail: "https://example.invalid" },
        { type: "turn_ended", stop_reason: "error" }]) task.frame(f);
    });
    expect(card("unknown")).toBeVisible();
    for (const marker of ["SYNTHETIC_TOKEN", "/Users/someone", "example.invalid", "future_reason"]) expect(document.body.textContent).not.toContain(marker);
  });
  it("ErrorCard takes only the closed reason and a provider: nothing else can reach its text", () => {
    render(<ErrorCard reason="unknown" provider={null} canSwitch={false} />);
    expect(screen.getByRole("region", { name: en["err.unknown.title"] })).toBeVisible();
  });
});
