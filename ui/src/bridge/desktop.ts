/** The desktop shell's one IPC command, the native folder picker. Plain web has no IPC. */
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
