import type { ImportCode, ImportOutcome, PickKind } from "../bridge/skills-import";
import { SKILL_NAME, type SkillListing } from "../bridge/skills-switch";

/** The confirm sheet of "Import skill…" (#225) as a pure state machine. `null`: no sheet. */
export type NameProblem = "empty" | "invalid_name" | "reserved";
export type Sheet = {
  /** The task folder the sheet was opened for: the import runs there. */
  folder: string;
  kind: PickKind;
  pick: number;
  /** The chosen item's last segment (a token, never a sentence). */
  label: string;
  name: string;
  view: "form" | "busy" | "exists" | "confirm" | "replacing" | "error";
  nameProblem: NameProblem | null;
  code: ImportCode | "failed" | null;
  /** A replace was tried and chela still said `exists`: what holds the name cannot be replaced. */
  replaceRefused: boolean;
};

export type SheetEvent =
  | { type: "picked"; folder: string; kind: PickKind; pick: number; label: string }
  | { type: "rename"; name: string }
  | { type: "submit" }
  | { type: "ask_replace" }
  | { type: "keep" }
  | { type: "replace" }
  | { type: "other_name" }
  | { type: "result"; result: Exclude<ImportOutcome, { kind: "imported" }> }
  /** Imported: the sheet goes. */
  | { type: "done" }
  | { type: "close" };

/** The name the sheet starts with: what was chosen, without a file's `.md`. */
export const defaultName = (kind: PickKind, label: string): string => (kind === "file" ? label.replace(/\.md$/i, "") : label);

export function nameProblem(name: string): NameProblem | null {
  if (name === "") return "empty";
  return SKILL_NAME.test(name) ? null : "invalid_name";
}

export const isBusy = (sheet: Sheet): boolean => sheet.view === "busy" || sheet.view === "replacing";

export function sheetReducer(sheet: Sheet | null, event: SheetEvent): Sheet | null {
  if (event.type === "picked") {
    if (sheet && isBusy(sheet)) return sheet;
    const { folder, kind, pick, label } = event;
    return { folder, kind, pick, label, name: defaultName(kind, label), view: "form", nameProblem: null, code: null, replaceRefused: false };
  }
  if (sheet === null) return null;
  const busy = isBusy(sheet);
  switch (event.type) {
    case "rename":
      if (busy) return sheet;
      // Once a problem is shown it follows what is typed.
      return { ...sheet, name: event.name, nameProblem: sheet.nameProblem === null ? null : nameProblem(event.name) };
    case "submit": {
      if (sheet.view !== "form" && sheet.view !== "error") return sheet;
      const problem = nameProblem(sheet.name);
      return problem ? { ...sheet, view: "form", nameProblem: problem, code: null } : { ...sheet, view: "busy", nameProblem: null, code: null };
    }
    case "ask_replace": return sheet.view === "exists" && !sheet.replaceRefused ? { ...sheet, view: "confirm" } : sheet;
    case "keep": return sheet.view === "confirm" ? { ...sheet, view: "exists" } : sheet;
    case "replace": return sheet.view === "confirm" ? { ...sheet, view: "replacing" } : sheet;
    case "other_name": return sheet.view === "exists" ? { ...sheet, view: "form", replaceRefused: false } : sheet;
    case "result": {
      if (!busy) return sheet;
      const code = event.result.kind === "refused" ? event.result.code : "failed";
      if (code === "invalid_name" || code === "reserved") return { ...sheet, view: "form", nameProblem: code, code: null };
      // A link holds the name: taken, and never replaced.
      if (code === "name_link") return { ...sheet, view: "exists", code: null, replaceRefused: true };
      if (code === "exists") return { ...sheet, view: "exists", code: null, replaceRefused: sheet.view === "replacing" };
      return { ...sheet, view: "error", code };
    }
    case "done": return busy ? null : sheet;
    case "close": return busy ? sheet : null;
  }
}

/**
 * Whether Replace may be offered for a name chela says exists: only a skill in this folder's project skills (from the list the page has).
 * A command, something elsewhere or something not listed is never replaced: chela would answer `exists` again.
 */
export function replaceable(listing: SkillListing | null, name: string): boolean {
  const same = listing?.skills.filter((skill) => skill.name === name) ?? [];
  return same.length > 0 && same.every((skill) => skill.source === "project_skills");
}

/** `retry`: the same item again; `choose`: another item; `close`: nothing here will help. */
export type ErrorAction = "retry" | "choose_another" | "choose_again" | "close";
/** Each code's title, message (under `skills.imp.`) and action. `invalid_name`, `reserved`, `exists` and `name_link` have their own views. */
export const ERRORS: Record<Exclude<ImportCode, "invalid_name" | "reserved" | "exists" | "name_link"> | "failed", { title: string; body: string; action: ErrorAction }> = {
  invalid_skill: { title: "e_invalid_skill_t", body: "e_invalid_skill", action: "choose_another" },
  too_large: { title: "e_too_large_t", body: "e_too_large", action: "choose_another" },
  symlink: { title: "e_links_t", body: "e_links", action: "choose_another" },
  hardlink: { title: "e_links_t", body: "e_links", action: "choose_another" },
  not_found: { title: "e_not_found_t", body: "e_not_found", action: "choose_again" },
  io_error: { title: "e_t", body: "e_io", action: "retry" },
  failed: { title: "e_t", body: "e_failed", action: "retry" },
  invalid_config: { title: "e_t", body: "e_config", action: "close" },
  home_unresolved: { title: "e_t", body: "e_home", action: "close" },
  cwd_unresolved: { title: "e_t", body: "e_cwd", action: "close" },
  folder_link: { title: "e_t", body: "e_folder_link", action: "close" },
  usage: { title: "e_t", body: "e_generic", action: "close" },
  unknown: { title: "e_t", body: "e_generic", action: "close" },
};
