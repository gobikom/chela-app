import { beforeEach, describe, expect, it } from "vitest";
import { useStore } from "./store";

beforeEach(() => useStore.setState(useStore.getInitialState(), true));

describe("store gap handling", () => {
  it("B7: a drop mid-turn marks the last assistant message incomplete and stops running", () => {
    const s = useStore.getState();
    s.setConnection("open");
    s.apply({ type: "turn_started" });
    s.apply({ type: "text", text: "half" });
    s.setConnection("closed");
    s.setConnection("open");
    const now = useStore.getState();
    expect(now.running).toBe(false);
    expect(now.messages.at(-1)).toMatchObject({ role: "assistant", text: "half", incomplete: true });
  });

  it("B8: an idle drop adds no mark", () => {
    const s = useStore.getState();
    s.apply({ type: "turn_started" });
    s.apply({ type: "text", text: "done" });
    s.apply({ type: "turn_ended", stop_reason: "end_turn" });
    s.setConnection("closed");
    expect(useStore.getState().messages.at(-1)?.incomplete).toBeUndefined();
  });
});

describe("PR-B hardening", () => {
  const running = () => {
    const s = useStore.getState();
    s.apply({ type: "turn_started" });
    s.apply({ type: "text", text: "half" });
  };
  const ended = () => {
    const now = useStore.getState();
    expect(now.running).toBe(false);
    expect(now.lastEnd).toBe("interrupted");
    expect(now.messages.at(-1)).toMatchObject({ role: "assistant", incomplete: true });
    return now;
  };

  it("turn_started while running marks the earlier reply incomplete and starts a new one", () => {
    running();
    useStore.getState().apply({ type: "turn_started" });
    const s = useStore.getState();
    expect(s.running).toBe(true);
    expect(s.lastEnd).toBeNull();
    expect(s.messages).toHaveLength(2);
    expect(s.messages[0]).toMatchObject({ text: "half", incomplete: true });
    expect(s.messages[1]).toMatchObject({ role: "assistant", text: "" });
    expect(s.messages[1]!.incomplete).toBeUndefined();
  });

  it("turn_started while idle adds one assistant message and marks nothing", () => {
    useStore.getState().apply({ type: "turn_started" });
    const s = useStore.getState();
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]!.incomplete).toBeUndefined();
  });

  it("drop while running ends the turn marked incomplete and shows bad_frame", () => {
    running();
    useStore.getState().drop("malformed");
    expect(ended().error).toBe("bad_frame");
  });

  it("drop while idle only shows bad_frame", () => {
    useStore.getState().addUser("hi");
    const before = useStore.getState().messages;
    useStore.getState().drop("malformed");
    const s = useStore.getState();
    expect(s.error).toBe("bad_frame");
    expect(s.messages).toBe(before);
    expect(s.running).toBe(false);
  });

  it("setConnection(failed) while running ends the turn marked incomplete", () => {
    running();
    useStore.getState().setConnection("failed");
    const s = ended();
    expect(s.connection).toBe("failed");
  });

  it.each([true, false])("a diagnostic event never shows an error or adds a message (running=%s)", (isRunning) => {
    if (isRunning) running();
    const before = useStore.getState();
    useStore.getState().apply({ type: "diagnostic", message: 'unhandled chela event "provider_usage"' } as never);
    const s = useStore.getState();
    expect(s.error).toBeNull();
    expect(s.messages).toBe(before.messages);
    expect(s.running).toBe(before.running);
  });
});
