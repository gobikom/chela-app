import { describe, expect, it } from "vitest";
import i18n, { OFFERED, resources } from "../i18n";
import { TOOL_KINDS } from "../protocol";
import { STEP_KEYS, kindOfStep, stepText } from "./tool-labels";

const t = i18n.t.bind(i18n);

describe("tool labels (#467)", () => {
  it("takes the kind from the bridge's detail, else from the tool name", () => {
    expect(kindOfStep({ name: "whatever", detail: { kind: "edit" } })).toBe("edit");
    expect(kindOfStep({ name: "bash" })).toBe("command");
    expect(kindOfStep({ name: "grep" })).toBe("search");
    expect(kindOfStep({ name: "mcp__drive__list" })).toBe("connector");
    expect(kindOfStep({ name: "mcp__chela__x" })).toBe("other");
    expect(kindOfStep({ name: "toString" })).toBe("other");
    expect(kindOfStep({ name: "__proto__" })).toBe("other");
  });

  it("words running, done, failed and stopped, with the subject only where the label can carry it", async () => {
    await i18n.changeLanguage("en");
    const read = (status: "running" | "ok" | "error" | "stopped") => stepText({ name: "read_file", status, detail: { kind: "read", subject: "sales.xlsx" } }, t).label;
    expect(read("running")).toBe("Reading sales.xlsx");
    expect(read("ok")).toBe("Read sales.xlsx");
    expect(read("error")).toBe("Couldn't read sales.xlsx");
    expect(read("stopped")).toBe("Stopped: Reading sales.xlsx");
    // The bridge sends a program name for a command and a connector's name: the label carries it; a search never has a subject.
    // A command line is free text: it never labels a step, even if a bridge sent one.
    expect(stepText({ name: "bash", status: "ok", detail: { kind: "command", subject: "rm" } }, t).label).toBe("Ran a command");
    expect(stepText({ name: "mcp__a__b", status: "running", detail: { kind: "connector", subject: "crm" } }, t).label).toBe("Using crm");
    expect(stepText({ name: "grep", status: "ok", detail: { kind: "search", subject: "x" } }, t).label).toBe("Searched the folder");
    expect(stepText({ name: "read_file", status: "ok" }, t).label).toBe("Read a file");
    expect(stepText({ name: "bash", status: "error" }, t).label).toBe("Command failed");
  });

  it("puts a subject in as text, whatever it holds", async () => {
    await i18n.changeLanguage("en");
    const subject = "<img src=x onerror=1> {{subject}} $&";
    expect(stepText({ name: "read_file", status: "ok", detail: { kind: "read", subject } }, t)).toMatchObject({ label: `Read ${subject}`, subject });
  });

  it.each(OFFERED)("has every step key in %s, with the subject slot where English has it", (lang) => {
    const strings = resources[lang].translation as Record<string, string>;
    const english = resources.en.translation as Record<string, string>;
    expect(STEP_KEYS.length).toBe(1 + 4 * 3 * 2 + 5 * 3);
    for (const key of STEP_KEYS) {
      expect(strings[key], key).toBeTruthy();
      expect(strings[key]!.includes("{{subject}}"), key).toBe(english[key]!.includes("{{subject}}"));
    }
    expect(TOOL_KINDS.every((kind) => strings[`chat.step.${kind}.running`] && strings[`chat.step.${kind}.done`] && strings[`chat.step.${kind}.failed`])).toBe(true);
  });
});
