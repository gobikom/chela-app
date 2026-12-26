import { vi } from "vitest";
import { resetSignInCapability } from "../bridge/ai-login";

type Item = { seq: number; type: string; [key: string]: unknown };
type Request = { action: string; [key: string]: unknown };

/**
 * A scripted desktop host for the sign-in tests: it answers `ai_login` requests, holds a `next` until the test pushes an event (no timers), and
 * records every request. Other commands (`ai_services`) get a plain "not this shape" answer so nothing else turns on.
 */
export function loginHost(options: { available?: boolean; cancel?: "cancelled" | "too_late" | "unknown"; /** A sign-in is already running (a reload lost its id): `start` is busy until `cancel_open` stops it. `true`: of the service asked for; a name: of that service (the host says only whether it is the same one). */ runningElsewhere?: boolean | "chatgpt" | "grok"; cancelOpen?: "cancelled" | "too_late" | "unknown" | "refused" } = {}) {
  const { available = true } = options;
  let cancelAnswer = options.cancel ?? "cancelled";
  let elsewhere = options.runningElsewhere ?? false;
  const same = (provider: unknown) => elsewhere === true || elsewhere === provider;
  /** While set, `cancel` waits for it: a cancel that is answered after the events that follow it. */
  let cancelGate: Promise<void> | null = null;
  const calls: Request[] = [];
  let nextId = 1;
  let items: Item[] = [];
  let done = false;
  let wake: (() => void)[] = [];
  const invoke = vi.fn(async (command: string, args?: { request?: Request }) => {
    const request = args?.request;
    if (command !== "ai_login" || !request) return { outcome: "other" };
    calls.push(request);
    switch (request.action) {
      case "capability": return { outcome: "capability", available };
      case "start": if (elsewhere !== false) return { outcome: "busy", same_service: same(request.provider) }; items = []; done = false; return { outcome: "started", id: nextId++ };
      case "cancel_open": {
        // Like the host: only a sign-in of the service asked for is found.
        if (elsewhere === false || !same(request.provider)) return { outcome: "unknown" };
        const answer = options.cancelOpen ?? "cancelled";
        if (answer === "cancelled") elsewhere = false;
        return { outcome: answer };
      }
      case "next": {
        const after = Number(request.after);
        while (!items.some((item) => item.seq > after) && !done) await new Promise<void>((resolve) => wake.push(resolve));
        return { outcome: "events", events: items.filter((item) => item.seq > after), done };
      }
      case "cancel": {
        if (cancelGate) await cancelGate;
        if (cancelAnswer === "cancelled") host.push({ type: "failed", reason: "cancelled", retryable: true }, true);
        return { outcome: cancelAnswer };
      }
      case "open_page": return { outcome: "opened", opened: true };
      default: return { outcome: "refused" };
    }
  });
  const host = {
    invoke,
    calls,
    count: (action: string) => calls.filter((c) => c.action === action).length,
    /** Pushes one event (and ends the login with `last`). */
    push(event: { type: string; [key: string]: unknown }, last = false) {
      items.push({ seq: items.length + 1, ...event });
      if (last) done = true;
      const waiting = wake;
      wake = [];
      waiting.forEach((resolve) => resolve());
    },
    /** Holds every `cancel` answer until the returned function is called. */
    holdCancel() {
      let release = () => {};
      cancelGate = new Promise<void>((resolve) => { release = resolve; });
      return () => { cancelGate = null; release(); };
    },
    /** What `cancel` answers from now on. */
    answerCancel(answer: "cancelled" | "too_late" | "unknown") { cancelAnswer = answer; },
    install() {
      resetSignInCapability();
      (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };
    },
    uninstall() {
      delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
      resetSignInCapability();
    },
  };
  return host;
}
