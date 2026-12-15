/**
 * Reads a Claude Code or Codex session file (JSONL) into plain chat messages (#352). Pure: text in, messages out.
 * Only what a person typed and what the assistant answered is kept; tool calls and results, thinking, injected context,
 * side chains and every other record type are dropped. Errors are typed codes, never file content (rule #21).
 */
export type ImportSource = "claude-code" | "codex";
export type ImportedMessage = { id: string; role: "user" | "assistant"; text: string };
export type ImportedChat = { source: ImportSource; messages: ImportedMessage[]; truncated: boolean };
export type ImportError = "unrecognised" | "empty";
export type ImportParse = { ok: true; chat: ImportedChat } | { ok: false; error: ImportError };

/** The largest file the page or the desktop reads: 64 MiB (`MAX_BYTES` in desktop/src-tauri/src/import_chat.rs). */
export const IMPORT_MAX_BYTES = 64 * 1024 * 1024;
/** The most UTF-8 text one imported chat keeps (the most recent messages), as for a closed task. */
export const IMPORT_CHAT_BYTES = 2 * 1024 * 1024;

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

export function parseChat(text: string): ImportParse {
  const claude: Piece[] = [];
  const codex: Piece[] = [];
  let claudeSeen = 0;
  let codexSeen = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let record: unknown;
    try { record = JSON.parse(line); } catch { continue; }
    if (!isObj(record)) continue;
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
  const kept = newest(merged);
  return { ok: true, chat: { source, truncated: kept.truncated, messages: kept.messages.map((m, i) => ({ ...m, id: `imp-${i}` })) } };
}
