import { afterEach, describe, expect, it, vi } from "vitest";
import { canSwitchSkills, listSkills, setSkill } from "./skills-switch";

type W = typeof window & { __TAURI_INTERNALS__?: { invoke: (command: string, args?: object) => Promise<unknown> } };
const calls: { command: string; args?: object }[] = [];
function host(reply: unknown | (() => Promise<unknown>)) {
  calls.length = 0;
  (window as W).__TAURI_INTERNALS__ = {
    invoke: async (command, args) => { calls.push({ command, args }); return typeof reply === "function" ? (reply as () => Promise<unknown>)() : reply; },
  };
}
afterEach(() => { delete (window as W).__TAURI_INTERNALS__; vi.restoreAllMocks(); });

const LISTED = {
  outcome: "listed",
  skills: [{ name: "weekly-report", source: "project_skills", enabled: false }, { name: "ship", source: "project_commands", enabled: true }],
  builtins: [{ name: "plan", enabled: true }], unknown: ["gone-one"], hidden: 2, truncated: true,
};

describe("skills-switch client", () => {
  it("is unavailable outside the desktop: no switches, no call", async () => {
    expect(canSwitchSkills()).toBe(false);
    expect(await listSkills("~/x")).toEqual({ kind: "failed" });
    expect(await setSkill("~/x", "a", false)).toEqual({ kind: "failed" });
  });
  it("lists through the one closed command with the task's folder", async () => {
    host(LISTED);
    const result = await listSkills("~/shop");
    expect(calls).toEqual([{ command: "skills", args: { request: { action: "list", folder: "~/shop" } } }]);
    expect(result).toEqual({ kind: "ok", listing: { skills: LISTED.skills, builtins: LISTED.builtins, unknown: ["gone-one"], hidden: 2, truncated: true } });
  });
  it.each([
    ["an unsupported chela", { outcome: "unsupported" }],
    ["a row of the wrong shape", { ...LISTED, skills: [{ name: "a", source: "project_skills" }] }],
    ["an unknown source", { ...LISTED, skills: [{ name: "a", source: "elsewhere", enabled: true }] }],
    ["a name that breaks the rule", { ...LISTED, skills: [{ name: "Bad Name", source: "other", enabled: true }] }],
    ["a bad unknown name", { ...LISTED, unknown: ["../x"] }],
  ])("a list that is %s keeps the screen read-only", async (_, reply) => {
    host(reply);
    expect(await listSkills("~/x")).toEqual({ kind: "unsupported" });
  });
  it("busy, a failure and no chela yet are not an answer about this chela: the page keeps what it has", async () => {
    for (const [reply, kind] of [[{ outcome: "busy" }, "busy"], [{ outcome: "failed" }, "failed"], [{ outcome: "unavailable" }, "failed"], ["listed", "failed"]] as const) {
      host(reply);
      expect(await listSkills("~/x")).toEqual({ kind });
    }
  });
  it.each(["invalid_config", "home_unresolved", "cwd_unresolved"])("a list chela refused with %s carries its code", async (code) => {
    host({ outcome: "refused", code });
    expect(await listSkills("~/x")).toEqual({ kind: "error", code });
  });
  it("a refusal with a code this app does not know is read-only, not a code", async () => {
    host({ outcome: "refused", code: "surprise" });
    expect(await listSkills("~/x")).toEqual({ kind: "unsupported" });
  });
  it("a call that throws keeps what the page has and a change reports a failure", async () => {
    host(() => Promise.reject(new Error("skills_failed")));
    expect(await listSkills("~/x")).toEqual({ kind: "failed" });
    expect(await setSkill("~/x", "a", false)).toEqual({ kind: "failed" });
  });
  it("sends a change with the exact closed request and reads the saved state", async () => {
    host({ outcome: "done", enabled: false, changed: true });
    expect(await setSkill("~/shop", "weekly-report", false)).toEqual({ kind: "done", enabled: false, changed: true });
    expect(calls[0]).toEqual({ command: "skills", args: { request: { action: "set", folder: "~/shop", name: "weekly-report", enabled: false } } });
  });
  it("an answer that is not the state asked for is a failure", async () => {
    host({ outcome: "done", enabled: true, changed: true });
    expect(await setSkill("~/x", "a", false)).toEqual({ kind: "failed" });
  });
  it.each(["usage", "invalid_name", "not_found", "not_toggleable", "too_many", "invalid_config", "config_locked", "config_changed", "io_error", "home_unresolved", "cwd_unresolved"])(
    "reads the code %s", async (code) => {
      host({ outcome: "refused", code });
      expect(await setSkill("~/x", "a", true)).toEqual({ kind: "refused", code });
    });
  it("an unknown code, busy and a malformed answer are failures", async () => {
    for (const reply of [{ outcome: "refused", code: "surprise" }, { outcome: "busy" }, { outcome: "failed" }, { outcome: "done" }, null]) {
      host(reply);
      expect(await setSkill("~/x", "a", true)).toEqual({ kind: "failed" });
    }
  });
  it("never sends a name that breaks the rule", async () => {
    host({ outcome: "done", enabled: true, changed: true });
    expect(await setSkill("~/x", "Bad Name", true)).toEqual({ kind: "refused", code: "invalid_name" });
    expect(calls).toEqual([]);
  });
});
