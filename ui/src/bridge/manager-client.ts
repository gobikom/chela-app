import { backoff, MAX_ATTEMPTS, STABLE_OPEN_MS } from "./client";
import { managementEvent, managementSocket, type ManagedTask, type ManagementEvent, type TaskId } from "./management";

type Result = Extract<ManagementEvent, { type: "result" }>;
export type ManagementState = {
  tasks: ManagedTask[];
  status: "connecting" | "ready" | "closed" | "failed";
  inFlight: boolean;
  outcome: Result["disposition"] | "busy" | "invalid" | null;
  startupFailure: TaskId | null;
};
type Command = { type: "create"; request: string } | { type: "close"; task: TaskId };
type Options = {
  token: string;
  update: (state: ManagementState) => void;
  open?: (url: string, protocols: string[]) => WebSocket;
  delay?: (attempt: number) => number;
};
const RESPONSE_WAIT_MS = 6000;

function newRequest(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function matches(command: Command, result: Result): boolean {
  return command.type === result.operation
    && result.id === (command.type === "create" ? command.request : command.task);
}

export function connectManager({ token, update, open = (url, protocols) => new WebSocket(url, protocols), delay = backoff }: Options) {
  const target = managementSocket();
  let state: ManagementState = { tasks: [], status: "connecting", inFlight: false, outcome: null, startupFailure: null };
  let pending: Command | null = null;
  let ws: WebSocket | null = null;
  let attempts = 0;
  let ended = false;
  let redial: ReturnType<typeof setTimeout> | undefined;
  let stable: ReturnType<typeof setTimeout> | undefined;
  let response: ReturnType<typeof setTimeout> | undefined;

  const publish = (patch: Partial<ManagementState>) => {
    state = { ...state, ...patch };
    update(state);
  };

  function disconnected(socket: WebSocket) {
    if (ended || ws !== socket) return;
    ws = null;
    clearTimeout(stable);
    clearTimeout(response);
    const outcome = pending ? "unknown" : state.outcome;
    pending = null;
    if (attempts >= MAX_ATTEMPTS) {
      publish({ status: "failed", inFlight: false, outcome });
      return;
    }
    publish({ status: "closed", inFlight: false, outcome });
    redial = setTimeout(dial, delay(attempts++));
  }

  function awaitResponse(socket: WebSocket) {
    response = setTimeout(() => {
      if (ended || ws !== socket) return;
      disconnected(socket);
      socket.close();
    }, RESPONSE_WAIT_MS);
  }

  function dial() {
    if (ended) return;
    if (!target) {
      publish({ status: "failed" });
      return;
    }
    publish({ status: "connecting" });
    let socket: WebSocket;
    try {
      socket = open(target, [`chela.v1.${token}`]);
    } catch {
      publish({ status: "failed" });
      return;
    }
    ws = socket;
    awaitResponse(socket);
    socket.onmessage = ({ data }) => {
      if (ended || ws !== socket || typeof data !== "string") return;
      const event = managementEvent(data);
      if (!event) return;
      if (event.type === "snapshot") {
        if (state.status === "connecting") {
          clearTimeout(response);
          stable = setTimeout(() => {
            if (ws === socket && state.status === "ready") attempts = 0;
          }, STABLE_OPEN_MS);
        }
        publish({ tasks: event.tasks, status: "ready", startupFailure: event.failed ?? null });
      } else if (pending && (event.type === "rejected" || matches(pending, event))) {
        clearTimeout(response);
        pending = null;
        publish({ inFlight: false, outcome: event.type === "result" ? event.disposition : event.reason });
      }
    };
    socket.onclose = () => disconnected(socket);
  }

  function send(command: Command) {
    const socket = ws;
    if (state.status !== "ready" || pending || socket?.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(command));
    } catch {
      publish({ outcome: "unknown" });
      return false;
    }
    pending = command;
    awaitResponse(socket);
    publish({ inFlight: true, outcome: null });
    return true;
  }

  dial();
  return {
    create: () => send({ type: "create", request: newRequest() }),
    closeTask: (task: TaskId) => send({ type: "close", task }),
    retry: () => {
      if (ended || state.status !== "failed") return;
      attempts = 0;
      dial();
    },
    close: () => {
      ended = true;
      clearTimeout(redial);
      clearTimeout(stable);
      clearTimeout(response);
      ws?.close();
      ws = null;
      pending = null;
    },
  };
}
