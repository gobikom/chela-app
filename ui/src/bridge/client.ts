import { classifyEvent, type Classified, type UiCommand } from "../protocol";
import type { TaskStore } from "./store";

const PROTOCOL = "chela.v1.";

/** Read the launch token from `#t=...` and remove it from the address bar and history. */
export function takeToken(win: Window = window): string | null {
  const token = new URLSearchParams(win.location.hash.slice(1)).get("t");
  win.history.replaceState(null, "", win.location.pathname + win.location.search);
  return token;
}

/** What to log for an unreadable frame: a fixed code or a field name from the static shape table, never frame content. */
const describeDrop = (frame: Extract<Classified, { kind: "malformed" }> | null): string =>
  frame === null ? "non-text frame" : frame.cause;

/** Valid events this UI does not display. Each kind is noted once per socket, by its fixed name only. */
export const QUIET = new Set(["thinking", "tool_started", "tool_finished", "diagnostic"]);

export type Client = {
  send: (command: UiCommand) => boolean;
  /** Dial again after the connection gave up (`failed`); a no-op while a socket or retry timer is live. */
  retry: () => void;
  close: () => void;
};

type Options = {
  /** The owning task's store: the only place this client writes. There is no default. */
  store: TaskStore;
  token: string;
  url?: string;
  socket?: (url: string, protocols: string[]) => WebSocket;
  delay?: (attempt: number) => number;
  /** How long a socket must stay open before the retry budget is refilled. */
  stableMs?: number;
  /** A managed task remains stopped until its owner removes it. */
  stopReconnectOnAgentStop?: boolean;
};

/** Retries after the first dial before giving up (so MAX_ATTEMPTS + 1 dials): about 23 s with the default backoff. */
export const MAX_ATTEMPTS = 6;

/** An open that drops sooner than this does not count as a working connection. */
export const STABLE_OPEN_MS = 3000;

/** A close code for the log: an integer in the WebSocket range, otherwise nothing. */
const safeCode = (code: unknown): number | undefined =>
  typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 4999 ? code : undefined;

export const backoff = (attempt: number) => Math.min(500 * 2 ** attempt, 8000);

export function connect({
  store: owner, token, url, socket, delay = backoff, stableMs = STABLE_OPEN_MS,
  stopReconnectOnAgentStop = false,
}: Options): Client {
  const target = url ?? `ws://${window.location.host}/ws`;
  const open = socket ?? ((u, p) => new WebSocket(u, p));
  let ws: WebSocket | null = null;
  let attempt = 0;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stable: ReturnType<typeof setTimeout> | undefined;
  const store = owner.getState;

  const dial = () => {
    if (closed) return;
    store().setConnection("connecting");
    let current: WebSocket;
    try {
      current = open(target, [PROTOCOL + token]);
    } catch (err) {
      // A constructor throw (bad URL, SecurityError) is permanent: no retry. Log a fixed error name only.
      const raw = (err as { name?: unknown } | null)?.name;
      const name = raw === "SecurityError" || raw === "SyntaxError" ? raw : "unknown";
      console.error("chela-app: could not open the connection", name);
      store().setConnection("failed");
      return;
    }
    ws = current;
    // Only the socket in `ws` may touch the connection; a replaced or closed one is ignored.
    current.onopen = () => {
      if (closed || ws !== current) return;
      store().setConnection("open");
      // The retry budget refills only once the connection has stayed open: open-then-drop loops must hit the cap.
      clearTimeout(stable);
      stable = setTimeout(() => {
        if (ws === current) attempt = 0;
      }, stableMs);
    };
    // Diagnostics are kept per socket: a replacement socket starts fresh, and a stale one never reaches them.
    const noted = new Set<string>();
    current.onmessage = (message) => {
      if (closed || ws !== current) return;
      const frame = typeof message.data === "string" ? classifyEvent(message.data) : null;
      if (frame?.kind === "known") {
        const type = frame.event.type;
        if (QUIET.has(type) && !noted.has(type)) {
          noted.add(type);
          console.info("chela-app: event not shown", type);
        }
        // An ask with no live turn here (an older bridge sends no approval status after a reconnect) is
        // not shown and starts nothing; say so once per socket, with a fixed line and no ids or fields.
        if (type === "approval_asked" && !store().running && !noted.has("approval-orphan")) {
          noted.add("approval-orphan");
          console.warn("chela-app: approval request without an active turn");
        }
        store().apply(frame.event);
        return;
      }
      if (frame?.kind === "unknown-type") {
        // A newer bridge may speak more. Keep the turn going and say so once per socket, without the type string.
        // Trade-off: the UI cannot prove an unknown event is a turn exit, so it forces no terminal transition; a
        // renamed turn_ended would leave the turn running until the socket drops or a known exit arrives.
        if (!noted.has("unknown-type")) {
          noted.add("unknown-type");
          console.warn("chela-app: unknown event type ignored");
        }
        return;
      }
      if (frame?.kind === "ignored-activity") {
        if (!noted.has(frame.reason)) {
          noted.add(frame.reason);
          console.warn("chela-app: ignored activity frame", frame.reason);
        }
        return;
      }
      const reason = describeDrop(frame);
      console.warn("chela-app: dropped frame", reason);
      store().drop(reason);
    };
    current.onclose = (event?: CloseEvent) => {
      if (ws !== current) return;
      ws = null;
      clearTimeout(stable);
      if (closed) return;
      if (stopReconnectOnAgentStop && store().stopped !== null) {
        store().setConnection("closed");
        return;
      }
      // A refused or flapping socket never stays open, so `attempt` is not reset and it reaches the cap.
      if (attempt >= MAX_ATTEMPTS) {
        console.warn("chela-app: connection failed", { attempts: attempt, code: safeCode(event?.code) });
        store().setConnection("failed");
        return;
      }
      store().setConnection("closed");
      timer = setTimeout(() => {
        timer = undefined;
        dial();
      }, delay(attempt++));
    };
  };
  dial();

  return {
    send: (command) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(command));
      return true;
    },
    retry: () => {
      if (closed || ws || timer !== undefined) return;
      attempt = 0;
      dial();
    },
    close: () => {
      closed = true;
      clearTimeout(timer);
      clearTimeout(stable);
      ws?.close();
    },
  };
}
