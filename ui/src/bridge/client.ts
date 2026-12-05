import { parseEvent, type UiCommand } from "../protocol";
import { useStore } from "./store";

const PROTOCOL = "chela.v1.";

/** Read the launch token from `#t=...` and remove it from the address bar and history. */
export function takeToken(win: Window = window): string | null {
  const token = new URLSearchParams(win.location.hash.slice(1)).get("t");
  win.history.replaceState(null, "", win.location.pathname + win.location.search);
  return token;
}

/** What to log for an unreadable frame: a type name or "malformed", at most 200 characters, never frame bodies. */
function describeDrop(data: unknown): string {
  if (typeof data !== "string") return "non-text frame";
  try {
    const type = (JSON.parse(data) as { type?: unknown } | null)?.type;
    if (typeof type === "string") return `unknown:${type}`.slice(0, 200);
  } catch {
    /* not JSON */
  }
  return "malformed";
}

export type Client = {
  send: (command: UiCommand) => boolean;
  /** Dial again after the connection gave up (`failed`); a no-op while a socket or retry timer is live. */
  retry: () => void;
  close: () => void;
};

type Options = {
  token: string;
  url?: string;
  socket?: (url: string, protocols: string[]) => WebSocket;
  delay?: (attempt: number) => number;
  /** How long a socket must stay open before the retry budget is refilled. */
  stableMs?: number;
};

/** Retries after the first dial before giving up (so MAX_ATTEMPTS + 1 dials): about 23 s with the default backoff. */
export const MAX_ATTEMPTS = 6;

/** An open that drops sooner than this does not count as a working connection. */
export const STABLE_OPEN_MS = 3000;

/** A close code for the log: an integer in the WebSocket range, otherwise nothing. */
const safeCode = (code: unknown): number | undefined =>
  typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 4999 ? code : undefined;

export const backoff = (attempt: number) => Math.min(500 * 2 ** attempt, 8000);

export function connect({ token, url, socket, delay = backoff, stableMs = STABLE_OPEN_MS }: Options): Client {
  const target = url ?? `ws://${window.location.host}/ws`;
  const open = socket ?? ((u, p) => new WebSocket(u, p));
  let ws: WebSocket | null = null;
  let attempt = 0;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stable: ReturnType<typeof setTimeout> | undefined;
  const store = useStore.getState;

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
    current.onmessage = (message) => {
      if (closed || ws !== current) return;
      const event = typeof message.data === "string" ? parseEvent(message.data) : null;
      if (event) {
        store().apply(event);
        return;
      }
      const reason = describeDrop(message.data);
      console.warn("chela-app: dropped frame", reason);
      store().drop(reason);
    };
    current.onclose = (event?: CloseEvent) => {
      if (ws !== current) return;
      ws = null;
      clearTimeout(stable);
      if (closed) return;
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
