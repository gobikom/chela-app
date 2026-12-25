import { describe, expect, it } from "vitest";
import { promptFor } from "./skill-prompt";

const LIST = { items: [{ name: "review", source: "project_skills" as const }, { name: "pr:quick-1_x", source: "other" as const }], hidden: 0 };

describe("promptFor", () => {
  it("takes /name of a listed skill as the skill, and what follows as its arguments", () => {
    expect(promptFor("/review", LIST)).toEqual({ text: "", skill: "review" });
    expect(promptFor("/review   fix the login", LIST)).toEqual({ text: "fix the login", skill: "review" });
    expect(promptFor("  /review\nline one\nline two  ", LIST)).toEqual({ text: "line one\nline two", skill: "review" });
    expect(promptFor("/pr:quick-1_x 7", LIST)).toEqual({ text: "7", skill: "pr:quick-1_x" });
    expect(promptFor("/review ก่อนส่ง 日本語", LIST)).toEqual({ text: "ก่อนส่ง 日本語", skill: "review" });
  });

  it("leaves everything else as typed", () => {
    for (const text of ["/unknown go", "/Review", "/revie", "/reviews", "/review-", "review", "run /review", "// review", "/ review", "", "/"]) {
      expect(promptFor(text, LIST), text).toEqual({ text });
    }
  });

  it("a name that only looks like a listed one is not one (no prototype keys, no regex surprises)", () => {
    for (const text of ["/__proto__", "/constructor x", "/toString", "/.*", "/rev.*"]) {
      expect(promptFor(text, LIST), text).toEqual({ text });
    }
  });

  it("with no skill list (an older chela, or none listed) nothing is a skill", () => {
    expect(promptFor("/review go", null)).toEqual({ text: "/review go" });
    expect(promptFor("/review go", { items: [], hidden: 0 })).toEqual({ text: "/review go" });
  });
});
