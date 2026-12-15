import { chatFileName } from "../chat/transcript";

/** The desktop shell's IPC commands for the chat window: the native folder picker and background notifications (#277). Plain web has no IPC. */
type TauriInternals = { invoke?: (command: string, args?: object) => Promise<unknown> };

function internals(): TauriInternals | undefined {
  const found = (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
  return typeof found?.invoke === "function" ? found : undefined;
}

/** True only inside the desktop shell, where the chat window was granted `pick_folder`. */
export function hasNativePicker(): boolean {
  return internals() !== undefined;
}

/**
 * What the picker did. `picked`: an absolute path (only text; the bridge validates it like a typed one).
 * `cancelled`: the person closed it. `wait`: not opened, because this picker closed under
 * `PICKER_COOLDOWN_MS` ago or another dialog is open (#242); the button stays disabled with the fixed
 * `PICKER_WAIT` reason until `pickerWait()` is 0. `failed`: refused or broken; the error itself is never
 * shown (rule #21), the UI uses the fixed `newtask.picker_failed` text.
 */
export type PickResult = { kind: "picked"; path: string } | { kind: "cancelled" } | { kind: "wait" } | { kind: "failed" };

/** The desktop's per-picker cooldown (`picker::COOLDOWN` in desktop/src-tauri/src/picker.rs). */
export const PICKER_COOLDOWN_MS = 750;
/** The desktop's fixed refusals that mean "not now", not "broken". */
const WAIT_CODES = ["picker_cooling", "picker_busy"];

// When the chat window's picker last returned (any outcome): its cooldown runs from here.
let lastReturned: number | null = null;

/** Milliseconds until the folder picker may open again (0: now). */
export function pickerWait(now: number = Date.now()): number {
  if (lastReturned === null) return 0;
  return Math.max(0, lastReturned + PICKER_COOLDOWN_MS - now);
}

/** Test hook: forget the last return. */
export function resetPickerWait(): void {
  lastReturned = null;
}

/** Opens the native folder dialog. */
export async function pickFolder(): Promise<PickResult> {
  const tauri = internals();
  if (!tauri?.invoke) return { kind: "failed" };
  try {
    const picked = await tauri.invoke("pick_folder");
    lastReturned = Date.now();
    if (picked === null) return { kind: "cancelled" };
    return typeof picked === "string" && picked !== "" ? { kind: "picked", path: picked } : { kind: "failed" };
  } catch (e) {
    lastReturned = Date.now();
    return typeof e === "string" && WAIT_CODES.includes(e) ? { kind: "wait" } : { kind: "failed" };
  }
}

/** The i18n key shown when the picker failed. */
export const PICKER_FAILED = "newtask.picker_failed";
/** The i18n key shown, with the button disabled, while the picker cannot open yet. */
export const PICKER_WAIT = "newtask.picker_wait";

/** The notification's fixed text language: the page's language when the desktop has text for it, English otherwise. */
export type NotifyLang = "en" | "th" | "ja" | "zh_hans";

export function notifyLang(language: string | undefined): NotifyLang {
  const is = (tag: string) => language === tag || language?.startsWith(`${tag}-`) === true;
  if (is("th")) return "th";
  if (is("ja")) return "ja";
  if (is("zh")) return "zh_hans";
  return "en";
}

/**
 * Asks the desktop for one background notification (#277). Only closed values go over: the attention kind, the tab
 * number and the language; the desktop picks the fixed text and refuses while the window is focused or the saved
 * toggle is off. Resolves to the id a click will come back with, or `null` (not shown, untracked, refused, or not the
 * desktop). A refusal is never shown (rule #21).
 */
export async function notifyAttention(kind: "approval" | "problem" | "reply", number: number, lang: NotifyLang): Promise<number | null> {
  const tauri = internals();
  if (!tauri?.invoke) return null;
  try {
    const id = await tauri.invoke("notify_attention", { kind, number, lang });
    return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

/** The page event the desktop dispatches when a notification is clicked (`notify::CLICK_EVENT`). */
export const NOTIFICATION_CLICK = "chela-notification";

/** Calls `onClick` with the id of a clicked notification; anything but a positive safe integer is ignored. Returns the unsubscribe. */
export function onNotificationClick(onClick: (id: number) => void): () => void {
  const listener = (event: Event) => {
    const detail: unknown = (event as CustomEvent<unknown>).detail;
    if (typeof detail === "number" && Number.isSafeInteger(detail) && detail > 0) onClick(detail);
  };
  window.addEventListener(NOTIFICATION_CLICK, listener);
  return () => window.removeEventListener(NOTIFICATION_CLICK, listener);
}

/** How a save ended: `cancelled` writes nothing and shows nothing; `failed` is never explained beyond the fixed text (rule #21). */
export type SaveChatResult = "saved" | "cancelled" | "failed";

/**
 * Saves a task's chat as a Markdown file (#346). In the desktop shell the native save dialog opens and the desktop writes
 * the file itself; the page never names a path. On plain web it downloads a Blob with the same default file name.
 */
export async function saveChat(markdown: string, number: number): Promise<SaveChatResult> {
  const tauri = internals();
  if (tauri?.invoke) {
    try {
      const outcome = await tauri.invoke("save_chat", { markdown, number });
      return outcome === "saved" || outcome === "cancelled" ? outcome : "failed";
    } catch (error) {
      // Another dialog is open or this one just closed: nothing was written and nothing went wrong.
      return error === "picker_cooling" || error === "picker_busy" ? "cancelled" : "failed";
    }
  }
  try {
    const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = chatFileName(number, new Date());
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Revoking in the same tick can abort the download in some engines; this is cleanup, not a wait.
    setTimeout(() => URL.revokeObjectURL(url), 0);
    return "saved";
  } catch {
    return "failed";
  }
}
