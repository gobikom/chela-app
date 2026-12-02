// Mirror of bridge/src/protocol.rs (UiCommand / UiEvent). The bridge has no ts-rs export yet;
// protocol.test.ts fails when a variant name here and in the Rust file drift apart.
export type UiCommand =
  | { type: "prompt"; text: string }
  | { type: "approval_reply"; id: string; decision: string }
  | { type: "interrupt" };

export type UiEvent =
  | { type: "turn_started" }
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_started"; id: string; name: string; input: string }
  | { type: "tool_finished"; id: string; ok: boolean; output: string }
  | { type: "approval_asked"; id: string; tool: string; action: string; reason: string }
  | { type: "approval_resolved"; id: string; decision: string; error: string | null }
  | { type: "approval_auto_denied"; id: string; code: string }
  | { type: "turn_ended"; stop_reason: string }
  | { type: "agent_stopped"; reason: string }
  | { type: "diagnostic"; message: string }
  | { type: "error"; code: string };

export const EVENT_TYPES = [
  "turn_started",
  "text",
  "thinking",
  "tool_started",
  "tool_finished",
  "approval_asked",
  "approval_resolved",
  "approval_auto_denied",
  "turn_ended",
  "agent_stopped",
  "diagnostic",
  "error",
] as const satisfies readonly UiEvent["type"][];

export const COMMAND_TYPES = ["prompt", "approval_reply", "interrupt"] as const satisfies readonly UiCommand["type"][];

/** Unknown or malformed frames are dropped, never trusted. */
export function parseEvent(raw: string): UiEvent | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const type = (value as { type?: unknown }).type;
    return (EVENT_TYPES as readonly unknown[]).includes(type) ? (value as UiEvent) : null;
  } catch {
    return null;
  }
}
