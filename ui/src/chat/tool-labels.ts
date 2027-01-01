import type { TFunction } from "i18next";
import type { Step } from "../bridge/store";
import { TOOL_KINDS, skillNameOk, type FailureCode, type ToolKind } from "../protocol";

// Command subjects are program metadata, never interpolated into the sentence.
const SUBJECT_KINDS = new Set<ToolKind>(["read", "edit", "web", "web_search", "connector", "skill"]);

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

export type StepText = { kind: ToolKind; label: string; subject?: string; program?: string };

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
  const state = step.status === "ok" ? "done" : step.status === "error" ? "failed" : "running";
  const subject = SUBJECT_KINDS.has(kind) ? step.detail?.subject : undefined;
  // Use only the bridge's program metadata, never the full command. Older bridges can send shell keywords.
  const candidate = kind === "command" ? step.detail?.subject : undefined;
  const program = candidate && /^[A-Za-z0-9._+][A-Za-z0-9._+-]{0,39}$/.test(candidate) && !SHELL_KEYWORDS.has(candidate) ? candidate : undefined;
  if (step.status === "unknown") {
    const label = kind === "command" ? t("chat.step.command.unknown") : t("chat.step.unknown_kind", { kind: t(`chat.step.kind.${kind}`) });
    return { kind, label, ...(subject !== undefined && { subject }), ...(program !== undefined && { program }) };
  }
  const count = kind === "read" ? step.detail?.count : undefined;
  const reason = state === "failed" ? step.reason : undefined;
  let words: string;
  if (count !== undefined && subject === undefined) words = t(`chat.step.read.${state}_count`, { count });
  else if (kind === "command" && reason?.code === "exit" && reason.exit !== undefined) {
    words = t("chat.step.command.failed_exit", { exit: reason.exit });
  } else words = subject !== undefined ? t(`chat.step.${kind}.${state}_with`, { subject }) : t(`chat.step.${kind}.${state}`);
  if (reason && WRAPPED.includes(reason.code)) words = t(`chat.step.failed_${reason.code}`, { step: words });
  const label = step.status !== "stopped" ? words : kind === "command" ? t("chat.step.command.stopped") : t("chat.step.stopped", { step: words });
  return { kind, label, ...(subject !== undefined && { subject }), ...(program !== undefined && { program }) };
}

/** Every key `stepText` can ask for, for the i18n tests (plural keys by their `_one` / `_other` forms). */
export const STEP_KEYS: string[] = [
  "chat.step.stopped", "chat.step.unknown", "chat.step.skill_loaded", "chat.step.command.unknown", "chat.step.unknown_kind",
  ...TOOL_KINDS.filter((kind) => kind !== "command").map((kind) => `chat.step.kind.${kind}`),
  ...TOOL_KINDS.flatMap((kind) =>
    STATES.flatMap((state) => (SUBJECT_KINDS.has(kind) ? [`chat.step.${kind}.${state}`, `chat.step.${kind}.${state}_with`] : [`chat.step.${kind}.${state}`]))),
  ...STATES.flatMap((state) => [`chat.step.read.${state}_count_one`, `chat.step.read.${state}_count_other`]),
  "chat.step.command.stopped", "chat.step.command.failed_exit",
  ...WRAPPED.map((code) => `chat.step.failed_${code}`),
];
