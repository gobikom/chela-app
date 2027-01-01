import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Step } from "../bridge/store";
import i18n from "../i18n";
import { ANNOUNCE_GAP_MS, turnStatus, useProgressAnnouncer, type TurnStatusView } from "./turn-status";

const t = i18n.t.bind(i18n);
const step = (id: string, over: Partial<Step> = {}): Step => ({ id, name: "bash", status: "running", startedAt: 0, endedAt: null, detail: { kind: "command", subject: "python3" }, ...over });
const base = { steps: [] as Step[], phase: null as "plan" | null, waiting: false };

beforeEach(async () => { await i18n.changeLanguage("en"); });

describe("turnStatus: first match wins", () => {
  it("nothing yet reads 'Looking into it…'", () => {
    expect(turnStatus(base, t)).toEqual({ kind: "start", label: "Looking into it…", category: "start" });
  });
  it("steps done and no step running reads 'Writing the reply…'", () => {
    expect(turnStatus({ ...base, steps: [step("a", { status: "ok" })] }, t)).toMatchObject({ kind: "replying", label: "Writing the reply…" });
  });
  it("chela's plan phase reads 'Planning…' and beats 'Writing the reply…'", () => {
    expect(turnStatus({ ...base, phase: "plan" }, t)).toMatchObject({ kind: "planning", label: "Planning…" });
    expect(turnStatus({ ...base, phase: "plan", steps: [step("a", { status: "ok" })] }, t)).toMatchObject({ kind: "planning" });
  });
  it.each(["python3", undefined])("the newest running command beats the plan phase, without naming the program (%s)", (subject) => {
    const view = turnStatus({ ...base, phase: "plan", steps: [step("a", { status: "ok" }), step("b", { detail: { kind: "command", subject } })] }, t);
    expect(view).toEqual({ kind: "step", label: "Running a command…", category: "step:command" });
  });
  it.each([
    [{ name: "edit_file", detail: { kind: "edit" as const, subject: "report.md" } }, "Editing report.md…"],
    [{ name: "read_files", detail: { kind: "read" as const, count: 3 } }, "Reading 3 files…"],
    [{ name: "web_search", detail: { kind: "web_search" as const } }, "Searching the web…"],
  ])("verbs come from the step's own words (%#)", (over, label) => {
    expect(turnStatus({ ...base, steps: [step("a", over)] }, t).label).toBe(label);
  });
  it("waiting for the person beats everything", () => {
    expect(turnStatus({ steps: [step("a")], phase: "plan", waiting: true }, t)).toEqual({ kind: "waiting", label: "Waiting for your OK", category: "waiting" });
  });
  it("is localized", async () => {
    await i18n.changeLanguage("th");
    expect(turnStatus({ ...base, waiting: true }, t).label).toBe("รอคุณอนุญาต");
    expect(turnStatus(base, t).label).toBe("กำลังดูเรื่องนี้ให้…");
  });
});

describe("useProgressAnnouncer", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => vi.useRealTimers());
  const v = (kind: TurnStatusView["kind"], label: string, category = label): TurnStatusView => ({ kind, label, category });
  const run = (initial: TurnStatusView | null, turn: number | null = 1) => renderHook(({ view, turn: id }) => useProgressAnnouncer(view, id), { initialProps: { view: initial, turn } });
  const set = (r: ReturnType<typeof run>, view: TurnStatusView | null, turn: number | null = 1) => act(() => { r.rerender({ view, turn }); });
  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

  it("announces the first status at once", () => {
    const r = run(v("start", "Looking into it…"));
    expect(r.result.current).toBe("Looking into it…");
  });
  it("a second category inside 5 s waits, and the latest one is spoken at 5 s", () => {
    const r = run(v("start", "Looking into it…"));
    wait(1000);
    set(r, v("step", "Reading a file…", "step:read"));
    expect(r.result.current).toBe("Looking into it…");
    wait(1000);
    set(r, v("step", "Running a command…", "step:command"));
    expect(r.result.current).toBe("Looking into it…");
    wait(ANNOUNCE_GAP_MS - 2000 - 1);
    expect(r.result.current).toBe("Looking into it…");
    wait(1);
    expect(r.result.current).toBe("Running a command…");
  });
  it("after the gap a change is spoken immediately", () => {
    const r = run(v("start", "Looking into it…"));
    wait(ANNOUNCE_GAP_MS);
    set(r, v("step", "Reading a file…", "step:read"));
    expect(r.result.current).toBe("Reading a file…");
  });
  it("the same category with a new label is not announced again", () => {
    const r = run(v("step", "Reading a file…", "step:read"));
    wait(ANNOUNCE_GAP_MS * 2);
    set(r, v("step", "Reading 3 files…", "step:read"));
    wait(ANNOUNCE_GAP_MS);
    expect(r.result.current).toBe("Reading a file…");
  });
  it("a pending change that goes back to the announced category is dropped", () => {
    const r = run(v("start", "Looking into it…"));
    wait(1000);
    set(r, v("step", "Reading a file…", "step:read"));
    set(r, v("start", "Looking into it…"));
    wait(ANNOUNCE_GAP_MS * 2);
    expect(r.result.current).toBe("Looking into it…");
  });
  it("waiting clears the text and cancels a pending announcement; it is never spoken here", () => {
    const r = run(v("start", "Looking into it…"));
    wait(1000);
    set(r, v("step", "Reading a file…", "step:read"));
    set(r, v("waiting", "Waiting for your OK", "waiting"));
    expect(r.result.current).toBe("");
    wait(ANNOUNCE_GAP_MS * 2);
    expect(r.result.current).toBe("");
  });
  it("the end of the turn clears the text and the next turn announces at once", () => {
    const r = run(v("start", "Looking into it…"));
    wait(1000);
    set(r, null, null);
    expect(r.result.current).toBe("");
    set(r, v("start", "Looking into it…"), 2);
    expect(r.result.current).toBe("Looking into it…");
  });
  it("a reply preview that is withdrawn does not announce the same status twice inside the gap", () => {
    const r = run(v("start", "Looking into it…"));
    const spoken = [r.result.current];
    const note = () => { if (r.result.current !== "" && r.result.current !== spoken.at(-1)) spoken.push(r.result.current); };
    wait(1000);
    set(r, null); // the preview starts: the line is gone
    note();
    wait(1000);
    set(r, v("start", "Looking into it…")); // text_delta_reset: it is back
    note();
    wait(ANNOUNCE_GAP_MS);
    note();
    expect(spoken).toEqual(["Looking into it…"]);
    expect(r.result.current).toBe("");
  });
  it("a new turn id restarts the throttle even without a gap in the line", () => {
    const r = run(v("start", "Looking into it…"), 1);
    wait(1000);
    set(r, v("start", "Looking into it…"), 2);
    expect(r.result.current).toBe("Looking into it…");
  });
  it("unmounting cancels a pending timer", () => {
    const r = run(v("start", "Looking into it…"));
    wait(1000);
    set(r, v("step", "Reading a file…", "step:read"));
    r.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
