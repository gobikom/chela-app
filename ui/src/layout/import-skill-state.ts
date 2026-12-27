import type { ImportCode, ImportOutcome, PickKind } from "../bridge/skills-import";
import { SKILL_NAME, type SkillListing } from "../bridge/skills-switch";

/** The confirm sheet of "Import skill…" (#225) as a pure state machine. `null`: no sheet. */
/** `long_run`, `uuid`, `long_number`: chela's guard against names shaped like secrets. `refused`: chela refused a name that passed here. */
export type NameProblem = "empty" | "invalid_name" | "long_run" | "uuid" | "long_number" | "reserved" | "refused";
export type Sheet = {
  /** The task folder the sheet was opened for: the import runs there. */
  folder: string;
  kind: PickKind;
  pick: number;
  /** The chosen item's last segment (a token, never a sentence). */
  label: string;
  name: string;
  /** The suggestion, when it is not what was chosen as it stands: said next to the field while the name is still it. */
  adjusted: string | null;
  view: "form" | "busy" | "exists" | "confirm" | "replacing" | "error";
  nameProblem: NameProblem | null;
  code: ImportCode | "failed" | null;
  /** A replace was tried and chela still said `exists`: what holds the name cannot be replaced. */
  replaceRefused: boolean;
};

export type SheetEvent =
  /** `reserved`: the names of chela's built-in skills, as its list gave them. */
  | { type: "picked"; folder: string; kind: PickKind; pick: number; label: string; parent?: string; reserved?: readonly string[] }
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

/** The single file chosen is a skill folder's main file. */
export const isSkillFile = (kind: PickKind, label: string): boolean => kind === "file" && label.toLowerCase() === "skill.md";

/** What the suggestion is made from: a file's name without `.md`; for `SKILL.md`, the folder it is in. */
export const chosenName = (kind: PickKind, label: string, parent?: string): string =>
  isSkillFile(kind, label) ? (parent ?? "") : kind === "file" ? label.replace(/\.md$/i, "") : label;

/**
 * The parts of chela's `start_name` rule that apply to a lowercase name (its redaction check cannot be copied here: chela may still refuse).
 * This never widens what chela accepts.
 */
export function nameProblem(name: string): NameProblem | null {
  if (name === "") return "empty";
  if (!SKILL_NAME.test(name)) return "invalid_name";
  const runs = name.split(/[^a-z0-9]+/);
  if (name.length === 36 && /^[0-9a-f-]+$/.test(name) && runs.map((run) => run.length).join() === "8,4,4,4,12") return "uuid";
  if (runs.some((run) => run.length > 16)) return "long_run";
  if (/[0-9]/.test(name) && runs.join("").length >= 20) return "long_number";
  return null;
}

const trim = (name: string) => name.replace(/^[-_:]+|[-_:]+$/g, "");

/**
 * The token shapes chela's redactor rewrites that a name can still have with every run at 16 or less: prefixed keys whose length
 * counts `-` and `_`, and the `key:value` forms (chela 1.64.0 reads `secret:`, `pwd:` or a short `token:` in a name as no secret; the `signature:`/`credential:` form here is a little wider than chela's). Only the suggestion uses this; a typed name is left to chela.
 */
const REDACTED = /gh[pousr]_\w{20}|github_pat_\w{20}|glpat-[\w-]{20}|\bsk-[\w-]{20}|sk-(?:ant|proj|svcacct|admin)-[\w-]{20}|xox[abposr]-[a-z0-9-]{10}|xapp-[a-z0-9-]{10}|gl(?:ptt|dt|rt)-[\w-]{20}|(?<![\w-])(?:sq0(?:atp|csp)-[\w-]{22}|dckr_pat_[\w-]{20})|(?:^|[-:])(?:authorization|x-api-key|private-token):[\w:-]|(?:^|[-_:])(?:password|passwd|passphrase):[\w-]|(?:^|[-:])token:[\w-]{16}|(?:^|[-_:])(?:signature|credential):(?=[\w-]*\d)[\w-]{12}/;

const usable = (name: string): boolean => nameProblem(name) === null && !REDACTED.test(name);

/** Latin letters that have no accent to take off. */
const LETTERS: Record<string, string> = { "ß": "ss", "ẞ": "SS", "æ": "ae", "Æ": "Ae", "œ": "oe", "Œ": "Oe", "ø": "o", "Ø": "O", "đ": "d", "Đ": "D", "ł": "l", "Ł": "L", "þ": "th", "Þ": "Th", "ħ": "h", "Ħ": "H", "ı": "i", "ð": "d", "Ð": "D", "ŋ": "n", "Ŋ": "N" };

/** Accented Latin letters as the plain letter, and a "-" where joined words start with a capital (`PDFReader`; not `PDFs`). */
const words = (raw: string): string => raw
  .normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
  .replace(/[ßẞæÆœŒøØđĐłŁþÞħĦıðÐŋŊ]/g, (letter) => LETTERS[letter]!)
  .replace(/[a-z0-9](?=[A-Z][a-z])|[a-z](?=[A-Z])|[A-Z](?=[A-Z](?!s(?![a-z]))[a-z])/g, "$&-");

/**
 * What was chosen, when chela takes it as it is; else a name made from it that passes `nameProblem`, is not one of `reserved` and
 * is left alone by chela's redaction. "" when nothing usable is left.
 */
export function suggestName(raw: string, reserved: readonly string[] = []): string {
  if (usable(raw) && !reserved.includes(raw)) return raw;
  let name = trim(words(raw).toLowerCase().replace(/[^a-z0-9_:-]+/g, "-").replace(/[-_:]*-[-_:]*/g, "-"));
  // A word too long: split where letters meet numbers, then every 16.
  name = name.replace(/[a-z0-9]{17,}/g, (run) => run.replace(/([a-z])(?=[0-9])|([0-9])(?=[a-z])/g, "$&-").replace(/[a-z0-9]{16}(?=[a-z0-9])/g, "$&-"));
  if (nameProblem(name) === "uuid") return "";
  // Too long with a number: the numbers on their own (dates, years) go first, then words from the end.
  if (nameProblem(name) === "long_number") name = trim(name.replace(/(^|[-_:])[0-9]+(?=$|[-_:])/g, ""));
  if (REDACTED.test(name)) name = name.replace(/:/g, "-");
  while (name !== "" && (name.length > 64 || nameProblem(name) === "long_number" || REDACTED.test(name))) name = trim(name.replace(/[a-z0-9]+$/, ""));
  if (reserved.includes(name)) name = `${name}-skill`;
  return usable(name) ? name : "";
}

export const isBusy = (sheet: Sheet): boolean => sheet.view === "busy" || sheet.view === "replacing";

export function sheetReducer(sheet: Sheet | null, event: SheetEvent): Sheet | null {
  if (event.type === "picked") {
    if (sheet && isBusy(sheet)) return sheet;
    const { folder, kind, pick, label, parent } = event;
    const chosen = chosenName(kind, label, parent);
    const name = suggestName(chosen, event.reserved);
    return { folder, kind, pick, label, name, adjusted: name !== "" && name !== chosen ? name : null, view: "form", nameProblem: null, code: null, replaceRefused: false };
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
      if (code === "invalid_name" || code === "reserved") return { ...sheet, view: "form", nameProblem: code === "reserved" ? code : "refused", code: null };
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
