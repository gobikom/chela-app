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

/** Opens the native folder dialog. An absolute path, or null on cancel, refusal or any failure. */
export async function pickFolder(): Promise<string | null> {
  const tauri = internals();
  if (!tauri?.invoke) return null;
  try {
    const picked = await tauri.invoke("pick_folder");
    return typeof picked === "string" && picked !== "" ? picked : null;
  } catch {
    return null;
  }
}
