/**
 * How big a prompt may be (#507). chela refuses a whole signed stdin line over 64 KiB (`INPUT_LINE_MAX_BYTES`), and the
 * bridge wraps the text in a JSON frame (id, type, epoch, n, mac). So the limit is on the text's JSON-escaped size, less
 * a margin for the frame. Mirrors `INPUT_LINE_MAX`, `FRAME_MARGIN` and `MAX_TEXT` in bridge/src/protocol.rs.
 */
export const INPUT_LINE_MAX_BYTES = 64 * 1024;
export const FRAME_MARGIN_BYTES = 512;
export const MAX_PROMPT_WIRE_BYTES = INPUT_LINE_MAX_BYTES - FRAME_MARGIN_BYTES;

const encoder = new TextEncoder();

/** A lone UTF-16 surrogate becomes U+FFFD, as Rust's UTF-8 strings would have it, so the size and the bytes sent agree. */
export const wellFormed = (text: string): string => text.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");

/** Bytes `text` takes inside a JSON string (without its quotes): a quote or newline is 2, a control character 6. */
export const promptWireBytes = (text: string): number => encoder.encode(JSON.stringify(text)).length - 2;

/** Longest goal, in characters and in UTF-8 bytes. Mirrors `MAX_GOAL_CHARS` and `MAX_GOAL_BYTES` in bridge/src/protocol.rs. */
export const MAX_GOAL_CHARS = 2_000;
export const MAX_GOAL_BYTES = 4_096;

/** A goal as it is sent: one trimmed line, because chela takes no line breaks or other control characters (but a tab) in it. */
export const goalText = (text: string): string => wellFormed(text).replace(/(?:(?!\t)[\p{Cc}\u2028\u2029])+/gu, " ").trim();

export const goalBytes = (text: string): number => encoder.encode(text).length;
