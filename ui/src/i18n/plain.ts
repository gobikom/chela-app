/** The text without the U+200B line-break hints th.json carries (#407). For accessible names and anything copied or saved. */
export function plainText(text: string): string {
  return text.replace(/\u200b/g, "");
}
