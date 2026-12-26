import { afterEach, describe, expect, it } from "vitest";
import { cancelLogin, hostCanSignIn, loginProviderOf, nextEvents, openLoginPage, resetSignInCapability, startLogin } from "./ai-login";
import { loginHost } from "../test/login-host";

afterEach(() => resetSignInCapability());

const withInvoke = (answer: (command: string, args?: { request?: { action: string } }) => unknown) => {
  resetSignInCapability();
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke: async (c: string, a?: { request?: { action: string } }) => answer(c, a) };
};
afterEach(() => { delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__; });

describe("the sign-in client", () => {
  it("has no sign-in on the plain web page and never asks", async () => {
    expect(await hostCanSignIn()).toBe(false);
    expect(await startLogin("chatgpt")).toBe("failed");
    expect(await nextEvents(1, 0)).toBe("failed");
    expect(await cancelLogin(1)).toBe("failed");
    expect(await openLoginPage(1)).toBe(false);
  });

  it("asks the host for the capability once and keeps a real answer, but asks again after a failed one", async () => {
    const host = loginHost({ available: true });
    host.install();
    expect(await hostCanSignIn()).toBe(true);
    expect(await hostCanSignIn()).toBe(true);
    expect(host.count("capability")).toBe(1);
    host.uninstall();
    let asked = 0;
    withInvoke(() => { asked += 1; return asked === 1 ? { outcome: "refused" } : { outcome: "capability", available: false }; });
    expect(await hostCanSignIn()).toBe(false);
    expect(await hostCanSignIn()).toBe(false);
    expect(asked).toBe(2);
    await hostCanSignIn();
    expect(asked).toBe(2);
  });

  it("says no when the host says this chela cannot (an old chela), and for a reply of another shape", async () => {
    withInvoke(() => ({ outcome: "capability", available: false }));
    expect(await hostCanSignIn()).toBe(false);
    withInvoke(() => "yes");
    expect(await hostCanSignIn()).toBe(false);
    withInvoke(() => { throw new Error("boom"); });
    expect(await hostCanSignIn()).toBe(false);
  });

  it("offers only the services the app signs in to", () => {
    expect(loginProviderOf("chatgpt")).toBe("chatgpt");
    expect(loginProviderOf("grok")).toBe("grok");
    for (const other of ["claude_code", "anthropic", "openai", "opencode", "other", null] as const) expect(loginProviderOf(other)).toBeNull();
  });

  it("reads start refusals as fixed words", async () => {
    for (const outcome of ["unavailable", "unsupported"] as const) {
      withInvoke(() => ({ outcome }));
      expect(await startLogin("grok")).toBe(outcome);
    }
    // Busy carries a yes or no: only a clear yes says the open sign-in is this service's (#543).
    withInvoke(() => ({ outcome: "busy", same_service: true }));
    expect(await startLogin("grok")).toBe("busy");
    for (const reply of [{ outcome: "busy", same_service: false }, { outcome: "busy" }, { outcome: "busy", same_service: "grok" }]) {
      withInvoke(() => reply);
      expect(await startLogin("grok")).toBe("busy_other");
    }
    for (const bad of [{ outcome: "started" }, { outcome: "started", id: 0 }, { outcome: "started", id: "1" }, { outcome: "nope" }, null, 7]) {
      withInvoke(() => bad);
      expect(await startLogin("grok")).toBe("failed");
    }
    withInvoke(() => ({ outcome: "started", id: 4 }));
    expect(await startLogin("grok")).toEqual({ id: 4 });
  });

  it("reads only the host's closed events and drops anything else", async () => {
    withInvoke(() => ({
      outcome: "events",
      done: false,
      events: [
        { seq: 1, type: "device", code: "WDJB-MJHT" },
        { seq: 2, type: "device", code: "has space" },
        { seq: 3, type: "device", code: "A".repeat(33) },
        { seq: 4, type: "browser", opened: false }, // not an event any more: dropped
        { seq: 5, type: "failed", reason: "made_up", retryable: true },
        { seq: 6, type: "failed", reason: "timed_out", retryable: "yes" },
        { seq: 7, type: "mystery" },
        { seq: 0, type: "waiting" },
        { type: "waiting" },
        "text",
        null,
        { seq: 8, type: "failed", reason: "denied", retryable: false, url: "https://x.test" },
        { seq: 9, type: "waiting" },
      ],
    }));
    const batch = await nextEvents(1, 0);
    if (typeof batch === "string") throw new Error(batch);
    expect(batch.events.map((e) => e.seq)).toEqual([1, 8, 9]);
    expect(batch.events[1]).toEqual({ seq: 8, type: "failed", reason: "denied", retryable: false });
    expect(JSON.stringify(batch)).not.toContain("x.test");
  });

  it("does not hand the same event twice, and tells a missing sign-in from a broken reply", async () => {
    withInvoke(() => ({ outcome: "events", done: true, events: [{ seq: 1, type: "waiting" }, { seq: 2, type: "authorized" }] }));
    const batch = await nextEvents(1, 1);
    expect(batch).toEqual({ done: true, events: [{ seq: 2, type: "authorized" }] });
    withInvoke(() => ({ outcome: "unknown" }));
    expect(await nextEvents(1, 0)).toBe("gone");
    for (const bad of [{ outcome: "events", events: "x", done: false }, { outcome: "events", events: [], done: "no" }, { outcome: "busy" }]) {
      withInvoke(() => bad);
      expect(await nextEvents(1, 0)).toBe("failed");
    }
  });

  it("reads cancel and open answers", async () => {
    for (const [outcome, want] of [["cancelled", "cancelled"], ["too_late", "too_late"], ["unknown", "gone"], ["refused", "failed"]] as const) {
      withInvoke(() => ({ outcome }));
      expect(await cancelLogin(1)).toBe(want);
    }
    withInvoke(() => ({ outcome: "opened", opened: true }));
    expect(await openLoginPage(1)).toBe(true);
    withInvoke(() => ({ outcome: "opened", opened: false }));
    expect(await openLoginPage(1)).toBe(false);
  });
});
