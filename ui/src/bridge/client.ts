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

export type Client = { send: (command: UiCommand) => boolean; close: () => void };

type Options = {
  token: string;
  url?: string;
  socket?: (url: string, protocols: string[]) => WebSocket;
  delay?: (attempt: number) => number;
};

/** Failed dials before giving up: about 23 s with the default backoff. */
export const MAX_ATTEMPTS = 6;

export const backoff = (attempt: number) => Math.min(500 * 2 ** attempt, 8000);

export function connect({ token, url, socket, delay = backoff }: Options): Client {
  const target = url ?? `ws://${window.location.host}/ws`;
  const open = socket ?? ((u, p) => new WebSocket(u, p));
  let ws: WebSocket | null = null;
  let attempt = 0;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const store = useStore.getState;

  const dial = () => {
    store().setConnection("connecting");
    let current: WebSocket;
    try {
      current = open(target, [PROTOCOL + token]);
    } catch (err) {
      // A constructor throw (bad URL, SecurityError) is permanent: no retry.
      console.error("chela-app: could not open the connection", err);
      store().setConnection("failed");
      return;
    }
    ws = current;
    current.onopen = () => {
      attempt = 0;
      store().setConnection("open");
    };
    current.onmessage = (message) => {
      const event = typeof message.data === "string" ? parseEvent(message.data) : null;
      if (event) {
        store().apply(event);
        return;
      }
      const reason = describeDrop(message.data);
      console.warn("chela-app: dropped frame", reason);
      store().drop(reason);
    };
    current.onclose = () => {
      if (ws === current) ws = null;
      if (closed) return;
      // A refused handshake never opens, so `attempt` is never reset and it reaches the cap.
      if (attempt >= MAX_ATTEMPTS) {
        store().setConnection("failed");
        return;
      }
      store().setConnection("closed");
      timer = setTimeout(dial, delay(attempt++));
    };
  };
  dial();

  return {
    send: (command) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(command));
      return true;
    },
    close: () => {
      closed = true;
      clearTimeout(timer);
      ws?.close();
    },
  };
}
