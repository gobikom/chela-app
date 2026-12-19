import { chatFileName } from "../chat/transcript";
import { THEMES, TEXT_SIZES, type Theme, type TextSize } from "../appearance";
import { botsOf, PREFERENCE_LANGUAGES, SAFETY_PREFERENCES, modelIdOk, type Bot, type PreferenceLanguage, type SafetyPreference } from "./management";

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

/** Why the folder dialog opens. Closed: the desktop picks the fixed dialog title for it (no page text becomes a title). */
export type PickPurpose = "bot_folder";

/** Opens the native folder dialog. `purpose` and `lang` are closed words; the desktop chooses the fixed title text. */
export async function pickFolder(purpose?: PickPurpose, lang?: NotifyLang): Promise<PickResult> {
  const tauri = internals();
  if (!tauri?.invoke) return { kind: "failed" };
  try {
    const picked = await (purpose === undefined ? tauri.invoke("pick_folder") : tauri.invoke("pick_folder", { purpose, lang: lang ?? "en" }));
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

/**
 * What picking a chat file did (#352). `picked`: the file's text, and on the desktop an `id` that `rereadChat` takes (the
 * path itself stays in the desktop). `cancelled`: nothing to show. `too_large` / `failed` get fixed text only (rule #21).
 */
export type ImportFileResult = { outcome: "picked"; text: string; id?: number } | { outcome: "cancelled" | "failed" | "too_large" };

const IMPORT_MAX_BYTES = 64 * 1024 * 1024;

function importOutcome(value: unknown): ImportFileResult {
  if (typeof value !== "object" || value === null) return { outcome: "failed" };
  const { outcome, text, id } = value as { outcome?: unknown; text?: unknown; id?: unknown };
  if (outcome === "cancelled" || outcome === "too_large") return { outcome };
  if (outcome === "picked" && typeof text === "string") {
    return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? { outcome, text, id } : { outcome, text };
  }
  return { outcome: "failed" };
}

async function invokeImport(command: string, args?: object): Promise<ImportFileResult> {
  const tauri = internals();
  if (!tauri?.invoke) return { outcome: "failed" };
  try {
    return importOutcome(await (args ? tauri.invoke(command, args) : tauri.invoke(command)));
  } catch (error) {
    // Another dialog is open or this one just closed: a quiet cancel, as for saving.
    return { outcome: error === "picker_cooling" || error === "picker_busy" ? "cancelled" : "failed" };
  }
}

// The plain-web pick still waiting for a choice: a browser may never say the chooser was closed, so a new pick replaces it.
let pendingWebPick: (() => void) | null = null;

/**
 * Picks a Claude Code / Codex session file (.jsonl) and returns its text: the native dialog on the desktop, a file input on
 * plain web. On the web a new call supersedes a pick still pending: the older one ends as `cancelled`.
 */
export async function importChat(): Promise<ImportFileResult> {
  if (internals()?.invoke) return invokeImport("import_chat");
  pendingWebPick?.();
  return new Promise<ImportFileResult>((resolveOnce) => {
    let settled = false;
    const resolve = (result: ImportFileResult) => {
      if (settled) return;
      settled = true;
      if (pendingWebPick === supersede) pendingWebPick = null;
      resolveOnce(result);
    };
    const supersede = () => resolve({ outcome: "cancelled" });
    pendingWebPick = supersede;
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".jsonl";
    input.addEventListener("cancel", () => resolve({ outcome: "cancelled" }));
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (!file) { resolve({ outcome: "cancelled" }); return; }
      if (file.size > IMPORT_MAX_BYTES) { resolve({ outcome: "too_large" }); return; }
      file.text().then((text) => resolve({ outcome: "picked", text }), () => resolve({ outcome: "failed" }));
    });
    input.click();
  });
}

/** Tells the desktop to forget a picked file once its row is removed (no Refresh for it afterwards). Best effort: never throws. */
export async function forgetChat(id: number): Promise<void> {
  const tauri = internals();
  if (!tauri?.invoke) return;
  try { await tauri.invoke("forget_chat", { id }); } catch { /* nothing to report: the id only lives for this session */ }
}

/** Reads the file picked earlier again (Refresh). Desktop only; an unknown id is a failure. */
export async function rereadChat(id: number): Promise<ImportFileResult> {
  return invokeImport("reread_chat", { id });
}

/** True when Refresh can work: only the desktop keeps the picked path. */
export function canRereadChat(): boolean {
  return internals() !== undefined;
}

/** What the desktop says about a launch whose settings could not be read (#366). Closed list. */
export type PrefsNotice = "none" | "restorable" | "no_copy" | "unprotected" | "not_saved";
const PREFS_NOTICES: readonly string[] = ["none", "restorable", "no_copy", "unprotected", "not_saved"];
export type RestoreResult = "restored" | "restored_not_saved" | "restore_failed";

/** Reads or ends the one-time "settings were reset" notice. `null`: plain web, refused, or an unknown answer. */
export async function preferencesNotice(action: "get"): Promise<PrefsNotice | null> {
  const tauri = internals();
  if (!tauri?.invoke) return null;
  try {
    const answer = await tauri.invoke("preferences_notice", { action });
    return typeof answer === "string" && PREFS_NOTICES.includes(answer) ? (answer as PrefsNotice) : null;
  } catch {
    return null;
  }
}

/** Ends the notice for good. `dismissed`: it is gone. Anything else (the desktop's own `dismiss_failed`, a refusal, an unknown answer) is `dismiss_failed`: the notice stays. */
export async function dismissPreferencesNotice(): Promise<"dismissed" | "dismiss_failed"> {
  const tauri = internals();
  if (!tauri?.invoke) return "dismiss_failed";
  try {
    return (await tauri.invoke("preferences_notice", { action: "dismiss" })) === "dismissed" ? "dismissed" : "dismiss_failed";
  } catch {
    return "dismiss_failed";
  }
}

/** What a successful Restore put in the host's memory: the closed preference fields and the bots, as the snapshot will carry them. Never shown or logged. */
export type RestoredRecord = {
  language: PreferenceLanguage | null; sandbox: SafetyPreference | null; model: string | null;
  theme: Theme | null; textSize: TextSize | null; notifications: boolean | null; bots: Bot[];
};

function restoredRecordOf(value: unknown): RestoredRecord | null {
  if (typeof value !== "object" || value === null) return null;
  const input = value as { preferences?: unknown; bots?: unknown };
  const fields = input.preferences as Record<string, unknown> | null | undefined;
  if (typeof fields !== "object" || fields === null || Object.keys(fields).length !== 6) return null;
  const bots = botsOf(input.bots);
  const one = <T,>(raw: unknown, allowed: readonly T[]): T | null | undefined => (raw === null ? null : allowed.find((item) => item === raw));
  const language = one(fields.language, PREFERENCE_LANGUAGES);
  const sandbox = one(fields.sandbox, SAFETY_PREFERENCES);
  const theme = one(fields.theme, THEMES);
  const textSize = one(fields.text_size, TEXT_SIZES);
  const { model, notifications } = fields;
  if (language === undefined || sandbox === undefined || theme === undefined || textSize === undefined
    || (model !== null && !modelIdOk(model)) || (notifications !== null && typeof notifications !== "boolean")
    || bots === null || bots === "bad") return null;
  return { language, sandbox, model: model as string | null, theme, textSize, notifications: notifications as boolean | null, bots };
}

/**
 * Asks the desktop to load the last good settings copy. Never throws; anything unexpected is `restore_failed`.
 * A restore that changed the settings also carries what it restored (`record`), so the page can tell when the matching snapshot has arrived.
 */
export async function restorePreferences(): Promise<{ result: RestoreResult; record: RestoredRecord | null }> {
  const failed = { result: "restore_failed", record: null } as const;
  const tauri = internals();
  if (!tauri?.invoke) return failed;
  try {
    const answer = await tauri.invoke("preferences_notice", { action: "restore" });
    const body = answer as { result?: unknown } | null;
    const result = body?.result;
    if (result !== "restored" && result !== "restored_not_saved") return failed;
    const record = restoredRecordOf(body);
    return record ? { result, record } : failed;
  } catch {
    return failed;
  }
}

/**
 * Sends one fixed test notice (#366). `attempted`: the desktop handed it to the system, which is all it can know
 * (macOS gives no answer); `settings` is true when the desktop can open the system's notification settings.
 * `unavailable`: the notification service refused the request itself. Only an explicit closed word counts: any other
 * resolved value is ignored. `null`: cooling down, refused, or not the desktop: nothing new to show.
 */
export async function notifyTest(lang: NotifyLang): Promise<{ outcome: "attempted"; settings: boolean } | { outcome: "unavailable" } | null> {
  const tauri = internals();
  if (!tauri?.invoke) return null;
  try {
    const answer = await tauri.invoke("notify_test", { lang });
    if (answer === "attempted") return { outcome: "attempted", settings: false };
    if (answer === "attempted_settings") return { outcome: "attempted", settings: true };
    return answer === "unavailable" ? { outcome: "unavailable" } : null;
  } catch {
    return null;
  }
}

/** Opens the system's notification settings (macOS). `false`: it could not be opened. */
export async function openNotificationSettings(): Promise<boolean> {
  const tauri = internals();
  if (!tauri?.invoke) return false;
  try {
    await tauri.invoke("open_notification_settings");
    return true;
  } catch {
    return false;
  }
}

/** Runs the setup checks again (config and folder only). `busy`: one is already running. */
export async function recheckSetup(): Promise<"ok" | "busy" | "failed"> {
  const tauri = internals();
  if (!tauri?.invoke) return "failed";
  try {
    await tauri.invoke("recheck_setup");
    return "ok";
  } catch (error) {
    return error === "busy" ? "busy" : "failed";
  }
}
