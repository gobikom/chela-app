import { afterEach, describe, expect, it, vi } from "vitest";
import { canImportSkills, importSkill, pickSkill } from "./skills-import";

const host = window as unknown as { __TAURI_INTERNALS__?: unknown };
const answer = (reply: unknown, reject = false) => {
  const invoke = vi.fn(async () => { if (reject) throw reply; return reply; });
  host.__TAURI_INTERNALS__ = { invoke };
  return invoke;
};
afterEach(() => { delete host.__TAURI_INTERNALS__; });

describe("the import bridge (#225)", () => {
  it("offers import only when the desktop says so", async () => {
    expect(await canImportSkills()).toBe(false);
    answer({ outcome: "import_support", supported: true });
    expect(await canImportSkills()).toBe(true);
    for (const reply of [{ outcome: "import_support", supported: false }, { outcome: "unavailable" }, null]) {
      answer(reply);
      expect(await canImportSkills()).toBe(false);
    }
    answer("skills_failed", true);
    expect(await canImportSkills()).toBe(false);
  });

  it("reads a pick", async () => {
    const invoke = answer({ outcome: "picked", pick: 2, label: "notes" });
    expect(await pickSkill("folder")).toEqual({ kind: "picked", pick: 2, label: "notes" });
    expect(invoke).toHaveBeenCalledWith("skills", { request: { action: "pick", kind: "folder" } });
    answer({ outcome: "cancelled" });
    expect(await pickSkill("file")).toEqual({ kind: "cancelled" });
    for (const busy of ["picker_busy", "picker_cooling"]) { answer(busy, true); expect(await pickSkill("file")).toEqual({ kind: "wait" }); }
    for (const bad of [{ outcome: "picked", pick: "2", label: "a" }, { outcome: "picked", pick: 2, label: "" }, null]) {
      answer(bad);
      expect(await pickSkill("file")).toEqual({ kind: "failed" });
    }
  });

  it("sends the pick and name, never a path, and reads the answer strictly", async () => {
    const invoke = answer({ outcome: "imported", files: 2, replaced: false, enabled: true });
    expect(await importSkill("~/shop", 2, "notes", false)).toEqual({ kind: "imported", files: 2, replaced: false, enabled: true });
    expect(invoke).toHaveBeenCalledWith("skills", { request: { action: "import", folder: "~/shop", pick: 2, name: "notes", replace: false } });
    answer({ outcome: "import_refused", code: "too_large" });
    expect(await importSkill("~/shop", 2, "notes", false)).toEqual({ kind: "refused", code: "too_large" });
    answer({ outcome: "import_refused", code: "something raw" });
    expect(await importSkill("~/shop", 2, "notes", false)).toEqual({ kind: "refused", code: "unknown" });
    for (const reply of [{ outcome: "busy" }, { outcome: "failed" }, { outcome: "imported", files: "2" }]) {
      answer(reply);
      expect(await importSkill("~/shop", 2, "notes", false)).toEqual({ kind: "failed" });
    }
    answer("skills_failed", true);
    expect(await importSkill("~/shop", 2, "notes", false)).toEqual({ kind: "failed" });
    const none = answer({});
    expect(await importSkill("~/shop", 2, "Bad Name", false)).toEqual({ kind: "refused", code: "invalid_name" });
    expect(none).not.toHaveBeenCalled();
  });
});
