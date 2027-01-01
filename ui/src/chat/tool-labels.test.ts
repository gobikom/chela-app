import { describe, expect, it } from "vitest";
import i18n, { OFFERED, resources } from "../i18n";
import { TOOL_KINDS } from "../protocol";
import type { Step } from "../bridge/store";
import { STEP_KEYS, kindOfStep, loadedSkillOf, stepText } from "./tool-labels";

const t = i18n.t.bind(i18n);

describe("tool labels (#467)", () => {
  it("takes the kind from the bridge's detail, else from the tool name", () => {
    expect(kindOfStep({ name: "whatever", detail: { kind: "edit" } })).toBe("edit");
    expect(kindOfStep({ name: "bash" })).toBe("command");
    expect(kindOfStep({ name: "grep_search" })).toBe("search");
    expect(kindOfStep({ name: "http_fetch" })).toBe("web");
    expect(kindOfStep({ name: "web_search" })).toBe("web_search");
    expect(kindOfStep({ name: "read_files" })).toBe("read");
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
    // A connector's name stays in the label; a search never has a subject.
    expect(stepText({ name: "mcp__a__b", status: "running", detail: { kind: "connector", subject: "crm" } }, t).label).toBe("Using crm");
    expect(stepText({ name: "grep_search", status: "ok", detail: { kind: "search", subject: "x" } }, t).label).toBe("Searched files");
    expect(stepText({ name: "read_file", status: "ok" }, t).label).toBe("Read a file");
    expect(stepText({ name: "bash", status: "error" }, t).label).toBe("Command failed");
    // Shell keywords and groups never read as a program name ("Running for").
    for (const subject of ["for", "while", "until", "if", "case", "[", "[[", "{", "(", "git status", "/bin/cat", "-flag"]) {
      expect(stepText({ name: "bash", status: "running", detail: { kind: "command", subject } }, t), subject).toEqual({ kind: "command", label: "Running a command" });
    }
  });

  it("reads like the real tools do", async () => {
    await i18n.changeLanguage("en");
    const text = (name: string, detail: Parameters<typeof stepText>[0]["detail"], status: "ok" | "running" | "error" = "ok", reason?: Step["reason"]) => stepText({ name, status, detail, ...(reason && { reason }) }, t).label;
    expect(text("read_files", { kind: "read", count: 3 })).toBe("Read 3 files");
    expect(text("read_files", { kind: "read", count: 3 }, "running")).toBe("Reading 3 files");
    expect(text("read_files", { kind: "read", count: 3 }, "error")).toBe("Couldn't read 3 files");
    expect(text("read_files", { kind: "read", subject: "a.md" })).toBe("Read a.md");
    expect(text("http_fetch", { kind: "web", subject: "example.com" })).toBe("Fetched example.com");
    expect(text("http_fetch", { kind: "web" })).toBe("Fetched a web page");
    expect(text("web_search", { kind: "web_search" })).toBe("Searched the web");
    expect(text("x_search", { kind: "web_search", subject: "X" })).toBe("Searched X");
    expect(text("skill", { kind: "skill", subject: "deploy" })).toBe("Used the deploy skill");
    expect(text("agent", { kind: "agent" })).toBe("Asked a helper");
    expect(text("bash", { kind: "command", subject: "git" }, "error", { code: "exit", exit: 2 })).toBe("Command failed (exit 2)");
    expect(text("bash", { kind: "command" }, "error", { code: "exit", exit: 2 })).toBe("Command failed (exit 2)");
    expect(text("bash", { kind: "command" }, "error", { code: "timeout" })).toBe("Command failed (timed out)");
    expect(text("bash", { kind: "command" }, "error", { code: "blocked" })).toBe("Command failed · blocked by Safety");
  });

  it("reads the app's own skill_loaded step as one fixed sentence, only for a plain skill name", async () => {
    await i18n.changeLanguage("en");
    const loaded = (subject: unknown, status: "ok" | "stopped" = "ok", kind = "skill") => ({ name: "skill_loaded", status, detail: { kind, subject } as never });
    expect(loadedSkillOf(loaded("deploy"))).toBe("deploy");
    expect(stepText(loaded("deploy"), t)).toMatchObject({ kind: "skill", label: "Loaded skill: deploy", subject: "deploy" });
    expect(stepText(loaded("deploy", "stopped"), t).label).toBe("Stopped: Loaded skill: deploy");
    // Not a plain name, another kind, a chela tool of the same name without the bridge's detail: an ordinary step.
    for (const step of [loaded("Bad Name"), loaded("../x"), loaded(undefined), loaded("deploy", "ok", "read"), { name: "skill_loaded", status: "ok" as const }, { name: "skill", status: "ok" as const, detail: { kind: "skill" as const, subject: "deploy" } }]) {
      expect(loadedSkillOf(step as never)).toBeNull();
    }
    expect(stepText({ name: "skill", status: "ok", detail: { kind: "skill", subject: "deploy" } }, t).label).toBe("Used the deploy skill");
  });

  it.each([
    ["th", "กำลังรันคำสั่ง", "รันคำสั่งแล้ว", "หยุดคำสั่งแล้ว"],
    ["ja", "コマンドを実行中", "コマンドを実行しました", "コマンドを停止しました"],
    ["zh-Hans", "正在运行命令", "已运行命令", "已停止命令"],
  ])("uses localized generic command labels in %s", (lang, running, done, stopped) => {
    const translate = i18n.getFixedT(lang);
    const command = { name: "bash", detail: { kind: "command", subject: "cat" } } as const;
    expect(stepText({ ...command, status: "running" }, translate)).toMatchObject({ label: running, program: "cat" });
    expect(stepText({ ...command, status: "ok" }, translate)).toMatchObject({ label: done, program: "cat" });
    expect(stepText({ ...command, status: "stopped" }, translate)).toMatchObject({ label: stopped, program: "cat" });
  });

  it("puts a subject in as text, whatever it holds", async () => {
    await i18n.changeLanguage("en");
    const subject = "<img src=x onerror=1> {{subject}} $&";
    expect(stepText({ name: "read_file", status: "ok", detail: { kind: "read", subject } }, t)).toMatchObject({ label: `Read ${subject}`, subject });
  });

  it.each(TOOL_KINDS)("does not claim success with an unknown %s outcome", (kind) => {
    const label = stepText({ name: "tool", detail: { kind }, status: "unknown" }, i18n.getFixedT("en")).label;
    expect(label).toMatch(/^[A-Z].+, result unknown$/);
  });

  it.each(OFFERED)("has every step key in %s, with the subject slot where English has it", (lang) => {
    const strings = resources[lang].translation as Record<string, string>;
    const english = resources.en.translation as Record<string, string>;
    expect(STEP_KEYS.length).toBe(1 + 1 + 1 + 6 * 3 * 2 + 4 * 3 + 6 + 2 + 5 + 2 + 9);
    for (const key of STEP_KEYS) {
      expect(strings[key], key).toBeTruthy();
      expect(strings[key]!.includes("{{subject}}"), key).toBe(english[key]!.includes("{{subject}}"));
    }
    expect(TOOL_KINDS.every((kind) => strings[`chat.step.${kind}.running`] && strings[`chat.step.${kind}.done`] && strings[`chat.step.${kind}.failed`])).toBe(true);
  });
});
