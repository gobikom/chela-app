import { desktopInvoke } from "./desktop";

/** What the host's launch token looks like (URL-safe base64): anything else is not a token. */
const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The desktop only (#487). The launch token leaves the address bar once the page has read it, so a reloaded page has none: this asks the
 * host (`session_token` in desktop/src-tauri/src/session.rs, which answers only the chat window on the bridge origin) for it again.
 * `null`: plain web, a refusal, or an answer that is not a token. The value is only returned: never logged, stored or put in an address,
 * and an error object is never kept (rule #21). The caller holds it in memory.
 */
export async function restoreToken(): Promise<string | null> {
  const invoke = desktopInvoke();
  if (!invoke) return null;
  try {
    const answer = await invoke("session_token");
    return typeof answer === "string" && TOKEN.test(answer) ? answer : null;
  } catch {
    return null;
  }
}
