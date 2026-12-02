import { create } from "zustand";
import type { UiEvent } from "../protocol";

export type Message = { id: string; role: "user" | "assistant"; text: string; incomplete?: boolean };
export type Connection = "connecting" | "open" | "closed";

export type State = {
  connection: Connection;
  messages: Message[];
  running: boolean;
  turnStartedAt: number | null;
  /** Plain reason once the agent has stopped; null while it is alive. */
  stopped: string | null;
  /** Stable code of the last refused command; shown once, then cleared. */
  error: string | null;
  setConnection: (connection: Connection) => void;
  addUser: (text: string) => void;
  clearError: () => void;
  /** Show a stable refusal code (e.g. a command that could not be sent). */
  fail: (code: string) => void;
  apply: (event: UiEvent, now?: number) => void;
};

function markLastAssistant(messages: Message[]): Message[] {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant") return messages;
  return [...messages.slice(0, -1), { ...last, incomplete: true }];
}

let counter = 0;
const nextId = () => `m${++counter}`;

/** The store is fed only by protocol events and by the user's own sent prompts. */
export const useStore = create<State>()((set) => ({
  connection: "connecting",
  messages: [],
  running: false,
  turnStartedAt: null,
  stopped: null,
  error: null,
  // A reconnect cannot know whether a turn is still streaming (the bridge sends no snapshot
  // yet), so a dropped socket ends the running state; the conversation itself is kept.
  // A drop mid-turn may have lost events, so the last reply is marked incomplete.
  setConnection: (connection) =>
    set((s) =>
      connection === "open"
        ? { connection }
        : {
            connection,
            running: false,
            turnStartedAt: null,
            messages: s.running ? markLastAssistant(s.messages) : s.messages,
          },
    ),
  addUser: (text) => set((s) => ({ messages: [...s.messages, { id: nextId(), role: "user", text }] })),
  clearError: () => set({ error: null }),
  fail: (code) => set({ error: code }),
  apply: (event, now = Date.now()) =>
    set((s) => {
      switch (event.type) {
        case "turn_started":
          return {
            running: true,
            turnStartedAt: now,
            error: null,
            messages: [...s.messages, { id: nextId(), role: "assistant", text: "" }],
          };
        case "text": {
          const last = s.messages[s.messages.length - 1];
          if (!last || last.role !== "assistant") {
            return { messages: [...s.messages, { id: nextId(), role: "assistant", text: event.text }] };
          }
          return { messages: [...s.messages.slice(0, -1), { ...last, text: last.text + event.text }] };
        }
        case "turn_ended":
          return { running: false, turnStartedAt: null };
        case "agent_stopped":
          return { running: false, turnStartedAt: null, stopped: event.reason };
        case "error":
          return { error: event.code };
        default:
          return {}; // thinking, tools, approvals, diagnostics: PR-3
      }
    }),
}));
