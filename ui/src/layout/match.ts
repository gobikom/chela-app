/** Every word typed must appear in the text (v6 `hasAll`), whatever the case. Used by Home's task search and the import picker's find field. */
export function matches(query: string, text: string): boolean {
  const words = query.toLocaleLowerCase().split(/\s+/).filter((word) => word !== "");
  const hay = text.toLocaleLowerCase();
  return words.every((word) => hay.includes(word));
}
