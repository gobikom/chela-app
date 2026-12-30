import { CLOSED_LIMIT } from "./closed-tasks";
import { desktopInvoke } from "./desktop";

/**
 * The desktop's chat discovery and import (#492): `chat_history` actions `sources` and `import_sources` in
 * desktop/src-tauri/src/chat_sources.rs find Terminal (chela), Claude Code and Codex chats on this Mac and read the ticked ones.
 * Scan rows never carry a path or file name: they have an opaque number of the latest scan, title, date, source, short work folder name,
 * and import status. File rows also have a size; Terminal rows do not. Closed requests, closed answers: every field is type-checked and
 * anything unknown is dropped. This module never logs and an error object is never kept or shown (rule #21).
 */
export type SourceId = "terminal" | "claude_code" | "codex";
export type SourceStatus = "found" | "missing";
export type SourceState = { source: SourceId; status: SourceStatus; count: number };
/** One found chat. `title` is host-cleaned text; the page still runs it through `unsafeName` before showing it. */
export type FoundChat = { id: number; title: string | null; modified: number; bytes?: number; source: SourceId; imported: boolean; folder: string | null };
export type Scan = { scan: number; partial: boolean; sources: SourceState[]; rows: FoundChat[] };

/** The most chats one import REQUEST (one batch) takes (`IMPORT_MAX` in desktop/src-tauri/src/chat_sources.rs); a longer selection is sent as several. */
export const IMPORT_BATCH = 20;
/**
 * The most chats one import takes in all (#502). Earlier chats keeps `CLOSED_LIMIT` chats, so a larger selection would be saved only to be
 * dropped at once; and the host remembers a Refresh handle for each (`MAX_KEPT` in desktop/src-tauri/src/import_chat.rs, pinned to this).
 */
export const IMPORT_TOTAL_MAX = CLOSED_LIMIT;
const TIME_MAX = 8.64e15;
const TITLE_MAX = 200;
const FOLDER_MAX = 1024;
/** A folder the host gave to show: bounded, and nothing hidden in it. */
export const shownFolder = (shown: unknown): string | null =>
  typeof shown === "string" && shown !== "" && shown.length <= FOLDER_MAX && !/[\p{Cc}\p{Cf}]/u.test(shown) ? shown : null;
/** The last part of a work folder, as the host sends it with a scan row. */
const FOLDER_NAME_MAX = 255;
// The host's rule for a work folder (`folder::spoofable`): no control and no format character (bidi, zero-width, BOM, tags). Any other
// space (no-break, ideographic: a Thai or Japanese name) passes there, so it passes here and is drawn as a plain space.
const FOLDER_REFUSED = /[\p{Cc}\p{Cf}]/u;
const SPACES = /[\p{Zs}\u2028\u2029]/gu;
/** A scan row's folder name as shown: text within its cap that the host's rule accepts, spaces normalised; else no folder. */
function folderName(value: unknown): string | null {
  if (typeof value !== "string" || value === "" || value.length > FOLDER_NAME_MAX || FOLDER_REFUSED.test(value)) return null;
  const shown = value.replace(SPACES, " ");
  return shown.trim() === "" ? null : shown;
}
const ORIGIN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isSource = (value: unknown): value is SourceId => value === "terminal" || value === "claude_code" || value === "codex";
const whole = (value: unknown, min: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min;

async function ask(request: object): Promise<unknown> {
  const invoke = desktopInvoke();
  if (!invoke) return undefined;
  try {
    return await invoke("chat_history", { request });
  } catch {
    return undefined;
  }
}

function row(value: unknown): FoundChat | null {
  if (!isRecord(value)) return null;
  const { id, title, modified, bytes, source, imported, folder } = value;
  if (!whole(id, 1) || !isSource(source) || typeof imported !== "boolean") return null;
  if (source === "terminal" ? bytes !== undefined : !whole(bytes, 0)) return null;
  if (typeof modified !== "number" || !Number.isFinite(modified) || modified < 0 || modified > TIME_MAX) return null;
  if (title !== null && (typeof title !== "string" || title.length > TITLE_MAX)) return null;
  // The folder name is optional and only text: anything else (or over its cap) is no folder, never a refusal.
  return { id, title, modified, ...(typeof bytes === "number" && { bytes }), source, imported, folder: folderName(folder) };
}

function state(value: unknown): SourceState | null {
  if (!isRecord(value)) return null;
  const { source, status, count } = value;
  if (!isSource(source) || (status !== "found" && status !== "missing") || !whole(count, 0)) return null;
  return { source, status, count };
}

/**
 * Looks for chats in the ticked sources. `null`: plain web, or the desktop does not offer it. `"busy"`: a scan or import is running.
 * `"unavailable"`: it should work but did not (an error, a timeout, an answer that is not the expected shape). Rows that are not
 * exactly the expected shape are dropped.
 */
export async function scanSources(sources: readonly SourceId[]): Promise<Scan | "busy" | "unavailable" | null> {
  if (!desktopInvoke()) return null;
  const answer = await ask({ action: "sources", sources });
  if (!isRecord(answer)) return "unavailable";
  if (answer.outcome === "not_offered") return null;
  if (answer.outcome === "busy") return "busy";
  if (answer.outcome !== "sources" || !whole(answer.scan, 1) || typeof answer.partial !== "boolean" || !Array.isArray(answer.rows) || !Array.isArray(answer.sources)) return "unavailable";
  return {
    scan: answer.scan,
    partial: answer.partial,
    sources: answer.sources.map(state).filter((s): s is SourceState => s !== null),
    rows: answer.rows.map(row).filter((r): r is FoundChat => r !== null),
  };
}

/** What became of one ticked chat. `gone`: not in the latest scan, or no longer the file the scan saw. */
export type ImportedItem =
  | { id: number; outcome: "picked"; text: string; importId: number; origin: string; source: SourceId; tail: boolean; title: string | null; folder: string | null }
  | { id: number; outcome: "saved"; entry: unknown }
  | { id: number; outcome: "gone" | "failed" | "too_large" | "already_imported" };
export type ImportResult = { items: ImportedItem[] } | "too_many" | "busy" | "unavailable" | null;

function item(value: unknown): ImportedItem | null {
  if (!isRecord(value) || !whole(value.id, 1)) return null;
  const { id, outcome, text, import_id: importId, origin, source, tail, title, folder } = value;
  if (outcome === "saved") return { id, outcome, entry: value.entry };
  if (outcome === "gone" || outcome === "failed" || outcome === "too_large" || outcome === "already_imported") return { id, outcome };
  if (outcome !== "picked" || typeof text !== "string" || !whole(importId, 1) || typeof origin !== "string" || !ORIGIN.test(origin) || (source !== "claude_code" && source !== "codex")) return null;
  // `tail` is optional (absent: false), but a value that is not a boolean is a malformed item, not a `false`.
  if (tail !== undefined && typeof tail !== "boolean") return null;
  // The title and the work folder are optional and only text: anything else (or text over its cap) is no title and no folder, never a refusal.
  return {
    id, outcome, text, importId, origin, source, tail: tail === true,
    title: typeof title === "string" && title.length <= TITLE_MAX ? title : null,
    folder: typeof folder === "string" && folder.length <= FOLDER_MAX ? folder : null,
  };
}

/**
 * Reads the ticked chats of scan `scan`, at most `IMPORT_BATCH` per request (the caller batches); more is `too_many` and nothing is read. `null`: plain web or not
 * offered. Every id ends as an item; one the host did not answer in the expected shape is `failed`.
 */
export async function importSources(scan: number, ids: readonly number[], commit?: { generation: number; stamp: number }): Promise<ImportResult> {
  if (!desktopInvoke()) return null;
  const answer = await ask({ action: "import_sources", scan, ids, ...commit });
  if (!isRecord(answer)) return "unavailable";
  if (answer.outcome === "not_offered") return null;
  if (answer.outcome === "busy" || answer.outcome === "too_many") return answer.outcome;
  if (answer.outcome !== "imported" || !Array.isArray(answer.items)) return "unavailable";
  const got = new Map<number, ImportedItem>();
  for (const raw of answer.items) {
    const parsed = item(raw);
    if (parsed && ids.includes(parsed.id) && !got.has(parsed.id)) got.set(parsed.id, parsed);
  }
  return { items: ids.map((id) => got.get(id) ?? { id, outcome: "failed" as const }) };
}

/**
 * The folder Continue may start in for a chat's stored work folder, in display form (`~/Work/shop`), or null: the host answers only for an ordinary folder
 * (no link anywhere in it, inside the home folder and not home itself, no dot folder, still there, accepted by the folder policy). Plain web, a host that
 * does not offer it, or any failure is null, and Continue then uses Home's folder.
 */
export async function continueFolder(folder: string): Promise<string | null> {
  if (!desktopInvoke()) return null;
  const answer = await ask({ action: "continue_folder", folder });
  if (!isRecord(answer) || answer.outcome !== "continue_folder") return null;
  return shownFolder(answer.folder);
}
