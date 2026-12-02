import { parseEvent, type UiCommand } from "../protocol";
import { useStore } from "./store";

const PROTOCOL = "chela.v1.";

/** Read the launch token from `#t=...` and remove it from the address bar and history. */
export function takeToken(win: Window = window): string | null {
  const token = new URLSearchParams(win.location.hash.slice(1)).get("t");
  win.history.replaceState(null, "", win.location.pathname + win.location.search);
  return token;
}

export type Client = { send: (command: UiCommand) => boolean; close: () => void };

type Options = {
  token: string;
  url?: string;
  socket?: (url: string, protocols: string[]) => WebSocket;
  delay?: (attempt: number) => number;
};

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
    const current = open(target, [PROTOCOL + token]);
    ws = current;
    current.onopen = () => {
      attempt = 0;
      store().setConnection("open");
    };
    current.onmessage = (message) => {
      const event = typeof message.data === "string" ? parseEvent(message.data) : null;
      if (event) store().apply(event);
    };
    current.onclose = () => {
      if (ws === current) ws = null;
      if (closed) return;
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
