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
