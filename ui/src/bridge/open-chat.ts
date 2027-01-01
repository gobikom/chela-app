/** A chat that had messages before this page loaded is still open after a reload; only that fact is kept here, never its text. */
const OPEN_CHAT_KEY = "chela.open-chat-messages.";

export function hadMessagesBefore(task: string): boolean {
  try { return sessionStorage.getItem(OPEN_CHAT_KEY + task) === "1"; } catch { return false; }
}

export function rememberMessages(task: string): void {
  try { sessionStorage.setItem(OPEN_CHAT_KEY + task, "1"); } catch { /* private storage is not required */ }
}
