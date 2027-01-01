import { shownFolder } from "./chat-sources";
import { desktopInvoke } from "./desktop";

/**
 * The desktop's chat history (#483): `chat_history` in desktop/src-tauri/src/chat_history.rs keeps Earlier chats and the chats of open
 * tasks in a user-only folder on this computer. Closed requests, closed answers: anything else is read as "could not". Plain web (and a
 * desktop that does not offer it) has no history: the wrappers answer `null` and the page keeps its lists in memory only.
 * Chats are kept when a task closes, when one is imported or refreshed, and at Quit. Chat text only ever travels through `invoke`: this module never logs, and an error object is never kept or shown (rule #21).
 */
export type StoredRole = "user" | "assistant";
export type StoredPromptStatus = "pending" | "queued" | "unknown";
export type StoredNote = "claude-code" | "codex";
export type StoredSource = "closed" | "imported-claude-code" | "imported-codex";
export type StoredMessage = { role: StoredRole; text: string; incomplete?: true; promptStatus?: StoredPromptStatus; note?: StoredNote };

/** What the page writes: one closed (or imported) chat. */
export type HistoryEntry = {
  version: 1;
  id: string;
  source: StoredSource;
  number: number;
  name: string | null;
  folder: string | null;
  closedAt: number;
  truncated: boolean;
  tooLong: boolean;
  messages: StoredMessage[];
  /** Imported chats found by the desktop (#492): the session id from the source chat's file name (a uuid), so a later scan can mark it imported. Never a path. */
  origin?: string;
  /** Kept from the safety copy of a chat that was still open when the app closed (#488). Only the desktop sets it. */
  recovered?: true;
};
/** What the desktop returns for one chat it is asked for: the same chat it was given. */
export type StoredChat = HistoryEntry;
/** What the desktop lists (#511): every chat without its messages; one transcript is read with `getHistory` when the chat is opened. */
export type StoredSummary = Omit<HistoryEntry, "messages"> & { messageCount: number; /** Its newest part was too long to keep: messages are missing at the end. */ cut?: true };
export type HistoryNotice = "none" | "set_aside" | "not_kept";
/**
 * `generation`: the host's write generation; every write carries the one the page last saw (a Clear bumps it).
 * `restored`: ids of the chats the desktop restored at this launch from the safety copy of open chats (#488) that are still kept.
 */
export type HistoryListing = { entries: StoredSummary[]; notice: HistoryNotice; generation: number; restored?: string[] };

const ID = /^[0-9a-f]{32}$/;
const ORIGIN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SOURCES: readonly string[] = ["closed", "imported-claude-code", "imported-codex"];
/** The latest time a JavaScript `Date` holds (ms); a record beyond it could not be shown. */
const TIME_MAX = 8.64e15;
const NOTICES: readonly string[] = ["none", "set_aside", "not_kept"];

/** A fresh chat id: 32 lowercase hex digits (the host refuses any other shape). */
export function newHistoryId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function message(value: unknown): StoredMessage | null {
  if (!isRecord(value) || (value.role !== "user" && value.role !== "assistant") || typeof value.text !== "string") return null;
  const { role, text, incomplete, promptStatus, note } = value;
  return {
    role, text,
    ...(incomplete === true && { incomplete: true as const }),
    ...(promptStatus === "pending" || promptStatus === "queued" || promptStatus === "unknown" ? { promptStatus } : {}),
    ...(note === "claude-code" || note === "codex" ? { note } : {}),
  };
}

function chat(value: unknown): StoredChat | null {
  if (!isRecord(value)) return null;
  const { id, source, number, name, folder, closedAt, truncated, tooLong, messages, origin, recovered } = value;
  if (typeof id !== "string" || !ID.test(id) || typeof source !== "string" || !SOURCES.includes(source)) return null;
  if (!Array.isArray(messages)) return null;
  if (typeof number !== "number" || typeof closedAt !== "number" || !Number.isFinite(closedAt) || closedAt < 0 || closedAt > TIME_MAX) return null;
  const parsed = messages.map(message);
  // One unreadable message makes the whole chat unreadable: half a chat is never shown as the chat.
  if (parsed.some((m) => m === null)) return null;
  return {
    version: 1, id, source: source as StoredSource, number,
    name: typeof name === "string" ? name : null, folder: typeof folder === "string" ? folder : null, closedAt,
    truncated: truncated === true, tooLong: tooLong === true, messages: parsed as StoredMessage[],
    // Only an imported chat has one, and only in the uuid shape.
    ...(source !== "closed" && typeof origin === "string" && ORIGIN.test(origin) && { origin }),
    // Only a closed chat can have been restored.
    ...(source === "closed" && recovered === true && { recovered: true as const }),
  };
}

export function historySummary(value: unknown): StoredSummary | null {
  const parsed = chat(isRecord(value) ? { ...value, messages: [] } : value);
  if (parsed === null || !isRecord(value)) return null;
  const { version, id, source, number, name, folder, closedAt, truncated, tooLong, origin, recovered } = parsed;
  const count = value.messageCount;
  return { version, id, source, number, name, folder, closedAt, truncated, tooLong, ...(origin !== undefined && { origin }), ...(recovered && { recovered }), ...(value.cut === true && { cut: true as const }), messageCount: typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : 0 };
}

async function ask(request: object): Promise<unknown> {
  const invoke = desktopInvoke();
  if (!invoke) return undefined;
  try {
    return await invoke("chat_history", { request });
  } catch {
    return undefined;
  }
}

function outcome(answer: unknown): string | undefined {
  return isRecord(answer) && typeof answer.outcome === "string" ? answer.outcome : undefined;
}

/**
 * Reads the stored chats. `null`: plain web, or the host does not keep history (memory only). `"unavailable"`: it should, but the folder
 * cannot be read right now. Entries that are not exactly the expected shape are dropped.
 */
export async function listHistory(): Promise<HistoryListing | "unavailable" | null> {
  if (!desktopInvoke()) return null;
  const answer = await ask({ action: "list" });
  const word = outcome(answer);
  if (word === "not_offered") return null;
  if (word !== "ok" || !isRecord(answer) || !Array.isArray(answer.entries)) return "unavailable";
  const entries = answer.entries.map(historySummary).filter((entry): entry is StoredSummary => entry !== null);
  const notice = typeof answer.notice === "string" && NOTICES.includes(answer.notice) ? (answer.notice as HistoryNotice) : "none";
  const generation = typeof answer.generation === "number" && Number.isSafeInteger(answer.generation) ? answer.generation : 0;
  const restored = Array.isArray(answer.restored) ? answer.restored.filter((id): id is string => typeof id === "string" && ID.test(id) && entries.some((entry) => entry.id === id)) : [];
  return { entries, notice, generation, restored };
}

/** Reads one stored chat whole, for the page to open it (#511). Anything but a chat of exactly the expected shape is `failed`. */
export async function getHistory(id: string): Promise<StoredChat | "failed"> {
  const answer = await ask({ action: "get", id });
  if (outcome(answer) !== "chat" || !isRecord(answer)) return "failed";
  const entry = chat(answer.entry);
  return entry !== null && entry.id === id ? entry : "failed";
}

/**
 * Writes one chat under the generation the page last saw. `stale`: the host dropped it on purpose (the chat was removed or cleared, or
 * the Clear came first): nothing to show. `saved_apart`: written, as a chat of its own beside the kept one. Anything else is `not_saved`.
 * With a `part`, the entry's messages are only what was said since the chat was carried on (or since the page was loaded): the host puts
 * them after what it already has.
 */
export async function putHistory(entry: HistoryEntry, generation: number, part?: PagePart): Promise<PutOutcome> {
  const reply = await ask({ action: "put", entry, generation, ...(part && { part }) });
  const word = outcome(reply);
  if (word === "saved_part" && isRecord(reply)) {
    const stored = historySummary(reply.entry);
    if (stored !== null || reply.entry === null) return { outcome: "saved", entry: stored };
  }
  return word === "saved" || word === "saved_apart" || word === "stale" ? word : "not_saved";
}

export type PagePart = {
  whole: boolean;
  promptIds: (string | null)[];
  /** May include journaled prompts whose notices were dismissed and are not in the page part. */
  unsurePromptIds?: string[];
  /** A reset makes a null entry name authoritative instead of inheriting one from the kept chat or journal. */
  nameReset?: true;
};
export type PutOutcome = "saved" | "saved_apart" | "stale" | "not_saved" | { outcome: "saved"; entry: StoredSummary | null };

/** `chip`: the chat's own folder for the copy box's folder chip (`~/Work/shop`), when a new task may start in it. */
export type ContinueInfo = { state: "yes" | "gone" | "no"; folder: string | null; chip: string | null; outsideHome?: true };

/**
 * Whether chela can carry this kept chat on, and its folder (short name, and for the chip). The host keeps the id and the
 * whole path: neither comes to the page. Anything unexpected reads as "no" (today's copy box).
 */
export async function continueInfo(id: string): Promise<ContinueInfo> {
  const no: ContinueInfo = { state: "no", folder: null, chip: null };
  if (!desktopInvoke()) return no;
  const answer = await ask({ action: "continue_info", id });
  if (outcome(answer) !== "continue_info" || !isRecord(answer)) return no;
  const { state, folder } = answer;
  if (state !== "yes" && state !== "gone") return no;
  const chip = shownFolder(answer.chip);
  return { state, folder: typeof folder === "string" && folder !== "" ? folder : null, chip,
    ...(chip === null && answer.outside_home === true && { outsideHome: true as const }) };
}

/** Deletes one stored chat (and, on the host, refuses any later write of it). Plain web and a host without history have nothing stored. */
export async function removeHistory(id: string): Promise<"removed" | "failed"> {
  if (!desktopInvoke()) return "removed";
  const word = outcome(await ask({ action: "remove", id }));
  return word === "removed" || word === "not_offered" ? "removed" : "failed";
}

/** Deletes every stored chat (set-aside copies too). The host's new generation comes back with either answer when it gave one. */
export async function clearHistory(): Promise<{ cleared: boolean; generation?: number }> {
  const answer = await ask({ action: "clear" });
  const generation = isRecord(answer) && typeof answer.generation === "number" && Number.isSafeInteger(answer.generation) ? answer.generation : undefined;
  return { cleared: outcome(answer) === "cleared", ...(generation !== undefined && { generation }) };
}

/** Ends the "set aside" notice for this session. */
export async function dismissHistoryNotice(): Promise<void> {
  await ask({ action: "dismiss_notice" });
}

/**
 * Tells the host the name and number of an open task, for its safety copy (#488). Best effort and fire and forget: no chat text goes through it,
 * and a failure only means the restored chat has an older (or no) name.
 */
export async function labelHistory(id: string, number: number, name: string | null): Promise<void> {
  await ask({ action: "label", id, number, name });
}

/** The person has been told about the restored chats (or hid the line), or opened one (`id`): the host does not offer them again this launch. */
export async function dismissRestored(id?: string): Promise<void> {
  await ask({ action: "dismiss_restored", ...(id !== undefined && { id }) });
}

/** Tells the host the page has written its chats for Quit (or gave up): the app may go on quitting. Fire and forget. */
export async function quitReady(): Promise<void> {
  await ask({ action: "quit_ready" });
}
