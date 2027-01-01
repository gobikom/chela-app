import { backoff, MAX_ATTEMPTS, STABLE_OPEN_MS } from "./client";
import type { SandboxPreset } from "../protocol";
import {
  managementEvent, managementSocket, type AllowAllFailed, type ContinueFailed, type Bot, type ManagedTask, type ManagementEvent, type OfferedModel, type Preferences, type RejectedReason,
  type Revision, type SetupCheck, type TaskId,
} from "./management";

type Result = Extract<ManagementEvent, { type: "result" }>;
/** Folder refusals keep their own code so each one can show its own message (`folder.error.*`). */
export const FOLDER_OUTCOMES = [
  "folder_missing", "folder_not_a_folder", "folder_not_allowed", "folder_unavailable", "folder_busy",
  "folder_shared", "folder_not_ordinary",
] as const;
export type FolderOutcome = (typeof FOLDER_OUTCOMES)[number];
/** `stale` belongs to the two full writes only (a create or close has nothing to be stale against). */
type PlainDisposition = Exclude<Result["disposition"], "stale">;
export type Outcome = PlainDisposition | "busy" | "invalid" | "not_sent" | "model_not_offered" | FolderOutcome;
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
  /** The last snapshot's reasons for failed Allow all starts. */
  allowAllFailed?: AllowAllFailed[];
  /** The last snapshot's reasons for refused continuing starts. */
  continueFailed?: ContinueFailed[];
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
  /** The last snapshot's `ask_available`. */
  askAvailable?: boolean;
  /** The stored bot profiles; null or absent when the host cannot save them (then no bots UI). */
  bots?: Bot[] | null;
  /**
   * The token of `preferences` in the latest snapshot. A write never reads it from here: the caller passes the
   * revision of the exact snapshot its values came from (`savePreferences(values, base)`), so a snapshot that
   * arrives between a render and a save cannot stamp old values with a new token (#369).
   */
  preferencesRevision?: Revision | null;
  /** The token of `bots` in the latest snapshot; passed along with the bots it belongs to, like `preferencesRevision`. */
  botsRevision?: Revision | null;
  /** Counts the snapshot frames of this client (never reset by a reconnect). */
  snapshotSeq?: number;
  /** The latest published launch diagnostics; undefined until the session's first snapshot. */
  setupCheck?: SetupCheck | null;
  /** The management socket is open but has not received its first snapshot. */
  firstSnapshotPending: boolean;
  /** The last preferences save's outcome; null while one is in flight or before any. */
  preferenceOutcome?: PreferenceOutcome | null;
  /** The last bots save's outcome; null while one is in flight or before any. */
  botsOutcome?: BotsOutcome | null;
  /** The `snapshotSeq` when the bots outcome became `unknown`; a later snapshot settles it (#393). */
  botsUnknownAt?: number;
  /** The same for a preferences save: captured before the snapshot published with a wire `unknown` advances `snapshotSeq` (#393). */
  preferencesUnknownAt?: number;
  /**
   * The `snapshotSeq` when the last preferences result reached the page, captured before the snapshot published with it advances
   * the count. A result published without its snapshot (the link dropped first) still shows the old one: the first snapshot
   * newer than this is the host's word on what the write did (#400).
   */
  preferencesResultAt?: number;
  pendingClose?: TaskId;
  acceptedCloses?: TaskId[];
};

/** The management link's state: what a screen reads to offer Try again (#416). */
export type LinkStatus = ManagementState["status"];
type LinkFailure = Pick<Partial<ManagementState>, "fault" | "outcome" | "preferenceOutcome" | "botsOutcome">;
/** What a new task starts with. `sandbox` only when the host allows a choice; a folder is always sent (the UI never guesses one). */
/** `onRequest` is called with the create's request id just before it is sent, so the caller can match the task row that carries it (`ManagedTask.request`). */
export type CreateOptions = {
  folder?: string; sandbox?: SandboxPreset; model?: string; onRequest?: (request: string) => void;
  /** Opaque draft scope to bind to this new task; never used for a continued chat. */
  attachmentDraft?: string;
  /** Carry on the kept chat with this history id, in the folder the host holds for it (no `folder` then). */
  continueChat?: string;
  /** The folder is the untouched prefill of an imported or closed chat (Continue): the bridge also requires it to be an ordinary folder. */
  folderFromChat?: boolean;
  /** "Ask before running commands" for this task; omitted, the host's saved choice applies. */
  askCommands?: boolean;
  /** The person confirmed this one task's "Allow all" in the dialog. Sent only with `sandbox: "allow-all"`. */
  confirmAllowAll?: boolean;
  /** This is a bot's task: the host refuses "Allow all" for one. */
  bot?: boolean;
};
type Command =
  | { type: "create"; request: string; folder?: string; continue_chat?: string; attachment_draft?: string; sandbox?: SandboxPreset; model?: string; folder_from_chat?: true; ask_commands?: boolean; confirm_allow_all?: true; bot?: true }
  | { type: "close"; task: TaskId }
  | { type: "bots"; request: string; base: Revision; bots: Bot[] }
  | ({ type: "preferences"; request: string; base: Revision; text_size: SavedPreferences["textSize"]; sidebar_collapsed: SavedPreferences["sidebarCollapsed"]; ask_commands?: boolean } & Omit<SavedPreferences, "textSize" | "sidebarCollapsed" | "askCommands">);
type Options = {
  token: string;
  update: (state: ManagementState) => void;
  open?: (url: string, protocols: string[]) => WebSocket;
  delay?: (attempt: number) => number;
};
const RESPONSE_WAIT_MS = 6000;

export function newRequest(): string {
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

function plain(disposition: Result["disposition"]): PlainDisposition {
  return disposition === "stale" ? "unknown" : disposition;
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
  /**
   * Preferences and bots writes whose result arrived: each `saving` flag is released by the next snapshot frame of
   * this socket, which the carrier always sends after a result, so the next write of that kind is built from the
   * post-write state and carries its revision (#369). Tracked per kind, each with its own deadline, so one
   * command's result or rejection never replaces or disarms another's. A rejection or a create/close result never waits.
   */
  type Kind = "preferences" | "bots";
  const awaiting: Partial<Record<Kind, PreferenceOutcome>> = {};
  const settling: Partial<Record<Kind, ReturnType<typeof setTimeout>>> = {};
  const unsettle = () => {
    for (const kind of ["preferences", "bots"] as const) {
      clearTimeout(settling[kind]);
      delete settling[kind];
      delete awaiting[kind];
    }
  };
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
    // A result that was already received stands: only an unanswered write is unknown.
    const preferenceOutcome = saving ? "unknown" : awaiting.preferences ?? state.preferenceOutcome;
    const botsOutcome = savingBots ? "unknown" : awaiting.bots ?? state.botsOutcome;
    // Read before `unsettle` clears `awaiting`: an outcome that reached the page without its snapshot is as of now (#393).
    const unsnapshotted = savingBots || awaiting.bots !== undefined;
    const resultArrived = awaiting.preferences !== undefined;
    const prefsUnknown = saving || awaiting.preferences === "unknown" || failure.preferenceOutcome === "unknown";
    pending = null;
    unsettle();
    const closed = {
      firstSnapshotPending: false, inFlight: false, saving: false, savingBots: false, pendingClose: undefined, outcome,
      preferenceOutcome, botsOutcome, ...failure,
      // The unknown is as of the snapshots seen so far; the reconnect's first one settles it (#393).
      ...(unsnapshotted && { botsUnknownAt: state.snapshotSeq ?? 0 }),
      ...(prefsUnknown && { preferencesUnknownAt: state.snapshotSeq ?? 0 }),
      ...(resultArrived && { preferencesResultAt: state.snapshotSeq ?? 0 }),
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
    clearTimeout(response);
    response = setTimeout(() => {
      if (ended || ws !== socket) return;
      retire(socket);
    }, RESPONSE_WAIT_MS);
  }

  /** A write's result arrived; its snapshot must follow within the wait, or the link is dead. */
  function awaitSnapshot(socket: WebSocket, kind: Kind, outcome: PreferenceOutcome) {
    awaiting[kind] = outcome;
    clearTimeout(settling[kind]);
    settling[kind] = setTimeout(() => {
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
        // The snapshot after a write's result releases that write, in the same publish, so a queued
        // write is built from this snapshot's revision and never from the one before the write.
        const released: Partial<ManagementState> = {
          ...(awaiting.preferences !== undefined && { saving: false, preferenceOutcome: awaiting.preferences }),
          ...(awaiting.bots !== undefined && { savingBots: false, botsOutcome: awaiting.bots }),
          ...(awaiting.bots === "unknown" && { botsUnknownAt: state.snapshotSeq ?? 0 }),
          ...(awaiting.preferences === "unknown" && { preferencesUnknownAt: state.snapshotSeq ?? 0 }),
          ...(awaiting.preferences !== undefined && { preferencesResultAt: state.snapshotSeq ?? 0 }),
        };
        unsettle(); // `response` belongs to the command in flight, if any, and keeps running
        publish({
          tasks: event.tasks, status: "ready", fault: null, startupFailures: event.startupFailures, allowAllFailed: event.allowAllFailed, continueFailed: event.continueFailed,
          recentFolders: event.recentFolders, sandboxChoice: event.sandboxChoice,
          models: event.models, defaultModel: event.defaultModel, preferences: event.preferences, bots: event.bots, askAvailable: event.askAvailable,
          preferencesRevision: event.preferencesRevision, botsRevision: event.botsRevision,
          snapshotSeq: (state.snapshotSeq ?? 0) + 1,
          // Launch facts belong to the managed session, not to an individual socket.
          setupCheck: event.setupCheck ?? state.setupCheck ?? null, firstSnapshotPending: false,
          ...released,
        });
      } else if ((pending?.type === "preferences" || pending?.type === "bots")
        && (event.type === "rejected" || matches(pending, event))) {
        const kind = pending.type;
        clearTimeout(response);
        pending = null;
        const outcome = event.type === "result" ? event.disposition : preferenceOutcomeOf(event.reason);
        if (event.type === "result") {
          // Hold `saving` until the snapshot that follows this result; a missing snapshot is a dead link.
          awaitSnapshot(socket, kind, outcome);
        } else {
          // A rejection changed nothing on the host, and no snapshot follows it.
          publish(kind === "preferences" ? { saving: false, preferenceOutcome: outcome } : { savingBots: false, botsOutcome: outcome });
        }
      } else if (pending && (event.type === "rejected" || matches(pending, event))) {
        clearTimeout(response);
        const closed = pending.type === "close" && event.type === "result" && event.disposition === "accepted"
          ? pending.task : undefined;
        pending = null;
        const acceptedCloses = closed
          ? [...(state.acceptedCloses ?? []).filter((task) => task !== closed), closed].slice(-2)
          : state.acceptedCloses;
        const outcome = event.type === "result" ? plain(event.disposition) : outcomeOf(event.reason);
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
    // The previous write of this kind is not settled until its snapshot arrives.
    if (awaiting[command.type as Kind] !== undefined) return "busy";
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
      publish({ savingBots: true, botsOutcome: null, botsUnknownAt: undefined });
    } else if (saving) {
      publish({ saving: true, preferenceOutcome: null, preferencesUnknownAt: undefined, preferencesResultAt: undefined });
    } else {
      publish({ inFlight: true, pendingClose: command.type === "close" ? command.task : undefined, outcome: null, code: undefined });
    }
    return "sent";
  }

  const send = (command: Command) => transmit(command) === "sent";

  /** `base` is the revision of the snapshot `preferences` was built from, never the client's latest. */
  function savePreferences({ language, sandbox, model, theme, textSize, notifications, sidebarCollapsed, askCommands }: SavedPreferences, base: Revision | null | undefined): SaveResult {
    if (ended) return "offline";
    if (state.status !== "ready" || !ws) {
      publish({ preferenceOutcome: "not_sent" });
      return "offline";
    }
    if (!state.preferences || !base) {
      publish({ preferenceOutcome: "not_sent" });
      return "unsupported";
    }
    return transmit({ type: "preferences", request: newRequest(), base, language, sandbox, model, theme, text_size: textSize, notifications, sidebar_collapsed: sidebarCollapsed, ...(typeof askCommands === "boolean" && { ask_commands: askCommands }) });
  }

  /** The same shape as `savePreferences`, for the full bot list (replace, not merge). */
  function saveBots(bots: Bot[], base: Revision | null | undefined): SaveResult {
    if (ended) return "offline";
    if (state.status !== "ready" || !ws) {
      publish({ botsOutcome: "not_sent" });
      return "offline";
    }
    if (!state.bots || !base) {
      publish({ botsOutcome: "not_sent" });
      return "unsupported";
    }
    return transmit({ type: "bots", request: newRequest(), base, bots });
  }

  dial();
  return {
    create: (options?: CreateOptions) => {
      const request = newRequest();
      options?.onRequest?.(request);
      return send({
      type: "create", request,
      ...(options && {
        ...(options.continueChat !== undefined ? { continue_chat: options.continueChat } : { folder: options.folder, attachment_draft: options.attachmentDraft }),
        ...(options.folderFromChat && { folder_from_chat: true as const }),
        ...(options.sandbox && { sandbox: options.sandbox }),
        ...(options.model && { model: options.model }),
        ...(options.askCommands !== undefined && { ask_commands: options.askCommands }),
        ...(options.confirmAllowAll && { confirm_allow_all: true as const }),
        ...(options.bot && { bot: true as const }),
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
      unsettle();
      ws?.close();
      ws = null;
      pending = null;
      unsettle();
    },
  };
}
