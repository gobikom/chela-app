import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { COMMAND_TYPES, EVENT_TYPES, parseEvent } from "./protocol";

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
});
