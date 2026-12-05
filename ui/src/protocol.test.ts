import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { COMMAND_TYPES, EVENT_TYPES, classifyEvent, parseEvent } from "./protocol";

const rust = readFileSync(resolve(process.cwd(), "../bridge/src/protocol.rs"), "utf8");
const snake = (name: string) => name.replace(/(?<!^)([A-Z])/g, "_$1").toLowerCase();
const variants = (enumName: string) => {
  const body = rust.split(`pub enum ${enumName} {`)[1]?.split(/\n}\n/)[0] ?? "";
  return [...body.matchAll(/^ {4}([A-Z]\w*)\b/gm)].map((m) => snake(m[1]!));
};

describe("protocol mirror", () => {
  it("lists exactly the Rust UiEvent variants", () => {
    expect([...EVENT_TYPES].sort()).toEqual(variants("UiEvent").sort());
  });
  it("lists exactly the Rust UiCommand variants", () => {
    expect([...COMMAND_TYPES].sort()).toEqual(variants("UiCommand").sort());
  });
  it("drops frames that are not a known event", () => {
    for (const bad of ["", "nope", "[]", "null", '{"type":"frame"}', '{"text":"x"}']) {
      expect(parseEvent(bad)).toBeNull();
    }
    expect(parseEvent('{"type":"text","text":"hi"}')).toEqual({ type: "text", text: "hi" });
  });

  it("SHAPE lists exactly the Rust field names of every UiEvent variant", () => {
    const body = rust.split("pub enum UiEvent {")[1]!.split(/\n}\n/)[0]!;
    const fromRust: Record<string, string[]> = {};
    for (const m of body.matchAll(/^ {4}([A-Z]\w*)(?: \{([^}]*)\})?,/gm)) {
      fromRust[snake(m[1]!)] = [...(m[2] ?? "").matchAll(/(\w+):/g)].map((f) => f[1]!).sort();
    }
    // a frame with every Rust field of each variant must classify as known; dropping any one makes it malformed
    for (const type of EVENT_TYPES) {
      const fields = fromRust[type]!;
      const frame = (omit?: string) =>
        JSON.stringify({ type, ...Object.fromEntries(fields.filter((f) => f !== omit).map((f) => [f, f === "ok" ? true : f === "error" ? null : "x"])) });
      expect(classifyEvent(frame()).kind, type).toBe("known");
      for (const f of fields) expect(classifyEvent(frame(f)).kind, `${type} without ${f}`).toBe("malformed");
    }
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
    '{"type":"tool_started","id":"1","name":"n"}',
    '{"type":"tool_finished","id":"1","ok":"yes","output":""}',
    '{"type":"approval_asked","id":"1","tool":"t","action":"a"}',
    '{"type":"approval_resolved","id":"1","decision":"allow"}',
    '{"type":"approval_resolved","id":"1","decision":"allow","error":3}',
    '{"type":"approval_auto_denied","id":1,"code":"c"}',
    '{"type":"turn_ended"}',
    '{"type":"agent_stopped","reason":false}',
    '{"type":"diagnostic"}',
    '{"type":"error","code":{}}',
  ])("a known type with missing or mistyped fields is malformed: %s", (bad) => {
    expect(classifyEvent(bad)).toMatchObject({ kind: "malformed" });
  });
  it.each([
    '{"type":"tool_started","id":"1","name":"n","input":"i"}',
    '{"type":"tool_finished","id":"1","ok":false,"output":""}',
    '{"type":"approval_asked","id":"1","tool":"t","action":"a","reason":"r"}',
    '{"type":"approval_resolved","id":"1","decision":"allow","error":null}',
    '{"type":"approval_resolved","id":"1","decision":"deny","error":"why"}',
    '{"type":"approval_auto_denied","id":"1","code":"malformed_approval"}',
    '{"type":"turn_ended","stop_reason":"done","extra":1}',
  ])("accepts the real serialized shape: %s", (good) => {
    expect(classifyEvent(good).kind).toBe("known");
  });
});
