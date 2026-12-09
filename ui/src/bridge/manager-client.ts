import { backoff, MAX_ATTEMPTS, STABLE_OPEN_MS } from "./client";
import { managementEvent, managementSocket, type ManagedTask, type ManagementEvent, type RejectedReason, type TaskId } from "./management";

type Result = Extract<ManagementEvent, { type: "result" }>;
export type ManagementState = {
  tasks: ManagedTask[];
  status: "connecting" | "ready" | "closed" | "failed";
  inFlight: boolean;
  outcome: Result["disposition"] | "busy" | "invalid" | "not_sent" | null;
  fault: "protocol" | null;
  startupFailures: TaskId[];
  pendingClose?: TaskId;
  acceptedCloses?: TaskId[];
};
type LinkFailure = Pick<Partial<ManagementState>, "fault" | "outcome">;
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

/**
 * This client never sends a folder or a preset yet (PR 7b), so the start-option codes can only follow
 * a bug: they read as the existing "invalid" outcome until 7b gives them their own messages.
 */
function outcomeOf(reason: RejectedReason): "busy" | "invalid" {
  return reason === "busy" ? "busy" : "invalid";
}

function matches(command: Command, result: Result): boolean {
  return command.type === result.operation
    && result.id === (command.type === "create" ? command.request : command.task);
}

export function connectManager({ token, update, open = (url, protocols) => new WebSocket(url, protocols), delay = backoff }: Options) {
  const target = managementSocket();
  let state: ManagementState = {
    tasks: [], status: "connecting", inFlight: false, outcome: null, fault: null, startupFailures: [],
  };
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

  function disconnected(socket: WebSocket, failure: LinkFailure = {}) {
    if (ended || ws !== socket) return;
    ws = null;
    clearTimeout(stable);
    clearTimeout(response);
    const outcome = pending ? "unknown" : state.outcome;
    pending = null;
    if (attempts >= MAX_ATTEMPTS) {
      publish({ status: "failed", inFlight: false, pendingClose: undefined, outcome, ...failure });
      return;
    }
    publish({ status: "closed", inFlight: false, pendingClose: undefined, outcome, ...failure });
    if (ended) return;
    redial = setTimeout(dial, delay(attempts++));
  }

  function retire(socket: WebSocket, failure?: LinkFailure) {
    disconnected(socket, failure);
    socket.close();
  }

  function awaitResponse(socket: WebSocket) {
    response = setTimeout(() => {
      if (ended || ws !== socket) return;
      retire(socket);
    }, RESPONSE_WAIT_MS);
  }

  function dial() {
    if (ended) return;
    if (!target) {
      publish({ status: "failed" });
      return;
    }
    publish({ status: "connecting" });
    if (ended) return;
    let socket: WebSocket;
    try {
      socket = open(target, [`chela.v1.${token}`]);
    } catch {
      publish({ status: "failed" });
      return;
    }
    if (ended) {
      socket.close();
      return;
    }
    ws = socket;
    awaitResponse(socket);
    socket.onmessage = ({ data }) => {
      if (ended || ws !== socket) return;
      const event = typeof data === "string" ? managementEvent(data) : null;
      if (!event) {
        if (state.status === "ready") retire(socket, { fault: "protocol" });
        return;
      }
      if (event.type === "snapshot") {
        if (state.status === "connecting") {
          clearTimeout(response);
          stable = setTimeout(() => {
            if (ws === socket && state.status === "ready") attempts = 0;
          }, STABLE_OPEN_MS);
        }
        publish({ tasks: event.tasks, status: "ready", fault: null, startupFailures: event.startupFailures });
      } else if (pending && (event.type === "rejected" || matches(pending, event))) {
        clearTimeout(response);
        const closed = pending.type === "close" && event.type === "result" && event.disposition === "accepted"
          ? pending.task : undefined;
        pending = null;
        const acceptedCloses = closed
          ? [...(state.acceptedCloses ?? []).filter((task) => task !== closed), closed].slice(-2)
          : state.acceptedCloses;
        publish({ inFlight: false, pendingClose: undefined, acceptedCloses,
          outcome: event.type === "result" ? event.disposition : outcomeOf(event.reason) });
      }
    };
    socket.onclose = () => disconnected(socket);
  }

  function send(command: Command) {
    const socket = ws;
    if (ended || state.status !== "ready" || pending || !socket) return false;
    if (socket.readyState !== WebSocket.OPEN) {
      retire(socket, { outcome: "not_sent" });
      return false;
    }
    try {
      socket.send(JSON.stringify(command));
    } catch {
      retire(socket, { outcome: "unknown" });
      return false;
    }
    pending = command;
    awaitResponse(socket);
    publish({ inFlight: true, pendingClose: command.type === "close" ? command.task : undefined, outcome: null });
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
