import { desktopInvoke } from "./desktop";

/**
 * The desktop's chat history (#483): `chat_history` in desktop/src-tauri/src/chat_history.rs keeps Earlier chats and the chats of open
 * tasks in a user-only folder on this computer. Closed requests, closed answers: anything else is read as "could not". Plain web (and a
 * desktop that does not offer it) has no history: the wrappers answer `null` and the page keeps its lists in memory only.
 * Chat text only ever travels through `invoke`: this module never logs, and an error object is never kept or shown (rule #21).
 */
export type StoredRole = "user" | "assistant";
export type StoredPromptStatus = "pending" | "queued" | "unknown";
export type StoredNote = "claude-code" | "codex";
export type StoredSource = "closed" | "imported-claude-code" | "imported-codex";
export type StoredMessage = { role: StoredRole; text: string; incomplete?: true; promptStatus?: StoredPromptStatus; note?: StoredNote };

/** What the page writes: one chat. `state: "open"` is a task still running; `task` is its id. */
export type HistoryEntry = {
  version: 1;
  id: string;
  source: StoredSource;
  state: "open" | "closed";
  task: string | null;
  number: number;
  name: string | null;
  folder: string | null;
  closedAt: number;
  truncated: boolean;
  tooLong: boolean;
  messages: StoredMessage[];
};
/** What the desktop lists. `endedAtQuit`: a task that was still open when the app closed (it comes back closed, read-only). */
export type StoredChat = HistoryEntry & { endedAtQuit: boolean };
export type HistoryNotice = "none" | "set_aside" | "not_kept";
export type HistoryListing = { entries: StoredChat[]; notice: HistoryNotice };

const ID = /^[0-9a-f]{32}$/;
const SOURCES: readonly string[] = ["closed", "imported-claude-code", "imported-codex"];
const NOTICES: readonly string[] = ["none", "set_aside", "not_kept"];

/** A fresh chat id: 32 lowercase hex digits (the host refuses any other shape). */
export function newHistoryId(): string {
  return crypto.randomUUID().replaceAll("-", "");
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
  const { id, source, state, task, number, name, folder, closedAt, truncated, tooLong, messages, endedAtQuit } = value;
  if (typeof id !== "string" || !ID.test(id) || typeof source !== "string" || !SOURCES.includes(source)) return null;
  if ((state !== "open" && state !== "closed") || !Array.isArray(messages)) return null;
  if (typeof number !== "number" || typeof closedAt !== "number" || !Number.isFinite(closedAt)) return null;
  const parsed = messages.map(message);
  // One unreadable message makes the whole chat unreadable: half a chat is never shown as the chat.
  if (parsed.some((m) => m === null)) return null;
  return {
    version: 1, id, source: source as StoredSource, state, task: typeof task === "string" ? task : null, number,
    name: typeof name === "string" ? name : null, folder: typeof folder === "string" ? folder : null, closedAt,
    truncated: truncated === true, tooLong: tooLong === true, messages: parsed as StoredMessage[], endedAtQuit: endedAtQuit === true,
  };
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
  const entries = answer.entries.map(chat).filter((entry): entry is StoredChat => entry !== null);
  const notice = typeof answer.notice === "string" && NOTICES.includes(answer.notice) ? (answer.notice as HistoryNotice) : "none";
  return { entries, notice };
}

/** Writes one chat. `removed`: it was removed or cleared meanwhile (nothing to show). Anything else that is not `saved` is `not_saved`. */
export async function putHistory(entry: HistoryEntry): Promise<"saved" | "removed" | "not_saved"> {
  const word = outcome(await ask({ action: "put", entry }));
  return word === "saved" || word === "removed" ? word : "not_saved";
}

/** Deletes one stored chat. */
export async function removeHistory(id: string): Promise<"removed" | "failed"> {
  return outcome(await ask({ action: "remove", id })) === "removed" ? "removed" : "failed";
}

/** Deletes every stored chat (set-aside copies too). */
export async function clearHistory(): Promise<"cleared" | "failed"> {
  return outcome(await ask({ action: "clear" })) === "cleared" ? "cleared" : "failed";
}

/** Ends the "set aside" notice for this session. */
export async function dismissHistoryNotice(): Promise<void> {
  await ask({ action: "dismiss_notice" });
}
