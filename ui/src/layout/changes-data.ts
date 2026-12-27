import type { ChangedFiles, PreviewState } from "../bridge/store";
import type { TabState } from "./TaskStatus";

/**
 * What one open task contributes to Changes: its latest `changed_files` (null until the first frame, and again after a
 * reconnect, as the store resets it) plus the facts the screen words around it. Registered with the shell by whoever
 * owns the tasks (the deck, or the single-task page), the same way attention is reported up.
 */
export type ChangesGroup = {
  /** Stable key for the task filter (the task's id; "cli" on the single-task page). */
  id: string;
  /** The task's 1-based position, for "Task N". */
  number: number;
  /** The work folder's name, or null when unknown or not safe to draw. */
  folder: string | null;
  /** Session-only display name, when set by a managed task. */
  name?: string | null;
  /** Started with "Allow all": its commands may change files this list does not show. */
  allowAll?: boolean;
  /** The bot the task was started from, as its tab shows it ("🧾 Bot"), or null. */
  bot?: string | null;
  state: TabState;
  changes: ChangedFiles | null;
  readOnly: boolean;
  /** The task's file preview (null: none asked for), and how to ask for a listed file's preview. */
  preview: PreviewState | null;
  openPreview: (path: string) => void;
};

/** Files chela's file tools changed in this task, listed or not: what the badge, the headers and the screen all count. */
export function groupTotal(changes: ChangedFiles | null): number {
  return changes ? changes.files.length + changes.more : 0;
}

/** Sum over the open tasks (the rail badge). */
export function totalOf(groups: readonly ChangesGroup[]): number {
  return groups.reduce((sum, group) => sum + groupTotal(group.changes), 0);
}

// There is no name check here. The bridge is the only judge of which names may be shown: it classifies every changed
// path on its own OS (bridge/src/changes.rs `classify`, the only place `changed_files.files` is filled) and sends a name
// only when it is safe, counting the rest in `unshown`. The UI draws what it is sent, as text.

/** A relative path as text: the folder part ("" at the top of the work folder) and the file name. Never touches a filesystem. */
export function splitPath(path: string): { dir: string; name: string } {
  // The bridge joins display names with "/" only (a backslash it let through is an ordinary filename character), so only "/" separates.
  const cut = path.lastIndexOf("/");
  return cut < 0 ? { dir: "", name: path } : { dir: path.slice(0, cut), name: path.slice(cut + 1) };
}

/** Files grouped by their parent folder text, in the order each folder first appears. */
export function byFolder(files: readonly string[]): { dir: string; count: number }[] {
  const order: string[] = [];
  const counts = new Map<string, number>();
  for (const file of files) {
    const { dir } = splitPath(file);
    if (!counts.has(dir)) order.push(dir);
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  return order.map((dir) => ({ dir, count: counts.get(dir) ?? 0 }));
}

/** A run of preview text: `marker` runs are the visible stand-ins for characters that must never be drawn raw. */
export type PreviewPart = { text: string; marker: boolean };

/**
 * What a preview must show, not draw (B15): every control (Cc, except newline and tab), format (Cf: bidi controls and
 * isolates, zero-width characters, the soft hyphen, the Arabic letter mark, BOM, tags), line and paragraph separator
 * (Zl, Zp) and default-ignorable code point (invisible fillers such as U+3164 and U+FFA0, variation selectors, U+034F).
 * Any of them could reorder, hide or fake text. Also the blank glyphs the bridge's name rule treats as invisible
 * (scripts/name-chars.json "invisible": U+2800 braille blank, U+FFFC, which WebKit and Blink draw with zero width,
 * U+303F, U+16FE4, U+1D159) and its overlay combining marks; changes-visible.test.ts checks every range of both lists.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const BLANK = new Set([0x2800, 0x303f, 0xfffc, 0x16fe4, 0x1d159]);
/**
 * Combining marks that draw over the previous character and can change what it reads as (an "=" plus U+0338 draws "≠"):
 * the "overlay_marks" ranges of scripts/name-chars.json (canonical combining class 1). Ordinary marks, such as Thai
 * vowels and tone marks or Latin accents, are not listed and are drawn as they are.
 */
const OVERLAYS: readonly (readonly [number, number])[] = [
  [0x334, 0x338], [0x1cd4, 0x1cd4], [0x1ce2, 0x1ce8], [0x20d2, 0x20d3], [0x20d8, 0x20da], [0x20e5, 0x20e6], [0x20ea, 0x20eb],
  [0x10a39, 0x10a39], [0x16af0, 0x16af4], [0x1bc9e, 0x1bc9e], [0x1d167, 0x1d169],
];
const hidden = (char: string) => {
  if (char === "\n" || char === "\t") return false;
  const cp = char.codePointAt(0) ?? 0;
  return HIDDEN.test(char) || BLANK.has(cp) || OVERLAYS.some(([from, to]) => cp >= from && cp <= to);
};

/** The stand-in for one hidden character, such as "⟨U+202E⟩". */
const token = (cp: number) => `⟨U+${cp.toString(16).toUpperCase().padStart(4, "0")}⟩`;

/**
 * File text as parts: plain runs kept as they are, and a `⟨U+XXXX⟩` run for each stretch of hidden characters (drawn
 * apart in the pane). Pure text in, text out: nothing here makes markup or a link.
 */
export function visible(text: string): PreviewPart[] {
  const parts: PreviewPart[] = [];
  let plain = "";
  let marks = "";
  const chars = Array.from(text);
  chars.forEach((char, index) => {
    // CRLF is an ordinary line break and gets no marker (it is kept as a plain newline); a lone CR is marked.
    if (char === "\r" && chars[index + 1] === "\n") return;
    const cp = char.codePointAt(0) ?? 0;
    if (hidden(char)) {
      if (plain) parts.push({ text: plain, marker: false });
      plain = "";
      marks += token(cp);
    } else {
      if (marks) parts.push({ text: marks, marker: true });
      marks = "";
      plain += char;
    }
  });
  if (plain) parts.push({ text: plain, marker: false });
  if (marks) parts.push({ text: marks, marker: true });
  return parts;
}
