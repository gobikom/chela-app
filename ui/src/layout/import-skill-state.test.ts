import { describe, expect, it } from "vitest";
import { IMPORT_CODES, type ImportCode } from "../bridge/skills-import";
import type { SkillListing } from "../bridge/skills-switch";
import { defaultName, ERRORS, nameProblem, replaceable, sheetReducer, type Sheet, type SheetEvent } from "./import-skill-state";

const picked: SheetEvent = { type: "picked", folder: "~/shop", kind: "file", pick: 3, label: "weekly-report.md" };
const run = (...events: SheetEvent[]) => events.reduce<Sheet | null>(sheetReducer, null);
const refused = (code: ImportCode): SheetEvent => ({ type: "result", result: { kind: "refused", code } });
const busy = () => run(picked, { type: "submit" });

describe("import sheet state (#225)", () => {
  it("starts with the chosen item's name, without a file's .md", () => {
    expect(run(picked)).toMatchObject({ view: "form", name: "weekly-report", label: "weekly-report.md", pick: 3 });
    expect(defaultName("folder", "notes.md")).toBe("notes.md");
    expect(defaultName("file", "Review.MD")).toBe("Review");
  });

  it("accepts only chela's name rule", () => {
    for (const good of ["a", "weekly-report", "review_pr", "deploy:staging", "7", "a".repeat(64)]) expect(nameProblem(good), good).toBeNull();
    for (const bad of ["Weekly", "-a", "_a", ":a", "a b", "a.md", "a/b", "ก", "a".repeat(65)]) expect(nameProblem(bad), bad).toBe("invalid_name");
    expect(nameProblem("")).toBe("empty");
  });

  it("does not import with a name that can't be used, and the problem follows the typing", () => {
    const bad = run(picked, { type: "rename", name: "My Skill" }, { type: "submit" });
    expect(bad).toMatchObject({ view: "form", nameProblem: "invalid_name" });
    expect(sheetReducer(bad, { type: "rename", name: "" })).toMatchObject({ nameProblem: "empty" });
    expect(sheetReducer(bad, { type: "rename", name: "my-skill" })).toMatchObject({ nameProblem: null });
  });

  it("can't be closed, renamed, submitted again or replaced by another pick while importing", () => {
    const sheet = busy();
    expect(sheet?.view).toBe("busy");
    for (const event of [{ type: "close" }, { type: "rename", name: "x" }, { type: "submit" }, picked] as SheetEvent[]) expect(sheetReducer(sheet, event)).toBe(sheet);
    expect(sheetReducer(sheet, { type: "done" })).toBeNull();
    expect(run(picked, { type: "close" })).toBeNull();
  });

  it("maps every refusal to a view", () => {
    for (const code of [...IMPORT_CODES, "failed" as const]) {
      const after = sheetReducer(busy(), code === "failed" ? { type: "result", result: { kind: "failed" } } : refused(code));
      if (code === "invalid_name" || code === "reserved") expect(after).toMatchObject({ view: "form", nameProblem: code });
      else if (code === "exists") expect(after).toMatchObject({ view: "exists", replaceRefused: false });
      else if (code === "name_link") expect(after).toMatchObject({ view: "exists", replaceRefused: true });
      else {
        expect(after).toMatchObject({ view: "error", code });
        expect(ERRORS[code].action, code).toBeDefined();
      }
    }
  });

  it("replaces only after a second step, keeps the old one on Keep, and stops offering it once refused", () => {
    const exists = run(picked, { type: "submit" }, refused("exists"));
    expect(sheetReducer(exists, { type: "replace" })).toBe(exists);
    const confirm = sheetReducer(exists, { type: "ask_replace" });
    expect(confirm?.view).toBe("confirm");
    expect(sheetReducer(confirm, { type: "keep" })?.view).toBe("exists");
    const replacing = sheetReducer(confirm, { type: "replace" });
    expect(replacing?.view).toBe("replacing");
    const again = sheetReducer(replacing, refused("exists"));
    expect(again).toMatchObject({ view: "exists", replaceRefused: true });
    expect(sheetReducer(again, { type: "ask_replace" })?.view).toBe("exists");
    expect(sheetReducer(again, { type: "other_name" })).toMatchObject({ view: "form", replaceRefused: false });
  });

  it("offers Replace only for a skill in this folder's project skills", () => {
    const listing: SkillListing = {
      builtins: [], unknown: [], hidden: 0, truncated: false,
      skills: [
        { name: "mine", source: "project_skills", enabled: true },
        { name: "cmd", source: "project_commands", enabled: true },
        { name: "far", source: "other", enabled: true },
        { name: "both", source: "project_skills", enabled: true },
        { name: "both", source: "project_commands", enabled: true },
      ],
    };
    expect(replaceable(listing, "mine")).toBe(true);
    for (const name of ["cmd", "far", "both", "unlisted"]) expect(replaceable(listing, name), name).toBe(false);
    expect(replaceable(null, "mine")).toBe(false);
  });
});
