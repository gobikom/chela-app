/**
 * Reads a Claude Code or Codex session file (JSONL) into plain chat messages (#352). Pure: text in, messages out.
 * Only what a person typed and what the assistant answered is kept; tool calls and results, thinking, injected context,
 * side chains and every other record type are dropped. Errors are typed codes, never file content (rule #21).
 */
export type ImportSource = "claude-code" | "codex";
export type ImportedMessage = { id: string; role: "user" | "assistant"; text: string };
/**
 * `title`: the first typed user text, cleaned (`chatTitle`); `folder`: the work folder the chat was started in (`cleanFolder`). Both are null when
 * the file has none. Never the file's own path (the page never has it).
 */
export type ImportedChat = { source: ImportSource; messages: ImportedMessage[]; truncated: boolean; title: string | null; folder: string | null };
export type ImportError = "unrecognised" | "empty";
export type ImportParse = { ok: true; chat: ImportedChat } | { ok: false; error: ImportError };

/** The largest file the page or the desktop reads: 64 MiB (`MAX_BYTES` in desktop/src-tauri/src/import_chat.rs). */
export const IMPORT_MAX_BYTES = 64 * 1024 * 1024;
/** The most UTF-8 text one imported chat keeps (the most recent messages), as for a closed task. */
export const IMPORT_CHAT_BYTES = 2 * 1024 * 1024;

/** The most characters (code points) of a title; `TITLE_CHARS` in desktop/src-tauri/src/chat_sources.rs. */
export const TITLE_CHARS = 80;
/** The most characters of a work folder; `folder::MAX_FOLDER` in bridge/src/folder.rs. */
export const FOLDER_MAX = 1024;

type Role = "user" | "assistant";
type Piece = { role: Role; text: string };
type Obj = Record<string, unknown>;

const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const encoder = new TextEncoder();

/** The wrappers and notices the tools inject into a user turn: text that starts with one of these was not typed. */
const INJECTED = [
  "<command-name>", "<command-message>", "<command-args>", "<local-command-stdout>", "<local-command-stderr>",
  "<local-command-caveat>", "<system-reminder>", "<environment_context>", "<user_instructions>", "<user-prompt-submit-hook>",
  "<bash-input>", "<bash-stdout>", "<bash-stderr>", "<task-notification>", "# AGENTS.md", "[Request interrupted by user",
];

/** Only text the person typed: not empty and not an injected wrapper. Pasted HTML or XML is kept. */
export function typedText(text: string): boolean {
  const t = text.trim();
  return t !== "" && !INJECTED.some((prefix) => t.startsWith(prefix));
}

/**
 * Codex injects many tagged blocks into user turns (`<skill …>`, `<codex_internal_context …>`,
 * `<subagent_notification>`, `<guardian_…>`, more with each release, some with attributes), and the
 * person's own prompt is never such a block, so on Codex any user text that opens with a tag is dropped.
 */
export function codexTypedText(text: string): boolean {
  return typedText(text) && !/^<[A-Za-z_][\w.:-]*[\s>/]/.test(text.trim());
}

function blockTexts(content: unknown, type: string): string[] {
  if (typeof content === "string") return type === "text" ? [content] : [];
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const block of content) {
    if (isObj(block) && block.type === type && typeof block.text === "string") out.push(block.text);
  }
  return out;
}

/** A Claude Code record: `null` when it is not one, otherwise the pieces it holds (maybe none). */
function claudeRecord(record: Obj): Piece[] | null {
  if ((record.type !== "user" && record.type !== "assistant") || !isObj(record.message)) return null;
  const role = record.message.role;
  if (role !== "user" && role !== "assistant") return null;
  if (record.isSidechain === true || record.isMeta === true || record.isCompactSummary === true || record.isVisibleInTranscriptOnly === true) return [];
  const texts = blockTexts(record.message.content, "text");
  const kept = role === "user" ? texts.filter(typedText) : texts;
  return kept.map((text) => ({ role, text }));
}

const CODEX_FILES = "# Files mentioned by the user:";
const CODEX_REQUEST = "\n## My request:\n";

/** Codex wraps a prompt that has attachments in a header (file names, local paths): keep only the request. */
export function codexRequest(text: string): string {
  const at = text.indexOf(CODEX_REQUEST);
  return text.trimStart().startsWith(CODEX_FILES) && at >= 0 ? text.slice(at + CODEX_REQUEST.length) : text;
}

/** A Codex record: `null` when it is not one, otherwise the pieces it holds (maybe none). */
function codexRecord(record: Obj): Piece[] | null {
  if (record.type !== "response_item" || !isObj(record.payload)) return null;
  const { payload } = record;
  if (payload.type !== "message") return [];
  const role = payload.role;
  if (role === "user") return blockTexts(payload.content, "input_text").map(codexRequest).filter(codexTypedText).map((text) => ({ role, text }));
  if (role === "assistant") return blockTexts(payload.content, "output_text").map((text) => ({ role, text }));
  return [];
}

// Every control (Cc) and format character (Cf: soft hyphen, bidi controls, zero-width marks, ...) a title never keeps, except the emoji tag
// characters (U+E0020-U+E007F) and a joiner between two other characters (see `chatTitle`). `hidden` in desktop/src-tauri/src/chat_sources.rs.
const FORMAT = /[\p{Cc}\p{Cf}]/u;
const isTag = (c: string) => { const n = c.codePointAt(0)!; return n >= 0xe0020 && n <= 0xe007f; };
const hidden = (c: string) => c !== ZWJ && !isTag(c) && FORMAT.test(c);
// Control and format characters (`folder::spoofable` in the bridge): never kept in a folder.
const SPOOFABLE = /[\p{Cc}\p{Cf}]/u;
const ZWJ = "\u200D";

/** Code points, cut after the last whole grapheme that fits (`Intl.Segmenter`; plain code points where it is missing). */
function cutGraphemes(text: string, max: number): string {
  const segments = typeof Intl !== "undefined" && "Segmenter" in Intl
    ? Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (part) => part.segment)
    : Array.from(text);
  let used = 0;
  let out = "";
  for (const grapheme of segments) {
    used += Array.from(grapheme).length;
    if (used > max) break;
    out += grapheme;
  }
  return out;
}

/**
 * The title rule, the same as the host's `clean` (pinned by testdata/chat-title-cases.json): trim, first line, whitespace runs to one space,
 * hidden characters dropped, a joiner kept only between two characters that are not spaces or joiners (inside an emoji sequence), trim, the whole
 * graphemes that fit in `TITLE_CHARS` code points (never inside a combining mark, a family or a flag), trim the end. null when nothing is left.
 */
export function chatTitle(text: string): string | null {
  const line = text.trim().split("\n")[0] ?? "";
  const visible = Array.from(line.replace(/\s+/g, " ")).filter((c) => !hidden(c));
  const shown = visible.filter((c, i) => c !== ZWJ || (i > 0 && i < visible.length - 1 && ![" ", ZWJ].includes(visible[i - 1]!) && ![" ", ZWJ].includes(visible[i + 1]!))).join("");
  const title = cutGraphemes(shown.trim(), TITLE_CHARS).trimEnd();
  return title === "" ? null : title;
}

/**
 * The work folder rule, the same as the host's `clean_folder`: the original text is checked as written and refused when it fails, never trimmed or
 * stripped into another folder. An absolute path in this platform's spelling (`/a/b`; on Windows also `C:\a` or `C:/a`), at most `FOLDER_MAX` bytes,
 * no control or format character, no empty, `.` or `..` part (so no trailing separator), no leading or trailing whitespace, not a root. null when it is not usable.
 */
export function cleanFolder(raw: unknown): string | null {
  // Surrounding whitespace is refused (such a path is never stored or prefilled), like every other change to the text.
  if (typeof raw !== "string" || raw !== raw.trim() || encoder.encode(raw).length > FOLDER_MAX || SPOOFABLE.test(raw)) return null;
  const windows = typeof navigator !== "undefined" && /^Win/i.test(navigator.platform);
  const rest = windows ? (/^[A-Za-z]:[\\/]/.test(raw) ? raw.slice(3) : null) : raw.startsWith("/") && !raw.startsWith("//") ? raw.slice(1) : null;
  if (rest === null) return null;
  return rest.split(windows ? /[\\/]/ : "/").some((part) => part === "" || part === "." || part === "..") ? null : raw;
}

/** Keeps the most recent messages that fit `IMPORT_CHAT_BYTES`. */
function newest(messages: ImportedMessage[]): { messages: ImportedMessage[]; truncated: boolean } {
  let total = 0;
  let from = messages.length;
  while (from > 0) {
    const size = encoder.encode(messages[from - 1]!.text).length;
    if (total + size > IMPORT_CHAT_BYTES) break;
    total += size;
    from -= 1;
  }
  if (from === 0) return { messages, truncated: false };
  if (from === messages.length) {
    // The newest message alone is over the cap: keep its end (at most 4 bytes a character).
    const last = messages[from - 1]!;
    return { messages: [{ ...last, text: last.text.slice(-Math.floor(IMPORT_CHAT_BYTES / 4)) }], truncated: true };
  }
  return { messages: messages.slice(from), truncated: true };
}

/** The `cwd` a record names: a Claude Code record's own, or a Codex `session_meta` / `turn_context` payload's. */
function cwdOf(record: Obj, source: ImportSource): string | null {
  if (source === "claude-code") return cleanFolder(record.cwd);
  return (record.type === "session_meta" || record.type === "turn_context") && isObj(record.payload) ? cleanFolder(record.payload.cwd) : null;
}

export function parseChat(text: string): ImportParse {
  const claude: Piece[] = [];
  const codex: Piece[] = [];
  let claudeSeen = 0;
  let codexSeen = 0;
  let claudeFolder: string | null = null;
  let codexFolder: string | null = null;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let record: unknown;
    try { record = JSON.parse(line); } catch { continue; }
    if (!isObj(record)) continue;
    claudeFolder ??= cwdOf(record, "claude-code");
    codexFolder ??= cwdOf(record, "codex");
    const c = claudeRecord(record);
    if (c) { claudeSeen += 1; claude.push(...c); continue; }
    const x = codexRecord(record);
    if (x) { codexSeen += 1; codex.push(...x); }
  }
  if (claudeSeen === 0 && codexSeen === 0) return { ok: false, error: "unrecognised" };
  const source: ImportSource = claudeSeen >= codexSeen ? "claude-code" : "codex";
  const merged: ImportedMessage[] = [];
  for (const piece of source === "claude-code" ? claude : codex) {
    const body = piece.text.trim();
    if (body === "") continue;
    const last = merged[merged.length - 1];
    if (last && last.role === piece.role) last.text += `\n\n${body}`;
    else merged.push({ id: "", role: piece.role, text: body });
  }
  if (merged.length === 0) return { ok: false, error: "empty" };
  // The title comes from the whole chat, before the cap drops its start.
  const first = merged.find((m) => m.role === "user");
  const kept = newest(merged);
  return {
    ok: true,
    chat: {
      source, truncated: kept.truncated, messages: kept.messages.map((m, i) => ({ ...m, id: `imp-${i}` })),
      title: first ? chatTitle(first.text) : null, folder: source === "claude-code" ? claudeFolder : codexFolder,
    },
  };
}
