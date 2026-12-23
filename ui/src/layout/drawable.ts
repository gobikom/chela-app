// A folder name comes from the computer, not from chela, yet it can still be built to look like something else (invisible
// characters, line separators, padding spaces). The same allowlist as the Changes screen: letters, marks (Thai tone marks
// and vowels), numbers, punctuation, symbols and the plain space. Anything else is not drawn as itself.
const ALLOWED = /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]*$/u;
// Letters and symbols that pass the allowlist yet draw nothing (Default_Ignorable, variation selectors).
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}︀-️\u{E0100}-\u{E01EF}]/u;
// Blanks listed by hand: braille blank, Hangul fillers, Mongolian vowel separator, invisible math operators.
const BLANK = /[\u2800\u3164\u115F\u1160\uFFA0\u180E\u2062-\u2064]/u;

/** Whether a name cannot be drawn so that it reads as exactly itself: empty, outside the allowlist, invisible, or padded with spaces. */
export function unsafeName(name: string): boolean {
  return name === "" || name !== name.trim() || !ALLOWED.test(name) || INVISIBLE.test(name) || BLANK.test(name);
}

const isTitleJoiner = (c: string) => { const n = c.codePointAt(0)!; return n === 0x200d || n === 0xfe0e || n === 0xfe0f || (n >= 0xe0020 && n <= 0xe007f); };

/**
 * Whether a chat title cannot be drawn so that it reads as exactly itself. Unlike a folder name it may hold what emoji and some scripts need: a
 * joiner (U+200D), variation selectors and flag tag characters. Everything else `unsafeName` refuses is refused here too, bidi and format controls
 * included.
 */
export function unsafeTitle(title: string): boolean {
  const plain = Array.from(title).filter((c) => !isTitleJoiner(c)).join("");
  return plain === "" || title !== title.trim() || !ALLOWED.test(plain) || /[\p{Cc}\p{Cf}]/u.test(plain) || INVISIBLE.test(plain) || BLANK.test(plain);
}

/**
 * What an imported row shows beside its source: the chat's title and the name of the folder it was started in (the last part of the stored
 * path, like a closed task's folder). Each is null when missing or not safe to draw, and then the row shows its fixed source label alone.
 */
export function importedParts(row: { name: string | null; folder: string | null }): { title: string | null; folder: string | null } {
  const title = row.name !== null && !unsafeTitle(row.name) ? row.name : null;
  const last = row.folder === null ? null : row.folder.split(/[\\/]/).filter((part) => part !== "").pop() ?? null;
  return { title, folder: last !== null && !unsafeName(last) ? last : null };
}
