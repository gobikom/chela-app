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
 * `cancelled`: the person closed it, or another picker was already open. `failed`: refused or broken; the
 * error itself is never shown (rule #21), the UI uses the fixed `newtask.picker_failed` text.
 */
export type PickResult = { kind: "picked"; path: string } | { kind: "cancelled" } | { kind: "failed" };

/** Opens the native folder dialog. */
export async function pickFolder(): Promise<PickResult> {
  const tauri = internals();
  if (!tauri?.invoke) return { kind: "failed" };
  try {
    const picked = await tauri.invoke("pick_folder");
    if (picked === null) return { kind: "cancelled" };
    return typeof picked === "string" && picked !== "" ? { kind: "picked", path: picked } : { kind: "failed" };
  } catch {
    return { kind: "failed" };
  }
}

/** The i18n key shown when the picker failed. */
export const PICKER_FAILED = "newtask.picker_failed";
