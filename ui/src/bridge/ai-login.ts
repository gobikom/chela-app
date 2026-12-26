import { desktopInvoke } from "./desktop";
import type { Provider } from "../protocol";

/**
 * In-app sign-in, desktop only (`ai_login` in desktop/src-tauri/src/ai_login.rs, #434). The host runs `chela login <service> --json` and answers
 * with a short list of typed events the page reads by long-polling `next`. This module reads a closed reply and nothing else: a reply of another
 * shape is a failure. The page never gets a link (the host opens it, only when the person asks), never chela's text, and keeps the sign-in code only in the dialog's state
 * (never in storage, a log or the URL). Rule #21.
 */

/** The services the app signs in to. `chela login claude` signs in `anthropic`, not the Claude (Claude Code) row, so the host does not offer it. */
export const LOGIN_PROVIDERS = ["chatgpt", "grok"] as const;
export type LoginProvider = (typeof LOGIN_PROVIDERS)[number];

/** The rows that offer Sign in. A row only gets the button when the host says this chela can (`hostCanSignIn`). */
export const IN_APP_PROVIDERS: readonly Provider[] = ["chatgpt", "grok"];
export const loginProviderOf = (provider: Provider | null): LoginProvider | null => (provider === "chatgpt" || provider === "grok" ? provider : null);

/** Why a sign-in failed: the host's closed list (chela's `login_failed.code`, mapped there). */
export const LOGIN_REASONS = ["timed_out", "denied", "network", "service", "config_invalid", "store", "callback", "cancelled", "maybe_saved", "other"] as const;
export type LoginReason = (typeof LOGIN_REASONS)[number];

export type LoginEvent =
  | { type: "device"; code: string }
  | { type: "waiting" }
  | { type: "authorized" }
  | { type: "complete" }
  | { type: "failed"; reason: LoginReason; retryable: boolean };

/** `busy`: a sign-in of this same service is open. `busy_other`: one of another service is (the host says only yes or no, never which). */
export type StartRefusal = "busy" | "busy_other" | "unavailable" | "unsupported" | "failed";

async function call(request: { action: string; [key: string]: unknown }): Promise<Record<string, unknown> | null> {
  const invoke = desktopInvoke();
  if (!invoke) return null;
  try {
    const reply = await invoke("ai_login", { request });
    return typeof reply === "object" && reply !== null && typeof (reply as { outcome?: unknown }).outcome === "string" ? (reply as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
const outcomeOf = (reply: Record<string, unknown> | null): string => (reply === null ? "failed" : String(reply.outcome));

let capability: Promise<boolean> | null = null;
/** The kept answer once there is one (`null`: not asked yet, or the last ask did not answer). */
let answered: boolean | null = null;
/** What `hostCanSignIn` already answered, so a screen opened later knows at its first paint and need not wait to choose what to draw. */
export const signInCapabilityKnown = (): boolean | null => answered;
/**
 * Whether the host can sign in from the app: desktop, a chela with a pinned `login --json` (1.63.0 or later). Asked once per window and kept; an unanswered
 * or failed ask is asked again later. Plain web has no host, so it is `false` without asking.
 */
export function hostCanSignIn(): Promise<boolean> {
  if (desktopInvoke() === undefined) return Promise.resolve(false);
  capability ??= call({ action: "capability" }).then((reply) => {
    if (outcomeOf(reply) === "capability") return (answered = reply?.available === true);
    capability = null;
    return false;
  });
  return capability;
}
/** Forgets the kept answer (tests). */
export function resetSignInCapability(): void {
  capability = null;
  answered = null;
}

export async function startLogin(provider: LoginProvider): Promise<{ id: number } | StartRefusal> {
  const reply = await call({ action: "start", provider });
  const outcome = outcomeOf(reply);
  if (outcome === "started" && typeof reply?.id === "number" && Number.isSafeInteger(reply.id) && reply.id > 0) return { id: reply.id };
  if (outcome === "busy") return reply?.same_service === true ? "busy" : "busy_other";
  return outcome === "unavailable" || outcome === "unsupported" ? outcome : "failed";
}

const CODE = /^[A-Za-z0-9-]{1,32}$/;
const oneOf = <T extends string>(list: readonly T[], value: unknown): T | null => ((list as readonly unknown[]).includes(value) ? (value as T) : null);

/** One event of the host's closed shape, or `null`: a shape this page does not know is dropped, not guessed at. */
function readEvent(item: unknown): (LoginEvent & { seq: number }) | null {
  if (typeof item !== "object" || item === null) return null;
  const e = item as Record<string, unknown>;
  const seq = e.seq;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) return null;
  switch (e.type) {
    case "device": return typeof e.code === "string" && CODE.test(e.code) ? { seq, type: "device", code: e.code } : null;
    case "waiting": return { seq, type: "waiting" };
    case "authorized": return { seq, type: "authorized" };
    case "complete": return { seq, type: "complete" };
    case "failed": {
      const reason = oneOf(LOGIN_REASONS, e.reason);
      return reason !== null && typeof e.retryable === "boolean" ? { seq, type: "failed", reason, retryable: e.retryable } : null;
    }
    default: return null;
  }
}

export type Batch = { events: (LoginEvent & { seq: number })[]; done: boolean };

/** The events after `after`. Held by the host until there is one, the login ended, or about 20 s pass (then empty). `"gone"`: the host has no such sign-in. */
export async function nextEvents(id: number, after: number): Promise<Batch | "gone" | "failed"> {
  const reply = await call({ action: "next", id, after });
  const outcome = outcomeOf(reply);
  if (outcome === "unknown") return "gone";
  if (outcome !== "events" || reply === null || !Array.isArray(reply.events) || typeof reply.done !== "boolean") return "failed";
  const events = reply.events.map(readEvent).filter((e): e is LoginEvent & { seq: number } => e !== null && e.seq > after);
  return { events, done: reply.done };
}

/** `cancelled`: stopped before approval, nothing was saved. `too_late`: approved already (or over): the login goes on. */
export async function cancelLogin(id: number): Promise<"cancelled" | "too_late" | "gone" | "failed"> {
  const outcome = outcomeOf(await call({ action: "cancel", id }));
  return outcome === "cancelled" || outcome === "too_late" ? outcome : outcome === "unknown" ? "gone" : "failed";
}

/**
 * Stops the running sign-in of `provider` without its id (#543): a reloaded page lost the id of the sign-in it started. `cancelled`: it was stopped before approval (nothing
 * was saved) and the next start is free. `gone`: none is running for that service. `too_late`: approved already, the login goes on. Only the person's click asks.
 */
export async function cancelOpenLogin(provider: LoginProvider): Promise<"cancelled" | "too_late" | "gone" | "failed"> {
  const outcome = outcomeOf(await call({ action: "cancel_open", provider }));
  return outcome === "cancelled" || outcome === "too_late" ? outcome : outcome === "unknown" ? "gone" : "failed";
}

/** Asks the host to open the sign-in page in the browser (the person pressed the button). The page never sees the link. */
export async function openLoginPage(id: number): Promise<boolean> {
  const reply = await call({ action: "open_page", id });
  return outcomeOf(reply) === "opened" && reply?.opened === true;
}
