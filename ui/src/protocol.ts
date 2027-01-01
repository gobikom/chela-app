// Mirror of bridge/src/protocol.rs (UiCommand / UiEvent). The bridge has no ts-rs export yet;
// protocol.test.ts fails when a variant name, field name or field type here and in the Rust file drift apart.
export type UiCommand =
  /** `skill`: a name from `task_info.skill_list`; chela loads that skill for this turn and `text` becomes its arguments (it may then be empty). */
  | { type: "prompt"; text: string; skill?: string }
  /** `nonce`: the card nonce of the `approval_asked` this answers (#251); any other is refused with `stale_approval`. */
  | { type: "approval_reply"; id: string; nonce: string; decision: string }
  | { type: "interrupt" }
  /**
   * Read one listed file as text (#214). `path` is a name from the last `changed_files`; the bridge checks it against its
   * own list. `id` (1 to 32 of `[A-Za-z0-9_-]`) names the request: every reply to it carries it back.
   */
  | { type: "preview"; id: string; path: string }
  /**
   * Read one skill's description (D2). `name` is one of the names in `task_info.skill_list`; the bridge decides which
   * file that is. `id` is shaped like a preview id: the reply carries it back.
   */
  | { type: "skill_info"; id: string; name: string }
  /** Change the task's model from the next turn. The host checks `model` against its own list; the one reply is `model_switch_result` with the same `request`. */
  | { type: "set_model"; model: string; request: string }
  | { type: "compact"; request: string }
  | { type: "set_goal"; request: string; text: string }
  /** Stop one listed background monitor by the target the bridge last sent for it. */
  | { type: "stop_background"; request: string; target: string }
  | { type: "steer"; request: string; text: string; limit?: SafetyLevel }
  | { type: "stop_compact"; request: string }
  /** Change this task's Safety level (#559). `confirm_allow_all` must be true for Allow all, every time. */
  | { type: "set_safety"; sandbox: SandboxPreset; ask: boolean; confirm_allow_all: boolean; /** Never loosen: take no looser than where chela is heading. */ tighten?: boolean; /** The page's number for it: the `safety` state says the last one read. */ id?: number }
  | { type: "cancel_safety"; id?: number }
  /** Stop the reply and make the waiting change now. */
  | { type: "safety_now" }
  | { type: "dismiss_safety" };

/** A `set_model` sent and not yet answered. */
export type PendingSwitch = { request: string; model: string };

/** How a `set_model` ended (bridge/src/protocol.rs `ModelSwitchCode`): fixed codes; one this UI does not know reads as "unknown". */
export const MODEL_SWITCH_CODES = ["switched", "already_active", "invalid_model", "restart_required", "sign_in_required", "build_failed", "queue_full", "refused", "unknown"] as const;
export type ModelSwitchCode = (typeof MODEL_SWITCH_CODES)[number];

export const COMPACT_CODES = ["done", "nothing", "blocked", "interrupted", "failed", "busy", "unavailable", "unknown"] as const;
export type CompactCode = (typeof COMPACT_CODES)[number];
export type CompactResult = { code: CompactCode; request: string; before?: number; after?: number };
export type SteerResult = { code: "applied" | "returned" | "unknown"; request: string };
/** The chat's goal (bridge/src/protocol.rs `GoalInfo`): `set` carries the shown text and whether it is saved. */
export type GoalInfo = { state: "set"; text: string; saved: boolean } | { state: "none" };
export const GOAL_RESULT_CODES = ["done", "refused", "failed", "busy", "unavailable", "unknown"] as const;
export type GoalResultCode = (typeof GOAL_RESULT_CODES)[number];
export type GoalResult = { request: string; code: GoalResultCode };
/** What chela keeps running in the background (bridge/src/protocol.rs `BackgroundInfo`). */
export type BackgroundKind = "agent" | "monitor";
export type BackgroundState = "ok" | "unavailable";
/** bridge/src/protocol.rs `MAX_BACKGROUND_ITEMS`. */
export const MAX_BACKGROUND_ITEMS = 50;
/** One background item: `label` and `target` are user data, drawn as text only and never logged. */
export type BackgroundItem = { kind: BackgroundKind; id: string; label: string; started_ms: number; target?: string; stopping?: true };
export type BackgroundInfo = { state: BackgroundState; items: BackgroundItem[]; queued: number; omitted: number };
export const BACKGROUND_STOP_CODES = ["stopping", "already_finished", "not_found", "unavailable", "unknown"] as const;
export type BackgroundStopCode = (typeof BACKGROUND_STOP_CODES)[number];
export type BackgroundStopResult = { request: string; target: string; code: BackgroundStopCode };

export const ACTIVITY_CATEGORIES = ["input_not_accepted", "upstream_warning", "approval_channel_unavailable", "sandbox_unavailable", "helper_started", "helper_finished", "action_blocked"] as const;
export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];

/** What kind of helper chela started (bridge/src/protocol.rs `HelperKind`): fixed codes, never chela's own type text (#21). */
export const HELPER_KINDS = ["general", "explore", "fork", "custom", "other"] as const;
export type HelperKind = (typeof HELPER_KINDS)[number];
/** The kind of tool a helper used last (bridge/src/protocol.rs `HelperTool`): fixed codes, never a tool name or argument. */
export const HELPER_TOOLS = ["read", "search", "edit", "command", "web", "connector", "other"] as const;
export type HelperTool = (typeof HELPER_TOOLS)[number];
/** The longest tool count a helper progress report carries (bridge/src/lifecycle.rs `MAX_COUNT`). */
export const MAX_HELPER_TOOLS = 9999;
/**
 * The most characters of a helper's description, prompt and answer the page keeps (bridge/src/helper_text.rs; one more than the
 * bridge's bound, for its cut marker). All three are the model's own text, for the person's screen only: drawn as text nodes,
 * never logged, never stored beyond the open chat (owner decision 2026-12-25).
 */
export const MAX_HELPER_DESCRIPTION = 301;
export const MAX_HELPER_PROMPT = 20001;
export const MAX_HELPER_ANSWER = 50001;
/** A custom agent name the UI will render: chela's own list rule `^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$` (the bridge checks the same). */
export const agentNameOk = (name: unknown): name is string => typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/.test(name);
/** How a helper ended (bridge/src/protocol.rs `HelperStatus`). The UI adds `stopped` (the turn or agent ended first) in its store. */
export const HELPER_STATUSES = ["ok", "error", "timeout", "interrupted", "other"] as const;
export type HelperStatus = (typeof HELPER_STATUSES)[number];

export const TURN_FAILURE_REASONS = ["model_unavailable", "sign_in_required", "usage_limit", "commands_blocked", "network", "claude_not_found", "service_busy", "context_too_long", "claude_code_failed", "unknown"] as const;
export type TurnFailureReason = (typeof TURN_FAILURE_REASONS)[number];
/** A coarse fixed class of a failed turn (bridge/src/protocol.rs `FailureClass`), shown on the generic cards as "Details: <class>". */
export const FAILURE_CLASSES = ["unclassified", "budget", "interrupted", "spawn_failed", "claude_error", "refused", "tool_error", "api_error", "turn_rejected", "init_timeout", "stream_timeout", "claude_exit"] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];
/** chela's own phase report (#481), closed; only `plan` is shown. Anything else a newer bridge sends reads as `other`. */
export const TURN_PHASES = ["plan", "other"] as const;
export type TurnPhase = (typeof TURN_PHASES)[number];

/** Why the agent stopped (bridge/src/protocol.rs `StopReason`): fixed codes, never chela's text (#200). */
export const STOP_REASONS = ["chela_ended", "stdout_closed", "line_too_long", "read_failed", "reader_stopped", "write_failed", "driver_failed"] as const;
/** A stop reason as this UI reads it: a missing, odd or newer reason is `unknown` (the bridge never sends it). */
export type StopReason = (typeof STOP_REASONS)[number] | "unknown";

/**
 * Codes the bridge itself sends in `error` frames (bridge/src/server.rs, lifecycle.rs, session.rs). protocol.test.ts
 * checks each literal code in those files is listed here.
 */
export const BRIDGE_ERROR_CODES = ["agent_stopped", "bad_command", "bad_decision", "confirm_required", "duplicate_approval", "events_lost", "input_rejected", "malformed_approval", "safety_unavailable", "serialize_failed", "stale_approval", "unknown_approval", "write_failed"] as const;
/**
 * `approval_auto_denied.code` values (bridge/src/session.rs). #251: `duplicate_approval`: chela used an approval id
 * again in this session (every id is burned for the session), so the bridge cancelled that request for safety; the
 * store drops the card and any later reply to the id gets `error` `duplicate_approval`. `approval_limit`: the session
 * has seen too many approval ids and denies every new one (fail closed). `approval_unavailable`: no card nonce could
 * be made, so nothing was shown. protocol.test.ts checks these against session.rs both ways.
 */
/**
 * chela#1192: the fixed `approval_resolved.error` when chela withdrew an open request itself (interrupted, timed out or
 * no human). chela's own reason never reaches the UI (`APPROVAL_CANCELLED` in bridge/src/session.rs).
 */
export const APPROVAL_CANCELLED = "approval_cancelled";
export const APPROVAL_AUTO_DENY_CODES = ["no_readable_action", "malformed_approval", "duplicate_approval", "approval_limit", "approval_unavailable"] as const;
export type ApprovalAutoDenyCode = (typeof APPROVAL_AUTO_DENY_CODES)[number];
/** chela's fatal `error.code` values as the bridge forwards them (bridge/src/codes.rs `ERROR_CODES`), plus its `missing`. */
export const CHELA_ERROR_CODES = ["bad_cwd", "bash_unavailable", "compact_blocked", "compact_hook_failed", "compact_interrupted", "compact_noop", "compact_transcript_unavailable", "context_exhausted", "credits_exhausted", "delivery_watchdog_panicked", "delivery_watchdog_spawn_failed", "goal_nudge", "interrupt_token_unavailable", "mcp_init_failed", "memory_mcp_init_failed", "other", "panic", "policy_capability_denied", "policy_waived", "post_compact_context_added", "post_compact_hook_failed", "prompt", "provider_auth", "provider_init", "provider_warning", "result_path", "retry_failed", "sandbox_confinement_downgraded", "sandbox_gh_conflict", "sandbox_unavailable", "server_error", "share_unknown", "signal_thread_dead", "skill_unreadable", "token_expired", "turn_error", "turn_failed", "unknown_skill", "unplanned_edit_warning", "usage", "missing"] as const;
/**
 * The `error.code` values this UI keeps (#200). Anything else, such as an older bridge's raw chela code, reads as
 * `unknown`, so no upstream text reaches `error.unknown`'s `{{code}}`.
 */
export const ERROR_CODES: readonly string[] = [...BRIDGE_ERROR_CODES, ...CHELA_ERROR_CODES];

/** chela's `--sandbox` presets, in the wire spelling (bridge/src/wire/start.rs `SandboxPreset`). */
export const SANDBOX_PRESETS = ["read-only", "workspace-write", "danger-full-access", "allow-all"] as const;
export type SandboxPreset = (typeof SANDBOX_PRESETS)[number];

/**
 * The service a model routes to (bridge/src/models.rs `Provider`), plus `other`: what this UI reads for a
 * missing or newer provider. The bridge never sends `other`.
 */
export const PROVIDERS = ["claude_code", "opencode", "grok", "chatgpt", "openai", "zai", "deepseek", "anthropic", "other"] as const;
export type Provider = (typeof PROVIDERS)[number];

/** bridge/src/models.rs `MAX_MODEL_BYTES`. */
const MODEL_BYTES = 128;
/** ASCII only; no leading `-`, `/` or `@` (flag, absolute path, `@file`). */
const MODEL_ID = /^[A-Za-z0-9._:+][A-Za-z0-9._:/@+-]*$/;

/** The bridge's model id rule (bridge/src/models.rs `check`). */
export function modelIdOk(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= MODEL_BYTES && MODEL_ID.test(id)
    && !id.includes("//") && !id.split("/").includes("..");
}

/** The kinds of tool the bridge names in `tool_started.detail` (bridge/src/tool_detail.rs `ToolKind`). */
export const TOOL_KINDS = ["search", "read", "edit", "command", "web", "web_search", "connector", "skill", "agent", "other"] as const;
export type ToolKind = (typeof TOOL_KINDS)[number];
/** A bounded, display-only summary of a tool call (#467). `subject` is untrusted text: draw it as a text node, never log it. */
export type ToolDetail = { kind: ToolKind; subject?: string; count?: number; added?: number; removed?: number };
/** Why a tool call ended (bridge/src/tool_detail.rs `Failure::code` plus `ok` and `blocked`). An unknown code reads as `error`. */
export const FAILURE_CODES = ["ok", "unknown", "error", "blocked", "exit", "timeout", "interrupted", "signal", "output_limit"] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];
/** The longest command text the bridge sends: 2,000 characters plus a "…" (bridge/src/tool_detail.rs `COMMAND_MAX`). */
export const MAX_COMMAND_TEXT = 2001;
/** bridge/src/tool_detail.rs `SUBJECT_MAX`. */
export const MAX_TOOL_SUBJECT = 200;
const MAX_TOOL_COUNT = 1_000_000;

/** A task's Safety level as the bridge states it (bridge/src/protocol.rs `SafetyLevel`). */
export type SafetyLevel = { sandbox: SandboxPreset; ask: boolean };
/** A change that did not happen: `kept` means chela runs again at the old level, `lost` that nothing is running. */
export const SAFETY_OUTCOMES = ["kept", "lost", "cannot_ask", "ask_unanswered"] as const;
export type SafetyFailure = { level: SafetyLevel; outcome: (typeof SAFETY_OUTCOMES)[number] };

const PROMPT_FATES = ["held", "sent", "not_sent", "unsure", "over_limit"] as const;
export type PromptFate = (typeof PROMPT_FATES)[number];

const PROMPT_FILE_RULES = ["unreadable", "too_large", "unsupported", "too_many_pictures", "model_without_pictures", "secret_content", "secret_scan_unavailable", "needs_update", "gone", "other"] as const;
export type PromptFileFailure = { rule: (typeof PROMPT_FILE_RULES)[number]; index?: number };

export type UiEvent =
  | { type: "turn_started" }
  | { type: "text"; text: string }
  /** A preview of the reply being written (#467): voided by `text_delta_reset`, replaced by the authoritative `text`. */
  | { type: "text_delta"; text: string }
  | { type: "text_delta_reset" }
  /** A tool call the bridge does not show began (#476): the reply's next segment starts, so its deltas stream again. */
  | { type: "reply_continues" }
  /** chela reported its phase (#481); sent just before the `reply_continues` of the same hidden call. */
  | { type: "turn_phase"; phase: TurnPhase }
  | { type: "model_switched"; model: string; provider: Provider }
  | { type: "model_switch_result"; code: ModelSwitchCode; request: string; pictures?: boolean }
  | ({ type: "compact_result" } & CompactResult)
  | ({ type: "steer_result" } & SteerResult)
  /** The chat's goal state (the same object as `task_info.goal`); only sent once the child proved it supports goals. */
  | { type: "goal"; state: "set"; text: string; saved: boolean } | { type: "goal"; state: "none" }
  | ({ type: "goal_result" } & GoalResult)
  /** What chela keeps running in the background (the same object as `task_info.background`). */
  | ({ type: "background" } & BackgroundInfo)
  /** The one answer to a `stop_background`, with that command's request. */
  | ({ type: "background_stop" } & BackgroundStopResult)
  | { type: "thinking"; text: string }
  /** `command`: the full text of a shell command (#476), for the person to open on demand; untrusted text, drawn as a text node, never logged. */
  | { type: "tool_started"; id: string; name: string; detail?: ToolDetail; command?: string }
  | { type: "tool_output"; id: string; lines: string[] }
  /** `code` is a fixed word (see `FAILURE_CODES`; `unknown` is ok but unmarked: chela did not report how a shell command ended), `exit` the exit status 1..255 when it is `exit`: chela's final result text never rides on this frame. */
  | { type: "tool_finished"; id: string; ok: boolean; code: FailureCode; exit?: number }
  /** Sent first in a replay to a socket that attaches mid-turn: how many earlier steps (and failures) the bridge no longer holds rows for. */
  | { type: "earlier_steps"; steps: number; failed: number }
  /**
   * `nonce`: the bridge's unguessable card nonce (#251), echoed in `approval_reply`. `action_masked`: `action` is
   * chela's own masked `action_display`; when false it is chela's raw action text, which the UI shows only because
   * chela >= 1.50.0 denies an ask it cannot show in full (Q1 = A, #260).
   */
  | { type: "approval_asked"; id: string; nonce: string; tool: string; action: string; action_masked: boolean; reason: string }
  | { type: "approval_resolved"; id: string; decision: string; error: string | null }
  | { type: "approval_auto_denied"; id: string; code: string }
  | { type: "turn_ended"; stop_reason: string }
  | { type: "agent_stopped"; reason: StopReason }
  | { type: "activity"; category: ActivityCategory }
  | { type: "turn_failed"; reason: TurnFailureReason; detail?: FailureClass }
  | { type: "diagnostic"; message: string }
  | { type: "approval_status"; waiting: boolean }
  | {
    type: "task_info"; folder: string; sandbox: SandboxPreset | null; model: string | null; provider: Provider;
    /** Active model picture support; absent while unknown. */
    pictures?: boolean;
    /** chela's own counts of folder skills and connected MCP servers (0..MAX_TASK_COUNT), or null: not reported. */
    skills: number | null; connectors: number | null;
    /** The bridge's own fact that chela is kept to the folder (#239); false when missing or not literally true. */
    confined: boolean;
    /**
     * chela's own skill names (chela main, after 1.55; #222): each passed the name check, at most MAX_SKILL_NAMES; `hidden`
     * counts the rest. Absent when chela sent none (an older chela). The Skills screen shows them only behind SHOW_SKILL_NAMES.
     */
    skill_list?: SkillList;
    /**
     * chela's own agents (name, source, the author's one-line description). Third-party text: shown in the window only, kept in
     * memory for the open chat, never logged or stored. Absent when chela sent none.
     */
    agent_list?: AgentList;
    /** chela's instruction layers (#224): fixed kinds and counts, never a path. Absent from an older chela. */
    instructions?: InstructionRow[];
    /** Present (true) only when this bridge answers `skill_info`; an older bridge refuses it, so the UI never sends it then. */
    skill_details?: true;
    /** Present (true) when this chela loads a skill named in a prompt's `skill` (chela >= 1.62.0). Without it the UI sends `/name args` as plain text. */
    skill_prompts?: true;
    /** Present (true) when this chela also loads a per-turn skill on a Claude Code model (chela >= 1.64.0, chela#536). Without it the picker stays off there. */
    skills_on_claude_code?: true;
    /** Present (true) when this task asks before running commands, on a host where that is a setting. */
    ask_commands?: true;
    /** Present (true) when this task was to ask before commands but its chela cannot: nothing may be sent to it while asking is on. */
    ask_unmet?: true;
    /** Present (true) when this task has been at a level that could write: being Read only now does not say it changed nothing. */
    was_writable?: true;
    /** Present when the desktop keeps a safety copy of this open chat (#488): the 32-hex id the chat is saved under when the task closes. */
    history_id?: string;
    /** Present when this task's model can be changed: the model the task was started with. */
    switch_from?: string;
    /** Present (true) when this task's chela is too old to change models. */
    switch_unmet?: true;
    /** Present (true) when the check for that did not work. */
    switch_unchecked?: true;
    /** The `set_model` requests not answered yet, oldest first. */
    switch_pending?: PendingSwitch[];
    can_compact?: true;
    compact_request?: string;
    compact_result?: CompactResult;
    can_steer?: true;
    steer_request?: string;
    steer_result?: SteerResult;
    /** The chat's goal, once a `goal_state` proved support. */
    goal?: GoalInfo;
    goal_request?: string;
    goal_result?: GoalResult;
    /** What chela keeps running in the background, once a `bg_state` proved support. */
    background?: BackgroundInfo;
  }
  /** A chela helper started. `helper` is the bridge's own number; `model` is a syntax-checked id or null. */
  | {
    type: "helper_started"; helper: number; kind: HelperKind; model: string | null;
    /** The id of the `agent` tool step this helper runs for (an id `tool_started` already sent); absent when none was seen. */
    step?: string;
    /** A custom agent's name, only when chela itself listed it. */
    agent?: string;
    /** The model started this helper in the background: its answer goes back to chela, not to the page. */
    background?: true;
    /** What the model asked: for the person's screen only (see MAX_HELPER_DESCRIPTION). */
    description?: string; prompt?: string;
  }
  /** A running helper's counts (chela's, at most one per 2 s): a tool count, the kind of the last tool and chela's elapsed seconds. */
  | { type: "helper_progress"; helper: number; tools: number; last: HelperTool; elapsed_secs: number | null }
  /** The final answer of a helper that finished, for the person's screen only. */
  | { type: "helper_answer"; helper: number; text: string }
  | { type: "helper_ended"; helper: number; status: HelperStatus; duration_secs: number | null }
  | { type: "task_usage"; read: number; written: number; missing: boolean; helpers: boolean; continued: boolean }
  | { type: "changed_files"; files: string[]; more: number; outside: number; unshown: number; unlisted: boolean }
  /**
   * The answer to a `preview` command: the request's own `id`, the listed `path` and exactly one of `text` (at most
   * 64 KiB) or `refused`. `path` is "" when the request named nothing in the list or the task has no preview.
   */
  | { type: "preview"; id: string; path: string; text: string } | { type: "preview"; id: string; path: string; refused: PreviewRefusal }
  /**
   * The answer to a `skill_info` command: the request's own `id` and a fixed `status`. `ok` carries the skill's
   * `description` (plain text, at most 500 characters plus a cut marker); `none`: no readable description; `unavailable`: not
   * readable now. Never a name or a path.
   */
  | { type: "skill_info"; id: string; status: "ok"; description: string } | { type: "skill_info"; id: string; status: "none" | "unavailable" }
  /**
   * The whole Safety state of a task whose level can change (#559): `level` is what the running chela was started with,
   * `pending` waits for the reply to end, `changing` is being made now.
   */
  | { type: "safety"; changeable: boolean; level: SafetyLevel; pending: SafetyLevel | null; changing: SafetyLevel | null; failed: SafetyFailure | null; on_command: boolean; command_left: boolean; ask_before: boolean | null; heard?: number | null }
  /** Disposition of a managed prompt: the socket's receipt number, and the history id of the prompt when supplied. */
  | { type: "managed_prompt_state"; id: number; prompt_id?: string; state: PromptFate }
  | ({ type: "prompt_file_refused"; prompt_id?: string } & PromptFileFailure)
  /** End of the managed task socket's prompt dispositions on explicit close. */
  | { type: "managed_prompt_tail" }
  /**
   * `left_allow_all`: the chat had Allow all before, so a command it started then may still be running.
   * `may_run`: a background command started earlier may still be running, with the access it started with.
   */
  | { type: "safety_changed"; left_allow_all: boolean; may_run: boolean; level: SafetyLevel }
  /** `id` is set only when the error answers a `preview` or `skill_info` command (it is that command's id). */
  | { type: "error"; code: string; id?: string };

/** The longest description the bridge sends, in characters, before its cut marker (bridge/src/skill_info.rs `MAX_DESCRIPTION_CHARS`). */
export const MAX_SKILL_DESCRIPTION = 500;

/** Why a preview was refused (bridge/src/preview.rs `Refusal`): fixed codes, each with its own words in i18n. */
export const PREVIEW_REFUSALS = ["too_large", "binary", "secret", "not_found", "not_listed", "busy", "unavailable"] as const;
export type PreviewRefusal = (typeof PREVIEW_REFUSALS)[number];

/** Where chela found a skill (bridge/src/protocol.rs `SkillSource`); anything else reads as "other". */
export const SKILL_SOURCES = ["project_commands", "project_skills", "other"] as const;
export type SkillSource = (typeof SKILL_SOURCES)[number];
export type SkillList = { items: { name: string; source: SkillSource }[]; hidden: number };

/** Where chela found an agent (bridge/src/protocol.rs `AgentSource`). */
export const AGENT_SOURCES = ["project", "user", "built_in"] as const;
export type AgentSource = (typeof AGENT_SOURCES)[number];
export type AgentList = { items: { name: string; source: AgentSource; description?: string }[]; hidden: number };
/** The most agents kept (bridge/src/start_lists.rs `MAX_AGENTS`). */
export const MAX_AGENT_NAMES = 200;
/** The longest agent description the UI keeps, in characters (the bridge cuts at the same number). */
export const MAX_AGENT_DESCRIPTION = 240;
/** The instruction layers chela reports (bridge/src/protocol.rs `InstructionKind`). */
export const INSTRUCTION_KINDS = ["claude", "codex", "chela", "folder"] as const;
export type InstructionKind = (typeof INSTRUCTION_KINDS)[number];
export type InstructionRow = { kind: InstructionKind; loaded: boolean; file_count: number; deduplicated: boolean };
/** The most skill names kept (bridge/src/start_lists.rs `MAX_SKILLS`). */
export const MAX_SKILL_NAMES = 200;
/** A skill name the UI will render: `^[a-z0-9][a-z0-9:_-]{0,63}$` (the bridge checks the same; the UI checks again). */
export const skillNameOk = (name: unknown): name is string => typeof name === "string" && /^[a-z0-9][a-z0-9:_-]{0,63}$/.test(name);

export const EVENT_TYPES = [
  "turn_started",
  "text",
  "text_delta",
  "text_delta_reset",
  "reply_continues",
  "turn_phase",
  "model_switched",
  "model_switch_result",
  "compact_result",
  "steer_result",
  "goal",
  "goal_result",
  "background",
  "background_stop",
  "thinking",
  "tool_started",
  "tool_output",
  "tool_finished",
  "earlier_steps",
  "approval_asked",
  "approval_resolved",
  "approval_auto_denied",
  "turn_ended",
  "agent_stopped",
  "activity",
  "turn_failed",
  "diagnostic",
  "approval_status",
  "task_info",
  "helper_started",
  "helper_progress",
  "helper_answer",
  "helper_ended",
  "task_usage",
  "changed_files",
  "preview",
  "skill_info",
  "safety",
  "managed_prompt_state",
  "prompt_file_refused",
  "managed_prompt_tail",
  "safety_changed",
  "error",
] as const satisfies readonly UiEvent["type"][];

export const COMMAND_TYPES = ["prompt", "approval_reply", "interrupt", "preview", "skill_info", "set_model", "compact", "set_goal", "stop_background", "steer", "stop_compact", "set_safety", "cancel_safety", "safety_now", "dismiss_safety"] as const satisfies readonly UiCommand["type"][];

type Field = "string" | "string?" | "boolean" | "string|null" | "string[]" | "count" | "count?" | "count|null" | "activity-category" | "turn-failure-reason" | "failure-class?" | "switch-list?" | "compact-result?" | "steer-result?" | "goal-state" | "goal-text?" | "goal-info?" | "goal-result?" | "background-state" | "background-items" | "background-info?" | "turn-phase" | "stop-reason" | "sandbox-preset|null" | "provider-id" | "helper-kind" | "helper-status" | "number|null" | "number|null?" | "skill-list?" | "agent-list?" | "instructions?" | "boolean?" | "tool-detail" | "command?" | "exit?" | "helper-tool" | "helper-text?" | "safety-level" | "safety-level|null" | "boolean|null" | "safety-failure|null" | "prompt-fate";

/** The serialized fields of each `UiEvent` variant (bridge/src/protocol.rs); a frame must carry all of them. */
export const SHAPE: Record<UiEvent["type"], Record<string, Field>> = {
  turn_started: {},
  text: { text: "string" },
  text_delta: { text: "string" },
  text_delta_reset: {},
  reply_continues: {},
  turn_phase: { phase: "turn-phase" },
  model_switched: { model: "string", provider: "provider-id" },
  model_switch_result: { code: "string", request: "string", pictures: "boolean?" },
  compact_result: { code: "string", request: "string", before: "count?", after: "count?" },
  steer_result: { request: "string", code: "string" },
  goal: { state: "goal-state", text: "goal-text?", saved: "boolean?" },
  goal_result: { request: "string", code: "string" },
  background: { state: "background-state", items: "background-items", queued: "count", omitted: "count" },
  background_stop: { request: "string", target: "string", code: "string" },
  thinking: { text: "string" },
  tool_started: { id: "string", name: "string", detail: "tool-detail", command: "command?" },
  tool_output: { id: "string", lines: "string[]" },
  tool_finished: { id: "string", ok: "boolean", code: "string", exit: "exit?" },
  earlier_steps: { steps: "count", failed: "count" },
  approval_asked: { id: "string", nonce: "string", tool: "string", action: "string", action_masked: "boolean", reason: "string" },
  approval_resolved: { id: "string", decision: "string", error: "string|null" },
  approval_auto_denied: { id: "string", code: "string" },
  turn_ended: { stop_reason: "string" },
  agent_stopped: { reason: "stop-reason" },
  activity: { category: "activity-category" },
  turn_failed: { reason: "turn-failure-reason", detail: "failure-class?" },
  diagnostic: { message: "string" },
  approval_status: { waiting: "boolean" },
  task_info: {
    folder: "string", sandbox: "sandbox-preset|null", confined: "boolean", model: "string", provider: "provider-id",
    skills: "count|null", connectors: "count|null", pictures: "boolean?", skill_list: "skill-list?", agent_list: "agent-list?", instructions: "instructions?", skill_details: "boolean?", skill_prompts: "boolean?", skills_on_claude_code: "boolean?", history_id: "string?", ask_commands: "boolean?", ask_unmet: "boolean?", was_writable: "boolean?", switch_from: "string?", switch_unmet: "boolean?", switch_unchecked: "boolean?", switch_pending: "switch-list?", can_compact: "boolean?", compact_request: "string?", compact_result: "compact-result?", can_steer: "boolean?", steer_request: "string?", steer_result: "steer-result?", goal: "goal-info?", goal_request: "string?", goal_result: "goal-result?", background: "background-info?",
  },
  helper_started: { helper: "count", kind: "helper-kind", model: "string", step: "string?", agent: "string?", background: "boolean?", description: "helper-text?", prompt: "helper-text?" },
  helper_progress: { helper: "count", tools: "count", last: "helper-tool", elapsed_secs: "number|null" },
  helper_answer: { helper: "count", text: "string" },
  helper_ended: { helper: "count", status: "helper-status", duration_secs: "number|null" },
  task_usage: { read: "count", written: "count", missing: "boolean", helpers: "boolean", continued: "boolean" },
  changed_files: { files: "string[]", more: "count", outside: "count", unshown: "count", unlisted: "boolean" },
  preview: { id: "string", path: "string", text: "string?", refused: "string?" },
  skill_info: { id: "string", status: "string", description: "string?" },
  safety: { changeable: "boolean", level: "safety-level", pending: "safety-level|null", changing: "safety-level|null", failed: "safety-failure|null", on_command: "boolean", command_left: "boolean", ask_before: "boolean|null", heard: "number|null?" },
  managed_prompt_state: { id: "count", prompt_id: "string?", state: "prompt-fate" },
  prompt_file_refused: { prompt_id: "string?", rule: "string", index: "count?" },
  managed_prompt_tail: {},
  safety_changed: { left_allow_all: "boolean", may_run: "boolean", level: "safety-level" },
  error: { code: "string", id: "string?" },
};

/** The largest skill or connector count the bridge sends (bridge/src/lifecycle.rs `MAX_COUNT`). */
export const MAX_TASK_COUNT = 9999;
/** A `task_info` count: an integer in 0..MAX_TASK_COUNT, else null (missing, odd or out of contract). */
const taskCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TASK_COUNT ? value : null;

// The closed-set fields are projected in classifyEvent before this runs, so they never pass here.
/** An instruction file count, clamped like the bridge's (`start_lists.rs`): a non-negative integer up to MAX_TASK_COUNT; anything else is 0. */
const clampCount = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? Math.min(value, MAX_TASK_COUNT) : 0;

/** The skill list of a `task_info` frame, re-checked: only names that pass `skillNameOk`, a closed source, a capped count. */
function readSkillList(value: unknown): SkillList | null {
  const raw = (value as { items?: unknown; hidden?: unknown } | null | undefined);
  if (typeof raw !== "object" || raw === null || !Array.isArray(raw.items)) return null;
  const items: SkillList["items"] = [];
  let hidden = taskCount(raw.hidden) ?? 0;
  for (const entry of raw.items) {
    const name = (entry as { name?: unknown } | null)?.name;
    if (!skillNameOk(name) || items.length >= MAX_SKILL_NAMES || items.some((i) => i.name === name)) { hidden += 1; continue; }
    const source = SKILL_SOURCES.find((allowed) => allowed === (entry as { source?: unknown }).source) ?? "other";
    items.push({ name, source });
  }
  if (items.length === 0 && hidden === 0) return null;
  return { items, hidden: Math.min(hidden, MAX_TASK_COUNT) };
}

/**
 * Format characters dropped from an agent description (the same list as bridge/src/start_lists.rs `HIDDEN_FORMAT`): zero-width space,
 * direction marks and overrides, invisible operators, deprecated format characters, soft hyphen, byte-order mark. U+200C / U+200D stay.
 */
const HIDDEN_FORMAT = /[\u00AD\u061C\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g;
/** One line of agent description: spaces folded, control and hidden format characters dropped, cut at MAX_AGENT_DESCRIPTION; undefined when empty. */
const cleanAgentDescription = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const folded = value.replace(/[\s\u0085]+/g, " ").replace(/\p{Cc}/gu, "").replace(HIDDEN_FORMAT, "").replace(/ {2,}/g, " ").trim();
  const text = [...folded].slice(0, MAX_AGENT_DESCRIPTION).join("").trim();
  return text === "" ? undefined : text;
};

/** The agent list of a `task_info` frame, re-checked: a name that passes `agentNameOk`, a closed source, a cleaned description, a capped count. */
function readAgentList(value: unknown): AgentList | null {
  const raw = (value as { items?: unknown; hidden?: unknown } | null | undefined);
  if (typeof raw !== "object" || raw === null || !Array.isArray(raw.items)) return null;
  const items: AgentList["items"] = [];
  let hidden = taskCount(raw.hidden) ?? 0;
  for (const entry of raw.items) {
    const row = entry as { name?: unknown; source?: unknown; description?: unknown } | null;
    const source = AGENT_SOURCES.find((allowed) => allowed === row?.source);
    const name = row?.name;
    if (!agentNameOk(name) || !source || items.length >= MAX_AGENT_NAMES || items.some((i) => i.name === name)) { hidden += 1; continue; }
    const description = cleanAgentDescription(row?.description);
    items.push({ name, source, ...(description && { description }) });
  }
  if (items.length === 0 && hidden === 0) return null;
  return { items, hidden: Math.min(hidden, MAX_TASK_COUNT) };
}

/** The instruction rows of a `task_info` frame: a known kind and a literal boolean, a capped count, one row per kind. */
function readInstructions(value: unknown): InstructionRow[] | null {
  if (!Array.isArray(value)) return null;
  const rows: InstructionRow[] = [];
  for (const entry of value) {
    const row = entry as { kind?: unknown; loaded?: unknown; file_count?: unknown; deduplicated?: unknown } | null;
    const kind = INSTRUCTION_KINDS.find((allowed) => allowed === row?.kind);
    if (!kind || typeof row?.loaded !== "boolean" || rows.some((r) => r.kind === kind)) continue;
    rows.push({ kind, loaded: row.loaded, file_count: clampCount(row.file_count), deduplicated: row.deduplicated === true });
  }
  return rows.length > 0 ? rows : null;
}

/** The `detail` of a `tool_started` frame, re-checked field by field; undefined when it is not exactly a contract detail. */
function readToolDetail(value: unknown): ToolDetail | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const kind = TOOL_KINDS.find((allowed) => allowed === raw.kind);
  if (!kind) return undefined;
  const count = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_TOOL_COUNT ? v : v === undefined ? undefined : null);
  const added = count(raw.added), removed = count(raw.removed), files = count(raw.count);
  if (added === null || removed === null || files === null) return undefined;
  const subject = raw.subject;
  if (subject !== undefined && (typeof subject !== "string" || subject.length === 0 || [...subject].length > MAX_TOOL_SUBJECT || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(subject))) return undefined;
  return {
    kind,
    ...(subject !== undefined && { subject }),
    ...(files !== undefined && { count: files }),
    ...(added !== undefined && { added }),
    ...(removed !== undefined && { removed }),
  };
}

/** The longest `helper_started.step` the UI accepts: a chela call id (the bridge keeps at most 256 bytes). */
const MAX_HELPER_STEP_ID = 256;

/**
 * A helper's description, prompt or answer: text with no control or format characters (bidi marks, zero-width spaces) and no line or paragraph
 * separator, except newline, tab and the joiners U+200C / U+200D that Thai and emoji text need (the bridge's rule, bridge/src/helper_text.rs `keep`);
 * cut to `max` characters counted as code points, so a pair of surrogates is never split; undefined when it is not text or is empty.
 */
function readHelperText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => (c === "\n" || c === "\t" || c === "\u200C" || c === "\u200D" ? c : ""));
  if (clean.trim().length === 0) return undefined;
  const points = Array.from(clean);
  return points.length > max ? points.slice(0, max).join("") : clean;
}

/** A `tool_started.command`: 1..MAX_COMMAND_TEXT characters, no control characters but newline and tab; else undefined (the row just does not open). */
function readCommand(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || [...value].length > MAX_COMMAND_TEXT || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value.replace(/[\n\t]/g, ""))) return undefined;
  return value;
}

const requestOk = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(value);
const compactCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function readCompactResult(value: unknown): CompactResult | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { request, code: rawCode, before, after } = value as Record<string, unknown>;
  if (!requestOk(request)) return undefined;
  const code = COMPACT_CODES.find((allowed) => allowed === rawCode) ?? "unknown";
  return { request, code, ...(code === "done" && compactCount(before) && compactCount(after) && { before, after }) };
}

function readSteerResult(value: unknown): SteerResult | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { request, code: rawCode } = value as Record<string, unknown>;
  if (!requestOk(request)) return undefined;
  const code = rawCode === "applied" || rawCode === "returned" ? rawCode : "unknown";
  return { request, code };
}

function readGoalInfo(value: unknown): GoalInfo | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { state, text, saved } = value as Record<string, unknown>;
  if (state === "none") return { state: "none" };
  if (state !== "set" || typeof text !== "string" || typeof saved !== "boolean") return undefined;
  return { state: "set", text, saved };
}

function readGoalResult(value: unknown): GoalResult | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { request, code: rawCode } = value as Record<string, unknown>;
  if (!requestOk(request)) return undefined;
  const code = GOAL_RESULT_CODES.find((allowed) => allowed === rawCode) ?? "unknown";
  return { request, code };
}

function readBackgroundItem(value: unknown): BackgroundItem | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { kind, id, label, started_ms, target, stopping } = value as Record<string, unknown>;
  if (kind !== "agent" && kind !== "monitor") return undefined;
  if (typeof id !== "string" || id.length === 0) return undefined;
  if (typeof label !== "string") return undefined;
  if (typeof started_ms !== "number" || !Number.isSafeInteger(started_ms) || started_ms < 0) return undefined;
  const cleanTarget = typeof target === "string" && target.length > 0 ? target : undefined;
  return { kind, id, label, started_ms, ...(cleanTarget !== undefined && { target: cleanTarget }), ...(stopping === true && { stopping: true as const }) };
}

/** A background state re-checked: closed state, valid items (at most MAX_BACKGROUND_ITEMS), counts. */
function readBackgroundInfo(value: unknown): BackgroundInfo | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { state, items, queued, omitted } = value as Record<string, unknown>;
  if (state !== "ok" && state !== "unavailable") return undefined;
  if (!Array.isArray(items)) return undefined;
  if (typeof queued !== "number" || !Number.isSafeInteger(queued) || queued < 0) return undefined;
  if (typeof omitted !== "number" || !Number.isSafeInteger(omitted) || omitted < 0) return undefined;
  const clean: BackgroundItem[] = [];
  for (const entry of items) {
    if (clean.length >= MAX_BACKGROUND_ITEMS) break;
    const item = readBackgroundItem(entry);
    if (item) clean.push(item);
  }
  return { state, items: clean, queued, omitted };
}

function optionalCompactResult(value: unknown) {
  const compact_result = readCompactResult(value);
  return compact_result ? { compact_result } : {};
}

/** `task_info.switch_pending`: only entries with a request and a model that passes the id rule. */
const readPending = (value: unknown[]): PendingSwitch[] => value.flatMap((item) => {
  const { request, model } = (item ?? {}) as Partial<Record<string, unknown>>;
  return typeof request === "string" && modelIdOk(model) ? [{ request, model }] : [];
});

/** A `SafetyLevel` re-checked: a known preset and a literal boolean, else undefined. */
function readSafetyLevel(value: unknown): SafetyLevel | undefined {
  const raw = value as { sandbox?: unknown; ask?: unknown } | null | undefined;
  const sandbox = SANDBOX_PRESETS.find((allowed) => allowed === raw?.sandbox);
  return sandbox && typeof raw?.ask === "boolean" ? { sandbox, ask: raw.ask } : undefined;
}
/** null stays null; anything else that is not a level is undefined (the frame is then malformed). */
const readOptionalLevel = (value: unknown) => (value === null ? null : readSafetyLevel(value));
function readSafetyFailure(value: unknown): SafetyFailure | null | undefined {
  if (value === null) return null;
  const raw = value as { level?: unknown; outcome?: unknown } | undefined;
  const level = readSafetyLevel(raw?.level);
  const outcome = SAFETY_OUTCOMES.find((allowed) => allowed === raw?.outcome);
  return level && outcome ? { level, outcome } : undefined;
}

/** A `tool_finished.exit`: an integer 1..255, else undefined. */
const readExit = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 255 ? value : undefined;

const fieldOk = (value: unknown, field: Field) => {
  // Read by `readSkillList` / `readInstructions` in `classifyInner`, never through this check.
  // `tool-detail` is read by `readToolDetail`: a bad or missing one fails closed to a name-only step.
  // `provider-id` of a `model_switched` is read in `classifyInner` (an odd one reads as "other").
  if (field === "skill-list?" || field === "agent-list?" || field === "instructions?" || field === "tool-detail" || field === "provider-id" || field === "command?" || field === "exit?" || field === "failure-class?" || field === "switch-list?" || field === "helper-tool" || field === "helper-text?") return true;
  if (field === "prompt-fate") return PROMPT_FATES.some((fate) => fate === value);
  if (field === "safety-level") return readSafetyLevel(value) !== undefined;
  if (field === "safety-level|null") return readOptionalLevel(value) !== undefined;
  if (field === "boolean|null") return value === null || typeof value === "boolean";
  if (field === "safety-failure|null") return readSafetyFailure(value) !== undefined;
  if (field === "boolean?") return value === undefined || typeof value === "boolean";
  if (field === "string?") return value === undefined || typeof value === "string";
  if (field === "string|null") return value === null || typeof value === "string";
  if (field === "number|null") return value === null || typeof value === "number";
  // Absent from a bridge older than the page.
  if (field === "number|null?") return value === undefined || value === null || typeof value === "number";
  if (field === "string[]") return Array.isArray(value) && value.every((item) => typeof item === "string");
  // A non-negative integer JavaScript can represent exactly.
  if (field === "count?") return value === undefined || compactCount(value);
  if (field === "goal-state") return value === "set" || value === "none";
  if (field === "goal-text?" || field === "goal-info?" || field === "goal-result?") return true;
  if (field === "background-state") return value === "ok" || value === "unavailable";
  if (field === "background-items" || field === "background-info?") return true;
  if (field === "compact-result?") return value === undefined || readCompactResult(value) !== undefined;
  if (field === "steer-result?") return value === undefined || readSteerResult(value) !== undefined;
  if (field === "count") return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  return typeof value === field;
};

/**
 * How a text frame reads. `unknown-type` is a well-formed object with a string `type` this UI does not
 * know (a newer bridge): benign. `ignored-activity` carries only a fixed reason for rejection.
 * `malformed` is unreadable or violates the shape of another known event: a turn update may have
 * been lost. None of these dispositions carries the frame's content.
 */
export type Classified =
  | { kind: "known"; event: UiEvent }
  | { kind: "managed-prompt-queued"; id: number }
  | { kind: "unknown-type" }
  | { kind: "ignored-tool-output" }
  | { kind: "ignored-activity"; reason: "malformed-category" | "unknown-category" }
  | { kind: "malformed"; cause: string; /** A `preview` reply that could not be read, with the id it carries. */ previewId?: string };

/**
 * Any frame that fails validation but carries an `id` shaped like a preview id (1-32 of `[A-Za-z0-9_-]`) is surfaced as
 * unreadable with that id, whatever its type, so the request in flight can be settled and the queue never sticks. Only
 * the id is kept, never any other text of the frame.
 */
export function classifyEvent(raw: string): Classified {
  const c = classifyInner(raw);
  if (c.kind !== "malformed" || c.previewId !== undefined) return c;
  try {
    const id = (JSON.parse(raw) as { id?: unknown } | null)?.id;
    if (typeof id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(id)) return { ...c, previewId: id };
  } catch { /* the cause is already "json" */ }
  return c;
}

function classifyInner(raw: string): Classified {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { kind: "malformed", cause: "json" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { kind: "malformed", cause: "not-object" };
  const record = value as Record<string, unknown>;
  const type = record.type;
  if (typeof type !== "string") return { kind: "malformed", cause: "no-type" };
  if (type === "prompt_file_refused") {
    const promptId = typeof record.prompt_id === "string" && /^[0-9a-f]{32}$/.test(record.prompt_id) ? record.prompt_id : undefined;
    const rule = PROMPT_FILE_RULES.find((known) => known === record.rule) ?? "other";
    const index = record.index;
    return { kind: "known", event: { type, rule, ...(promptId && { prompt_id: promptId }),
      ...(typeof index === "number" && Number.isInteger(index) && index >= 0 && index < 10 && { index }) } };
  }
  if (type === "managed_prompt_queued" && typeof record.id === "number"
    && Number.isInteger(record.id) && record.id > 0 && record.id <= 0xffff_ffff) {
    return { kind: "managed-prompt-queued", id: record.id };
  }
  if (!(EVENT_TYPES as readonly string[]).includes(type)) return { kind: "unknown-type" };
  if (type === "tool_output") {
    const { id, lines } = record;
    const ignored = { kind: "ignored-tool-output" } as const;
    if (typeof id !== "string" || id.length === 0 || id.length > 256 || new TextEncoder().encode(id).length > 256) return ignored;
    if (!Array.isArray(lines) || lines.length < 1 || lines.length > 3) return ignored;
    const clean: string[] = [];
    for (const line of lines) {
      if (typeof line !== "string" || line.length > 602 || !line.trim() || /[\u{16fe4}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Cs}\u2028\u2029\u2800\u303f\u3164\uffa0\ufffc\u{1d159}]/u.test(line.replace(/\t/g, ""))) return ignored;
      const size = [...line].length;
      if (size > 300 && !(size === 301 && line.endsWith("…"))) return ignored;
      clean.push(line);
    }
    return { kind: "known", event: { type, id, lines: clean } };
  }
  // Passive frames must never enter the chat's malformed-frame path. Project only fixed fields.
  if (type === "activity") {
    if (typeof record.category !== "string") return { kind: "ignored-activity", reason: "malformed-category" };
    const category = ACTIVITY_CATEGORIES.find((allowed) => allowed === record.category);
    return category ? { kind: "known", event: { type, category } } : { kind: "ignored-activity", reason: "unknown-category" };
  }
  // A failed turn must still be labelled failed: a missing, odd or newer reason reads as "unknown" (#184).
  if (type === "turn_failed") {
    const reason = TURN_FAILURE_REASONS.find((allowed) => allowed === record.reason) ?? "unknown";
    // The class is kept only if it is one of the fixed words; anything else (a newer bridge's, a stray text) is dropped.
    const detail = FAILURE_CLASSES.find((allowed) => allowed === record.detail);
    return { kind: "known", event: { type, reason, ...(detail && { detail }) } };
  }
  // A phase this UI does not know (a newer bridge) reads as "other": it only ever clears "Planning…" (#481).
  if (type === "turn_phase") {
    const phase = TURN_PHASES.find((allowed) => allowed === record.phase) ?? "other";
    return { kind: "known", event: { type, phase } };
  }
  // `goal` carries the same object as `task_info.goal`: state set with text and saved, or none.
  if (type === "goal") {
    const goal = readGoalInfo(record);
    if (!goal) return { kind: "malformed", cause: "goal.state" };
    return { kind: "known", event: goal.state === "set" ? { type: "goal", state: "set", text: goal.text, saved: goal.saved } : { type: "goal", state: "none" } };
  }
  if (type === "goal_result") {
    const result = readGoalResult(record);
    return result ? { kind: "known", event: { type: "goal_result", ...result } } : { kind: "malformed", cause: "goal_result.request" };
  }
  if (type === "background") {
    const info = readBackgroundInfo(record);
    return info ? { kind: "known", event: { type: "background", ...info } } : { kind: "malformed", cause: "background" };
  }
  if (type === "background_stop") {
    const { request, target, code: rawCode } = record;
    if (!requestOk(request) || typeof target !== "string" || target.length === 0) {
      return { kind: "malformed", cause: "background_stop" };
    }
    const code = BACKGROUND_STOP_CODES.find((allowed) => allowed === rawCode) ?? "unknown";
    return { kind: "known", event: { type: "background_stop", request, target, code } };
  }
  // A code this UI does not know (a newer bridge) still answers the request: it reads as "unknown".
  if (type === "model_switch_result") {
    const code = MODEL_SWITCH_CODES.find((allowed) => allowed === record.code) ?? "unknown";
    // Without its request the answer is nobody's: an empty id matches none.
    return { kind: "known", event: { type, code, request: typeof record.request === "string" ? record.request : "",
      ...((code === "switched" || code === "already_active") && typeof record.pictures === "boolean" && { pictures: record.pictures }),
    } };
  }
  if (type === "steer_result") {
    const result = readSteerResult(record);
    return result ? { kind: "known", event: { type, ...result } } : { kind: "malformed", cause: "steer_result" };
  }
  if (type === "compact_result") {
    const result = readCompactResult(record);
    return result ? { kind: "known", event: { type, ...result } } : { kind: "malformed", cause: "compact_result.request" };
  }
  // The agent must still read as stopped: a missing, odd or newer reason reads as "unknown", and only the fixed
  // code is kept (#200).
  if (type === "agent_stopped") {
    const reason = STOP_REASONS.find((allowed) => allowed === record.reason) ?? "unknown";
    return { kind: "known", event: { type, reason } };
  }
  // Read-only task state: the folder must be text; a missing, odd or newer preset reads as none (null), a missing
  // or odd provider as "other", a model that fails the bridge's id rule as none (null): an unchecked string
  // is never rendered. A missing or odd skill or connector count reads as null (an older bridge, item 7).
  if (type === "task_info") {
    if (typeof record.folder !== "string") return { kind: "malformed", cause: "task_info.folder" };
    const sandbox = SANDBOX_PRESETS.find((allowed) => allowed === record.sandbox) ?? null;
    const model = modelIdOk(record.model) ? record.model : null;
    const provider = PROVIDERS.find((allowed) => allowed === record.provider && allowed !== "other") ?? "other";
    const skills = taskCount(record.skills);
    const connectors = taskCount(record.connectors);
    // Fail closed (#239): only the literal `true` says chela is confined; a missing or odd value (an older bridge) is false.
    const confined = record.confined === true;
    // Optional, by presence: an older bridge or chela sends neither, and the key then stays off the event.
    const skillList = readSkillList(record.skill_list);
    const instructions = readInstructions(record.instructions);
    const agentList = readAgentList(record.agent_list);
    const steerResult = readSteerResult(record.steer_result);
    const goal = readGoalInfo(record.goal);
    const goalResult = readGoalResult(record.goal_result);
    const background = readBackgroundInfo(record.background);
    return {
      kind: "known",
      event: {
        type, folder: record.folder, sandbox, model, provider, skills, connectors, confined,
        ...(typeof record.pictures === "boolean" && { pictures: record.pictures }),
        ...(skillList && { skill_list: skillList }), ...(agentList && { agent_list: agentList }), ...(instructions && { instructions }), ...(record.skill_details === true && { skill_details: true as const }), ...(record.skill_prompts === true && { skill_prompts: true as const }), ...(record.skills_on_claude_code === true && { skills_on_claude_code: true as const }), ...(record.ask_commands === true && { ask_commands: true as const }), ...(record.ask_unmet === true && { ask_unmet: true as const }), ...(record.was_writable === true && { was_writable: true as const }),
        ...(modelIdOk(record.switch_from) && { switch_from: record.switch_from }), ...(record.switch_unmet === true && { switch_unmet: true as const }), ...(record.switch_unchecked === true && { switch_unchecked: true as const }),
        ...(Array.isArray(record.switch_pending) && { switch_pending: readPending(record.switch_pending) }),
        ...(record.can_compact === true && { can_compact: true as const }),
        ...(requestOk(record.compact_request) && { compact_request: record.compact_request }),
        ...optionalCompactResult(record.compact_result),
        ...(record.can_steer === true && { can_steer: true as const }),
        ...(requestOk(record.steer_request) && { steer_request: record.steer_request }),
        ...(steerResult && { steer_result: steerResult }),
        ...(goal && { goal }),
        ...(requestOk(record.goal_request) && { goal_request: record.goal_request }),
        ...(goalResult && { goal_result: goalResult }),
        ...(background && { background }),
        ...(typeof record.history_id === "string" && /^[0-9a-f]{32}$/.test(record.history_id) && { history_id: record.history_id }),
      },
    };
  }
  // A helper: only the fixed kind / status survive (an odd or newer one reads as "other"), the model only when it
  // passes the id rule, the duration only when finite and non-negative. Nothing else rides along (#21).
  if (type === "helper_started" || type === "helper_ended") {
    if (typeof record.helper !== "number" || !Number.isSafeInteger(record.helper) || record.helper < 0) return { kind: "malformed", cause: `${type}.helper` };
    if (type === "helper_started") {
      const kind = HELPER_KINDS.find((allowed) => allowed === record.kind) ?? "other";
      const step = typeof record.step === "string" && record.step.length > 0 && record.step.length <= MAX_HELPER_STEP_ID ? record.step : undefined;
      const agent = kind === "custom" && agentNameOk(record.agent) ? record.agent : undefined;
      const description = readHelperText(record.description, MAX_HELPER_DESCRIPTION), prompt = readHelperText(record.prompt, MAX_HELPER_PROMPT);
      return {
        kind: "known",
        event: {
          type, helper: record.helper, kind, model: modelIdOk(record.model) ? record.model : null,
          ...(step !== undefined && { step }), ...(agent !== undefined && { agent }), ...(record.background === true && { background: true as const }), ...(description !== undefined && { description }), ...(prompt !== undefined && { prompt }),
        },
      };
    }
    const status = HELPER_STATUSES.find((allowed) => allowed === record.status) ?? "other";
    const d = record.duration_secs;
    return { kind: "known", event: { type, helper: record.helper, status, duration_secs: typeof d === "number" && Number.isFinite(d) && d >= 0 ? d : null } };
  }
  // A helper's running counts: the count and the id must be numbers, the last tool kind is projected to the fixed set, the elapsed time only when finite.
  if (type === "helper_progress") {
    if (typeof record.helper !== "number" || !Number.isSafeInteger(record.helper) || record.helper < 0) return { kind: "malformed", cause: "helper_progress.helper" };
    if (typeof record.tools !== "number" || !Number.isSafeInteger(record.tools) || record.tools < 0) return { kind: "malformed", cause: "helper_progress.tools" };
    const last = HELPER_TOOLS.find((allowed) => allowed === record.last) ?? "other";
    const e = record.elapsed_secs;
    return { kind: "known", event: { type, helper: record.helper, tools: Math.min(record.tools, MAX_HELPER_TOOLS), last, elapsed_secs: typeof e === "number" && Number.isFinite(e) && e >= 0 ? e : null } };
  }
  if (type === "helper_answer") {
    if (typeof record.helper !== "number" || !Number.isSafeInteger(record.helper) || record.helper < 0) return { kind: "malformed", cause: "helper_answer.helper" };
    if (typeof record.text !== "string") return { kind: "malformed", cause: "helper_answer.text" };
    // Nothing left after cleaning: there is no answer to show, which is not a broken frame.
    const text = readHelperText(record.text, MAX_HELPER_ANSWER);
    return text === undefined ? { kind: "unknown-type" } : { kind: "known", event: { type, helper: record.helper, text } };
  }
  const shape = SHAPE[type as UiEvent["type"]];
  // The cause names a field from the static SHAPE table, never any part of the frame.
  const bad = Object.entries(shape).find(([key, field]) => !fieldOk(record[key], field));
  if (bad) return { kind: "malformed", cause: `${type}.${bad[0]}`, ...(type === "preview" && typeof record.id === "string" && { previewId: record.id }) };
  // #200: only a known code is kept; an older bridge's raw chela code reads as "unknown".
  if (type === "error") {
    const code = ERROR_CODES.find((allowed) => allowed === record.code) ?? "unknown";
    return { kind: "known", event: typeof record.id === "string" ? { type, code, id: record.id } : { type, code } };
  }
  // Safety state: only the fixed fields of each level survive.
  if (type === "safety") {
    return {
      kind: "known",
      event: { type, changeable: record.changeable === true, level: readSafetyLevel(record.level)!, pending: readOptionalLevel(record.pending)!, changing: readOptionalLevel(record.changing)!, failed: readSafetyFailure(record.failed)!, on_command: record.on_command === true, command_left: record.command_left === true, ask_before: typeof record.ask_before === "boolean" ? record.ask_before : null, heard: "heard" in record ? (record.heard as number | null) : undefined },
    };
  }
  if (type === "safety_changed") return { kind: "known", event: { type, left_allow_all: record.left_allow_all === true, may_run: record.may_run === true, level: readSafetyLevel(record.level)! } };
  if (type === "managed_prompt_tail") return { kind: "known", event: { type } };
  if (type === "managed_prompt_state") {
    const promptId = typeof record.prompt_id === "string" && /^[0-9a-f]{32}$/.test(record.prompt_id) ? record.prompt_id : undefined;
    return { kind: "known", event: { type, id: record.id as number, state: record.state as PromptFate, ...(promptId && { prompt_id: promptId }) } };
  }
  // Project to the fixed fields, so an older bridge's `input` never rides along (#200); the detail is re-checked (#467).
  if (type === "tool_started") {
    const { id, name } = record as Extract<UiEvent, { type: "tool_started" }>;
    const detail = readToolDetail(record.detail);
    const command = detail?.kind === "command" ? readCommand(record.command) : undefined;
    return { kind: "known", event: { type, id, name, ...(detail && { detail }), ...(command !== undefined && { command }) } };
  }
  // A finished call is projected to its fixed code: an older bridge's `output` never rides along (#467).
  if (type === "tool_finished") {
    const { id, ok } = record as Extract<UiEvent, { type: "tool_finished" }>;
    const code = FAILURE_CODES.find((allowed) => allowed === record.code) ?? "error";
    const exit = code === "exit" ? readExit(record.exit) : undefined;
    return { kind: "known", event: { type, id, ok, code, ...(exit !== undefined && { exit }) } };
  }
  if (type === "text_delta") return { kind: "known", event: { type, text: (record as { text: string }).text } };
  if (type === "model_switched") return modelIdOk(record.model) ? { kind: "known", event: { type, model: record.model, provider: PROVIDERS.find((allowed) => allowed === record.provider && allowed !== "other") ?? "other" } } : { kind: "malformed", cause: "model_switched.model" };
  // An ask: project to the fixed fields, so nothing else chela sent rides along into the store.
  if (type === "approval_asked") {
    const { id, nonce, tool, action, action_masked, reason } = record as Extract<UiEvent, { type: "approval_asked" }>;
    return { kind: "known", event: { type, id, nonce, tool, action, action_masked, reason } };
  }
  if (type === "task_usage") {
    const { read, written, missing, helpers, continued } = record as Extract<UiEvent, { type: "task_usage" }>;
    return { kind: "known", event: { type, read, written, missing, helpers, continued } };
  }
  // Read-only task state (item 5): project to the fixed fields, so nothing else rides along.
  if (type === "changed_files") {
    const { files, more, outside, unshown, unlisted } = record as Extract<UiEvent, { type: "changed_files" }>;
    return { kind: "known", event: { type, files: [...files], more, outside, unshown, unlisted } };
  }
  // A file's text is untrusted content (#214): only the fixed fields are kept. Exactly one of `text` or a known
  // `refused` code; an odd or newer code reads as "unavailable", so no frame text becomes a reason.
  if (type === "preview") {
    const { id, path, text, refused } = record as { id: string; path: string; text?: string; refused?: string };
    // An unreadable reply still names its request when it carries a string id, so that request can be settled.
    const unreadable = (cause: string): Classified => ({ kind: "malformed", cause, ...(typeof id === "string" && { previewId: id }) });
    // An unnamed reply (nothing listed was asked for) can only be a refusal: text with no path is not a contract frame.
    // Both `text` and `refused`, or neither, is not a contract frame: its text is never shown.
    if (text !== undefined && refused !== undefined) return unreadable("preview.both");
    if (typeof text === "string") return path === "" ? unreadable("preview.path") : { kind: "known", event: { type, id, path, text } };
    if (typeof refused !== "string") return unreadable("preview.refused");
    return { kind: "known", event: { type, id, path, refused: PREVIEW_REFUSALS.find((allowed) => allowed === refused) ?? "unavailable" } };
  }
  // A skill's description is third-party text (D2): the fixed fields only, the status from a closed set, the text
  // reduced to what draws as itself and cut. `ok` without text, or text with another status, is not a contract frame.
  if (type === "skill_info") {
    const { id, status, description } = record as { id: string; status: string; description?: string };
    const unreadable = (cause: string): Classified => ({ kind: "malformed", cause, previewId: id });
    if (status === "ok") {
      const text = typeof description === "string" ? cleanDescription(description) : "";
      return text === "" ? unreadable("skill_info.description") : { kind: "known", event: { type, id, status, description: text } };
    }
    if (description !== undefined) return unreadable("skill_info.description");
    return { kind: "known", event: { type, id, status: status === "none" ? "none" : "unavailable" } };
  }
  return { kind: "known", event: value as UiEvent };
}

/** A description as the UI draws it: no control, format (bidi) or line-separator character, one run of spaces, at most 501 characters. */
export function cleanDescription(text: string): string {
  return [...text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "").replace(/ {2,}/g, " ").trim()].slice(0, MAX_SKILL_DESCRIPTION + 1).join("");
}

/** The known event, or null for anything else. */
export function parseEvent(raw: string): UiEvent | null {
  const c = classifyEvent(raw);
  return c.kind === "known" ? c.event : null;
}
