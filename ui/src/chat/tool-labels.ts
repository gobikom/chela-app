import type { TFunction } from "i18next";
import type { Step } from "../bridge/store";
import { TOOL_KINDS, skillNameOk, type FailureCode, type ToolKind } from "../protocol";

/** The tool kinds whose label can name what they act on: a file name, a host, a connector or skill name, a program. Free text (a pattern, a command line) is never a subject. The bridge sends no subject for the others. */
const SUBJECT_KINDS = new Set<ToolKind>(["read", "edit", "web", "web_search", "connector", "skill", "command"]);

/** Shell keywords and groups that never name the program a command runs (bridge/src/tool_detail.rs `program`). */
const SHELL_KEYWORDS = new Set(["for", "while", "until", "if", "case", "select", "function", "time", "[", "[[", "{", "("]);

/** chela's own tool names (gobikom/chela `crates/chela-tools`), for a bridge old enough to send no detail. The bookkeeping tools the bridge hides read as `other`. */
const NAMES: Record<string, ToolKind> = {
  bash: "command", monitor_start: "command",
  read_file: "read", read_files: "read",
  edit_file: "edit", write_file: "edit",
  grep_search: "search", glob_search: "search",
  http_fetch: "web", web_search: "web_search", x_search: "web_search", x_keyword_search: "web_search",
  skill: "skill",
  agent: "agent", agent_send: "agent", await_reply: "agent", ping_reply: "agent",
};

/** The kind of a step: the bridge's own when it sent a detail, else derived from the tool name (an older bridge). Never throws on odd names. */
export function kindOfStep(step: Pick<Step, "name" | "detail">): ToolKind {
  if (step.detail) return step.detail.kind;
  if (Object.hasOwn(NAMES, step.name)) return NAMES[step.name]!;
  if (step.name.startsWith("mcp__chela__")) return "other";
  return step.name.startsWith("mcp__") ? "connector" : "other";
}

/** The name of the step the bridge makes from chela's `skill_loaded` (bridge/src/session.rs `SKILL_LOADED_STEP`). Not a chela tool. */
export const SKILL_LOADED_STEP = "skill_loaded";

/** The name of the skill a "Loaded skill" step is for, or null when this is not one (or its name is not one we draw). */
export function loadedSkillOf(step: Pick<Step, "name" | "detail">): string | null {
  const subject = step.detail?.subject;
  return step.name === SKILL_LOADED_STEP && step.detail?.kind === "skill" && skillNameOk(subject) ? subject : null;
}

/** The glyph of a kind (decorative, `aria-hidden`). */
export const KIND_GLYPH: Record<ToolKind, string> = {
  search: "⌕", read: "📄", edit: "✎", command: "⌘", web: "⌕", web_search: "⌕", connector: "⧉", skill: "✦", agent: "☺", other: "⚙",
};

export type StepText = { kind: ToolKind; label: string; subject?: string };

const STATES = ["running", "done", "failed"] as const;
/** The failure reasons that wrap the kind's own "failed" words: `chat.step.failed_<code>`. */
const WRAPPED: readonly FailureCode[] = ["timeout", "interrupted", "blocked", "signal", "output_limit"];

/**
 * The words of a step. The subject (a file name, a host, a program) is untrusted: it is interpolated by the caller as text,
 * never as markup, and never logged. A step with no usable subject reads with the plain, subject-less label. A failed step
 * says why when the bridge sent a fixed reason: the exit status of a command, a time-out, a stop, or "blocked by Safety".
 */
export function stepText(step: Pick<Step, "name" | "detail" | "status"> & Partial<Pick<Step, "reason">>, t: TFunction): StepText {
  const kind = kindOfStep(step);
  // The step the app makes from chela's `skill_loaded`: one fixed sentence (a skill does not "run" or "fail" as a tool call does).
  const loaded = loadedSkillOf(step);
  if (loaded !== null) {
    const words = t("chat.step.skill_loaded", { subject: loaded });
    return { kind, label: step.status === "stopped" ? t("chat.step.stopped", { step: words }) : words, subject: loaded };
  }
  // A stopped step never finished: it keeps its running words, prefixed "Stopped:" (the row also carries a ■).
  const state = step.status === "ok" || step.status === "unknown" ? "done" : step.status === "error" ? "failed" : "running";
  const rawSubject = SUBJECT_KINDS.has(kind) ? step.detail?.subject : undefined;
  const subject = kind === "command" && rawSubject !== undefined && SHELL_KEYWORDS.has(rawSubject) ? undefined : rawSubject;
  const count = kind === "read" ? step.detail?.count : undefined;
  const reason = state === "failed" ? step.reason : undefined;
  let words: string;
  if (count !== undefined && subject === undefined) words = t(`chat.step.read.${state}_count`, { count });
  else if (kind === "command" && reason?.code === "exit" && reason.exit !== undefined) {
    words = subject !== undefined ? t("chat.step.command.failed_exit_with", { subject, exit: reason.exit }) : t("chat.step.command.failed_exit", { exit: reason.exit });
  } else words = subject !== undefined ? t(`chat.step.${kind}.${state}_with`, { subject }) : t(`chat.step.${kind}.${state}`);
  if (reason && WRAPPED.includes(reason.code)) words = t(`chat.step.failed_${reason.code}`, { step: words });
  return { kind, label: step.status === "stopped" ? t("chat.step.stopped", { step: words }) : words, ...(subject !== undefined && { subject }) };
}

/** Every key `stepText` can ask for, for the i18n tests (plural keys by their `_one` / `_other` forms). */
export const STEP_KEYS: string[] = [
  "chat.step.stopped", "chat.step.unknown", "chat.step.skill_loaded",
  ...TOOL_KINDS.flatMap((kind) =>
    STATES.flatMap((state) => (SUBJECT_KINDS.has(kind) ? [`chat.step.${kind}.${state}`, `chat.step.${kind}.${state}_with`] : [`chat.step.${kind}.${state}`]))),
  ...STATES.flatMap((state) => [`chat.step.read.${state}_count_one`, `chat.step.read.${state}_count_other`]),
  "chat.step.command.failed_exit", "chat.step.command.failed_exit_with",
  ...WRAPPED.map((code) => `chat.step.failed_${code}`),
];
