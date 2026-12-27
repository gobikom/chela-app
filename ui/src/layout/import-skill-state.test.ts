import { describe, expect, it } from "vitest";
import { IMPORT_CODES, type ImportCode } from "../bridge/skills-import";
import type { SkillListing } from "../bridge/skills-switch";
import { ERRORS, nameProblem, suggestName, replaceable, sheetReducer, type Sheet, type SheetEvent } from "./import-skill-state";

const picked: SheetEvent = { type: "picked", folder: "~/shop", kind: "file", pick: 3, label: "weekly-report.md" };
const run = (...events: SheetEvent[]) => events.reduce<Sheet | null>(sheetReducer, null);
const refused = (code: ImportCode): SheetEvent => ({ type: "result", result: { kind: "refused", code } });
const busy = () => run(picked, { type: "submit" });

describe("import sheet state (#225)", () => {
  it("starts with a usable suggestion made from the chosen item, and says when it is not the item's own name", () => {
    expect(run(picked)).toMatchObject({ view: "form", name: "weekly-report", adjusted: null, label: "weekly-report.md", pick: 3 });
    const from = (kind: "folder" | "file", label: string, parent?: string) => run({ type: "picked", folder: "~/shop", kind, pick: 1, label, parent });
    expect(from("folder", "My Weekly Report")).toMatchObject({ name: "my-weekly-report", adjusted: "my-weekly-report" });
    expect(from("folder", "สรุปยอด")).toMatchObject({ name: "", adjusted: null });
    expect(from("file", "SKILL.md", "Weekly Report")).toMatchObject({ name: "weekly-report", adjusted: "weekly-report" });
    expect(from("file", "SKILL.md", "notes")).toMatchObject({ name: "notes", adjusted: null });
    expect(from("file", "SKILL.md")).toMatchObject({ name: "" });
  });

  it("suggests only names that pass, or nothing", () => {
    for (const [raw, name] of [
      ["-Leading - and__trailing_", "leading-and__trailing"], ["สรุป report", "report"], ["monthly-sales-report-2026", "monthly-sales-report"],
      ["quarterlyreport2025", "quarterlyreport-2025"], ["internationalization", "internationaliza-tion"], ["123e4567-e89b-12d3-a456-426614174000", ""], ["___", ""],
    ] as const) expect(suggestName(raw), raw).toBe(name);
    for (const raw of ["a".repeat(200), "word ".repeat(40), "v2 ".repeat(40), "weekly-report-2026-12-27", "expense claims form 2026 final copy (3)"]) {
      expect(nameProblem(suggestName(raw)), raw).toBeNull();
    }
  });

  const BUILTIN = ["plan", "implement", "review-agents", "review-fix"];

  it("suggests a name chela accepts for a folder named like a built-in skill", () => {
    for (const name of BUILTIN) {
      expect(suggestName(name, BUILTIN), name).toBe(`${name}-skill`);
      expect(run({ type: "picked", folder: "~/shop", kind: "folder", pick: 1, label: name, reserved: BUILTIN })).toMatchObject({ name: `${name}-skill`, adjusted: `${name}-skill` });
    }
    expect(suggestName("Plan", BUILTIN)).toBe("plan-skill");
    expect(suggestName("ReviewFix", BUILTIN)).toBe("review-fix-skill");
    // Only the exact names are chela's.
    expect(suggestName("plans", BUILTIN)).toBe("plans");
  });

  it("leaves a name chela accepts as it is, with no note", () => {
    for (const name of ["report--x", "my_skill-", "a__b", "team::check_", "x-_-y", "prp-core:prp-plan", "task-force-review-of-the-week", "my-secret-", "token:", "xox-notes"]) {
      expect(suggestName(name, BUILTIN), name).toBe(name);
      expect(run({ type: "picked", folder: "~/shop", kind: "folder", pick: 1, label: name, reserved: BUILTIN })).toMatchObject({ name, adjusted: null });
    }
  });

  it.each([
    ["MonthlySalesReport", "monthly-sales-report"], ["PDFReader", "pdf-reader"], ["myPDFs", "my-pdfs"], ["PDFToXML", "pdf-to-xml"], ["Report2024Final", "report2024-final"],
    ["QuarterlyFinancialSummaryHelper", "quarterly-financial-summary-helper"], ["MonthlyInternationalizationNotes", "monthly-internationaliza-tion-notes"],
    ["Résumé Writer", "resume-writer"], ["Re\u0301sume\u0301 Writer", "resume-writer"], ["Ærø Straße Łódź", "aero-strasse-lodz"], ["ÉtudeNotes", "etude-notes"], ["Garðar Ðóra", "gardar-dora"], ["Ŋaŋ Notes", "nan-notes"],
    ["สรุปยอด", ""], ["週報", ""], ["สรุปยอด 2024", "2024"], ["รายงาน report", "report"],
  ])("suggests from joined and accented words: %s -> %s", (raw, name) => {
    expect(suggestName(raw)).toBe(name);
    if (name !== "") expect(nameProblem(name)).toBeNull();
  });

  // chela 1.64.0 imported each of these as typed.
  it.each(["secret:santa", "secret:-xox", "pwd:plan", "apikey:api", "my-token:usage", "signature:report-2026", "credential:abc"])("leaves %s alone", (name) => {
    expect(suggestName(name)).toBe(name);
  });

  // chela 1.64.0 answered `invalid_name` for each of the first values: its redaction would rewrite them.
  it.each([
    ["sk-learn-model-training-helper", "sk-learn-model"], ["glpat-abcdefgh-ijklmnop-qrst", "glpat-abcdefgh-ijklmnop"],
    ["xapp-release-notes", "xapp-release"], ["xoxb-weekly-report", "xoxb-weekly"], ["ghp_aaaaaaaaaa_bbbbbbbbbb", "ghp_aaaaaaaaaa"],
    ["authorization:check", "authorization-check"], ["my-password:reset", "my-password-reset"],
    ["token:abcdefghijklmnop", "token-abcdefghijklmnop"], ["signature:ab1-cd2-ef3-gh4", "signature-ab1-cd2-ef3"],
  ])("does not suggest what chela's redaction would rewrite: %s -> %s", (raw, name) => {
    expect(suggestName(raw)).toBe(name);
  });

  // Names chela 1.64.0 itself accepted or refused (QA run and the engine's `start_name` tests), the lowercase ones without ".".
  it.each([
    ["weekly-report-for-finance-department", null], ["report-summary-2026-q4", null], ["a".repeat(16), null], ["accounting-financial-snapshot", null],
    ["marketing:competitive-brief", null], ["code-reviewer", null], ["gpt4-helper", null], [`${"ab-".repeat(21)}a`, null],
    ["monthlysalesreport", "long_run"], ["internationalization", "long_run"], ["quarterlyreport2025", "long_run"], ["a".repeat(17), "long_run"], ["a".repeat(64), "long_run"],
    ["monthly-sales-report-2026", "long_number"], ["expense-claims-form-2026", "long_number"], ["weekly-report-2026-12-27", "long_number"],
    ["meeting_notes_to_email_v2", "long_number"], ["k3y-9f8e7d6c5b4a-3210fedcba98-7654", "long_number"],
    ["123e4567-e89b-12d3-a456-426614174000", "uuid"], ["abcdefab-cdef-abcd-efab-cdefabcdefab", "uuid"],
    [`${"ab-".repeat(21)}ab`, "invalid_name"],
  ] as const)("chela's name rule: %s -> %s", (name, problem) => {
    expect(nameProblem(name)).toBe(problem);
  });

  it("accepts only the allowed characters and start", () => {
    for (const good of ["a", "review_pr", "deploy:staging", "7"]) expect(nameProblem(good), good).toBeNull();
    for (const bad of ["Weekly", "-a", "_a", ":a", "a b", "a.md", "a/b", "ก"]) expect(nameProblem(bad), bad).toBe("invalid_name");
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
      if (code === "invalid_name" || code === "reserved") expect(after).toMatchObject({ view: "form", nameProblem: code === "reserved" ? code : "refused" });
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
