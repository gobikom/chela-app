import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { QUIET } from "./bridge/client";
import { approvalReply, createTaskStore } from "./bridge/store";
import { ACTIVITY_CATEGORIES, APPROVAL_AUTO_DENY_CODES, APPROVAL_CANCELLED, BACKGROUND_STOP_CODES, BRIDGE_ERROR_CODES, CHELA_ERROR_CODES, COMMAND_TYPES, COMPACT_CODES, ERROR_CODES, EVENT_TYPES, FAILURE_CLASSES, FAILURE_CODES, GOAL_RESULT_CODES, MAX_BACKGROUND_ITEMS, MAX_SKILL_NAMES, MAX_TASK_COUNT, PREVIEW_REFUSALS, PROVIDERS, SANDBOX_PRESETS, SHAPE, STOP_REASONS, TURN_FAILURE_REASONS, TURN_PHASES, MODEL_SWITCH_CODES, classifyEvent, cleanDescription, parseEvent, skillNameOk } from "./protocol";

const useStore = createTaskStore();

const rust = readFileSync(resolve(process.cwd(), "../bridge/src/protocol.rs"), "utf8");
const snake = (name: string) => name.replace(/(?<!^)([A-Z])/g, "_$1").toLowerCase();
const variants = (enumName: string) => {
  const body = rust.split(`pub enum ${enumName} {`)[1]?.split(/\n}\n/)[0] ?? "";
  return [...body.matchAll(/^ {4}([A-Z]\w*)\b/gm)].map((m) => snake(m[1]!));
};

const NO_COUNTS = { skills: null, connectors: null, confined: false } as const;

describe("protocol mirror", () => {
  it("lists exactly the Rust UiEvent variants", () => {
    expect([...EVENT_TYPES].sort()).toEqual(variants("UiEvent").sort());
  });
  it("lists exactly the Rust UiCommand variants", () => {
    expect([...COMMAND_TYPES].sort()).toEqual(variants("UiCommand").sort());
  });
  it("builds approval_reply with exactly the Rust ApprovalReply fields, the card nonce included (#251)", () => {
    const body = rust.split("ApprovalReply {")[1]!.split("},")[0]!;
    const fields = [...body.matchAll(/^\s*(\w+): String,/gm)].map((m) => m[1]!);
    expect(fields).toContain("nonce");
    const reply = approvalReply({ approvalNonces: new Map([["a", "n1"]]) }, "a", "once")!;
    expect(Object.keys(reply).filter((k) => k !== "type").sort()).toEqual([...fields].sort());
  });
  it("keeps task_info.skill_prompts only when it is exactly true", () => {
    const info = (extra: object) => parseEvent(JSON.stringify({ type: "task_info", folder: "~/w", sandbox: null, model: "m1", provider: "anthropic", skills: null, connectors: null, confined: false, ...extra }));
    expect(info({ skill_prompts: true })).toMatchObject({ skill_prompts: true });
    for (const odd of [false, "true", 1, null, {}]) expect(info({ skill_prompts: odd })).not.toHaveProperty("skill_prompts");
    expect(info({})).not.toHaveProperty("skill_prompts");
  });
  it("projects only a fixed prompt-file refusal code and a bounded ordinal", () => {
    const prompt_id = "a".repeat(32);
    const event = { type: "prompt_file_refused", prompt_id, rule: "gone", index: 0, path: "/private/path" };
    expect(parseEvent(JSON.stringify(event))).toEqual({ type: "prompt_file_refused", prompt_id, rule: "gone", index: 0 });
    expect(parseEvent(JSON.stringify({ ...event, rule: "/private/path", index: 10 }))).toEqual({ type: "prompt_file_refused", prompt_id, rule: "other" });
  });
  it("drops frames that are not a known event", () => {
    for (const bad of ["", "nope", "[]", "null", '{"type":"frame"}', '{"text":"x"}']) {
      expect(parseEvent(bad)).toBeNull();
    }
    expect(parseEvent('{"type":"text","text":"hi"}')).toEqual({ type: "text", text: "hi" });
  });

  // Field name and type of every UiEvent variant, read from the Rust source. Only the small set of types
  // the wire uses is supported; anything else fails visibly instead of being guessed.
  const WIRE = { "crate::prompt_file_protocol::Refusal": "string", FILE_INDEX: "count?", PromptFate: "prompt-fate", String: "string", "&'static str": "string", bool: "boolean", "Option<String>": "string|null", ActivityCategory: "activity-category", TurnFailureReason: "turn-failure-reason", TurnPhase: "turn-phase", ModelSwitchCode: "string", SteerCode: "string", CompactCode: "string", COMPACT_COUNT: "count?", StopReason: "stop-reason", "Option<SandboxPreset>": "sandbox-preset|null", Provider: "provider-id", "Vec<String>": "string[]", "Vec<OutputLine>": "string[]", u32: "count", u64: "count", "Option<u16>": "count|null", HelperKind: "helper-kind", HelperStatus: "helper-status", "Option<f64>": "number|null", "Option<u64>": "number|null", OPTIONAL: "string?", "Option<SkillList>": "skill-list?", "Option<AgentList>": "agent-list?", "Option<Vec<InstructionRow>>": "instructions?", "Option<bool>": "boolean?", ToolDetail: "tool-detail", "Option<CommandText>": "command?", "Option<u8>": "exit?", "Option<FailureClass>": "failure-class?", u16: "count", HelperTool: "helper-tool", HelperText: "string", "Option<HelperText>": "helper-text?", "Option<AgentName>": "string?", "Vec<PendingSwitch>": "switch-list?", "Option<CompactResult>": "compact-result?", "Option<SteerResult>": "steer-result?", GoalState: "goal-state", GoalResultCode: "string", "Option<GoalText>": "goal-text?", "Option<GoalInfo>": "goal-info?", "Option<GoalResult>": "goal-result?", BackgroundState: "background-state", "Vec<BackgroundItem>": "background-items", BackgroundTarget: "string", BackgroundStopCode: "string", "Option<BackgroundInfo>": "background-info?", SafetyLevel: "safety-level", "Option<SafetyLevel>": "safety-level|null", "Option<SafetyFailure>": "safety-failure|null", AskBefore: "boolean|null", HEARD: "number|null?" } as const;
  const shapeOf = (source: string) => {
    let body = source.split("pub enum UiEvent {")[1]!.split(/\n}\n/)[0]!;
    // The boxed TaskInfo results carry the same wire shape as their unboxed types.
    body = body.replace(/Option<Box<(CompactResult|SteerResult|GoalInfo|GoalResult|BackgroundInfo)>>/g, "Option<$1>").replace(/Option<Box<str>>/g, "Option<String>");
    // The one attribute the wire allows, on the optional fields of `Preview` only: exactly one of text / refused is sent.
    body = body.replace(/^ {4}(?:Preview|SkillInfo|Error) \{[^}]*\},/gm, (block) =>
      block.replace(/#\[serde\(skip_serializing_if = "Option::is_none"\)\]\s*(\w+):\s*Option<(?:String|&'static str)>,/g, "$1: OPTIONAL,"));
    // A serde attribute on a variant or field (rename, skip_serializing_if, ...) changes the wire shape in a way
    // the field regex cannot see: fail visibly so SHAPE and fieldOk get reviewed with it.
    // The same attribute on the two optional lists of `TaskInfo` (#222, #224): sent only when chela reported them; and on its `history_id` (#488): sent only when the desktop keeps a safety copy.
    body = body.replace(/^ {4}TaskInfo \{[^}]*\},/gm, (block) =>
      block.replace(/#\[serde\(skip_serializing_if = "Option::is_none"\)\]\s*(\w+):\s*(Option<SkillList>|Option<AgentList>|Option<Vec<InstructionRow>>|Option<bool>|Option<String>|Option<CompactResult>|Option<SteerResult>|Option<GoalInfo>|Option<GoalResult>|Option<BackgroundInfo>),/g, (_m, name: string, type: string) => (type === "Option<String>" ? `${name}: OPTIONAL,` : `${name}: ${type},`))
        .replace(/#\[serde\(skip_serializing_if = "Vec::is_empty"\)\]\s*(\w+):\s*(Vec<PendingSwitch>),/g, "$1: $2,"));
    // A successful model switch may report native pictures; a refusal or older child omits it.
    body = body.replace(/^ {4}ModelSwitchResult \{[^}]*\},/gm, (block) =>
      block.replace(/#\[serde\(skip_serializing_if = "Option::is_none"\)\]\s*pictures: Option<bool>,/, "pictures: Option<bool>,"));
    // The goal event's optional text and saved flag: sent only with state `set`.
    body = body.replace(/^ {4}Goal \{[^}]*\},/gm, (block) =>
      block.replace(/#\[serde\(skip_serializing_if = "Option::is_none"\)\]\s*(\w+):\s*(Option<GoalText>|Option<bool>),/g, "$1: $2,"));
    // Accept older Safety frames without the request receipt.
    body = body.replace(/^ {4}Safety \{[^}]*\},/gm, (block) => block.replace(/heard: Option<u64>,/, "heard: HEARD,"));
    // The optional `command` of `tool_started` and `exit` of `tool_finished` (#476): sent only for a shell command / an exit failure.
    body = body.replace(/^ {4}(?:ToolStarted|ToolFinished) \{[^}]*\},/gm, (block) =>
      block.replace(/#\[serde\(skip_serializing_if = "Option::is_none"\)\]\s*(\w+):\s*(Option<CommandText>|Option<u8>),/g, "$1: $2,"));
    // The optional `detail` of `turn_failed`: the generic cards' fixed class, sent only for them.
    body = body.replace(/^ {4}TurnFailed \{[^}]*\},/gm, (block) =>
      block.replace(/#\[serde\(skip_serializing_if = "Option::is_none"\)\]\s*(\w+):\s*(Option<FailureClass>),/g, "$1: $2,"));
    // The optional parts of a helper's start (the step it runs for, a listed agent name, what the model asked) and of its progress (elapsed time).
    body = body.replace(/^ {4}HelperStarted \{[^}]*\},/gm, (block) =>
      block.replace(/#\[serde\(skip_serializing_if = "Option::is_none"\)\]\s*(\w+):\s*(Option<String>|Option<AgentName>|Option<HelperText>|Option<bool>),/g, (_m, name: string, type: string) => (type === "Option<String>" ? `${name}: OPTIONAL,` : `${name}: ${type},`)));
    body = body.replace(/^ {4}HelperProgress \{[^}]*\},/gm, (block) =>
      block.replace(/#\[serde\(skip_serializing_if = "Option::is_none"\)\]\s*(\w+):\s*(Option<f64>),/g, "$1: $2,"));
    // Managed prompt dispositions omit the stable id when the sender didn't supply one.
    body = body.replace(/^ {4}ManagedPromptState \{[^}]*\},/gm, (block) =>
      block.replace(/#\[serde\(skip_serializing_if = "Option::is_none"\)\]\s*prompt_id: Option<String>,/, "prompt_id: OPTIONAL,"));
    body = body.replace(/^ {4}PromptFileRefused \{[^}]*\},/gm, (block) => block
      .replace(/#\[serde\(skip_serializing_if = "Option::is_none"\)\]\s*prompt_id: Option<String>,/, "prompt_id: OPTIONAL,")
      .replace(/#\[serde\(skip_serializing_if = "Option::is_none"\)\]\s*index: Option<usize>,/, "index: FILE_INDEX,"));
    // Successful compaction may carry the two counts; otherwise they are absent.
    body = body.replace(/^ {4}CompactResult \{[^}]*\},/gm, (block) =>
      block.replace(/#\[serde\(skip_serializing_if = "Option::is_none"\)\]\s*(before|after): Option<u64>,/g, "$1: COMPACT_COUNT,"));
    // A field that never goes on the wire.
    body = body.replace(/\n\s*#\[serde\(skip\)\]\s*\n\s*\w+: \w+,/g, "");
    if (/#\[/.test(body)) throw new Error("serde attribute inside UiEvent changes the wire contract: update SHAPE");
    const out: Record<string, Record<string, string>> = {};
    for (const m of body.matchAll(/^ {4}([A-Z]\w*)(?: \{([^}]*)\})?,/gm)) {
      const fields: Record<string, string> = {};
      for (const f of (m[2] ?? "").matchAll(/^\s*(\w+):\s*([^,\n]+),?\s*$/gm)) {
        const wire = WIRE[f[2]!.trim() as keyof typeof WIRE];
        if (!wire) throw new Error(`unsupported Rust field type ${f[2]} in ${m[1]}.${f[1]}`);
        fields[f[1]!] = wire;
      }
      out[snake(m[1]!)] = fields;
    }
    return out;
  };
  const sample = { string: "x", boolean: true, "string|null": null, "activity-category": "upstream_warning", "turn-failure-reason": "unknown", "turn-phase": "plan", "stop-reason": "chela_ended", "sandbox-preset|null": "workspace-write", "provider-id": "chatgpt", "string[]": ["x"], count: 0, "count?": 0, "count|null": 0, "string?": "x", "helper-tool": "search", "helper-text?": "x", "helper-kind": "fork", "helper-status": "ok", "number|null": 1.5, "skill-list?": { items: [{ name: "a", source: "other" }], hidden: 0 }, "agent-list?": { items: [{ name: "a", source: "user" }], hidden: 0 }, "instructions?": [{ kind: "folder", loaded: true, file_count: 1 }], "boolean?": true, "tool-detail": { kind: "read", subject: "a" }, "command?": "ls", "exit?": 2, "failure-class?": "api_error", "switch-list?": [{ request: "r1", model: "gpt-6.2" }], "compact-result?": { request: "r1", code: "done" }, "steer-result?": { request: "r1", code: "applied" }, "goal-state": "set", "goal-text?": "x", "goal-info?": { state: "set", text: "x", saved: true }, "goal-result?": { request: "r1", code: "done" }, "background-state": "ok", "background-items": [{ kind: "monitor", id: "m1", label: "x", started_ms: 1 }], "background-info?": { state: "ok", items: [], queued: 0, omitted: 0 }, "safety-level": { sandbox: "read-only", ask: false }, "safety-level|null": null, "safety-failure|null": null, "number|null?": 1, "boolean|null": null, "prompt-fate": "held" } as const;

  it("projects the managed tail and reads a prompt fate with or without its stable id", () => {
    const prompt_id = "a".repeat(32);
    const fate = { type: "managed_prompt_state", id: 1, state: "not_sent" };
    expect(parseEvent(JSON.stringify({ ...fate, prompt_id, extra: "ignored" }))).toEqual({ ...fate, prompt_id });
    expect(parseEvent(JSON.stringify(fate))).toEqual(fate);
    expect(classifyEvent(JSON.stringify({ ...fate, prompt_id: 1 }))).toEqual({ kind: "malformed", cause: "managed_prompt_state.prompt_id" });
    expect(parseEvent('{"type":"managed_prompt_tail","extra":"ignored"}')).toEqual({ type: "managed_prompt_tail" });
  });

  it("mirrors the Rust activity categories and projects away arbitrary fields", () => {
    expect([...ACTIVITY_CATEGORIES].sort()).toEqual(variants("ActivityCategory").sort());
    for (const category of ACTIVITY_CATEGORIES) {
      expect(parseEvent(JSON.stringify({ type: "activity", category, message: "SYNTHETIC_TOKEN && echo marker" })))
        .toEqual({ type: "activity", category });
    }
    for (const category of [undefined, null, 4, { detail: "SYNTHETIC_TOKEN" }]) {
      expect(classifyEvent(JSON.stringify({ type: "activity", category }))).toEqual({ kind: "ignored-activity", reason: "malformed-category" });
    }
    for (const category of ["__proto__", "SYNTHETIC_TOKEN && echo marker"]) {
      expect(classifyEvent(JSON.stringify({ type: "activity", category }))).toEqual({ kind: "ignored-activity", reason: "unknown-category" });
    }
  });

  it("mirrors the Rust turn failure reasons and projects away other fields", () => {
    expect([...TURN_FAILURE_REASONS].sort()).toEqual(variants("TurnFailureReason").sort());
    for (const reason of TURN_FAILURE_REASONS) {
      const frame = { type: "turn_failed", reason, message: "SYNTHETIC_TOKEN /Users/someone", detail: "https://example.invalid" };
      expect(classifyEvent(JSON.stringify(frame))).toEqual({ kind: "known", event: { type: "turn_failed", reason } });
    }
    // B10: a missing, mistyped or newer reason still labels the turn failed, never the malformed-frame path.
    for (const reason of [undefined, null, 4, "__proto__", "future_reason", { detail: "SYNTHETIC_TOKEN" }]) {
      expect(classifyEvent(JSON.stringify({ type: "turn_failed", reason })))
        .toEqual({ kind: "known", event: { type: "turn_failed", reason: "unknown" } });
    }
  });

  it("mirrors the Rust failure classes and keeps only a fixed one", () => {
    expect([...FAILURE_CLASSES].sort()).toEqual(variants("FailureClass").sort());
    for (const detail of FAILURE_CLASSES) {
      expect(classifyEvent(JSON.stringify({ type: "turn_failed", reason: "unknown", detail })))
        .toEqual({ kind: "known", event: { type: "turn_failed", reason: "unknown", detail } });
    }
    for (const detail of [undefined, null, 4, "__proto__", "Claude_Exit", "SYNTHETIC_TOKEN /Users/someone", { a: 1 }]) {
      expect(classifyEvent(JSON.stringify({ type: "turn_failed", reason: "unknown", detail })))
        .toEqual({ kind: "known", event: { type: "turn_failed", reason: "unknown" } });
    }
  });

  it("mirrors the Rust turn phases and projects anything else to other (#481)", () => {
    expect([...TURN_PHASES].sort()).toEqual(variants("TurnPhase").sort());
    for (const phase of TURN_PHASES) {
      expect(classifyEvent(JSON.stringify({ type: "turn_phase", phase, text: "SYNTHETIC_TOKEN" }))).toEqual({ kind: "known", event: { type: "turn_phase", phase } });
    }
    for (const phase of [undefined, null, 4, "__proto__", "SYNTHETIC_TOKEN /Users/someone", { detail: "x" }]) {
      expect(classifyEvent(JSON.stringify({ type: "turn_phase", phase }))).toEqual({ kind: "known", event: { type: "turn_phase", phase: "other" } });
    }
  });

  it("keeps only authoritative picture capability values", () => {
    const info = (pictures: unknown) => parseEvent(JSON.stringify({ type: "task_info", folder: "~/w", pictures }));
    const result = (code: string, pictures: unknown) => parseEvent(JSON.stringify({ type: "model_switch_result", request: "r1", code, pictures }));
    expect(info(true)).toMatchObject({ pictures: true });
    expect(info(false)).toMatchObject({ pictures: false });
    for (const value of [undefined, "true", 1, null]) expect(info(value)).not.toHaveProperty("pictures");
    expect(result("switched", false)).toMatchObject({ pictures: false });
    expect(result("already_active", true)).toMatchObject({ pictures: true });
    expect(result("switched", "true")).not.toHaveProperty("pictures");
    expect(result("build_failed", true)).not.toHaveProperty("pictures");
  });

  it("mirrors the Rust model switch codes and reads anything else as unknown", () => {
    expect([...MODEL_SWITCH_CODES].sort()).toEqual(variants("ModelSwitchCode").sort());
    for (const code of [undefined, null, 4, "__proto__", "SYNTHETIC_TOKEN"]) {
      expect(classifyEvent(JSON.stringify({ type: "model_switch_result", code, text: "SYNTHETIC_TOKEN" }))).toEqual({ kind: "known", event: { type: "model_switch_result", code: "unknown", request: "" } });
    }
  });

  it("mirrors compact codes and projects no reply text or invalid token counts", () => {
    expect([...COMPACT_CODES].sort()).toEqual(variants("CompactCode").sort());
    const read = (code: string, after: unknown) => parseEvent(JSON.stringify({ type: "compact_result", request: "r1", code, before: 100, after, lines: ["not forwarded"] }));
    expect(read("done", 0)).toEqual({ type: "compact_result", request: "r1", code: "done", before: 100, after: 0 });
    for (const bad of [-1, 1.5, "50", Number.MAX_SAFE_INTEGER + 1]) expect(read("done", bad)).toEqual({ type: "compact_result", request: "r1", code: "done" });
    expect(read("new-code", 50)).toEqual({ type: "compact_result", request: "r1", code: "unknown" });
  });

  it("projects a task_info compact result even if the replacement child has no capability", () => {
    const read = (compact_result: unknown) => parseEvent(JSON.stringify({ type: "task_info", folder: "~/a", compact_result }));
    expect(read({ type: "compact_result", request: "r1", code: "done", before: 5, after: 0, lines: ["not forwarded"] }))
      .toMatchObject({ compact_result: { request: "r1", code: "done", before: 5, after: 0 } });
    expect(read({ type: "compact_result", request: "r1", code: "new-code", before: 5, after: 0 })).toEqual({
      type: "task_info", folder: "~/a", sandbox: null, model: null, provider: "other", ...NO_COUNTS,
      compact_result: { request: "r1", code: "unknown" },
    });
    const invalidCounts = read({ request: "r1", code: "done", before: 5, after: -1 });
    expect(invalidCounts?.type === "task_info" && invalidCounts.compact_result).toEqual({ request: "r1", code: "done" });
    for (const value of [null, [], {}, { request: "a b", code: "done" }, { request: 1, code: "done" }]) {
      expect(read(value)).not.toHaveProperty("compact_result");
    }
  });

  it("reads goal states and results, keeping the state object and dropping anything else", () => {
    const set = { type: "goal", state: "set", text: "Sort photos", saved: true, extra: "ignored" };
    expect(parseEvent(JSON.stringify(set))).toEqual({ type: "goal", state: "set", text: "Sort photos", saved: true });
    expect(parseEvent(JSON.stringify({ type: "goal", state: "none", text: "ignored", saved: true }))).toEqual({ type: "goal", state: "none" });
    for (const bad of [
      { type: "goal", state: "set", text: "x" },
      { type: "goal", state: "set", saved: true },
      { type: "goal", state: "set", text: 4, saved: true },
      { type: "goal", state: "other" },
    ]) expect(classifyEvent(JSON.stringify(bad)).kind, JSON.stringify(bad)).toBe("malformed");
    const result = { type: "goal_result", request: "r1", code: "done", lines: ["not forwarded"] };
    expect(parseEvent(JSON.stringify(result))).toEqual({ type: "goal_result", request: "r1", code: "done" });
    expect(parseEvent(JSON.stringify({ ...result, code: "new-code" }))).toEqual({ type: "goal_result", request: "r1", code: "unknown" });
    for (const bad of [{ type: "goal_result", request: "a b", code: "done" }, { type: "goal_result", request: 1, code: "done" }]) {
      expect(classifyEvent(JSON.stringify(bad)).kind).toBe("malformed");
    }
    const info = (extra: object) => parseEvent(JSON.stringify({ type: "task_info", folder: "~/a", ...extra }));
    expect(info({ goal: { state: "set", text: "go", saved: false }, goal_request: "r1", goal_result: { request: "r0", code: "refused" }, extra: "ignored" }))
      .toMatchObject({ type: "task_info", goal: { state: "set", text: "go", saved: false }, goal_request: "r1", goal_result: { request: "r0", code: "refused" } });
    expect(info({ goal: { state: "none" } })).toMatchObject({ goal: { state: "none" } });
    expect(info({ goal: { state: "weird" }, goal_request: "a b", goal_result: { request: "a b", code: "done" } }))
      .toEqual({ type: "task_info", folder: "~/a", sandbox: null, model: null, provider: "other", ...NO_COUNTS });
    expect([...GOAL_RESULT_CODES].sort()).toEqual(variants("GoalResultCode").sort());
  });

  it("reads background lists and stops, keeping only checked fields", () => {
    const event = { type: "background", state: "ok", items: [
      { kind: "monitor", id: "m1", label: "Watch files", started_ms: 100, target: "monitor:session:m1:1", stopping: true },
      { kind: "agent", id: "call-1", label: "", started_ms: 50 },
      { kind: "nope", id: "x", label: "", started_ms: 1 },
      { kind: "monitor", id: "", label: "", started_ms: 1 },
      { kind: "monitor", id: "m2", label: 4, started_ms: 1 },
    ], queued: 2, omitted: 3, lines: ["never forwarded"] };
    expect(parseEvent(JSON.stringify(event))).toEqual({
      type: "background", state: "ok",
      items: [
        { kind: "monitor", id: "m1", label: "Watch files", started_ms: 100, target: "monitor:session:m1:1", stopping: true },
        { kind: "agent", id: "call-1", label: "", started_ms: 50 },
      ], queued: 2, omitted: 3,
    });
    const many = Array.from({ length: MAX_BACKGROUND_ITEMS + 2 }, (_, i) => ({ kind: "monitor", id: `m${i}`, label: "", started_ms: 1 }));
    const capped = parseEvent(JSON.stringify({ type: "background", state: "ok", items: many, queued: 0, omitted: 0 }));
    expect(capped?.type === "background" && capped.items).toHaveLength(MAX_BACKGROUND_ITEMS);
    for (const bad of [
      { type: "background", state: "weird", items: [], queued: 0, omitted: 0 },
      { type: "background", state: "ok", items: {}, queued: 0, omitted: 0 },
      { type: "background", state: "ok", items: [], queued: -1, omitted: 0 },
      { type: "background", state: "ok", items: [] },
    ]) expect(classifyEvent(JSON.stringify(bad)).kind, JSON.stringify(bad)).toBe("malformed");

    expect(parseEvent(JSON.stringify({ type: "background_stop", request: "r1", target: "monitor:session:m1:1", code: "stopping", extra: 1 })))
      .toEqual({ type: "background_stop", request: "r1", target: "monitor:session:m1:1", code: "stopping" });
    expect(parseEvent(JSON.stringify({ type: "background_stop", request: "r1", target: "t", code: "newer" })))
      .toEqual({ type: "background_stop", request: "r1", target: "t", code: "unknown" });
    for (const bad of [
      { type: "background_stop", request: "a b", target: "t", code: "stopping" },
      { type: "background_stop", request: "r1", target: "", code: "stopping" },
      { type: "background_stop", request: "r1", target: 4, code: "stopping" },
    ]) expect(classifyEvent(JSON.stringify(bad)).kind, JSON.stringify(bad)).toBe("malformed");
    expect([...BACKGROUND_STOP_CODES].sort()).toEqual(variants("BackgroundStopCode").sort());

    const info = (extra: object) => parseEvent(JSON.stringify({ type: "task_info", folder: "~/a", ...extra }));
    const background = { state: "ok", items: [{ kind: "monitor", id: "m1", label: "x", started_ms: 1, target: "t" }], queued: 1, omitted: 0 };
    expect(info({ background })).toMatchObject({ type: "task_info", background });
    expect(info({ background: { state: "bad" } })).not.toHaveProperty("background");
  });

  it("reads only fixed reply-only outcomes and never projects the submitted text", () => {
    const steer_result = { request: "r1", code: "applied", text: "private" };
    expect(parseEvent(JSON.stringify({ type: "steer_result", ...steer_result })))
      .toEqual({ type: "steer_result", request: "r1", code: "applied" });
    expect(parseEvent(JSON.stringify({ type: "task_info", folder: "~/a", can_steer: true, steer_result })))
      .toMatchObject({ can_steer: true, steer_result: { request: "r1", code: "applied" } });
    // A newer outcome still answers its request: it reads as "unknown", never a malformed frame.
    expect(parseEvent(JSON.stringify({ type: "steer_result", request: "r1", code: "new" })))
      .toEqual({ type: "steer_result", request: "r1", code: "unknown" });
    expect(parseEvent(JSON.stringify({ type: "task_info", folder: "~/a", steer_result: { request: "r1", code: "new" } })))
      .toMatchObject({ steer_result: { request: "r1", code: "unknown" } });
    expect(parseEvent(JSON.stringify({ type: "task_info", folder: "~/a", can_steer: "true", steer_request: "!" })))
      .not.toHaveProperty("can_steer");
  });

  it("mirrors the Rust stop reasons and keeps only the fixed code (#200)", () => {
    expect([...STOP_REASONS].sort()).toEqual(variants("StopReason").sort());
    for (const reason of STOP_REASONS) {
      const frame = { type: "agent_stopped", reason, message: "ac21_marker /Users/someone", exit: "ac21_marker" };
      expect(classifyEvent(JSON.stringify(frame))).toEqual({ kind: "known", event: { type: "agent_stopped", reason } });
    }
    // The agent must still read as stopped: an older bridge's free text, a missing or a newer reason is "unknown".
    for (const reason of [undefined, null, 4, "__proto__", "chela exited (exit status: 1)", "ac21_marker", { detail: "ac21_marker" }]) {
      const classified = classifyEvent(JSON.stringify({ type: "agent_stopped", reason }));
      expect(classified).toEqual({ kind: "known", event: { type: "agent_stopped", reason: "unknown" } });
      expect(JSON.stringify(classified)).not.toContain("ac21_marker");
    }
  });

  it("mirrors the bridge's chela error codes (bridge/src/codes.rs ERROR_CODES) plus `missing`", () => {
    const codesRs = readFileSync(resolve(process.cwd(), "../bridge/src/codes.rs"), "utf8");
    const list = codesRs.split("const ERROR_CODES: &[&str] = &[")[1]!.split("];")[0]!;
    const rustCodes = [...list.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
    expect(rustCodes.length).toBeGreaterThan(10);
    expect([...CHELA_ERROR_CODES].sort()).toEqual([...rustCodes, "missing"].sort());
  });

  it("lists every code the bridge itself sends in an error frame", () => {
    const sources = ["server.rs", "server/task_routes.rs", "protocol.rs", "lifecycle.rs", "session.rs", "safety.rs"]
      .map((f) => readFileSync(resolve(process.cwd(), `../bridge/src/${f}`), "utf8")).join("\n");
    const literal = [
      /error_json\("([a-z_]+)"\)/g, /\bfail\("([a-z_]+)"\)/g, /\bErr\("([a-z_]+)"\)/g, /map_err\(\|_\| "([a-z_]+)"\)/g,
      /UiEvent::Error \{\s*code: "([a-z_]+)"\.into\(\)/g, /ReplyError::\w+ => "([a-z_]+)"/g,
    ].flatMap((re) => [...sources.matchAll(re)].map((m) => m[1]!));
    expect(literal.length).toBeGreaterThan(5);
    for (const code of literal) expect(ERROR_CODES, code).toContain(code);
    for (const code of BRIDGE_ERROR_CODES) expect(sources, code).toContain(`"${code}"`);
  });

  it("lists every approval_auto_denied code the bridge sends (bridge/src/session.rs), duplicate_approval included (#251)", () => {
    const session = readFileSync(resolve(process.cwd(), "../bridge/src/session.rs"), "utf8");
    const sent = [...session.matchAll(/auto_deny\(\s*\w+,\s*\w+,\s*"([a-z_]+)"/g)].map((m) => m[1]!);
    expect(sent.length).toBeGreaterThan(1);
    for (const code of sent) expect(APPROVAL_AUTO_DENY_CODES, code).toContain(code);
    for (const code of APPROVAL_AUTO_DENY_CODES) expect(session, code).toContain(`"${code}"`);
    expect(session).toMatch(/pub const DUPLICATE_APPROVAL: &str = "duplicate_approval";/);
  });

  it("mirrors the bridge's fixed approval_cancelled resolution code (chela#1192)", () => {
    const session = readFileSync(resolve(process.cwd(), "../bridge/src/session.rs"), "utf8");
    expect(session).toContain(`pub const APPROVAL_CANCELLED: &str = "${APPROVAL_CANCELLED}";`);
  });

  it("keeps only a known error code: an older bridge's raw chela code reads as unknown (#200)", () => {
    for (const code of ERROR_CODES) {
      expect(classifyEvent(JSON.stringify({ type: "error", code, message: "ac21_marker" })))
        .toEqual({ kind: "known", event: { type: "error", code } });
    }
    for (const code of ["ac21_marker", "Usage", "provider_auth\nforged", "__proto__", "", "unknown"]) {
      const classified = classifyEvent(JSON.stringify({ type: "error", code }));
      expect(classified, code).toEqual({ kind: "known", event: { type: "error", code: "unknown" } });
      expect(JSON.stringify(classified)).not.toContain("ac21_marker");
    }
  });

  it("tool_started keeps only its id and name: an older bridge's input never rides along (#200)", () => {
    const old = { type: "tool_started", id: "t1", name: "bash", input: "{\"command\":\"ac21_marker\"}" };
    const classified = classifyEvent(JSON.stringify(old));
    expect(classified).toEqual({ kind: "known", event: { type: "tool_started", id: "t1", name: "bash" } });
    expect(JSON.stringify(classified)).not.toContain("ac21_marker");
  });

  it("tool_started carries a re-checked detail; a bad one falls back to name only (#467)", () => {
    const known = (detail: unknown) => classifyEvent(JSON.stringify({ type: "tool_started", id: "t1", name: "edit_file", detail }));
    const ok = { kind: "edit", subject: "a.md", added: 3, removed: 1 };
    expect(known(ok)).toEqual({ kind: "known", event: { type: "tool_started", id: "t1", name: "edit_file", detail: ok } });
    const nameOnly = { kind: "known", event: { type: "tool_started", id: "t1", name: "edit_file" } };
    for (const bad of [
      { kind: "nope" }, { kind: "edit", added: -1 }, { kind: "edit", added: 1.5 }, { kind: "edit", removed: 2e6 },
      { kind: "read", subject: "x".repeat(201) }, { kind: "read", subject: "" }, { kind: "read", subject: "a\u0007b" },
      { kind: "read", subject: 5 }, "read", null, [], undefined,
    ]) expect(known(bad), JSON.stringify(bad)).toEqual(nameOnly);
    expect(known({ kind: "read", extra: "ac21_marker" })).toEqual({ kind: "known", event: { type: "tool_started", id: "t1", name: "edit_file", detail: { kind: "read" } } });
  });

  it("text_delta, text_delta_reset and model_switched are known events (#467)", () => {
    expect(parseEvent('{"type":"text_delta","text":"hi","x":1}')).toEqual({ type: "text_delta", text: "hi" });
    expect(parseEvent('{"type":"text_delta_reset"}')).toEqual({ type: "text_delta_reset" });
    expect(parseEvent('{"type":"model_switched","model":"gpt-6.2","provider":"openai"}')).toEqual({ type: "model_switched", model: "gpt-6.2", provider: "openai" });
    expect(parseEvent('{"type":"model_switched","model":"gpt-6.2","provider":"nope"}')).toEqual({ type: "model_switched", model: "gpt-6.2", provider: "other" });
    expect(parseEvent('{"type":"tool_finished","id":"t","ok":true,"code":"ok","output":"SECRET"}')).toEqual({ type: "tool_finished", id: "t", ok: true, code: "ok" });
    expect(parseEvent('{"type":"tool_finished","id":"t","ok":false,"code":"whatever"}')).toEqual({ type: "tool_finished", id: "t", ok: false, code: "error" });
    expect(classifyEvent('{"type":"model_switched","model":"../x","provider":"openai"}').kind).toBe("malformed");
    expect(classifyEvent('{"type":"text_delta","text":4}').kind).toBe("malformed");
  });

  it("the contract fixtures' expected UI events carry no tool input and no chela marker (#200)", () => {
    const dir = resolve(process.cwd(), "../contract/fixtures/synthetic");
    for (const name of readdirSync(dir).filter((f) => f.endsWith(".expected.jsonl"))) {
      for (const line of readFileSync(resolve(dir, name), "utf8").split("\n").filter(Boolean)) {
        // #467: no exemption: a tool's input and output reach no frame, whatever field they would ride in.
        // #476: only the `command` field of `tool_started` may carry a command's text (owner decision).
        const frame = Object.fromEntries(Object.entries(JSON.parse(line) as Record<string, unknown>).filter(([k]) => k !== "command"));
        expect(JSON.stringify(frame), name).not.toContain("ac21_marker");
        const classified = classifyEvent(line);
        expect(classified.kind, `${name}: ${line}`).toBe("known");
        if (classified.kind === "known" && classified.event.type === "tool_started") {
          // #476: a shell command's text rides `command`, in this one field and no other.
          const keys = Object.keys(JSON.parse(line)).filter((k) => k !== "command").sort();
          expect(keys, name).toEqual(["detail", "id", "name", "type"]);
        }
      }
    }
  });

  it("reads a command's text and an exit status, and drops a bad one without losing the step (#476)", () => {
    const started = (extra: object, detail: object = { kind: "command", subject: "git" }) => classifyEvent(JSON.stringify({ type: "tool_started", id: "a", name: "bash", detail, ...extra }));
    expect(started({ command: "git status\n  --short" })).toEqual({ kind: "known", event: { type: "tool_started", id: "a", name: "bash", detail: { kind: "command", subject: "git" }, command: "git status\n  --short" } });
    for (const bad of ["", 5, null, "a\u001bb", "x".repeat(2002), "a\u202eb"]) {
      expect(started({ command: bad }), JSON.stringify(bad)).toEqual({ kind: "known", event: { type: "tool_started", id: "a", name: "bash", detail: { kind: "command", subject: "git" } } });
    }
    // Only a command step carries one.
    expect(started({ command: "ls" }, { kind: "read" })).toEqual({ kind: "known", event: { type: "tool_started", id: "a", name: "bash", detail: { kind: "read" } } });
    expect(started({ command: "ls" }, undefined)).toMatchObject({ kind: "known", event: { type: "tool_started" } });
    const finished = (code: unknown, exit?: unknown) => classifyEvent(JSON.stringify({ type: "tool_finished", id: "a", ok: false, code, exit }));
    expect(finished("exit", 2)).toEqual({ kind: "known", event: { type: "tool_finished", id: "a", ok: false, code: "exit", exit: 2 } });
    for (const exit of [0, 256, -1, 1.5, "2", null]) expect(finished("exit", exit), String(exit)).toEqual({ kind: "known", event: { type: "tool_finished", id: "a", ok: false, code: "exit" } });
    expect(finished("timeout", 3)).toEqual({ kind: "known", event: { type: "tool_finished", id: "a", ok: false, code: "timeout" } });
    // An unknown or odd code reads as a plain error; no frame text becomes a code.
    for (const code of ["ac21_marker", "__proto__"]) expect(finished(code)).toEqual({ kind: "known", event: { type: "tool_finished", id: "a", ok: false, code: "error" } });
    for (const code of FAILURE_CODES) expect(finished(code)).toMatchObject({ kind: "known", event: { code } });
  });

  it("every failure code the bridge sends is one this UI knows (bridge/src/tool_detail.rs Failure::code)", () => {
    const rs = readFileSync(resolve(process.cwd(), "../bridge/src/tool_detail.rs"), "utf8");
    const body = rs.split("pub fn code(self)")[1]!.split("\n    }\n")[0]!;
    const sent = [...body.matchAll(/=> "([a-z_]+)"/g)].map((m) => m[1]!);
    expect(sent.length).toBe(7);
    for (const code of sent) expect(FAILURE_CODES, code).toContain(code);
    for (const code of FAILURE_CODES.filter((c) => c !== "ok" && c !== "unknown")) expect(sent, code).toContain(code);
  });

  it("reads a read_files count and rejects an odd one", () => {
    const frame = (count: unknown) => classifyEvent(JSON.stringify({ type: "tool_started", id: "a", name: "read_files", detail: { kind: "read", count } }));
    expect(frame(3)).toEqual({ kind: "known", event: { type: "tool_started", id: "a", name: "read_files", detail: { kind: "read", count: 3 } } });
    for (const count of [-1, 1.5, "3", null]) expect(frame(count)).toEqual({ kind: "known", event: { type: "tool_started", id: "a", name: "read_files" } });
  });

  it("accepts only a bounded, clean tool output snapshot and projects its fields", () => {
    const read = (id: unknown, lines: unknown) => parseEvent(JSON.stringify({ type: "tool_output", id, lines, chunk: "not forwarded" }));
    const lines = ["one\ttwo", "<tag> ภาษาไทย", `${"a".repeat(300)}…`];
    expect(read("t1", lines)).toEqual({ type: "tool_output", id: "t1", lines });
    for (const bad of [undefined, null, "text", [], [true], ["a", "b", "c", "d"], [""], ["\t "], ["no\nnewlines"], ["no\u202Espoof"], ["\x1b[31m"], ["a".repeat(301)]]) {
      expect(read("t1", bad)).toBeNull();
    }
    for (const id of [null, 1, "", "é".repeat(129)]) expect(read(id, ["line"])).toBeNull();
  });

  it("SHAPE equals the Rust field names and types of every UiEvent variant", () => {
    expect(SHAPE).toEqual(shapeOf(rust));
  });
  it("a Rust-only type flip, an added field or an unsupported type is caught", () => {
    const flipped = rust.replace("Text {\n        text: String,", "Text {\n        text: bool,");
    expect(flipped).not.toBe(rust);
    expect(SHAPE).not.toEqual(shapeOf(flipped));
    const added = rust.replace("Text {\n        text: String,", "Text {\n        text: String,\n        extra: String,");
    expect(SHAPE).not.toEqual(shapeOf(added));
    const odd = rust.replace("Text {\n        text: String,", "Text {\n        text: Vec<u8>,");
    expect(() => shapeOf(odd)).toThrow(/unsupported Rust field type/);
    // synthetic rename / skip attributes on the approval shapes, per field and per variant
    const skip = rust.replace("error: Option<String>,", '#[serde(skip_serializing_if = "Option::is_none")]\n        error: Option<String>,');
    const rename = rust.replace("ApprovalAsked {", '#[serde(rename = "ask")]\n    ApprovalAsked {');
    const renameField = rust.replace("        reason: String,\n    },\n    ApprovalResolved", '        #[serde(rename = "why")]\n        reason: String,\n    },\n    ApprovalResolved');
    const renamePromptId = rust.replace("prompt_id: Option<String>,\n        state: PromptFate,", '#[serde(rename = "prompt")]\n        prompt_id: Option<String>,\n        state: PromptFate,');
    for (const changed of [skip, rename, renameField, renamePromptId]) {
      expect(changed).not.toBe(rust);
      expect(() => shapeOf(changed)).toThrow(/serde attribute/);
    }
    expect(() => shapeOf(rust)).not.toThrow();
  });
  it("a full frame of each variant is known and dropping any single field makes it malformed", () => {
    const rustShape = shapeOf(rust);
    for (const type of EVENT_TYPES) {
      // A preview carries exactly one of text or refused (both, or neither, is malformed: tested below), so its full frame has text only.
      // A skill_info of any status but `ok` carries no description, so its full frame has none.
      const fields = type === "preview" || type === "skill_info" ? Object.fromEntries(Object.entries(rustShape[type]!).filter(([k]) => k !== (type === "preview" ? "refused" : "description"))) : rustShape[type]!;
      const frame = (omit?: string) =>
        JSON.stringify({ type, ...Object.fromEntries(Object.entries(fields).filter(([k]) => k !== omit).map(([k, t]) => [k, type === "steer_result" && k === "code" ? "applied" : sample[t as keyof typeof sample]])) });
      expect(classifyEvent(frame()).kind, type).toBe("known");
      for (const f of Object.keys(fields)) {
        const projected = type === "prompt_file_refused" || type === "turn_failed" || type === "turn_phase" || type === "agent_stopped" || (type === "preview" && f === "refused") || (type === "error" && f === "id") || (type === "managed_prompt_state" && f === "prompt_id") || (type === "safety" && f === "heard") || (type === "task_info" && f !== "folder") || (type === "tool_started" && (f === "detail" || f === "command")) || (type === "tool_finished" && f === "exit") || (type === "model_switched" && f === "provider") || type === "model_switch_result" || (type === "compact_result" && f !== "request") || (type === "steer_result" && f !== "request") || (type === "goal_result" && f !== "request") || (type === "background_stop" && f === "code") || type === "helper_started" && f !== "helper" || type === "helper_ended" && f !== "helper" || type === "helper_progress" && (f === "last" || f === "elapsed_secs");
        expect(classifyEvent(frame(f)).kind, `${type} without ${f}`).toBe(type === "activity" ? "ignored-activity" : type === "tool_output" ? "ignored-tool-output" : projected ? "known" : "malformed");
      }
    }
  });
  it("every event type is stored, deliberately quiet, or a deferred approval event", () => {
    const stored = ["turn_started", "text", "text_delta", "text_delta_reset", "reply_continues", "turn_phase", "model_switched", "model_switch_result", "compact_result", "steer_result", "goal", "goal_result", "background", "background_stop", "tool_started", "tool_output", "tool_finished", "earlier_steps", "turn_ended", "agent_stopped", "error", "approval_status", "activity", "turn_failed", "safety", "safety_changed"];
    const deferred = ["approval_asked", "approval_resolved", "approval_auto_denied", // next slice: approval state
      "task_info", // PR 7b: the folder bar
      "managed_prompt_state", "managed_prompt_tail", "prompt_file_refused", // the client settles prompt fates before closing the history snapshot
      "helper_started", "helper_progress", "helper_answer", "helper_ended", // the Helpers card (#344): covered in store.test.ts and Helpers.test.tsx
      "task_usage", // passive model-menu snapshot; also covered in store.test.ts
      "changed_files", // item 5, PR 9b: the Changed files section
      "preview", // #214: the preview pane
      "skill_info"]; // D2: the skill details; covered in store.test.ts and Skills.test.tsx
    const quiet = [...QUIET];
    expect([...stored, ...quiet, ...deferred].sort()).toEqual([...EVENT_TYPES].sort());
    // quiet and deferred events must not change the conversation
    for (const type of [...quiet, ...deferred]) {
      useStore.setState(useStore.getInitialState(), true);
      useStore.getState().apply({ type: "turn_started" });
      const before = useStore.getState();
      const fields = shapeOf(rust)[type]!;
      const event = { type, ...Object.fromEntries(Object.entries(fields).map(([k, t]) => [k, sample[t as keyof typeof sample]])) };
      useStore.getState().apply(event as never);
      const now = useStore.getState();
      expect([type, now.running, now.error, now.messages]).toEqual([type, before.running, before.error, before.messages]);
    }
  });
  it("mirrors the Rust sandbox presets and projects task_info to its fixed fields", () => {
    const rustStart = readFileSync(resolve(process.cwd(), "../bridge/src/wire/start.rs"), "utf8");
    const presets = [...(rustStart.split("pub enum SandboxPreset {")[1]?.split(/\n}\n/)[0] ?? "").matchAll(/^ {4}([A-Z]\w*),/gm)]
      .map((m) => m[1]!.replace(/(?<!^)([A-Z])/g, "-$1").toLowerCase());
    expect([...SANDBOX_PRESETS].sort()).toEqual(presets.sort());
    const m = { model: "glm-5.2", provider: "zai" } as const;
    for (const sandbox of SANDBOX_PRESETS) {
      expect(classifyEvent(JSON.stringify({ type: "task_info", folder: "~/a", sandbox, ...m, extra: "SYNTHETIC_TOKEN" })))
        .toEqual({ kind: "known", event: { type: "task_info", folder: "~/a", sandbox, ...m, ...NO_COUNTS } });
    }
    // No preset, or one this UI does not know (a newer bridge), reads as none: never a malformed frame.
    for (const sandbox of [null, undefined, "full", "__proto__", 3, { x: 1 }]) {
      expect(classifyEvent(JSON.stringify({ type: "task_info", folder: "/w", sandbox, ...m })))
        .toEqual({ kind: "known", event: { type: "task_info", folder: "/w", sandbox: null, ...m, ...NO_COUNTS } });
    }
    for (const folder of [undefined, null, 3, ["/w"]]) {
      expect(classifyEvent(JSON.stringify({ type: "task_info", folder, sandbox: "read-only", ...m })))
        .toEqual({ kind: "malformed", cause: "task_info.folder" });
    }
    // A model that is missing, not text or fails the bridge's id rule reads as none: never rendered unchecked.
    for (const model of [undefined, null, 3, ["glm-5.2"], "", "@file", "-x", "/abs", "a b", "a\u202eb", "modèle",
      "<img src=x>", "SYNTHETIC_TOKEN chela said", "x".repeat(129)]) {
      expect(classifyEvent(JSON.stringify({ type: "task_info", folder: "/w", sandbox: null, model, provider: "zai" })))
        .toEqual({ kind: "known", event: { type: "task_info", folder: "/w", sandbox: null, model: null, provider: "zai", ...NO_COUNTS } });
    }
    for (const model of ["glm-5.2", "agent/claude-sonnet-5", "a@b"]) {
      expect(classifyEvent(JSON.stringify({ type: "task_info", folder: "/w", sandbox: null, model, provider: "zai" })))
        .toMatchObject({ kind: "known", event: { model } });
    }
  });
  it("mirrors the Rust providers and projects an unknown provider to other", () => {
    const models = readFileSync(resolve(process.cwd(), "../bridge/src/models.rs"), "utf8");
    const rustProviders = [...(models.split("pub enum Provider {")[1]?.split(/\n}\n/)[0] ?? "").matchAll(/^ {4}([A-Z]\w*),/gm)]
      .map((match) => snake(match[1]!));
    expect(rustProviders.length).toBeGreaterThan(0);
    expect(PROVIDERS.filter((p) => p !== "other").sort()).toEqual(rustProviders.sort());
    for (const provider of rustProviders) {
      expect(classifyEvent(JSON.stringify({ type: "task_info", folder: "/w", sandbox: null, model: "x", provider })))
        .toMatchObject({ event: { provider } });
    }
    for (const provider of [undefined, null, 3, "other", "__proto__", "future_service", { x: 1 }]) {
      expect(classifyEvent(JSON.stringify({ type: "task_info", folder: "/w", sandbox: null, model: "x", provider })))
        .toEqual({ kind: "known", event: { type: "task_info", folder: "/w", sandbox: null, model: "x", provider: "other", ...NO_COUNTS } });
    }
  });
  it("reads the shared task_info contract fixtures, with and without chela's counts", () => {
    const golden = (name: string) => readFileSync(resolve(process.cwd(), "../contract/fixtures/task", name), "utf8").trim();
    expect(classifyEvent(golden("task_info.json"))).toEqual({
      kind: "known",
      event: {
        type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
        skills: 3, connectors: 0, confined: true,
      },
    });
    expect(classifyEvent(golden("task_info_unconfined.json"))).toMatchObject({ kind: "known", event: { confined: false } });
    expect(classifyEvent(golden("task_info_legacy.json"))).toEqual({
      kind: "known",
      event: { type: "task_info", folder: "/w", sandbox: null, model: "agent/claude-sonnet-5", provider: "claude_code", ...NO_COUNTS },
    });
  });
  it("keeps task_info.skills_on_claude_code only when it is exactly true", () => {
    const info = (extra: object) => parseEvent(JSON.stringify({ type: "task_info", folder: "~/w", sandbox: null, model: "m1", provider: "claude_code", skills: null, connectors: null, confined: false, ...extra }));
    expect(info({ skills_on_claude_code: true })).toMatchObject({ skills_on_claude_code: true });
    for (const odd of [false, "true", 1, null, {}]) expect(info({ skills_on_claude_code: odd })).not.toHaveProperty("skills_on_claude_code");
    expect(info({})).not.toHaveProperty("skills_on_claude_code");
  });
  it("keeps task_info.ask_commands and ask_unmet only when exactly true, from the shared fixture", () => {
    const golden = readFileSync(resolve(process.cwd(), "../contract/fixtures/task/task_info_ask.json"), "utf8").trim();
    expect(classifyEvent(golden)).toMatchObject({ kind: "known", event: { type: "task_info", ask_commands: true } });
    const info = (extra: object) => parseEvent(JSON.stringify({ type: "task_info", folder: "~/w", sandbox: null, model: "m1", provider: "claude_code", skills: null, connectors: null, confined: false, ...extra }));
    for (const key of ["ask_commands", "ask_unmet"] as const) {
      expect(info({ [key]: true })).toMatchObject({ [key]: true });
      for (const odd of [false, "true", 1, null, {}]) expect(info({ [key]: odd })).not.toHaveProperty(key);
    }
  });
  it("reads skills_on_claude_code from the shared fixture", () => {
    const golden = readFileSync(resolve(process.cwd(), "../contract/fixtures/task/task_info_skills_on_claude_code.json"), "utf8").trim();
    expect(classifyEvent(golden)).toMatchObject({ kind: "known", event: { type: "task_info", skill_prompts: true, skills_on_claude_code: true } });
  });
  it("reads skill_prompts from the shared fixture", () => {
    const golden = readFileSync(resolve(process.cwd(), "../contract/fixtures/task/task_info_skill_prompts.json"), "utf8").trim();
    expect(classifyEvent(golden)).toMatchObject({ kind: "known", event: { type: "task_info", skill_details: true, skill_prompts: true } });
    const without = readFileSync(resolve(process.cwd(), "../contract/fixtures/task/task_info_lists.json"), "utf8").trim();
    expect(classifyEvent(without)).toMatchObject({ kind: "known" });
    expect(classifyEvent(without)).not.toMatchObject({ event: { skill_prompts: true } });
  });
  it("re-checks the agent list: bad names and sources are counted, a description is cleaned and cut, markup stays text", () => {
    const frame = (agent_list: unknown) => classifyEvent(JSON.stringify({ type: "task_info", folder: "~/a", sandbox: null, model: "m1", provider: "anthropic", skills: null, connectors: null, agent_list }));
    const list = (agent_list: unknown) => (frame(agent_list) as { event: { agent_list?: unknown } }).event.agent_list;
    expect(list({ items: [
      { name: "My.Agent_2", source: "user", description: "  Reads\n\u202Eonly   <b>x</b>  " },
      { name: "My.Agent_2", source: "project" },
      { name: "a b", source: "project" }, { name: "../x", source: "project" }, { name: "ok", source: "elsewhere" }, { name: 7, source: "user" },
      { name: "plain", source: "built_in", description: 5 },
    ], hidden: 1 })).toEqual({
      items: [{ name: "My.Agent_2", source: "user", description: "Reads only <b>x</b>" }, { name: "plain", source: "built_in" }],
      hidden: 6,
    });
    const long = list({ items: [{ name: "a", source: "user", description: "d".repeat(500) }], hidden: 0 }) as { items: { description: string }[] };
    expect([...long.items[0]!.description]).toHaveLength(240);
    // Joiners (Thai, emoji) stay; zero-width space and direction marks go: the same list as the bridge's.
    expect(list({ items: [{ name: "a", source: "user", description: "a\u200Cb\u200D\u200Bc\u200Ed\u00ADe" }], hidden: 0 })).toEqual({ items: [{ name: "a", source: "user", description: "a\u200Cb\u200Dcde" }], hidden: 0 });
    expect(list({ items: [], hidden: 0 })).toBeUndefined();
    expect(list("x")).toBeUndefined();
    const many = Array.from({ length: 205 }, (_, i) => ({ name: `a${i}`, source: "user" }));
    expect(list({ items: many, hidden: 0 })).toMatchObject({ hidden: 5 });
  });
  it("reads chela's skill names and instruction layers from the shared fixture, only when present (#222, #224)", () => {
    const golden = readFileSync(resolve(process.cwd(), "../contract/fixtures/task/task_info_lists.json"), "utf8").trim();
    expect(classifyEvent(golden)).toEqual({
      kind: "known",
      event: {
        type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
        skills: 3, connectors: 0, confined: true,
        skill_list: { items: [{ name: "review:quick", source: "project_commands" }, { name: "format", source: "project_skills" }], hidden: 1 },
        agent_list: { items: [{ name: "code-reviewer", source: "project", description: "Reviews a change for bugs." }, { name: "general", source: "built_in" }], hidden: 2 },
        instructions: [{ kind: "claude", loaded: true, file_count: 1, deduplicated: false }, { kind: "codex", loaded: false, file_count: 0, deduplicated: true }],
        skill_details: true,
      },
    });
    // An older bridge or chela: neither key is on the event.
    const plain = classifyEvent(readFileSync(resolve(process.cwd(), "../contract/fixtures/task/task_info.json"), "utf8")) as { event: object };
    expect(plain.event).not.toHaveProperty("skill_list");
    expect(plain.event).not.toHaveProperty("agent_list");
    expect(plain.event).not.toHaveProperty("skill_details");
    expect(plain.event).not.toHaveProperty("instructions");
  });
  it("checks skill names and instruction rows again, and keeps no other text", () => {
    const base = { type: "task_info", folder: "/w", sandbox: null, model: "x", provider: "zai" };
    const read = (extra: object) => (classifyEvent(JSON.stringify({ ...base, ...extra })) as { event: { skill_list?: unknown; instructions?: unknown } }).event;
    const bad = ["Upper", "-x", "a b", "../x", "", "a".repeat(65), "ünï", 7, null, { name: "x" }];
    const items = [{ name: "ok", source: "weird", path: "/secret" }, { name: "ok", source: "project_skills" }, ...bad.map((name) => ({ name, source: "project_skills" })), null, "x"];
    expect(read({ skill_list: { items, hidden: 2, path: "/secret" } }).skill_list).toEqual({ items: [{ name: "ok", source: "other" }], hidden: 2 + 1 + bad.length + 2 });
    expect(read({ skill_list: { items: [], hidden: 0 } })).not.toHaveProperty("skill_list");
    for (const odd of ["x", 4, null, [], { items: "x" }, { hidden: 3 }]) expect(read({ skill_list: odd })).not.toHaveProperty("skill_list");
    const many = Array.from({ length: MAX_SKILL_NAMES + 3 }, (_, i) => ({ name: `s${i}`, source: "project_skills" }));
    const capped = read({ skill_list: { items: many, hidden: 0 } }).skill_list as { items: unknown[]; hidden: number };
    expect([capped.items.length, capped.hidden]).toEqual([MAX_SKILL_NAMES, 3]);
    const rows = [
      { kind: "folder", loaded: true, file_count: 2, path: "/secret" }, { kind: "folder", loaded: false, file_count: 1 },
      { kind: "weird", loaded: true, file_count: 1 }, { kind: "claude", loaded: "yes", file_count: 1 },
      { kind: "chela", loaded: true, file_count: -1 }, { kind: "codex", loaded: true, file_count: 70000, deduplicated: "yes" }, { kind: "claude", loaded: true, file_count: 1.5 }, null, 5,
    ];
    expect(read({ instructions: rows }).instructions).toEqual([
      { kind: "folder", loaded: true, file_count: 2, deduplicated: false },
      { kind: "chela", loaded: true, file_count: 0, deduplicated: false },
      // One policy with the bridge: clamp to the cap; a negative or fractional count reads as 0.
      { kind: "codex", loaded: true, file_count: MAX_TASK_COUNT, deduplicated: false },
      { kind: "claude", loaded: true, file_count: 0, deduplicated: false },
    ]);
    expect(JSON.stringify(read({ skill_list: { items, hidden: 0 }, instructions: rows }))).not.toContain("secret");
    for (const odd of ["x", 4, null, [], {}, [{ kind: "weird", loaded: true }]]) expect(read({ instructions: odd })).not.toHaveProperty("instructions");
  });
  it("reads confined only when it is literally true (fail closed, older bridge included)", () => {
    const base = { type: "task_info", folder: "/w", sandbox: "workspace-write", model: "x", provider: "zai" };
    const confined = (extra: object) => (classifyEvent(JSON.stringify({ ...base, ...extra })) as { event: { confined: boolean } }).event.confined;
    expect(confined({ confined: true })).toBe(true);
    expect(confined({ confined: false })).toBe(false);
    expect(confined({})).toBe(false);
    for (const odd of ["yes", "true", 1, null, [true], { v: true }]) expect(confined({ confined: odd })).toBe(false);
    expect(classifyEvent(JSON.stringify({ ...base, confined: "yes" })).kind).toBe("known");
  });
  it("mirrors the bridge's count cap and projects a skill or connector count to an integer or null", () => {
    const lifecycle = readFileSync(resolve(process.cwd(), "../bridge/src/lifecycle.rs"), "utf8");
    expect(lifecycle).toContain(`pub(crate) const MAX_COUNT: u16 = ${MAX_TASK_COUNT};`);
    const base = { type: "task_info", folder: "/w", sandbox: null, model: "x", provider: "zai" };
    for (const count of [0, 1, 3, MAX_TASK_COUNT]) {
      expect(classifyEvent(JSON.stringify({ ...base, skills: count, connectors: count })))
        .toMatchObject({ kind: "known", event: { skills: count, connectors: count } });
    }
    // Missing, odd or out of contract: null, never a malformed frame and never text.
    for (const count of [undefined, null, -1, 1.5, MAX_TASK_COUNT + 1, Number.MAX_SAFE_INTEGER + 2, "3", true, [3], { n: 3 }]) {
      expect(classifyEvent(JSON.stringify({ ...base, skills: count, connectors: count })))
        .toEqual({ kind: "known", event: { ...base, ...NO_COUNTS } });
    }
    expect(classifyEvent(JSON.stringify({ ...base, skills: 2, connectors: "SYNTHETIC_TOKEN" })))
      .toMatchObject({ kind: "known", event: { skills: 2, connectors: null } });
  });
  it("projects task usage and rejects counts outside the safe integer range", () => {
    const event = { type: "task_usage", read: Number.MAX_SAFE_INTEGER, written: 0, missing: true, helpers: false, continued: true };
    expect(parseEvent(JSON.stringify({ ...event, input_tokens: 123, price: 42 }))).toEqual(event);
    for (const read of [-1, 1.5, "2", null, Number.MAX_SAFE_INTEGER + 1]) {
      expect(classifyEvent(JSON.stringify({ ...event, read }))).toEqual({ kind: "malformed", cause: "task_usage.read" });
    }
  });

  it("reads the shared changed_files contract fixture", () => {
    const golden = readFileSync(resolve(process.cwd(), "../contract/fixtures/task/changed_files.json"), "utf8").trim();
    expect(classifyEvent(golden)).toEqual({
      kind: "known",
      event: { type: "changed_files", files: ["notes/todo.md", "report.docx"], more: 12, outside: 1, unshown: 2, unlisted: true },
    });
    // The tracker snapshots shared with bridge/tests/changes.rs read as known frames too.
    for (const name of ["file_tools", "interleaved", "unlisted"]) {
      const frame = readFileSync(resolve(process.cwd(), `../contract/fixtures/changes/${name}.expected.json`), "utf8").trim();
      expect(classifyEvent(frame).kind, name).toBe("known");
    }
  });
  it("checks changed_files counts and paths and projects away other fields", () => {
    const ok = { type: "changed_files", files: ["a.txt"], more: 0, outside: 3, unshown: 0, unlisted: false };
    expect(classifyEvent(JSON.stringify({ ...ok, extra: "SYNTHETIC_TOKEN", path: "/Users/someone" })))
      .toEqual({ kind: "known", event: ok });
    for (const files of [null, "a.txt", [1], ["a", null], { 0: "a" }]) {
      expect(classifyEvent(JSON.stringify({ ...ok, files }))).toEqual({ kind: "malformed", cause: "changed_files.files" });
    }
    for (const more of [-1, 1.5, "1", null, 2 ** 53]) {
      expect(classifyEvent(JSON.stringify({ ...ok, more }))).toEqual({ kind: "malformed", cause: "changed_files.more" });
    }
    expect(classifyEvent(JSON.stringify({ ...ok, unlisted: "yes" }))).toEqual({ kind: "malformed", cause: "changed_files.unlisted" });
  });
  it("tells an unknown type from a malformed frame", () => {
    expect(classifyEvent('{"type":"future_thing","x":1}')).toEqual({ kind: "unknown-type" });
    for (const bad of ["{not json", "", "[]", "null", "7", '"text"', '{"text":"x"}', '{"type":3}', '{"type":null}']) {
      expect(classifyEvent(bad)).toMatchObject({ kind: "malformed" });
    }
    expect(classifyEvent('{"type":"turn_started"}')).toEqual({ kind: "known", event: { type: "turn_started" } });
  });
  it("never carries the frame's content in a non-known result", () => {
    expect(JSON.stringify(classifyEvent('{"type":"secret-type-name"}'))).not.toContain("secret");
  });
  it.each([
    '{"type":"text"}',
    '{"type":"text","text":5}',
    '{"type":"thinking","text":null}',
    '{"type":"tool_started","id":"1"}',
    '{"type":"tool_finished","id":"1","ok":"yes","code":"ok"}',
    '{"type":"approval_asked","id":"1","nonce":"n1","tool":"t","action":"a","action_masked":true}',
    '{"type":"approval_asked","id":"1","nonce":"n1","tool":"t","action":"a","reason":"r"}',
    '{"type":"approval_asked","id":"1","nonce":"n1","tool":"t","action":"a","action_masked":"yes","reason":"r"}',
    '{"type":"approval_resolved","id":"1","decision":"allow"}',
    '{"type":"approval_resolved","id":"1","decision":"allow","error":3}',
    '{"type":"approval_auto_denied","id":1,"code":"c"}',
    '{"type":"turn_ended"}',
    '{"type":"diagnostic"}',
    '{"type":"error","code":{}}',
  ])("a known type with missing or mistyped fields is malformed: %s", (bad) => {
    expect(classifyEvent(bad)).toMatchObject({ kind: "malformed" });
  });
  it.each([
    '{"type":"tool_started","id":"1","name":"n"}',
    '{"type":"tool_started","id":"1","name":"n","input":"i"}',
    '{"type":"tool_finished","id":"1","ok":false,"code":"ok"}',
    '{"type":"approval_asked","id":"1","nonce":"n1","tool":"t","action":"a","action_masked":false,"reason":"r"}',
    '{"type":"approval_resolved","id":"1","decision":"allow","error":null}',
    '{"type":"approval_resolved","id":"1","decision":"deny","error":"why"}',
    '{"type":"approval_auto_denied","id":"1","code":"malformed_approval"}',
    '{"type":"turn_ended","stop_reason":"done","extra":1}',
  ])("accepts the real serialized shape: %s", (good) => {
    expect(classifyEvent(good).kind).toBe("known");
  });
});

describe("preview frames (#214)", () => {
  const fixture = (name: string) => readFileSync(resolve(process.cwd(), "../contract/fixtures/task", name), "utf8").trim();
  it("reads the shared preview contract fixtures, ids included", () => {
    expect(classifyEvent(fixture("preview_ok.json"))).toEqual({ kind: "known", event: { type: "preview", id: "r1", path: "notes/todo.md", text: "# Todo\n- one\n" } });
    expect(classifyEvent(fixture("preview_refused.json"))).toEqual({ kind: "known", event: { type: "preview", id: "r2", path: ".env", refused: "secret" } });
  });
  it("sends the command the bridge's fixture holds, with an id the bridge accepts", () => {
    const command = JSON.parse(fixture("preview_command.json")) as { type: string; id: string; path: string };
    expect(command).toEqual({ type: "preview", id: "r1", path: "notes/todo.md" });
    expect(command.id).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    expect(COMMAND_TYPES).toContain("preview");
  });
  it("lists exactly the Rust refusal codes", () => {
    const source = readFileSync(resolve(process.cwd(), "../bridge/src/preview.rs"), "utf8");
    for (const code of PREVIEW_REFUSALS) expect(source, code).toContain(`"${code}"`);
    expect(PREVIEW_REFUSALS).toHaveLength(7);
  });
  it("mirrors the bridge's id rule: 1 to 32 of letters, digits, underscore and dash", () => {
    const rule = readFileSync(resolve(process.cwd(), "../bridge/src/protocol.rs"), "utf8");
    expect(rule).toContain("MAX_PREVIEW_ID: usize = 32");
    expect(rule).toContain("b == b'_' || b == b'-'");
  });
  it("a frame with both text and refused, or with neither, is malformed and its text is never kept", () => {
    const both = classifyEvent(JSON.stringify({ type: "preview", id: "r1", path: ".env", refused: "secret", text: "SYNTHETIC_secret" }));
    expect(both).toEqual({ kind: "malformed", cause: "preview.both", previewId: "r1" });
    expect(JSON.stringify(both)).not.toContain("SYNTHETIC_secret");
    expect(classifyEvent(JSON.stringify({ type: "preview", id: "r1", path: "a" }))).toEqual({ kind: "malformed", cause: "preview.refused", previewId: "r1" });
  });
  it("any malformed frame of any type that carries a preview-shaped id surfaces only that id", () => {
    expect(classifyEvent(JSON.stringify({ type: "error", code: 7, id: "r1", note: "SYNTHETIC_text" }))).toEqual({ kind: "malformed", cause: "error.code", previewId: "r1" });
    expect(classifyEvent(JSON.stringify({ type: "error", id: "r1" }))).toEqual({ kind: "malformed", cause: "error.code", previewId: "r1" });
    expect(classifyEvent(JSON.stringify({ type: "preview", id: "r1", path: 5, text: "t" }))).toEqual({ kind: "malformed", cause: "preview.path", previewId: "r1" });
    expect(classifyEvent(JSON.stringify({ type: "tool_started", id: "t-1" }))).toEqual({ kind: "malformed", cause: "tool_started.name", previewId: "t-1" });
    for (const id of ["", "x".repeat(33), "a b", "a/b", 7, null]) {
      expect(classifyEvent(JSON.stringify({ type: "error", code: 7, id })), String(id)).toEqual({ kind: "malformed", cause: "error.code" });
    }
  });
  it("keeps only the fixed fields, and reads an odd or newer refusal as unavailable", () => {
    expect(classifyEvent(JSON.stringify({ type: "preview", id: "r1", path: "a", text: "t", extra: "SYNTHETIC_TOKEN" })))
      .toEqual({ kind: "known", event: { type: "preview", id: "r1", path: "a", text: "t" } });
    for (const refused of ["newer_reason", "__proto__", "SYNTHETIC_TOKEN && echo marker"]) {
      expect(classifyEvent(JSON.stringify({ type: "preview", id: "r1", path: "a", refused })))
        .toEqual({ kind: "known", event: { type: "preview", id: "r1", path: "a", refused: "unavailable" } });
    }
  });
  it("is malformed without an id, a path, or either text or a refusal; it names its request when it can, and only a field", () => {
    expect(classifyEvent(JSON.stringify({ type: "preview", path: "a", text: "t" }))).toEqual({ kind: "malformed", cause: "preview.id" });
    expect(classifyEvent(JSON.stringify({ type: "preview", id: 7, path: "a", text: "t" }))).toEqual({ kind: "malformed", cause: "preview.id" });
    expect(classifyEvent(JSON.stringify({ type: "preview", id: "r1", text: "t" }))).toEqual({ kind: "malformed", cause: "preview.path", previewId: "r1" });
    expect(classifyEvent(JSON.stringify({ type: "preview", id: "r1", path: "a" }))).toEqual({ kind: "malformed", cause: "preview.refused", previewId: "r1" });
    expect(classifyEvent(JSON.stringify({ type: "preview", id: "r1", path: "a", text: 3 }))).toEqual({ kind: "malformed", cause: "preview.text", previewId: "r1" });
  });
  it("an unnamed reply may only be a refusal: text with no path is malformed, and still names its request", () => {
    expect(classifyEvent(JSON.stringify({ type: "preview", id: "r1", path: "", text: "SYNTHETIC_secret" }))).toEqual({ kind: "malformed", cause: "preview.path", previewId: "r1" });
    expect(classifyEvent(JSON.stringify({ type: "preview", id: "r1", path: "", refused: "not_listed" })))
      .toEqual({ kind: "known", event: { type: "preview", id: "r1", path: "", refused: "not_listed" } });
  });
  it("an error carries the id of the preview it answers, and only when it has one", () => {
    expect(classifyEvent(JSON.stringify({ type: "error", code: "agent_stopped", id: "r1" }))).toEqual({ kind: "known", event: { type: "error", code: "agent_stopped", id: "r1" } });
    expect(classifyEvent(JSON.stringify({ type: "error", code: "bad_command" }))).toEqual({ kind: "known", event: { type: "error", code: "bad_command" } });
    expect(classifyEvent(JSON.stringify({ type: "error", code: "bad_command", id: 4 }))).toMatchObject({ kind: "malformed", cause: "error.id" });
  });
  it("accepts a frame of about 400 KB: the UI sets no frame limit of its own (Must 3)", () => {
    const text = "\u0001".repeat(64 * 1024);
    const frame = JSON.stringify({ type: "preview", id: "r1", path: "a", text });
    expect(frame.length).toBeGreaterThan(390_000);
    expect(classifyEvent(frame)).toEqual({ kind: "known", event: { type: "preview", id: "r1", path: "a", text } });
  });
});

describe("skill_info frames (D2)", () => {
  const fixture = (name: string) => readFileSync(resolve(process.cwd(), "../contract/fixtures/task", name), "utf8").trim();
  it("reads the shared contract fixtures", () => {
    expect(classifyEvent(fixture("skill_info_ok.json"))).toEqual({ kind: "known", event: { type: "skill_info", id: "s1", status: "ok", description: "Reviews the staged diff for obvious bugs." } });
    expect(classifyEvent(fixture("skill_info_none.json"))).toEqual({ kind: "known", event: { type: "skill_info", id: "s2", status: "none" } });
  });
  it("sends the command the bridge's fixture holds, with an id and a name the bridge accepts", () => {
    const command = JSON.parse(fixture("skill_info_command.json")) as { type: string; id: string; name: string };
    expect(command).toEqual({ type: "skill_info", id: "s1", name: "review:quick" });
    expect(command.id).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    expect(skillNameOk(command.name)).toBe(true);
    expect(COMMAND_TYPES).toContain("skill_info");
  });
  it("keeps only the fixed fields and strips control and bidi characters from the text", () => {
    const frame = (extra: object) => JSON.stringify({ type: "skill_info", id: "s1", ...extra });
    expect(classifyEvent(frame({ status: "ok", description: "a\u202eb\u0007c\u200bd  e", path: "/x", name: "n" }))).toEqual({
      kind: "known", event: { type: "skill_info", id: "s1", status: "ok", description: "abcd e" },
    });
    expect(cleanDescription("x".repeat(900)).length).toBe(501);
    // An odd status reads as unavailable, never as text.
    expect(classifyEvent(frame({ status: "weird" }))).toEqual({ kind: "known", event: { type: "skill_info", id: "s1", status: "unavailable" } });
  });
  it.each([
    { status: "ok" },
    { status: "ok", description: "" },
    { status: "ok", description: "\u202e\u0007" },
    { status: "ok", description: 5 },
    { status: "none", description: "text with another status" },
    { description: "no status" },
  ])("an unreadable frame %j is malformed and still names its request", (extra) => {
    expect(classifyEvent(JSON.stringify({ type: "skill_info", id: "s7", ...extra }))).toMatchObject({ kind: "malformed", previewId: "s7" });
  });
});

describe("helper details (owner decision 2026-12-25)", () => {
  const known = (frame: object) => {
    const c = classifyEvent(JSON.stringify(frame));
    return c.kind === "known" ? c.event : c;
  };

  it("reads a helper start with its step, a listed agent name and the model's own text, and drops anything else it carries", () => {
    expect(known({ type: "helper_started", helper: 2, kind: "custom", model: "agent/claude-sonnet-5", step: "toolu_1", agent: "code-reviewer", description: "find totals", prompt: "look\nin src", child_agent_id: "ac21_marker", cost_usd: 1 }))
      .toEqual({ type: "helper_started", helper: 2, kind: "custom", model: "agent/claude-sonnet-5", step: "toolu_1", agent: "code-reviewer", description: "find totals", prompt: "look\nin src" });
  });

  it("an agent name needs chela's own name rule and a custom kind; odd steps and texts are dropped", () => {
    const start = (extra: object, kind = "custom") => known({ type: "helper_started", helper: 0, kind, model: "m1", ...extra });
    for (const agent of ["bad name", "-x", "a".repeat(65), 7, "<b>x</b>", ""]) expect(start({ agent }), String(agent)).toEqual({ type: "helper_started", helper: 0, kind: "custom", model: "m1" });
    expect(start({ agent: "fine" }, "fork")).toEqual({ type: "helper_started", helper: 0, kind: "fork", model: "m1" });
    expect(start({ step: "", description: "   ", prompt: 7 })).toEqual({ type: "helper_started", helper: 0, kind: "custom", model: "m1" });
    expect(start({ step: "x".repeat(257) })).toEqual({ type: "helper_started", helper: 0, kind: "custom", model: "m1" });
    expect(start({ description: "a\u0007b\u202ec\nd" })).toMatchObject({ description: "abc\nd" });
    const long = start({ prompt: "p".repeat(30_000) }) as { prompt: string };
    expect(long.prompt).toHaveLength(20001);
  });

  it("reads helper progress with a fixed tool kind, a clamped count and a finite time", () => {
    expect(known({ type: "helper_progress", helper: 1, tools: 7, last: "search", elapsed_secs: 4.2, tool: "bash rm" }))
      .toEqual({ type: "helper_progress", helper: 1, tools: 7, last: "search", elapsed_secs: 4.2 });
    expect(known({ type: "helper_progress", helper: 1, tools: 99999, last: "rm -rf", elapsed_secs: -1 }))
      .toEqual({ type: "helper_progress", helper: 1, tools: 9999, last: "other", elapsed_secs: null });
    expect(known({ type: "helper_progress", helper: 1, tools: 1, last: "read", elapsed_secs: "9" })).toMatchObject({ elapsed_secs: null });
    for (const bad of [{ helper: -1, tools: 1 }, { helper: 1.5, tools: 1 }, { helper: 1, tools: -1 }, { helper: 1, tools: "3" }, { helper: 1 }]) {
      expect(classifyEvent(JSON.stringify({ type: "helper_progress", last: "read", elapsed_secs: 1, ...bad })).kind, JSON.stringify(bad)).toBe("malformed");
    }
  });

  it("reads a helper answer as text only; an empty or non-text answer is malformed", () => {
    expect(known({ type: "helper_answer", helper: 0, text: "Found it.", extra: "x" })).toEqual({ type: "helper_answer", helper: 0, text: "Found it." });
    for (const text of [7, null]) expect(classifyEvent(JSON.stringify({ type: "helper_answer", helper: 0, text })).kind, String(text)).toBe("malformed");
    // Empty after cleaning is no answer, not a broken frame.
    for (const text of ["", "   ", "\u202e\u200b"]) expect(classifyEvent(JSON.stringify({ type: "helper_answer", helper: 0, text })).kind, String(text)).toBe("unknown-type");
    expect(classifyEvent(JSON.stringify({ type: "helper_answer", helper: -1, text: "x" })).kind).toBe("malformed");
    expect((known({ type: "helper_answer", helper: 0, text: "a".repeat(60_000) }) as { text: string }).text).toHaveLength(50001);
    // Joiners stay, bidi and zero-width marks go, and the cut never splits a pair of surrogates.
    expect((known({ type: "helper_answer", helper: 0, text: "ก\u200dข\u200cค\u202ex\u200by" }) as { text: string }).text).toBe("ก\u200dข\u200cคxy");
    const emoji = (known({ type: "helper_answer", helper: 0, text: "😀".repeat(50_002) }) as { text: string }).text;
    expect(Array.from(emoji)).toHaveLength(50001);
    expect(emoji.endsWith("😀")).toBe(true);
  });
});
