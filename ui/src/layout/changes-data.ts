import chars from "../../../scripts/name-chars.json";
import homeScripts from "../../../scripts/name-home-scripts.json";
import lookalikes from "../../../scripts/name-lookalikes.json";
import type { ChangedFiles } from "../bridge/store";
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
  state: TabState;
  changes: ChangedFiles | null;
  readOnly: boolean;
};

/** Files chela's file tools changed in this task, listed or not: what the badge, the headers and the screen all count. */
export function groupTotal(changes: ChangedFiles | null): number {
  return changes ? changes.files.length + changes.more : 0;
}

/** Sum over the open tasks (the rail badge). */
export function totalOf(groups: readonly ChangesGroup[]): number {
  return groups.reduce((sum, group) => sum + groupTotal(group.changes), 0);
}

// Name rule v2 (items 1-6 of the changed-file name rule), applied to every path part. Mirror of bridge/src/changes.rs
// (PR #252): the two must agree, and both run the shared cases in testdata/name-cases.json.
//
// Every character class below is read from the shared JSON range lists (generated from Unicode 15.1.0 by
// scripts/gen-name-chars.mjs), never from runtime \p{...} properties: those follow the engine's own Unicode version,
// which would let the UI and the bridge disagree. The only engine call is `normalize("NFC")` (item 6): there is no
// range list for composition, and the engine's NFC can only differ from 15.1 for characters the lists already refuse.
type Ranges = readonly (readonly string[])[];
const cp = (u: string) => Number.parseInt(u.slice(2), 16);
const table = (ranges: Ranges): number[] => ranges.flatMap(([lo, hi]) => [cp(lo!), cp(hi!)]);
/** Whether `c` lies in an inclusive, sorted, disjoint [lo, hi] table (flattened), by binary search. */
function inTable(t: readonly number[], c: number): boolean {
  let lo = 0;
  let hi = t.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (c < t[2 * mid]!) hi = mid - 1;
    else if (c > t[2 * mid + 1]!) lo = mid + 1;
    else return true;
  }
  return false;
}
// 1. Drawable: general category L, M, N, P or S (plus the plain U+0020 space, handled in the part check).
const DRAWABLE = table(chars.drawable);
// 2. Invisible: Default_Ignorable, variation selectors and blank glyphs (braille blank, Hangul fillers, ...).
const INVISIBLE = table(chars.invisible);
// 4. Marks (general category M): see markPolicyHides; one next to a look-alike letter also vetoes it (item 5).
const MARKS = table(chars.marks);
// Overlay marks (canonical combining class 1): they draw a stroke such as "/" through the previous character.
const OVERLAY = table(chars.overlay_marks);
// 5. Slash and backslash look-alikes (UTS #39 confusables.txt, plus extras). Symbols always make the part unshown. A
//    look-alike letter stays shown only if it has at least one neighbour inside the part and EVERY neighbour is not a
//    mark and lies in the home set's ranges (Script, not Script_Extensions, and a letter; or an in-word Common letter).
const LOOKALIKE_SYMBOLS = new Set(lookalikes.symbols.map(cp));
const HOME: Record<string, number[]> = Object.fromEntries(Object.entries(homeScripts.sets).map(([name, set]) => [name, table(set.ranges)]));
const LOOKALIKE_LETTERS = new Map(lookalikes.letters.map((l) => [cp(l.codePoint), HOME[l.home]!] as const));

function lookalikeHides(chars_: readonly number[]): boolean {
  return chars_.some((c, i) => {
    if (LOOKALIKE_SYMBOLS.has(c)) return true;
    const home = LOOKALIKE_LETTERS.get(c);
    if (!home) return false;
    const near = [chars_[i - 1], chars_[i + 1]].filter((n): n is number => n !== undefined);
    return near.length === 0 || !near.every((n) => !inTable(MARKS, n) && inTable(home, n));
  });
}

/** Most combining marks allowed on one base character; a longer run overflows its row (same as the bridge's MAX_MARKS). */
const MAX_MARKS = 4;

/**
 * Item 4, the mark policy (same walk as the bridge's `mark_policy`): a leading mark, a mark right after U+0020, a run of
 * more than MAX_MARKS marks, or any Overlay mark (ccc=1: `src` + U+0337 + `main.rs` would read as `src/main.rs`).
 */
function markPolicyHides(points: readonly number[]): boolean {
  let run = 0;
  let previous: number | undefined;
  for (const c of points) {
    if (inTable(MARKS, c)) {
      run += 1;
      if (previous === undefined || previous === 0x20 || run > MAX_MARKS || inTable(OVERLAY, c)) return true;
    } else {
      run = 0;
    }
    previous = c;
  }
  return false;
}

function unsafePart(part: string): boolean {
  // An empty component ("/", "a/", "a//b") is not a name; the bridge rejects it too.
  if (part === "") return true;
  const points = [...part].map((c) => c.codePointAt(0)!);
  // 1-2. Every code point is drawable or U+0020, and none is invisible.
  if (points.some((c) => (c !== 0x20 && !inTable(DRAWABLE, c)) || inTable(INVISIBLE, c))) return true;
  // 3. Edge spaces, all spaces, or two spaces in a row (HTML collapses them).
  if (part.startsWith(" ") || part.endsWith(" ") || part.includes("  ")) return true;
  return markPolicyHides(points) || lookalikeHides(points) || part !== part.normalize("NFC");
}

/** Mirrors `MAX_INPUT_PATH` (bridge/src/changes.rs:23): bytes of the raw path. */
const MAX_INPUT_PATH = 1024;
/** Mirrors `MAX_SHOWN_CHARS` (bridge/src/changes.rs:25-26): characters of the relative path shown. */
const MAX_SHOWN_CHARS = 300;

/**
 * Whether a name cannot be drawn so that it reads as exactly itself. This is the bridge's `classify` path
 * (bridge/src/changes.rs:142-245) as one function, step by step, run as if on Windows whatever the platform (the UI
 * cannot trust it, and being stricter than the bridge is fine). Names arrive already relative, so the steps about the
 * work folder (root, absolute, Outside) have no counterpart.
 *   1. empty or longer than 1024 bytes -> unshown                      (changes.rs:132-134)
 *   2. a ":" outside a leading `C:\` or `C:/` -> unshown                (changes.rs:136-141, stream_colon 247-257)
 *   3. split on BOTH "/" and "\\"; a ".." part -> unshown               (changes.rs:142-145; Windows reads both separators)
 *   4. no parts (the work folder itself) -> unshown                    (changes.rs:160-162)
 *   5. any part fails the shared name rule or is a Win32 alias         (changes.rs:163-166, unsafe_name 173-182,
 *      -> unshown; an empty part is unshown too                          win32_alias 235-245)
 *   6. more than 300 characters once joined -> unshown                 (changes.rs:163-169)
 * A single space inside a part is fine: `white-space: pre` keeps it.
 */
export function unsafeName(path: string): boolean {
  if (path === "" || new TextEncoder().encode(path).length > MAX_INPUT_PATH) return true; // 1
  if (streamColon(path)) return true; // 2
  const parts = path.split(/[/\\]/); // 3
  if (parts.includes("..")) return true;
  if (parts.length === 0) return true; // 4 (split never gives none; kept for the step list)
  if (parts.some((part) => unsafePart(part) || win32Alias(part))) return true; // 5
  return [...parts.join("/")].length > MAX_SHOWN_CHARS; // 6
}

// Windows names the bridge refuses on Windows (bridge/src/changes.rs: WIN32_DEVICES, win32_alias, stream_colon). The UI
// cannot trust the platform it is shown on, so these apply everywhere.
const WIN32_DEVICES = new Set([
  "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$",
  ...Array.from({ length: 10 }, (_, i) => `COM${i}`),
  ...Array.from({ length: 10 }, (_, i) => `LPT${i}`),
  "COM\u00B9", "COM\u00B2", "COM\u00B3", "LPT\u00B9", "LPT\u00B2", "LPT\u00B3",
]);

/** ASCII-only upper-casing, like Rust's eq_ignore_ascii_case (so "com\u00B9" folds but non-ASCII letters do not). */
function asciiUpper(text: string): string {
  return text.replace(/[a-z]/g, (c) => c.toUpperCase());
}

/** A part Windows would read as something else: a device, a trailing dot or space, or an 8.3 short name. */
function win32Alias(part: string): boolean {
  const base = part.split(".")[0]!.replace(/ +$/, "");
  return part.endsWith(".") || part.endsWith(" ") || WIN32_DEVICES.has(asciiUpper(base)) || /~[0-9]/.test(part);
}

/** A ":" (an NTFS stream) anywhere but a leading `C:\` or `C:/` drive prefix. */
function streamColon(raw: string): boolean {
  const drive = /^[A-Za-z]:[\\/]/.test(raw);
  return (drive ? raw.slice(3) : raw).includes(":");
}

/**
 * The names that are safe to draw. An unsafe name (see `unsafeName`) is left out here as a second line of defence behind
 * the bridge, and counted with the ones the bridge already refused.
 */
export function listable(changes: ChangedFiles): { files: string[]; hidden: number } {
  const files = changes.files.filter((file) => !unsafeName(file));
  return { files, hidden: changes.files.length - files.length };
}

/** A relative path as text: the folder part ("" at the top of the work folder) and the file name. Never touches a filesystem. */
export function splitPath(path: string): { dir: string; name: string } {
  // Only "/" separates: on macOS and Linux a backslash is an ordinary filename character, so it must not split or merge names.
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
