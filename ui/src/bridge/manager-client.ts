import { backoff, MAX_ATTEMPTS, STABLE_OPEN_MS } from "./client";
import type { SandboxPreset } from "../protocol";
import {
  managementEvent, managementSocket, type Bot, type ManagedTask, type ManagementEvent, type OfferedModel, type Preferences, type RejectedReason,
  type SetupCheck, type TaskId,
} from "./management";

type Result = Extract<ManagementEvent, { type: "result" }>;
/** Folder refusals keep their own code so each one can show its own message (`folder.error.*`). */
export const FOLDER_OUTCOMES = [
  "folder_missing", "folder_not_a_folder", "folder_not_allowed", "folder_unavailable", "folder_busy",
  "folder_shared",
] as const;
export type FolderOutcome = (typeof FOLDER_OUTCOMES)[number];
export type Outcome = Result["disposition"] | "busy" | "invalid" | "not_sent" | "model_not_offered" | FolderOutcome;
/** How the last preferences save ended. Kept apart from `outcome`, so a save never drives the task status line. */
export type PreferenceOutcome = Result["disposition"] | "busy" | "invalid" | "not_sent" | "model_not_offered";
/** What a save sends: the full set every time (replace, not merge); null = back to the default. */
export type SavedPreferences = Omit<Preferences, "modelReset" | "firstRun">;
/**
 * What `savePreferences` did. "sent": on the wire, the result arrives as `preferenceOutcome`. "busy": another command is
 * in flight; nothing was published, queue it and try again after the result. "unsupported": the host cannot save
 * (no `preferences` in the snapshot). "offline": no ready socket, or the socket failed while sending.
 */
export type SaveResult = "sent" | "busy" | "unsupported" | "offline";
/** How the last bots save ended; kept apart from `outcome` and `preferenceOutcome` like a preferences save. */
export type BotsOutcome = PreferenceOutcome;
export type ManagementState = {
  tasks: ManagedTask[];
  status: "connecting" | "ready" | "closed" | "failed";
  /** A create or close is waiting for its result. */
  inFlight: boolean;
  /** A preferences save is waiting for its result. Kept apart from `inFlight`, so a save never reads as a create result. */
  saving: boolean;
  /** A bots save is waiting for its result. */
  savingBots?: boolean;
  outcome: Outcome | null;
  /** The bridge's fixed code when `outcome` is a generic "invalid" mapped from `confirm_required` / `sandbox_unavailable`. For debugging only; never shown. */
  code?: RejectedReason;
  fault: "protocol" | null;
  startupFailures: TaskId[];
  /** Recently used work folders in display form, most recent first; [] until the first snapshot. */
  recentFolders: string[];
  /** Whether a new task may choose its sandbox preset on this host. */
  sandboxChoice: boolean;
  /** The models a new task may choose, default first; [] on a bridge without model choice. */
  models: OfferedModel[];
  /** The id of `models[0]`; null exactly when `models` is empty. */
  defaultModel: string | null;
  /** The host's remembered choices; null or absent when the host cannot save them. */
  preferences?: Preferences | null;
  /** The stored bot profiles; null or absent when the host cannot save them (then no bots UI). */
  bots?: Bot[] | null;
  /** The latest published launch diagnostics; undefined until the session's first snapshot. */
  setupCheck?: SetupCheck | null;
  /** The management socket is open but has not received its first snapshot. */
  firstSnapshotPending: boolean;
  /** The last preferences save's outcome; null while one is in flight or before any. */
  preferenceOutcome?: PreferenceOutcome | null;
  /** The last bots save's outcome; null while one is in flight or before any. */
  botsOutcome?: BotsOutcome | null;
  pendingClose?: TaskId;
  acceptedCloses?: TaskId[];
};
type LinkFailure = Pick<Partial<ManagementState>, "fault" | "outcome" | "preferenceOutcome" | "botsOutcome">;
/** What a new task starts with. `sandbox` only when the host allows a choice; a folder is always sent (the UI never guesses one). */
/** `onRequest` is called with the create's request id just before it is sent, so the caller can match the task row that carries it (`ManagedTask.request`). */
export type CreateOptions = { folder: string; sandbox?: SandboxPreset; model?: string; onRequest?: (request: string) => void };
type Command =
  | { type: "create"; request: string; folder?: string; sandbox?: SandboxPreset; model?: string }
  | { type: "close"; task: TaskId }
  | { type: "bots"; request: string; bots: Bot[] }
  | ({ type: "preferences"; request: string; text_size: SavedPreferences["textSize"] } & Omit<SavedPreferences, "textSize">);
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
 * Each folder refusal keeps its own code, and so does `model_not_offered` (the list changed under the choice).
 * `confirm_required` and `sandbox_unavailable` need a bridge/UI mismatch (this UI never asks for full access
 * and omits `sandbox` when it is unavailable), so they read as the generic "invalid" outcome.
 */
function outcomeOf(reason: RejectedReason): Exclude<Outcome, Result["disposition"] | "not_sent"> {
  if (reason === "busy" || reason === "invalid") return reason;
  return reason === "confirm_required" || reason === "sandbox_unavailable" ? "invalid" : reason;
}

function preferenceOutcomeOf(reason: RejectedReason): PreferenceOutcome {
  return reason === "busy" || reason === "model_not_offered" ? reason : "invalid";
}

function matches(command: Command, result: Result): boolean {
  return command.type === result.operation
    && result.id === (command.type === "close" ? command.task : command.request);
}

export function connectManager({ token, update, open = (url, protocols) => new WebSocket(url, protocols), delay = backoff }: Options) {
  const target = managementSocket();
  let state: ManagementState = {
    tasks: [], status: "connecting", inFlight: false, saving: false, outcome: null, fault: null, startupFailures: [],
    recentFolders: [], sandboxChoice: false, models: [], defaultModel: null, firstSnapshotPending: true,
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
    const saving = pending?.type === "preferences";
    const savingBots = pending?.type === "bots";
    const outcome = pending && !saving && !savingBots ? "unknown" : state.outcome;
    const preferenceOutcome = saving ? "unknown" : state.preferenceOutcome;
    const botsOutcome = savingBots ? "unknown" : state.botsOutcome;
    pending = null;
    const closed = {
      firstSnapshotPending: false, inFlight: false, saving: false, savingBots: false, pendingClose: undefined, outcome,
      preferenceOutcome, botsOutcome, ...failure,
    };
    if (attempts >= MAX_ATTEMPTS) {
      publish({ status: "failed", ...closed });
      return;
    }
    publish({ status: "closed", ...closed });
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
      publish({ status: "failed", firstSnapshotPending: false });
      return;
    }
    publish({ status: "connecting" });
    if (ended) return;
    let socket: WebSocket;
    try {
      socket = open(target, [`chela.v1.${token}`]);
    } catch {
      publish({ status: "failed", firstSnapshotPending: false });
      return;
    }
    if (ended) {
      socket.close();
      return;
    }
    ws = socket;
    awaitResponse(socket);
    socket.onopen = () => {
      if (!ended && ws === socket && state.setupCheck === undefined) publish({ firstSnapshotPending: true });
    };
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
        publish({
          tasks: event.tasks, status: "ready", fault: null, startupFailures: event.startupFailures,
          recentFolders: event.recentFolders, sandboxChoice: event.sandboxChoice,
          models: event.models, defaultModel: event.defaultModel, preferences: event.preferences, bots: event.bots,
          // Launch facts belong to the managed session, not to an individual socket.
          setupCheck: event.setupCheck ?? state.setupCheck ?? null, firstSnapshotPending: false,
        });
      } else if (pending?.type === "preferences" && (event.type === "rejected" || matches(pending, event))) {
        clearTimeout(response);
        pending = null;
        publish({
          saving: false,
          preferenceOutcome: event.type === "result" ? event.disposition : preferenceOutcomeOf(event.reason),
        });
      } else if (pending?.type === "bots" && (event.type === "rejected" || matches(pending, event))) {
        clearTimeout(response);
        pending = null;
        publish({
          savingBots: false,
          botsOutcome: event.type === "result" ? event.disposition : preferenceOutcomeOf(event.reason),
        });
      } else if (pending && (event.type === "rejected" || matches(pending, event))) {
        clearTimeout(response);
        const closed = pending.type === "close" && event.type === "result" && event.disposition === "accepted"
          ? pending.task : undefined;
        pending = null;
        const acceptedCloses = closed
          ? [...(state.acceptedCloses ?? []).filter((task) => task !== closed), closed].slice(-2)
          : state.acceptedCloses;
        const outcome = event.type === "result" ? event.disposition : outcomeOf(event.reason);
        publish({ inFlight: false, pendingClose: undefined, acceptedCloses, outcome,
          code: event.type === "rejected" && outcome === "invalid" && event.reason !== "invalid" ? event.reason : undefined });
      }
    };
    socket.onclose = () => disconnected(socket);
  }

  function transmit(command: Command): SaveResult {
    const socket = ws;
    if (ended || state.status !== "ready" || !socket) return "offline";
    if (pending) return "busy";
    const saving = command.type === "preferences";
    const savingBots = command.type === "bots";
    const failed = (outcome: "not_sent" | "unknown"): LinkFailure =>
      saving ? { preferenceOutcome: outcome } : savingBots ? { botsOutcome: outcome } : { outcome };
    if (socket.readyState !== WebSocket.OPEN) {
      retire(socket, failed("not_sent"));
      return "offline";
    }
    try {
      socket.send(JSON.stringify(command));
    } catch {
      retire(socket, failed("unknown"));
      return "offline";
    }
    pending = command;
    awaitResponse(socket);
    if (savingBots) {
      publish({ savingBots: true, botsOutcome: null });
    } else if (saving) {
      publish({ saving: true, preferenceOutcome: null });
    } else {
      publish({ inFlight: true, pendingClose: command.type === "close" ? command.task : undefined, outcome: null, code: undefined });
    }
    return "sent";
  }

  const send = (command: Command) => transmit(command) === "sent";

  function savePreferences({ language, sandbox, model, theme, textSize, notifications }: SavedPreferences): SaveResult {
    if (ended) return "offline";
    if (state.status !== "ready" || !ws) {
      publish({ preferenceOutcome: "not_sent" });
      return "offline";
    }
    if (!state.preferences) {
      publish({ preferenceOutcome: "not_sent" });
      return "unsupported";
    }
    return transmit({ type: "preferences", request: newRequest(), language, sandbox, model, theme, text_size: textSize, notifications });
  }

  /** The same shape as `savePreferences`, for the full bot list (replace, not merge). */
  function saveBots(bots: Bot[]): SaveResult {
    if (ended) return "offline";
    if (state.status !== "ready" || !ws) {
      publish({ botsOutcome: "not_sent" });
      return "offline";
    }
    if (!state.bots) {
      publish({ botsOutcome: "not_sent" });
      return "unsupported";
    }
    return transmit({ type: "bots", request: newRequest(), bots });
  }

  dial();
  return {
    create: (options?: CreateOptions) => {
      const request = newRequest();
      options?.onRequest?.(request);
      return send({
      type: "create", request,
      ...(options && {
        folder: options.folder,
        ...(options.sandbox && { sandbox: options.sandbox }),
        ...(options.model && { model: options.model }),
      }),
      });
    },
    closeTask: (task: TaskId) => send({ type: "close", task }),
    /** Sends the full set. Anything but "sent" means nothing went out; see {@link SaveResult}. */
    savePreferences,
    /** Sends the full bot list. Anything but "sent" means nothing went out; see {@link SaveResult}. */
    saveBots,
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
