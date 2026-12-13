export type Match = { start: number; end: number };

export function findMarkClass(active: boolean): string {
  return `rounded-sm bg-warn/30 text-fg${active ? " outline outline-2 outline-accent" : ""}`;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MAX_MATCHES = 1000;

function fold(text: string): string {
  let folded = "";
  for (const char of text) {
    const lower = char.toLowerCase();
    folded += lower.length === char.length ? lower : char;
  }
  return folded;
}

/** Literal matches with UTF-16 offsets into the original text, expanded to whole graphemes. */
export function findMatches(text: string, query: string): Match[] {
  if (!query.trim()) return [];
  const needle = fold(query);
  const haystack = fold(text);
  const matches: Match[] = [];
  let offset = haystack.indexOf(needle);
  if (offset === -1) return matches;
  const segments = graphemes.segment(text);
  for (let count = 0; count < MAX_MATCHES && offset !== -1; count++) {
    const first = segments.containing(offset)!;
    const last = segments.containing(offset + needle.length - 1)!;
    const end = last.index + last.segment.length;
    const previous = matches.at(-1);
    if (previous && first.index < previous.end) previous.end = Math.max(previous.end, end);
    else matches.push({ start: first.index, end });
    offset = haystack.indexOf(needle, offset + 1);
  }
  return matches;
}
