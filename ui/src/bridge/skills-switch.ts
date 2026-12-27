import { desktopInvoke } from "./desktop";
import type { SkillSource } from "../protocol";

/**
 * The Skills screen's on/off switches (#225): the desktop's `skills` command (desktop/src-tauri/src/skills.rs), which runs
 * `chela skills list|enable|disable --json` in the task's work folder. The page sends a closed request and reads a closed reply;
 * anything else is a failure. Rule #21: a skill name is user or third-party text, so it is only passed to the desktop and drawn
 * inside `<bdi dir="ltr">`; it is never logged or put in a sentence. The setting is global (chela's `disabled_skills`), and a
 * running task keeps the skills it started with.
 *
 * No fake capability: unless the desktop lists the skills, the screen stays read-only (no switch is drawn).
 */

/** chela's skill-name rule, the same one the bridge and the Skills page use. */
export const SKILL_NAME = /^[a-z0-9][a-z0-9:_-]{0,63}$/;
/** How many names chela can remember as off (its own cap). The message says so; it is not enforced here. */
export const OFF_LIMIT = 256;

export type SwitchSkill = { name: string; source: SkillSource; enabled: boolean };
export type SkillListing = {
  skills: SwitchSkill[];
  /** chela's own skills: always on, never changed here. */
  builtins: { name: string; enabled: boolean }[];
  /** Off, but no longer installed. */
  unknown: string[];
  /** Skills left out because their names cannot be used. */
  hidden: number;
  truncated: boolean;
};

/** Why a change was not made. Each has its own plain message. */
export type SkillCode =
  | "usage" | "invalid_name" | "not_found" | "not_toggleable" | "too_many"
  | "invalid_config" | "config_locked" | "config_changed" | "io_error" | "home_unresolved" | "cwd_unresolved";
const CODES: readonly string[] = [
  "usage", "invalid_name", "not_found", "not_toggleable", "too_many",
  "invalid_config", "config_locked", "config_changed", "io_error", "home_unresolved", "cwd_unresolved",
];

/**
 * `unsupported`: this chela cannot list (older, or no JSON): the screen stays read-only. `error`: chela answered and named why it cannot
 * (its settings file cannot be read, no home folder): the read-only screen says so. `busy` and `failed` are not an answer about this chela
 * at all: the page keeps what it has.
 */
export type ListResult =
  | { kind: "ok"; listing: SkillListing }
  | { kind: "unsupported" }
  | { kind: "error"; code: SkillCode }
  | { kind: "busy" }
  | { kind: "failed" };
export type ChangeResult =
  | { kind: "done"; enabled: boolean; changed: boolean }
  | { kind: "refused"; code: SkillCode }
  | { kind: "failed" };

/** True inside the desktop shell, the only place chela can be run. */
export const canSwitchSkills = (): boolean => desktopInvoke() !== undefined;

async function call(request: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const invoke = desktopInvoke();
  if (!invoke) return null;
  try {
    const reply = await invoke("skills", { request });
    return typeof reply === "object" && reply !== null && typeof (reply as { outcome?: unknown }).outcome === "string" ? (reply as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const SOURCES: readonly string[] = ["project_skills", "project_commands", "other"];

function listing(reply: Record<string, unknown>): SkillListing | null {
  const { skills, builtins, unknown, hidden, truncated } = reply;
  if (!Array.isArray(skills) || !Array.isArray(builtins) || !Array.isArray(unknown)) return null;
  const rows: SwitchSkill[] = [];
  for (const row of skills) {
    const r = row as Record<string, unknown> | null;
    if (typeof r !== "object" || r === null || typeof r.name !== "string" || !SKILL_NAME.test(r.name) || typeof r.enabled !== "boolean" || typeof r.source !== "string" || !SOURCES.includes(r.source)) return null;
    rows.push({ name: r.name, source: r.source as SkillSource, enabled: r.enabled });
  }
  const fixed: { name: string; enabled: boolean }[] = [];
  for (const row of builtins) {
    const r = row as Record<string, unknown> | null;
    if (typeof r !== "object" || r === null || typeof r.name !== "string" || !SKILL_NAME.test(r.name) || typeof r.enabled !== "boolean") return null;
    fixed.push({ name: r.name, enabled: r.enabled });
  }
  if (!unknown.every((name): name is string => typeof name === "string" && SKILL_NAME.test(name))) return null;
  const count = typeof hidden === "number" && Number.isSafeInteger(hidden) && hidden >= 0 ? hidden : 0;
  return { skills: rows, builtins: fixed, unknown: [...unknown], hidden: count, truncated: truncated === true };
}

/** The skills of this work folder, on or off. `folder` is the display form the task reported (`~/shop`). */
export async function listSkills(folder: string): Promise<ListResult> {
  const reply = await call({ action: "list", folder });
  if (reply === null) return { kind: "failed" };
  if (reply.outcome === "busy") return { kind: "busy" };
  if (reply.outcome === "refused" && typeof reply.code === "string" && CODES.includes(reply.code)) return { kind: "error", code: reply.code as SkillCode };
  if (reply.outcome === "failed" || reply.outcome === "unavailable") return { kind: "failed" };
  if (reply.outcome !== "listed") return { kind: "unsupported" };
  const found = listing(reply);
  return found === null ? { kind: "unsupported" } : { kind: "ok", listing: found };
}

/** Turns one skill on or off. Turning on a name that is off and no longer installed removes it from the list. */
export async function setSkill(folder: string, name: string, enabled: boolean): Promise<ChangeResult> {
  if (!SKILL_NAME.test(name)) return { kind: "refused", code: "invalid_name" };
  const reply = await call({ action: "set", folder, name, enabled });
  if (reply?.outcome === "done" && typeof reply.enabled === "boolean" && typeof reply.changed === "boolean" && reply.enabled === enabled) {
    return { kind: "done", enabled: reply.enabled, changed: reply.changed };
  }
  if (reply?.outcome === "refused" && typeof reply.code === "string" && CODES.includes(reply.code)) return { kind: "refused", code: reply.code as SkillCode };
  return { kind: "failed" };
}
