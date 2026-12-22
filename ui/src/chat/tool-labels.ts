import type { TFunction } from "i18next";
import type { Step } from "../bridge/store";
import { TOOL_KINDS, type ToolKind } from "../protocol";

/** The tool kinds whose label can name what they act on: a file name, a host, a connector name. Free text (a command, a pattern) is never a subject. The bridge sends no subject for the others. */
const SUBJECT_KINDS = new Set<ToolKind>(["read", "edit", "web", "connector"]);

const NAMES: Record<string, ToolKind> = {
  bash: "command", monitor_start: "command", monitor_stop: "command",
  read_file: "read", list_dir: "read",
  edit_file: "edit", write_file: "edit", apply_patch: "edit",
  grep: "search", glob: "search",
  web_fetch: "web", http_fetch: "web", web_search: "web",
  skill: "skill",
  agent_send: "agent", agent_list: "agent", agent_status: "agent", await_reply: "agent", ping_reply: "agent",
};

/** The kind of a step: the bridge's own when it sent a detail, else derived from the tool name (an older bridge). Never throws on odd names. */
export function kindOfStep(step: Pick<Step, "name" | "detail">): ToolKind {
  if (step.detail) return step.detail.kind;
  if (Object.hasOwn(NAMES, step.name)) return NAMES[step.name]!;
  if (step.name.startsWith("mcp__chela__")) return "other";
  if (step.name.startsWith("mcp__")) return "connector";
  return step.name.startsWith("search") ? "search" : "other";
}

/** The glyph of a kind (decorative, `aria-hidden`). */
export const KIND_GLYPH: Record<ToolKind, string> = {
  search: "⌕", read: "📄", edit: "✎", command: "⌘", web: "⌕", connector: "⧉", skill: "✦", agent: "☺", other: "⚙",
};

export type StepText = { kind: ToolKind; label: string; subject?: string };

/**
 * The words of a step. The subject (a file name, a pattern) is untrusted: it is interpolated by the caller as text,
 * never as markup, and never logged. A step with no usable subject reads with the plain, subject-less label.
 */
export function stepText(step: Pick<Step, "name" | "detail" | "status">, t: TFunction): StepText {
  const kind = kindOfStep(step);
  // A stopped step never finished: it keeps its running words, prefixed "Stopped:" (the row also carries a ■).
  const state = step.status === "ok" ? "done" : step.status === "error" ? "failed" : "running";
  const subject = SUBJECT_KINDS.has(kind) ? step.detail?.subject : undefined;
  const words = subject !== undefined ? t(`chat.step.${kind}.${state}_with`, { subject }) : t(`chat.step.${kind}.${state}`);
  return { kind, label: step.status === "stopped" ? t("chat.step.stopped", { step: words }) : words, ...(subject !== undefined && { subject }) };
}

/** Every key `stepText` can ask for, for the i18n tests. */
export const STEP_KEYS: string[] = ["chat.step.stopped", ...TOOL_KINDS.flatMap((kind) =>
  (["running", "done", "failed"] as const).flatMap((state) =>
    SUBJECT_KINDS.has(kind) ? [`chat.step.${kind}.${state}`, `chat.step.${kind}.${state}_with`] : [`chat.step.${kind}.${state}`]))];
