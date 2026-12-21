import { expect, it } from "vitest";
import { noticesFor } from "./preferences";

// #404: the one derived list of notices. Each is scoped to its own controls; no kind hides another that belongs to other controls.
const none = { notSavedSettings: false, notSavedModel: false };
const kinds = (list: ReturnType<typeof noticesFor>) => list.map((notice) => `${notice.kind}:${notice.controls.join("+")}`);

it("nothing to say: an empty list in every scope", () => {
  for (const scope of ["all", "ai", "safety", "display"] as const) expect(noticesFor(none, scope)).toEqual([]);
});

it("the repro: Safety retry gone, then a display retry whose result is lost: each is on its own tab, both are visible overall", () => {
  const state = { ...none, notSavedSettings: true, notSavedStale: true, failedControls: ["sandbox"], gone: ["sandbox"], notSavedUnconfirmed: true, unconfirmedControls: ["theme"] } as const;
  expect(kinds(noticesFor(state, "safety"))).toEqual(["gone:sandbox"]);
  expect(kinds(noticesFor(state, "display"))).toEqual(["unconfirmed:theme"]);
  expect(kinds(noticesFor(state, "ai"))).toEqual([]);
  expect(kinds(noticesFor(state, "all"))).toEqual(["gone:sandbox", "unconfirmed:theme"]);
});

it("a lost result is always its own notice: gone, offered and applied beside it never hide it", () => {
  const state = { ...none, notSavedUnconfirmed: true, unconfirmedControls: ["theme"], gone: ["theme"], offered: ["textSize"], applied: ["language"] } as const;
  expect(kinds(noticesFor(state, "display"))).toEqual(["gone:theme", "offered:textSize", "unconfirmed:theme", "applied:language"]);
});

it("an unconfirmed notice that is not tied to a control belongs to every scope", () => {
  const state = { ...none, notSavedUnconfirmed: true, notSavedControls: [] } as const;
  for (const scope of ["all", "ai", "safety", "display"] as const) expect(kinds(noticesFor(state, scope))).toEqual(["unconfirmed:"]);
});

it("a refused re-apply is scoped to its controls; the control offered again on the same tab keeps its notice", () => {
  const state = { ...none, notSavedSettings: true, failedControls: ["textSize", "theme"], gone: ["textSize"], offered: ["theme"] } as const;
  expect(kinds(noticesFor(state, "display"))).toEqual(["gone:textSize", "offered:theme"]);
  expect(kinds(noticesFor(state, "safety"))).toEqual([]);
});

it("a failed control with its own offer or refusal is not said twice; another failed control still is", () => {
  const state = { ...none, notSavedSettings: true, notSavedStale: true, failedControls: ["theme", "sandbox"], offered: ["theme"] } as const;
  expect(kinds(noticesFor(state, "display"))).toEqual(["offered:theme"]);
  const failed = noticesFor(state, "safety");
  expect(kinds(failed)).toEqual(["failed:sandbox"]);
  expect(failed[0]!.key).toBe("settings.stale");
});

it("a plain failure picks its text from the stale flag, and a model failure is scoped to AI services", () => {
  expect(noticesFor({ ...none, notSavedModel: true, failedControls: ["model"] }, "ai")[0]).toMatchObject({ kind: "failed", key: "settings.not_saved" });
  expect(noticesFor({ ...none, notSavedModel: true, failedControls: ["model"] }, "display")).toEqual([]);
});

it("a failure and a lost result on different controls are both said", () => {
  const state = { ...none, notSavedSettings: true, failedControls: ["textSize"], notSavedUnconfirmed: true, unconfirmedControls: ["theme"] } as const;
  expect(kinds(noticesFor(state, "display"))).toEqual(["unconfirmed:theme", "failed:textSize"]);
});

it("an offered notice is busy while a re-apply of its controls waits for the result, and not for another tab's", () => {
  const state = { ...none, offered: ["theme", "sandbox"], applying: ["sandbox"] } as const;
  expect(noticesFor(state, "display")[0]!.busy).toBe(false);
  expect(noticesFor(state, "safety")[0]!.busy).toBe(true);
  expect(noticesFor(state, "all")[0]).toMatchObject({ controls: ["theme", "sandbox"], busy: true });
});

it("derives the lost controls from notSavedControls when the explicit lists are absent", () => {
  const state = { ...none, notSavedSettings: true, notSavedUnconfirmed: true, notSavedControls: ["theme", "sandbox"] } as const;
  expect(kinds(noticesFor(state, "safety"))).toEqual(["unconfirmed:sandbox"]);
});

it("one newest outcome per control: a lost result for a control replaces its earlier failure, so the repro says only 'couldn't confirm'", () => {
  // Text size refused stale, Apply again, then the retry's result was lost: it is still in the failed list, but the lost result is newer.
  const state = { ...none, notSavedSettings: true, notSavedStale: true, failedControls: ["textSize"], notSavedUnconfirmed: true, unconfirmedControls: ["textSize"] } as const;
  expect(kinds(noticesFor(state, "display"))).toEqual(["unconfirmed:textSize"]);
  expect(kinds(noticesFor(state, "all"))).toEqual(["unconfirmed:textSize"]);
});

it("I3 stays: a lost result and a failure on different controls are both said", () => {
  const state = { ...none, notSavedSettings: true, notSavedStale: false, failedControls: ["textSize"], notSavedUnconfirmed: true, unconfirmedControls: ["theme"] } as const;
  expect(noticesFor(state, "display").map((notice) => [notice.kind, notice.key])).toEqual([["unconfirmed", "settings.unconfirmed"], ["failed", "settings.not_saved"]]);
});
