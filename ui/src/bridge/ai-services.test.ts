import { afterEach, describe, expect, it, vi } from "vitest";
import { type ModelProvider, aiStatus, canManageKeys, hostManagesKeys, resetHostCapability, idRule, keyMark, listModels, removeKey, saveKey, setModel, testService } from "./ai-services";

const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
afterEach(() => { delete w.__TAURI_INTERNALS__; resetHostCapability(); });
const desktop = (answer: unknown | ((args: { request: Record<string, unknown> }) => unknown)) => {
  const invoke = vi.fn(async (_command: string, args?: object) => (typeof answer === "function" ? (answer as (a: object) => unknown)(args ?? {}) : answer));
  w.__TAURI_INTERNALS__ = { invoke };
  return invoke;
};

describe("ai-services bridge", () => {
  it("is off on plain web and every call fails closed there", async () => {
    expect(canManageKeys()).toBe(false);
    expect(await aiStatus()).toBe("failed");
    expect(await saveKey("anthropic", "k")).toEqual({ kind: "failed" });
    expect(await removeKey("anthropic")).toEqual({ kind: "failed" });
    expect(await testService("m")).toEqual({ kind: "failed" });
  });

  it("asks the key capability once per window, keeps the answer, and never sends a status request", async () => {
    expect(await hostManagesKeys()).toBe(false);
    const invoke = desktop({ outcome: "capability", keys: true });
    expect(await Promise.all([hostManagesKeys(), hostManagesKeys(), hostManagesKeys()])).toEqual([true, true, true]);
    expect(await hostManagesKeys()).toBe(true);
    expect(invoke.mock.calls).toEqual([["ai_services", { request: { action: "capability" } }]]);
  });

  it("sends one closed request to the one command", async () => {
    const invoke = desktop({ outcome: "removed" });
    expect(canManageKeys()).toBe(true);
    await removeKey("openai");
    await testService("gpt-6");
    expect(invoke.mock.calls).toEqual([
      ["ai_services", { request: { action: "remove", provider: "openai" } }],
      ["ai_services", { request: { action: "test", model: "gpt-6" } }],
    ]);
  });

  it("reads a status through closed lists: unknown providers, states and malformed last4 are dropped", async () => {
    desktop({
      outcome: "status", keys: true, checkable: true, problem: "store_unreadable", notice: "keychain_move_failed",
      services: [{ provider: "chatgpt", state: "signed_in" }, { provider: "mystery", state: "signed_in" }, { provider: "grok", state: "weird" }, null],
      saved: [{ provider: "anthropic", last4: "a1F4" }, { provider: "openai", last4: "toolong" }, { provider: "zai", last4: "abcd" }],
    });
    expect(await aiStatus()).toEqual({
      keys: true, checkable: true, live: true, problem: "store_unreadable", notice: "keychain_move_failed",
      services: { chatgpt: "signed_in" },
      saved: { anthropic: "a1F4", openai: null },
      models: {},
    });
    desktop({ outcome: "status", keys: "yes", problem: "other", services: "x", saved: 3 });
    expect(await aiStatus()).toEqual({ keys: false, checkable: false, live: true, problem: null, notice: null, services: {}, saved: {}, models: {} });
  });

  it("an unknown outcome, a throw or a non-object is failed; busy, unavailable and unsupported pass through", async () => {
    for (const answer of [{ outcome: "weird" }, null, "text", 5, { nothing: 1 }]) {
      desktop(answer);
      expect(await aiStatus()).toBe("failed");
      expect(await testService("m")).toEqual({ kind: "failed" });
    }
    w.__TAURI_INTERNALS__ = { invoke: async () => { throw new Error("SECRET"); } };
    expect(await saveKey("anthropic", "k")).toEqual({ kind: "failed" });
    for (const outcome of ["busy", "unavailable", "unsupported"] as const) {
      desktop({ outcome });
      expect(await testService("m")).toEqual({ kind: outcome });
      expect(await aiStatus()).toBe(outcome);
    }
  });

  it("a save reply never needs the key: only the last four are read, and a refusal is a fixed code", async () => {
    const invoke = desktop({ outcome: "saved", provider: "anthropic", last4: "a1F4", key: "sk-LEAK" });
    expect(await saveKey("anthropic", "sk-typed-key-a1F4")).toEqual({ kind: "saved", last4: "a1F4" });
    expect(invoke.mock.calls[0]?.[1]).toEqual({ request: { action: "save", provider: "anthropic", key: "sk-typed-key-a1F4" } });
    desktop({ outcome: "saved", last4: "sk-typed-key-a1F4" });
    expect(await saveKey("anthropic", "k")).toEqual({ kind: "saved", last4: null });
    desktop({ outcome: "refused", reason: "store_unreadable" });
    expect(await saveKey("anthropic", "k")).toEqual({ kind: "refused", problem: "store_unreadable" });
    expect(await removeKey("anthropic")).toEqual({ kind: "refused", problem: "store_unreadable" });
    desktop({ outcome: "refused", reason: "<script>" });
    expect(await saveKey("anthropic", "k")).toEqual({ kind: "refused", problem: "store_failed" });
  });

  it("a status can ask to wait for a running Test, and says whether it was a live check", async () => {
    const invoke = desktop({ outcome: "status", keys: true, checkable: true, live: false, services: [], saved: [], problem: null });
    expect(await aiStatus()).toMatchObject({ live: false });
    await aiStatus(true);
    expect(invoke.mock.calls.map((c) => (c[1] as { request: object }).request)).toEqual([
      { action: "status", wait: false },
      { action: "status", wait: true },
    ]);
  });

  it("a Test result says which key it was about", async () => {
    desktop({ outcome: "tested", result: "service_rejected", provider: "openai", app_key: true, last4: "9Z8Y" });
    expect(await testService("m")).toEqual({ kind: "tested", result: "service_rejected", mark: "9Z8Y" });
    desktop({ outcome: "tested", result: "works", provider: "openai", app_key: true, last4: null });
    expect(await testService("m")).toEqual({ kind: "tested", result: "works", mark: "short" });
    desktop({ outcome: "tested", result: "works", provider: null, app_key: false, last4: null });
    expect(await testService("m")).toEqual({ kind: "tested", result: "works", mark: "none" });
    expect(keyMark({ openai: "9Z8Y", deepseek: null }, "openai")).toBe("9Z8Y");
    expect(keyMark({ openai: "9Z8Y", deepseek: null }, "deepseek")).toBe("short");
    expect(keyMark({ openai: "9Z8Y" }, "anthropic")).toBe("none");
    expect(keyMark({ openai: "9Z8Y" }, "chatgpt")).toBe("none");
  });

  it("a test result outside the closed list becomes service_error", async () => {
    desktop({ outcome: "tested", result: "works" });
    expect(await testService("m")).toEqual({ kind: "tested", result: "works", mark: "none" });
    desktop({ outcome: "tested", result: "SECRET raw chela text" });
    expect(await testService("m")).toEqual({ kind: "tested", result: "service_error", mark: "none" });
  });

  it("reads the models a card can turn on: closed provider list, valid ids only, other services are no row", async () => {
    desktop({
      outcome: "status", keys: true, checkable: true,
      models: [
        { provider: "opencode", key_present: true, addable: ["opencode/glm-5.2", "bad id", 5, "-x y"], added: ["opencode/glm-5.2", "a b"] },
        { provider: "anthropic", addable: [], added: [] },
        { provider: "mystery", addable: ["opencode/gpt-5.5"], added: [] },
        { provider: "openai", addable: "x" },
        null,
      ],
    });
    expect(await aiStatus()).toMatchObject({ models: { opencode: { addable: ["opencode/glm-5.2"], added: ["opencode/glm-5.2"], keyPresent: true } } });
    // Only a literal true counts as a key.
    desktop({ outcome: "status", keys: true, models: [{ provider: "opencode", key_present: "yes", addable: ["opencode/glm-5.2"], added: [] }] });
    expect(await aiStatus()).toMatchObject({ models: { opencode: { keyPresent: false } } });
    desktop({ outcome: "status", keys: true, models: "x" });
    expect(await aiStatus()).toMatchObject({ models: {} });
  });

  it("turns a model on or off with one closed request and reads a closed reply", async () => {
    const invoke = desktop({ outcome: "model_saved", provider: "opencode", added: ["opencode/glm-5.2", "bad id"] });
    expect(await setModel("opencode", "opencode/glm-5.2", true)).toEqual({ kind: "saved", added: ["opencode/glm-5.2"] });
    expect(invoke.mock.calls).toEqual([["ai_services", { request: { action: "model", provider: "opencode", model: "opencode/glm-5.2", on: true } }]]);
    for (const reason of ["not_offered", "invalid_id", "full", "not_saved", "not_available"] as const) {
      desktop({ outcome: "model_refused", reason });
      expect(await setModel("opencode", "opencode/glm-5.2", false)).toEqual({ kind: "refused", problem: reason });
    }
    desktop({ outcome: "model_refused", reason: "SECRET raw text" });
    expect(await setModel("opencode", "opencode/glm-5.2", false)).toEqual({ kind: "refused", problem: "not_saved" });
    for (const outcome of ["busy", "unavailable", "unsupported"] as const) {
      desktop({ outcome });
      expect(await setModel("opencode", "opencode/glm-5.2", true)).toEqual({ kind: outcome });
    }
    desktop({ outcome: "weird" });
    expect(await setModel("opencode", "opencode/glm-5.2", true)).toEqual({ kind: "failed" });
    w.__TAURI_INTERNALS__ = { invoke: async () => { throw new Error("SECRET"); } };
    expect(await setModel("opencode", "opencode/glm-5.2", true)).toEqual({ kind: "failed" });
  });

  it("keeps a row with nothing left to suggest: OpenCode with every suggestion in the config plus an id added by hand, and Claude Code with no key", async () => {
    desktop({
      outcome: "status", keys: true, checkable: true,
      models: [
        { provider: "opencode", key_present: true, addable: [], added: ["opencode/kimi-k3", "agent/sonnet"] },
        { provider: "claude_code", key_present: true, addable: ["agent/sonnet", "agent/opus", "agent/haiku", "opencode/x"], added: [] },
      ],
    });
    expect(await aiStatus()).toMatchObject({
      models: {
        // An id of the other service is dropped from each row.
        opencode: { addable: [], added: ["opencode/kimi-k3"], keyPresent: true },
        claude_code: { addable: ["agent/sonnet", "agent/opus", "agent/haiku"], added: [], keyPresent: true },
      },
    });
    // The host sends both rows, even when both are empty: still a row, so the card can fetch a list or take an id.
    desktop({ outcome: "status", keys: true, models: [{ provider: "opencode", key_present: false, addable: [], added: [] }, { provider: "claude_code", key_present: true, addable: [], added: [] }] });
    expect(await aiStatus()).toMatchObject({ models: { opencode: { addable: [], added: [], keyPresent: false }, claude_code: { keyPresent: true } } });
  });

  it("reads Grok and ChatGPT rows (no key, no suggestions) and keeps only ids with their own prefix", async () => {
    desktop({
      outcome: "status", keys: true, checkable: true,
      models: [
        { provider: "grok", key_present: true, addable: [], added: ["grok-sub/grok-4.7", "chatgpt-codex/gpt-6.2", "grok-sub/a b"] },
        { provider: "chatgpt", key_present: true, addable: [], added: ["chatgpt-codex/gpt-6.2", "grok-sub/grok-4.7"] },
      ],
    });
    expect(await aiStatus()).toMatchObject({ models: { grok: { addable: [], added: ["grok-sub/grok-4.7"], keyPresent: true }, chatgpt: { addable: [], added: ["chatgpt-codex/gpt-6.2"], keyPresent: true } } });
  });

  it("sends a Grok or ChatGPT model with its own provider name, and drops ids of another service from the answer", async () => {
    const invoke = desktop({ outcome: "model_saved", provider: "grok", added: ["grok-sub/grok-4.7", "chatgpt-codex/gpt-6.2"] });
    expect(await setModel("grok", "grok-sub/grok-4.7", true)).toEqual({ kind: "saved", added: ["grok-sub/grok-4.7"] });
    expect(invoke.mock.calls).toEqual([["ai_services", { request: { action: "model", provider: "grok", model: "grok-sub/grok-4.7", on: true } }]]);
    desktop({ outcome: "model_saved", provider: "chatgpt", added: ["chatgpt-codex/gpt-6.2"] });
    expect(await setModel("chatgpt", "chatgpt-codex/gpt-6.2", true)).toEqual({ kind: "saved", added: ["chatgpt-codex/gpt-6.2"] });
  });

  it("sends a Claude Code model with its own provider name", async () => {
    const invoke = desktop({ outcome: "model_saved", provider: "claude_code", added: ["agent/opus", "opencode/glm-5.3", "a b"] });
    expect(await setModel("claude_code", "agent/opus", true)).toEqual({ kind: "saved", added: ["agent/opus"] });
    expect(invoke.mock.calls).toEqual([["ai_services", { request: { action: "model", provider: "claude_code", model: "agent/opus", on: true } }]]);
  });

  it("reads a model list: source, ids with the service's prefix only, an unknown source is bundled", async () => {
    const invoke = desktop({ outcome: "model_list", provider: "opencode", source: "live", models: ["opencode/kimi-k3", "agent/sonnet", "opencode/a b", "opencode/\u202ex", `opencode/${"a".repeat(129)}`, 5, "opencode/glm-5.3"] });
    expect(await listModels("opencode")).toEqual({ kind: "list", source: "live", models: ["opencode/kimi-k3", "opencode/glm-5.3"] });
    expect(invoke.mock.calls).toEqual([["ai_services", { request: { action: "list", provider: "opencode" } }]]);
    desktop({ outcome: "model_list", provider: "claude_code", source: "bundled", models: ["agent/sonnet", "agent/opus"] });
    expect(await listModels("claude_code")).toEqual({ kind: "list", source: "bundled", models: ["agent/sonnet", "agent/opus"] });
    // A valid empty list passes; a malformed one is a failure, so the card falls back to its built-in list.
    desktop({ outcome: "model_list", provider: "opencode", source: "live", models: [] });
    expect(await listModels("opencode")).toEqual({ kind: "list", source: "live", models: [] });
    for (const bad of [
      { outcome: "model_list", provider: "opencode", source: "SECRET", models: [] },
      { outcome: "model_list", provider: "opencode", models: [] },
      { outcome: "model_list", provider: "opencode", source: "live", models: "x" },
      { outcome: "model_list", provider: "opencode", source: "live" },
      { outcome: "model_list", provider: "claude_code", source: "live", models: ["opencode/x"] },
    ]) {
      desktop(bad);
      expect(await listModels("opencode"), JSON.stringify(bad)).toEqual({ kind: "failed" });
    }
  });

  it("a malformed model_saved is a failure: another service, or no list of added models", async () => {
    for (const bad of [{ outcome: "model_saved", provider: "claude_code", added: [] }, { outcome: "model_saved", provider: "opencode" }, { outcome: "model_saved", provider: "opencode", added: "x" }]) {
      desktop(bad);
      expect(await setModel("opencode", "opencode/glm-5.2", true), JSON.stringify(bad)).toEqual({ kind: "failed" });
    }
    desktop({ outcome: "model_saved", provider: "opencode", added: [] });
    expect(await setModel("opencode", "opencode/glm-5.2", false)).toEqual({ kind: "saved", added: [] });
    desktop({ outcome: "model_saved", provider: "claude_code", added: [], configured: true });
    expect(await setModel("claude_code", "agent/opus", true)).toEqual({ kind: "saved", added: [], configured: true });
  });

  it("a list that was refused or not answered is a refusal, and plain web fails closed", async () => {
    expect(await listModels("opencode")).toEqual({ kind: "failed" });
    desktop({ outcome: "model_refused", reason: "not_available" });
    expect(await listModels("opencode")).toEqual({ kind: "failed" });
    for (const outcome of ["busy", "unavailable", "unsupported"] as const) {
      desktop({ outcome });
      expect(await listModels("opencode")).toEqual({ kind: outcome });
    }
    w.__TAURI_INTERNALS__ = { invoke: async () => { throw new Error("SECRET"); } };
    expect(await listModels("opencode")).toEqual({ kind: "failed" });
  });

  it("the page's own id check: prefix, then a letter or digit, then id characters, at most 128", () => {
    expect(idRule("opencode", "opencode/kimi-k3")).toBe(true);
    expect(idRule("claude_code", "agent/claude-opus-5")).toBe(true);
    expect(idRule("claude_code", "agent/sonnet")).toBe(true);
    for (const id of ["kimi-k3", "opencode/", "opencode/-x", "opencode/.x", "opencode/a b", "opencode/modèle", "agent/sonnet", `opencode/${"a".repeat(120)}`, ""]) expect(idRule("opencode", id), id).toBe(false);
    expect(idRule("claude_code", "agent/-x")).toBe(false);
    expect(idRule("claude_code", "opencode/x")).toBe(false);
    // The same cases as `addable_id_shared_cases_with_the_page_rule` in bridge/src/models.rs.
    const good: [ModelProvider, string][] = [["opencode", "opencode/a"], ["grok", "grok-sub/a.b"], ["chatgpt", "chatgpt-codex/a/b"], ["claude_code", "agent/a:b@c+d-e_f"], ["opencode", "opencode/a/./b"]];
    const bad: [ModelProvider, string][] = [["opencode", "opencode/a//b"], ["opencode", "opencode/a/../x"], ["opencode", "opencode/a/.."], ["grok", "grok-sub/a//b"], ["grok", "grok-sub/x/../y"], ["chatgpt", "chatgpt-codex/a/.."], ["claude_code", "agent/a//"], ["opencode", "opencode//a"], ["grok", "grok-sub/a b"], ["chatgpt", "chatgpt-codex/-a"]];
    for (const [provider, id] of good) expect(idRule(provider, id), id).toBe(true);
    for (const [provider, id] of bad) expect(idRule(provider, id), id).toBe(false);
    // Grok and ChatGPT: the exact prefix, then a letter or number, then the id characters.
    expect(idRule("grok", "grok-sub/grok-4.7")).toBe(true);
    expect(idRule("chatgpt", "chatgpt-codex/gpt-6.2")).toBe(true);
    expect(idRule("grok", "grok-sub/a_b:c@d+e-f.g/h")).toBe(true);
    for (const id of ["grok-4.7", "grok-sub/", "grok-sub/-x", "grok-sub/.x", "grok-sub/a b", "grok-sub/modèle", "chatgpt-codex/gpt-6.2", "chela/grok-sub/x", `grok-sub/${"a".repeat(120)}`, ""]) expect(idRule("grok", id), id).toBe(false);
    for (const id of ["gpt-6.2", "chatgpt-codex/", "chatgpt-codex/@x", "grok-sub/grok-4.7"]) expect(idRule("chatgpt", id), id).toBe(false);
  });
});
