// Generator for the changed-file name rule (#247, rule v2). Two modes; run `lookalikes` first.
//
//   node scripts/gen-name-chars.mjs lookalikes <confusables.txt>
//     Rewrites scripts/name-lookalikes.json from UTS #39 confusables.txt:
//     - `symbols`: every source whose skeleton contains `/` (U+002F) or `\` (U+005C), plus the
//       fixed extras below; none may be general category L (asserted). One more hop adds every
//       non-L source whose skeleton contains an extra (U+0337 -> U+0338). Always unshown.
//     - `letters`: sources of category L whose skeleton is exactly `/` or `\`, each naming its home
//       set (`cjk` or `coptic`) in scripts/name-home-scripts.json. Shown only when every neighbour is
//       in that home set (and none is a mark). Download confusables.txt from
//     https://www.unicode.org/Public/security/latest/confusables.txt into a temp dir outside the
//     repo; only the derived list is committed.
//
//   node scripts/gen-name-chars.mjs table <UnicodeData.txt> <Scripts.txt> <DerivedCoreProperties.txt>
//     (all Unicode 15.1.0, https://www.unicode.org/Public/15.1.0/ucd/; the version is checked)
//     rewrites scripts/name-chars.json and scripts/name-home-scripts.json and prints the generated
//     block of bridge/src/name_chars.rs (DRAWABLE, MARKS, OVERLAY_MARKS, INVISIBLE, CJK_HOME, COPTIC_HOME,
//     LOOKALIKE_SYMBOLS, LOOKALIKE_LETTERS). Every range table is read back from the JSON, so the
//     bridge and the UI use identical ranges; the UI must not use runtime `\p{...}` properties,
//     which follow the engine's own Unicode version.
//
// DRAWABLE is general category L/M/N/P/S as assigned in Unicode 15.1, intersected with the running
// Node's `\p{...}` regex at generation time (a sanity bound only). MARKS is category M on the same
// terms (a part may not start with one). INVISIBLE is Default_Ignorable_Code_Point (15.1), the
// variation selectors and the blank glyphs.
//
// The UI mirror of this rule is ui/src/layout/changes-data.ts (PR #245); it reads the same
// scripts/name-lookalikes.json and scripts/name-home-scripts.json, and the
// testdata/name-cases.json fixture.
import { readFileSync, writeFileSync } from "node:fs";

const PIN = "15.1.0";
const LOOKALIKES_JSON = new URL("./name-lookalikes.json", import.meta.url);
const HOME_JSON = new URL("./name-home-scripts.json", import.meta.url);
const CHARS_JSON = new URL("./name-chars.json", import.meta.url);
// Variation selectors (VS1-16, VS17-256) and letters/symbols that draw blank: braille blank, Hangul
// fillers, Mongolian vowel separator, invisible math operators, Khitan filler, null notehead.
const VARIATION_SELECTORS = [
  [0xfe00, 0xfe0f],
  [0xe0100, 0xe01ef],
];
// Also U+FFFC OBJECT REPLACEMENT CHARACTER, which WebKit (FontCascade::treatAsZeroWidthSpaceInComplexScript)
// and Blink (Character::TreatAsZeroWidthSpaceInComplexScript) draw with zero width (R5-M1), and
// U+303F IDEOGRAPHIC HALF FILL SPACE as a precaution.
const BLANK = [
  0x2800, 0x3164, 0x115f, 0x1160, 0xffa0, 0x180e, 0x2062, 0x2063, 0x2064, 0x16fe4, 0x1d159, 0xfffc, 0x303f,
];
// Every other code point those two engine functions treat as zero-width: C0, C1, U+00AD,
// U+200B-200F, U+202A-202E, U+2060-2064, U+FEFF, U+FFF9-FFFB. The table step asserts each one is
// either outside drawable or inside invisible, so none can become a shown name.
const ENGINE_ZERO_WIDTH = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x00ad, 0x00ad],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0xfeff, 0xfeff],
  [0xfff9, 0xfffb],
  [0xfffc, 0xfffc],
];
// Not in confusables.txt as `/` or `\` but drawn as a slash through the previous character, plus
// the look-alikes the bridge refused before rule v2.
const EXTRA = [0x0338, 0x20e5, 0x2215, 0x2044, 0xff0f, 0x29f8];

const hex = (n) => n.toString(16).toUpperCase().padStart(4, "0");
const [mode, input, scriptsFile, dcpFile] = process.argv.slice(2);
// ASCII sources are what they look like, so they are never look-alikes: U+0025 `%` (skeleton
// `°/₀`) would otherwise hide every name holding a percent sign.
const ASCII_EXCLUDED = "ASCII sources are left out: they draw as themselves (U+0025 % has skeleton °/₀)";
// Home sets (Opus L1): a neighbour is home if its Script (not Script_Extensions) is one of these
// and its general category is L. Category L leaves out the Han-script radicals and numerals
// (Kangxi radicals, 〇, 〡); Script leaves out Common characters such as the CJK strokes,
// half-width ﾞﾟ｡､･｢｣ｰ, U+00B7 and the counting rods. The CJK set adds back these in-word Common
// letters: ー 々 〆 〻 ゝ ゞ ヽ ヾ.
const HOMES = {
  cjk: { scripts: ["Han", "Hiragana", "Katakana"], extra: [0x30fc, 0x3005, 0x3006, 0x303b, 0x309d, 0x309e, 0x30fd, 0x30fe] },
  coptic: { scripts: ["Coptic"], extra: [] },
};
// The home set of a look-alike letter, by block.
const homeOf = (c) =>
  c >= 0x2c80 && c <= 0x2cff
    ? "coptic"
    : (c >= 0x3000 && c <= 0x30ff) || (c >= 0x4e00 && c <= 0x9fff) || (c >= 0xff00 && c <= 0xffef)
      ? "cjk"
      : null;

if (mode === "lookalikes") {
  const text = readFileSync(input, "utf8");
  const version = /^# Version: (\S+)/m.exec(text)?.[1];
  const date = /^# Date: ([^,]+)/m.exec(text)?.[1];
  if (!version) throw new Error("no Version line in confusables.txt");
  const exact = new Set();
  const containing = new Set(EXTRA);
  // One more hop: sources whose skeleton holds an EXTRA code point (U+0337 maps to U+0338).
  const hop = new Set();
  const extraHex = EXTRA.map(hex);
  for (const line of text.split("\n")) {
    const m = /^([0-9A-F]+)\s*;\s*([0-9A-F ]+?)\s*;/.exec(line);
    if (!m) continue;
    const c = parseInt(m[1], 16);
    const skeleton = m[2].split(" ");
    if (c < 0x80) continue;
    if (skeleton.some((x) => x === "002F" || x === "005C")) {
      if (skeleton.length === 1) exact.add(c);
      else containing.add(c);
    } else if (skeleton.some((x) => extraHex.includes(x))) hop.add(c);
  }
  const letter = (c) => /^\p{L}$/u.test(String.fromCodePoint(c));
  const bad = [...containing].filter(letter);
  if (bad.length) throw new Error(`multi-character skeleton sources of category L: ${bad.map(hex)}`);
  // Hop letters (ø Ø ł Ł ȼ ...) are letters with a stroke, not separators: listed, not refused.
  const hopLetters = [...hop].filter(letter).sort((a, b) => a - b);
  for (const c of hop) if (!letter(c)) containing.add(c);
  const sorted = (set) => [...set].sort((a, b) => a - b);
  const symbols = sorted(new Set([...containing, ...[...exact].filter((c) => !letter(c))]));
  const letters = sorted(new Set([...exact].filter(letter))).map((c) => {
    const home = homeOf(c);
    if (!home) throw new Error(`no home set for U+${hex(c)}`);
    return { codePoint: `U+${hex(c)}`, home };
  });
  const json = {
    _comment: [
      "Slash and backslash look-alikes for the changed-file name rule (#247, rule v2, item 5).",
      "Canonical copy: scripts/name-lookalikes.json in chela-app, generated by scripts/gen-name-chars.mjs.",
      "Mirrored byte for byte by the UI rule in ui/src/layout/changes-data.ts (PR #245); do not edit the mirror.",
      "symbols: every confusables.txt source whose skeleton contains U+002F or U+005C, plus extras, plus (one more",
      "hop) every non-L source whose skeleton contains an extra (U+0337 -> U+0338, ¢ -> c + U+0338, ∅, ⌀, ₥); none is",
      "general category L. A path part holding any of them is unshown. hopLettersNotAdded lists the category L hop",
      "sources (ø Ø ł Ł ...): ordinary letters with a stroke, deliberately not refused.",
      "letters: category L sources whose skeleton is exactly U+002F or U+005C. A letter stays shown only if it has",
      "at least one neighbour in the part (the code point right before and right after it) and EVERY neighbour is",
      "not a mark and lies in the ranges of the letter's home set in scripts/name-home-scripts.json. Otherwise unshown.",
      "So ノート.txt, 東丶京.txt and ノノ are shown; srcノmain.rs, srcノаpp.rs (Cyrillic а), srcノ + U+0323 + main.rs,",
      "srcノａpp.rs (full-width ａ), srcノノmain.rs, ノ·x and 東ノ + U+0323 are unshown.",
    ],
    source: "https://www.unicode.org/Public/security/latest/confusables.txt",
    version: `UTS #39 confusables.txt ${version} (${date})`,
    excluded: ASCII_EXCLUDED,
    hopLettersNotAdded: hopLetters.map((c) => `U+${hex(c)}`),
    extras: EXTRA.map((c) => `U+${hex(c)}`),
    symbols: symbols.map((c) => `U+${hex(c)}`),
    letters,
  };
  writeFileSync(LOOKALIKES_JSON, JSON.stringify(json, null, 2) + "\n");
  console.error(`${json.symbols.length} symbols, ${json.letters.length} letters, confusables ${version}`);
} else if (mode === "table") {
  const text = readFileSync(input, "utf8");
  // Check every input is Unicode 15.1.0. Scripts.txt and DerivedCoreProperties.txt name their
  // version in the first line;
  // UnicodeData.txt has no header, so check it holds the last 15.1 addition (CJK Extension I) and
  // no 16.0 one (U+1C89).
  for (const [file, name] of [
    [scriptsFile, "Scripts"],
    [dcpFile, "DerivedCoreProperties"],
  ]) {
    const head = readFileSync(file, "utf8").split("\n", 1)[0];
    if (head !== `# ${name}-${PIN}.txt`) throw new Error(`${file}: expected ${name}-${PIN}.txt, found ${head}`);
  }
  if (!/^2EBF0;<CJK Ideograph Extension I, First>/m.test(text) || /^1C89;/m.test(text)) {
    throw new Error(`${input}: not UnicodeData.txt ${PIN}`);
  }
  // UnicodeData.txt lists big blocks as a <..., First> / <..., Last> pair.
  const gc = new Map();
  let first = null;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const [code, name, cat] = line.split(";");
    const c = parseInt(code, 16);
    if (name.endsWith(", First>")) first = c;
    else if (name.endsWith(", Last>")) {
      for (let x = first; x <= c; x++) gc.set(x, cat);
      first = null;
    } else gc.set(c, cat);
  }
  const ranges = (keep) => {
    const out = [];
    let start = -1;
    for (let c = 0; c <= 0x110000; c++) {
      const ok = c < 0x110000 && keep(c);
      if (ok && start < 0) start = c;
      if (!ok && start >= 0) {
        out.push([start, c - 1]);
        start = -1;
      }
    }
    return out;
  };
  const isSurrogate = (c) => c >= 0xd800 && c <= 0xdfff;
  const ALLOWED = /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u;
  const MARK = /^\p{M}$/u;
  const drawable = ranges(
    (c) => !isSurrogate(c) && /^[LMNPS]/.test(gc.get(c) ?? "Cn") && ALLOWED.test(String.fromCodePoint(c)),
  );
  const marks = ranges((c) => !isSurrogate(c) && /^M/.test(gc.get(c) ?? "Cn") && MARK.test(String.fromCodePoint(c)));
  // Canonical combining class 1 (Overlay): UnicodeData.txt field 3.
  const overlay = new Set();
  for (const line of text.split("\n")) {
    const f = line.split(";");
    if (f[3] === "1") overlay.add(parseInt(f[0], 16));
  }
  const overlayMarks = ranges((c) => overlay.has(c));
  const ignorable = new Set();
  for (const line of readFileSync(dcpFile, "utf8").split("\n")) {
    const m = /^([0-9A-F]+)(?:\.\.([0-9A-F]+))?\s*;\s*Default_Ignorable_Code_Point\b/.exec(line);
    if (!m) continue;
    const lo = parseInt(m[1], 16);
    for (let c = lo; c <= (m[2] ? parseInt(m[2], 16) : lo); c++) ignorable.add(c);
  }
  const invisible = ranges(
    (c) => ignorable.has(c) || VARIATION_SELECTORS.some(([a, b]) => c >= a && c <= b) || BLANK.includes(c),
  );
  const inList = (list, c) => list.some(([a, b]) => c >= a && c <= b);
  for (const [a, b] of ENGINE_ZERO_WIDTH) {
    for (let c = a; c <= b; c++) {
      if (inList(drawable, c) && !inList(invisible, c)) {
        throw new Error(`engine zero-width U+${hex(c)} would be drawable`);
      }
    }
  }
  const pairs = (list) => list.map(([a, b]) => [`U+${hex(a)}`, `U+${hex(b)}`]);
  const charsJson = {
    _comment: [
      "Character classes for the changed-file name rule (#247, rule v2, items 1, 2 and 4), Unicode 15.1.0.",
      "Canonical copy: scripts/name-chars.json in chela-app, generated by scripts/gen-name-chars.mjs from Unicode",
      "15.1.0 UnicodeData.txt and DerivedCoreProperties.txt. The bridge tables DRAWABLE, MARKS and INVISIBLE are",
      "generated from this file. Mirrored byte for byte by the UI rule in ui/src/layout/changes-data.ts (PR #245),",
      "which must use these ranges, not runtime \\p{...} properties (they follow the engine's Unicode version).",
      "drawable: general category L, M, N, P or S (U+0020 is allowed separately). A part holding a code point",
      "outside drawable (other than U+0020) or inside invisible is unshown.",
      "marks: general category M. A part is unshown if its first code point is a mark, a mark follows U+0020,",
      "or more than 4 marks follow one another (mark policy).",
      "overlay_marks: canonical combining class 1 (Overlay, UnicodeData.txt field 3); any of them makes a part",
      "unshown (mark policy: they draw strokes such as / through the previous character).",
      "invisible: Default_Ignorable_Code_Point, variation selectors and blank glyphs (U+2800 U+3164 U+115F U+1160",
      "U+FFA0 U+180E U+2062-2064 U+16FE4 U+1D159 U+303F, and U+FFFC, which WebKit and Blink draw with zero width).",
      "The generator asserts every engine zero-width code point is outside drawable or inside invisible.",
      "Ranges are inclusive [start, end] pairs, sorted and disjoint.",
    ],
    unicode: PIN,
    drawable: pairs(drawable),
    marks: pairs(marks),
    overlay_marks: pairs(overlayMarks),
    invisible: pairs(invisible),
  };
  const compact = (json) =>
    JSON.stringify(json, null, 2).replace(/\[\n\s+("U\+[0-9A-F]+"),\n\s+("U\+[0-9A-F]+")\n\s+\]/g, "[$1, $2]") + "\n";
  writeFileSync(CHARS_JSON, compact(charsJson));
  const fromJson = (list) => list.map(([a, b]) => [parseInt(a.slice(2), 16), parseInt(b.slice(2), 16)]);
  const chars = JSON.parse(readFileSync(CHARS_JSON, "utf8"));
  const script = new Map();
  for (const line of readFileSync(scriptsFile, "utf8").split("\n")) {
    const m = /^([0-9A-F]+)(?:\.\.([0-9A-F]+))?\s*;\s*(\S+)/.exec(line);
    if (!m) continue;
    const lo = parseInt(m[1], 16);
    const hi = m[2] ? parseInt(m[2], 16) : lo;
    for (let c = lo; c <= hi; c++) script.set(c, m[3]);
  }
  const homeRanges = ({ scripts, extra }) =>
    ranges((c) => extra.includes(c) || (scripts.includes(script.get(c)) && /^L/.test(gc.get(c) ?? "Cn")));
  const u = (c) => `U+${hex(c)}`;
  const homeJson = {
    _comment: [
      "Home sets for look-alike letters in the changed-file name rule (#247, rule v2, item 5).",
      "Canonical copy: scripts/name-home-scripts.json in chela-app, generated by scripts/gen-name-chars.mjs from",
      `Unicode ${PIN} UnicodeData.txt and Scripts.txt. The bridge tables CJK_HOME and COPTIC_HOME are generated from`,
      "this file. Mirrored byte for byte by the UI rule in ui/src/layout/changes-data.ts (PR #245), which must use",
      "these ranges, not runtime \\p{Script...} properties (they follow the engine's Unicode version).",
      "A code point is in a set when its Script (not Script_Extensions) is listed AND its general category is L,",
      "or it is in extra (in-word Common letters). Ranges are inclusive [start, end] pairs, sorted and disjoint.",
    ],
    unicode: PIN,
    sets: Object.fromEntries(
      Object.entries(HOMES).map(([key, home]) => [
        key,
        { scripts: home.scripts, extra: home.extra.map(u), ranges: homeRanges(home).map(([a, b]) => [u(a), u(b)]) },
      ]),
    ),
  };
  writeFileSync(HOME_JSON, compact(homeJson));
  // Read the ranges back from the JSON, so the bridge uses exactly what the UI reads.
  const homes = JSON.parse(readFileSync(HOME_JSON, "utf8")).sets;
  const back = (key) => homes[key].ranges.map(([a, b]) => [parseInt(a.slice(2), 16), parseInt(b.slice(2), 16)]);
  const cjk = back("cjk");
  const coptic = back("coptic");
  const lookalikes = JSON.parse(readFileSync(LOOKALIKES_JSON, "utf8"));
  const emit = (name, list, what) => {
    console.log(`/// ${what}: sorted, disjoint inclusive ranges as start, end pairs.`);
    console.log("#[rustfmt::skip]");
    console.log(`const ${name}: [u32; ${list.length * 2}] = [`);
    for (const [s, e] of list) console.log(`    0x${hex(s)}, 0x${hex(e)},`);
    console.log("];");
  };
  console.log(`// BEGIN GENERATED by scripts/gen-name-chars.mjs from scripts/name-chars.json and`);
  console.log(`// scripts/name-home-scripts.json (Unicode ${PIN}) and scripts/name-lookalikes.json`);
  console.log(`// (${lookalikes.version}). Do not edit by hand.`);
  emit("DRAWABLE", fromJson(chars.drawable), "General category L, M, N, P or S (name-chars.json `drawable`)");
  console.log();
  emit("MARKS", fromJson(chars.marks), "General category M (name-chars.json `marks`)");
  console.log();
  emit("OVERLAY_MARKS", fromJson(chars.overlay_marks), "Canonical combining class 1 (name-chars.json `overlay_marks`)");
  console.log();
  emit(
    "INVISIBLE",
    fromJson(chars.invisible),
    "Default_Ignorable, variation selectors, blank glyphs (name-chars.json `invisible`)",
  );
  console.log();
  emit("CJK_HOME", cjk, "Home set `cjk` (scripts/name-home-scripts.json)");
  console.log();
  emit("COPTIC_HOME", coptic, "Home set `coptic` (scripts/name-home-scripts.json)");
  console.log();
  console.log("/// Slash and backslash look-alikes that are not letters: always unshown; sorted");
  console.log("/// (scripts/name-lookalikes.json `symbols`).");
  console.log("#[rustfmt::skip]");
  console.log(`const LOOKALIKE_SYMBOLS: [char; ${lookalikes.symbols.length}] = [`);
  for (const cp of lookalikes.symbols) console.log(`    '\\u{${cp.slice(2)}}',`);
  console.log("];");
  console.log();
  console.log("/// Look-alike letters and their home sets (scripts/name-lookalikes.json `letters`).");
  console.log("#[rustfmt::skip]");
  console.log(`const LOOKALIKE_LETTERS: [(char, Home); ${lookalikes.letters.length}] = [`);
  for (const { codePoint, home } of lookalikes.letters) {
    const variant = { cjk: "Cjk", coptic: "Coptic" }[home];
    console.log(`    ('\\u{${codePoint.slice(2)}}', Home::${variant}),`);
  }
  console.log("];");
  console.log("// END GENERATED");
  console.error(`DRAWABLE ${drawable.length} ranges, MARKS ${marks.length} ranges, INVISIBLE ${invisible.length}, OVERLAY_MARKS ${overlayMarks.length}, CJK_HOME ${cjk.length}, COPTIC_HOME ${coptic.length}, LOOKALIKE_SYMBOLS ${lookalikes.symbols.length}, LOOKALIKE_LETTERS ${lookalikes.letters.length}`);
} else {
  console.error(
    "usage: gen-name-chars.mjs lookalikes <confusables.txt> | table <UnicodeData.txt> <Scripts.txt> <DerivedCoreProperties.txt>",
  );
  process.exit(2);
}
