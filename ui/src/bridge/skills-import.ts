import { desktopInvoke } from "./desktop";
import { SKILL_NAME } from "./skills-switch";

/**
 * "Import skill…" (#225): the desktop's `skills` command (desktop/src-tauri/src/skills/import.rs). The desktop opens the native dialog and keeps
 * the chosen path; the page gets a number and the item's last segment, and sends back the number, a name and whether to replace. Rule #21: the
 * name and the segment are drawn only as tokens (`<bdi dir="ltr">`) or as an input's value; they are never logged or put in a sentence.
 */

export type PickKind = "folder" | "file";
export type ImportCode =
  | "usage" | "invalid_name" | "not_found" | "exists" | "reserved" | "invalid_skill" | "too_large" | "symlink" | "hardlink"
  | "io_error" | "invalid_config" | "cwd_unresolved" | "home_unresolved" | "folder_link" | "name_link" | "unknown";
export const IMPORT_CODES: readonly ImportCode[] = [
  "usage", "invalid_name", "not_found", "exists", "reserved", "invalid_skill", "too_large", "symlink", "hardlink",
  "io_error", "invalid_config", "cwd_unresolved", "home_unresolved", "folder_link", "name_link", "unknown",
];

/** `wait`: not opened (another dialog is open, or this one closed just now). */
export type PickOutcome = { kind: "picked"; pick: number; label: string; parent?: string } | { kind: "cancelled" } | { kind: "wait" } | { kind: "failed" };
/** `failed`: it did not finish, or the answer was not one of these; nothing is known about what was copied. */
export type ImportOutcome = { kind: "imported"; files: number; replaced: boolean; enabled: boolean } | { kind: "refused"; code: ImportCode } | { kind: "failed" };

async function call(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const invoke = desktopInvoke();
  if (!invoke) throw "unavailable";
  const reply = await invoke("skills", { request });
  return typeof reply === "object" && reply !== null ? (reply as Record<string, unknown>) : {};
}

/** True only when the desktop says this chela has `skills import`. Plain web, an older desktop or chela: false. No fake capability. */
export async function canImportSkills(): Promise<boolean> {
  try {
    const reply = await call({ action: "import_support" });
    return reply.outcome === "import_support" && reply.supported === true;
  } catch {
    return false;
  }
}

export async function pickSkill(kind: PickKind): Promise<PickOutcome> {
  try {
    const reply = await call({ action: "pick", kind });
    if (reply.outcome === "cancelled") return { kind: "cancelled" };
    if (reply.outcome === "picked" && Number.isSafeInteger(reply.pick) && typeof reply.label === "string" && reply.label !== "") {
      const parent = typeof reply.parent === "string" && reply.parent !== "" ? { parent: reply.parent } : {};
      return { kind: "picked", pick: reply.pick as number, label: reply.label, ...parent };
    }
    return { kind: "failed" };
  } catch (error) {
    return { kind: error === "picker_cooling" || error === "picker_busy" ? "wait" : "failed" };
  }
}

export async function importSkill(folder: string, pick: number, name: string, replace: boolean): Promise<ImportOutcome> {
  if (!SKILL_NAME.test(name)) return { kind: "refused", code: "invalid_name" };
  try {
    const reply = await call({ action: "import", folder, pick, name, replace });
    if (reply.outcome === "imported" && Number.isSafeInteger(reply.files) && typeof reply.replaced === "boolean" && typeof reply.enabled === "boolean") {
      return { kind: "imported", files: reply.files as number, replaced: reply.replaced, enabled: reply.enabled };
    }
    if (reply.outcome === "import_refused") {
      return { kind: "refused", code: IMPORT_CODES.find((code) => code === reply.code) ?? "unknown" };
    }
    return { kind: "failed" };
  } catch {
    return { kind: "failed" };
  }
}
